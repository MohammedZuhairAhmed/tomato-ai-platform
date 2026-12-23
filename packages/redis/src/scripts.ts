/**
 * ADMIT: budget check + rate limit in one atomic round trip.
 *
 * GCRA is a token bucket stored as one number per key: the "theoretical arrival time" (tat) of the
 * next request if traffic were perfectly even. The clock is Redis's own, so replicas cannot disagree.
 *
 * The bucket alone refills while slow calls are running: at 5 per minute and 3 s per call, a sixth
 * call in the same minute would pass. So the request limit also counts within a minute that starts
 * with the first request. The bucket in turn stops the double burst at the edge between two minutes.
 *
 * KEYS  1 rpm key, 2 tpm key, 3 daily spend hash, 4 monthly spend hash   (all in one cluster slot)
 * ARGV  1 rpm interval ms, 2 rpm burst, 3 tpm interval ms (0 = no limit), 4 tpm burst, 5 token cost,
 *       6 daily rupee grant, 7 daily token grant, 8 monthly rupee grant, 9 monthly token grant ('' = none)
 * Returns { code, retry_after_ms, detail }  code: 0 ok, 1 rate limit, 2 budget
 */
export const ADMIT = `
local function over(key, mc_grant, tok_grant, name)
  if mc_grant == '' and tok_grant == '' then return nil end
  local spent = redis.call('HMGET', key, 'mc', 'tok')
  if mc_grant ~= '' and tonumber(spent[1] or '0') >= tonumber(mc_grant) then return name .. ':inr' end
  if tok_grant ~= '' and tonumber(spent[2] or '0') >= tonumber(tok_grant) then return name .. ':tokens' end
  return nil
end
local hit = over(KEYS[3], ARGV[6], ARGV[7], 'daily') or over(KEYS[4], ARGV[8], ARGV[9], 'monthly')
if hit then return {2, 0, hit} end

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + tonumber(t[2]) / 1000

local function gcra(key, interval, burst, cost)
  local tat = math.max(tonumber(redis.call('GET', key) or '0'), now)
  local tau = (burst - 1) * interval
  -- Charging more than one unit must leave room for all of them, except from a full bucket.
  local ahead = tat - now + (cost - 1) * interval
  if ahead > tau and tat > now then return nil, ahead - tau end
  return tat + cost * interval, 0
end

-- The request limit is stored as "tat:start of the minute:requests in it".
local rpm_state = redis.call('GET', KEYS[1]) or ''
local tat, start, count = string.match(rpm_state, '^([%d.]+):([%d.]+):(%d+)$')
tat, start, count = math.max(tonumber(tat or '0'), now), tonumber(start or '0'), tonumber(count or '0')
if now - start >= 60000 then start, count = now, 0 end
local burst = tonumber(ARGV[2])
local wait = tat - now - (burst - 1) * tonumber(ARGV[1])
if count >= burst then wait = math.max(wait, start + 60000 - now) end
if wait > 0 then return {1, math.ceil(wait), 'rpm'} end
local rpm_tat = tat + tonumber(ARGV[1])
local tpm_tat = nil
if tonumber(ARGV[3]) > 0 then
  tpm_tat, wait = gcra(KEYS[2], tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]))
  if not tpm_tat then return {1, math.ceil(wait), 'tpm'} end
end
-- Both limits passed: only now is anything written, so a refused request costs nothing.
redis.call('SET', KEYS[1], string.format('%.3f:%.3f:%d', rpm_tat, start, count + 1), 'PX', math.ceil(math.max(rpm_tat, start + 60000) - now) + 1000)
if tpm_tat then redis.call('SET', KEYS[2], string.format('%.3f', tpm_tat), 'PX', math.ceil(tpm_tat - now) + 1000) end
return {0, 0, ''}
`;

/** SPEND: adds a finished request to the team's daily and monthly counters. */
export const SPEND = `
for i = 1, 2 do
  if ARGV[1] ~= '0' then redis.call('HINCRBY', KEYS[i], 'mc', ARGV[1]) end
  if ARGV[2] ~= '0' then redis.call('HINCRBY', KEYS[i], 'tok', ARGV[2]) end
  redis.call('EXPIRE', KEYS[i], ARGV[2 + i])
end
return 1
`;

/**
 * BREAKER_REPORT: records one call and moves the state machine.
 *   closed    -> open       at least MIN_FAILURES failures, MIN_CALLS calls and RATE errors in the window
 *   half_open -> closed     on a success
 *   half_open -> open       on a failure
 * Counts live in 5-second buckets inside one hash, so memory is constant.
 * ARGV 1 'ok'|'fail', 2 window s, 3 min failures, 4 min calls, 5 error rate
 */
export const BREAKER_REPORT = `
local now = tonumber(redis.call('TIME')[1])
local state = redis.call('HGET', KEYS[1], 'state') or 'closed'
if state == 'half_open' then
  redis.call('DEL', KEYS[1])
  if ARGV[1] == 'ok' then
    redis.call('HSET', KEYS[1], 'state', 'closed', 'changed_at', now)
    redis.call('EXPIRE', KEYS[1], 3600)
    return 'closed'
  end
  redis.call('HSET', KEYS[1], 'state', 'open', 'opened_at', now, 'changed_at', now)
  redis.call('EXPIRE', KEYS[1], 3600)
  return 'open'
end
if state == 'open' then return 'open' end

local bucket = math.floor(now / 5)
redis.call('HINCRBY', KEYS[1], ARGV[1] .. ':' .. bucket, 1)
redis.call('EXPIRE', KEYS[1], 3600)
if ARGV[1] == 'ok' then return 'closed' end

local oldest = bucket - math.floor(tonumber(ARGV[2]) / 5) + 1
local ok, fail = 0, 0
local all = redis.call('HGETALL', KEYS[1])
for i = 1, #all, 2 do
  local kind, b = string.match(all[i], '^(%a+):(%d+)$')
  if b then
    if tonumber(b) < oldest then redis.call('HDEL', KEYS[1], all[i])
    elseif kind == 'ok' then ok = ok + tonumber(all[i + 1])
    else fail = fail + tonumber(all[i + 1]) end
  end
end
if fail >= tonumber(ARGV[3]) and ok + fail >= tonumber(ARGV[4]) and fail / (ok + fail) >= tonumber(ARGV[5]) then
  redis.call('DEL', KEYS[1])
  redis.call('HSET', KEYS[1], 'state', 'open', 'opened_at', now, 'changed_at', now)
  redis.call('EXPIRE', KEYS[1], 3600)
  return 'open'
end
return 'closed'
`;

/**
 * BREAKER_ACQUIRE: may this call go to the provider?
 * After the cooldown an open breaker becomes half-open and hands out a few probe slots atomically.
 * Slots that were taken but never reported (a crashed gateway) are handed out again after 30 s.
 * ARGV 1 cooldown s, 2 probe slots.   Returns 'closed' | 'probe' | 'no'
 */
export const BREAKER_ACQUIRE = `
local s = redis.call('HMGET', KEYS[1], 'state', 'opened_at', 'probes', 'probe_at')
local state = s[1] or 'closed'
if state == 'closed' then return 'closed' end
local now = tonumber(redis.call('TIME')[1])
if state == 'open' then
  if now - tonumber(s[2] or '0') < tonumber(ARGV[1]) then return 'no' end
  redis.call('HSET', KEYS[1], 'state', 'half_open', 'probes', 1, 'probe_at', now, 'changed_at', now)
  return 'probe'
end
local probes = tonumber(s[3] or '0')
if now - tonumber(s[4] or '0') > 30 then probes = 0 end
if probes >= tonumber(ARGV[2]) then return 'no' end
redis.call('HSET', KEYS[1], 'probes', probes + 1, 'probe_at', now)
return 'probe'
`;
