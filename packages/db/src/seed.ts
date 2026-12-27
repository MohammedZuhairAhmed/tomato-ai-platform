/**
 * Demo data. Runs on every deploy, so each step first checks what is already there and only adds
 * what is missing: teams, budgets, prompts and cases that an admin changed stay as they are.
 *
 * The one thing that is refreshed is the dates of demo orders that nobody has refunded. They are
 * relative to the seed time, and without a refresh "delivered 2 days ago" would soon be untrue.
 */
import { readFileSync } from 'node:fs';
import { defaultRateCard, envNum, newUlid, type Period, sha256 } from '@tomato/shared';
import { and, eq, inArray, isNull, lt, notExists, notLike, sql } from 'drizzle-orm';
import { createDb, type Db, type Executor } from './client.ts';
import { addPromptVersion, addRateCard, createPrompt, createKey, createTeam, type CreateTeamInput, revokeKey, SYSTEM } from './control.ts';
import { importPack, loadPack } from './packs.ts';
import { hashPassword } from './password.ts';
import { adminUsers, apiKeys, demoOrders, demoRefunds, evalCases, evalDatasets, prompts, promptVersions, rateCards, teams } from './schema.ts';
import { DATASET_ID, DATASET_NAME, EVAL_CASES } from './seed-data/eval-cases.ts';
import { buildOrders } from './seed-data/orders.ts';
import { PROMPT_DESCRIPTION, PROMPT_NAME, PROMPT_V1, PROMPT_V1_NOTES, PROMPT_V2, PROMPT_V2_NOTES } from './seed-data/prompt.ts';
import { TRIAGE_DESCRIPTION, TRIAGE_NAME, TRIAGE_V1, TRIAGE_V1_NOTES, TRIAGE_V2, TRIAGE_V2_NOTES } from './seed-data/ticket-triage.ts';

export * from './seed-data/eval-cases.ts';
export * from './seed-data/orders.ts';
export * from './seed-data/prompt.ts';
export * from './seed-data/ticket-triage.ts';

type Log = (line: string) => void;

interface SeedTeam {
  team: CreateTeamInput & { id: string };
  /** Environment variable that may hold a fixed key. Null means the team gets no usable key. */
  keyEnv: string | null;
}

const budget = (period: Period, limitInr: number | null, limitTokens: number | null = null) => ({ period, limitInr, limitTokens });

export const SEED_TEAMS: SeedTeam[] = [
  {
    keyEnv: 'REFUND_AGENT_API_KEY',
    team: {
      id: 'team_refund_agent',
      name: 'refund-agent',
      routing: { default: 'cheapest', routes: {} },
      rpm: 120,
      // A tenth would only pay for about one full run a day.
      budgets: [{ ...budget('daily', 50, 5_000_000), evalInr: 20 }, { ...budget('monthly', 500, 50_000_000), evalInr: 100 }],
    },
  },
  {
    keyEnv: 'SEARCH_API_KEY',
    team: {
      id: 'team_search',
      name: 'search',
      routing: { default: 'fastest', routes: {} },
      rpm: 300,
      budgets: [budget('daily', 50), budget('monthly', 500)],
    },
  },
  {
    keyEnv: 'MARKETING_API_KEY',
    team: {
      id: 'team_marketing',
      name: 'marketing',
      routing: { default: 'best_quality', routes: {} },
      rpm: 60,
      budgets: [budget('monthly', 5)],
    },
  },
  {
    keyEnv: 'EVAL_RUNNER_API_KEY',
    team: {
      id: 'team_eval_runner',
      name: 'eval-runner',
      routing: { default: 'cheapest', routes: {} },
      rpm: 600,
      budgets: [budget('daily', 100)],
      // Two answers to the same case give nearly the same judge prompt. A similarity hit would reuse
      // the verdict of the other answer, so this team never uses the cache.
      cache: { enabled: false, ttl_s: 0, threshold: 1 },
    },
  },
  {
    keyEnv: null,
    team: {
      id: 'team_platform',
      name: 'platform',
      routing: { default: 'cheapest', routes: {} },
      rpm: 600,
      budgets: [budget('daily', 50)],
    },
  },
  {
    // Owns a prompt and an eval pack. An admin makes a key when it starts to call the gateway.
    keyEnv: null,
    team: {
      id: 'team_support',
      name: 'support',
      routing: { default: 'cheapest', routes: {} },
      rpm: 60,
      budgets: [budget('daily', 50), budget('monthly', 500)],
    },
  },
];

async function seedRateCard(db: Db, log: Log): Promise<void> {
  const card = defaultRateCard(envNum('FX_USD_INR', 90));
  const [known] = await db.select().from(rateCards).where(eq(rateCards.pricingVersion, card.pricing_version));
  if (known) return;
  await addRateCard(db, card, SYSTEM);
  log(`rate card ${card.pricing_version}: created`);
}

async function seedTeams(db: Db, log: Log): Promise<void> {
  for (const { team, keyEnv } of SEED_TEAMS) {
    const fixedKey = keyEnv ? process.env[keyEnv] || undefined : undefined;
    // A deleted team keeps its row, so it is not created again.
    const [known] = await db.select({ id: teams.id }).from(teams).where(eq(teams.id, team.id));
    // Somebody may have made a team with this name before it was part of the demo.
    const [named] = await db.select({ id: teams.id }).from(teams).where(eq(teams.name, team.name));
    if (!known && named) {
      log(`team ${team.name}: NOT created, the name is taken by ${named.id}`);
      continue;
    }
    if (known) {
      if (fixedKey && keyEnv) await ensureFixedKey(db, team.id, keyEnv, fixedKey, log);
      continue;
    }
    const made = await createTeam(db, { ...team, keyName: 'seed', ...(fixedKey ? { fixedKey } : {}) }, SYSTEM);
    if (!keyEnv) {
      // createTeam always makes a key. Nobody has seen this one, so it should not stay valid.
      await revokeKey(db, made.key.key_id, SYSTEM, 'Nobody needs this key');
      log(`team ${team.name}: created without a key`);
    } else if (fixedKey) {
      log(`team ${team.name}: created with the key from ${keyEnv}`);
    } else {
      log(`team ${team.name}: created. Its key is shown only once: ${keyEnv}=${made.apiKey}`);
    }
  }
}

/** Says clearly when a service will get 401s because its key was changed after the first seed. */
/** A key added to the environment after the first seed becomes a second key of the same team. */
async function ensureFixedKey(db: Db, teamId: string, keyEnv: string, key: string, log: Log): Promise<void> {
  const [row] = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, sha256(key)));
  if (!row) {
    await createKey(db, teamId, { name: `seed ${keyEnv}`, fixedKey: key }, SYSTEM);
    log(`${teamId}: added the key from ${keyEnv}`);
  } else if (row.revokedAt) log(`WARNING ${keyEnv} has been revoked.`);
}

const ADMINS = [
  { role: 'admin', passwordEnv: 'SEED_ADMIN_PASSWORD' },
  { role: 'editor', passwordEnv: 'SEED_EDITOR_PASSWORD' },
  { role: 'viewer', passwordEnv: 'SEED_VIEWER_PASSWORD' },
] as const;

async function seedAdmins(db: Db, log: Log): Promise<void> {
  for (const { role, passwordEnv } of ADMINS) {
    const email = `${role}@tomato.test`;
    const [known] = await db.select({ id: adminUsers.id }).from(adminUsers).where(eq(adminUsers.email, email));
    if (known) continue;
    const local = process.env.NODE_ENV === 'production' ? undefined : `${role}-local-only`;
    const password = process.env[passwordEnv] || local;
    if (!password) {
      log(`user ${email}: NOT created, because ${passwordEnv} is not set`);
      continue;
    }
    await db
      .insert(adminUsers)
      .values({ id: `user_${newUlid()}`, email, name: `Demo ${role}`, role, passwordHash: await hashPassword(password) });
    log(`user ${email}: created`);
  }
}

async function seedPrompt(db: Db, log: Log): Promise<void> {
  let [prompt] = await db.select({ id: prompts.id }).from(prompts).where(eq(prompts.name, PROMPT_NAME));
  if (!prompt) {
    const made = await createPrompt(
      db,
      { name: PROMPT_NAME, description: PROMPT_DESCRIPTION, template: PROMPT_V1, notes: PROMPT_V1_NOTES, critical: true, makeLive: true, teamId: 'team_refund_agent' },
      SYSTEM,
    );
    prompt = { id: made.prompt_id };
    log(`prompt ${PROMPT_NAME}: version 1 created and live`);
  }
  const versions = await db.select({ v: promptVersions.version }).from(promptVersions).where(eq(promptVersions.promptId, prompt.id));
  if (versions.length < 2) {
    await addPromptVersion(db, prompt.id, { template: PROMPT_V2, notes: PROMPT_V2_NOTES }, SYSTEM);
    log(`prompt ${PROMPT_NAME}: version 2 added, not live (promote it after an eval run)`);
  }
}

async function seedDataset(db: Db, log: Log): Promise<void> {
  const [prompt] = await db.select({ id: prompts.id, teamId: prompts.teamId }).from(prompts).where(eq(prompts.name, PROMPT_NAME));
  await db.transaction(async (tx) => {
    const created = await tx
      .insert(evalDatasets)
      // On a database from before packs, the migration has set the same values.
      .values({
        id: DATASET_ID, name: DATASET_NAME, description: 'Synthetic refund conversations with the expected decision.', promptId: prompt?.id ?? null, teamId: prompt?.teamId ?? null,
        kind: 'refund_agent', models: ['gpt-6-luna', 'claude-haiku-5-5'], pass: { min_accuracy: 0, tolerance: 0.02, or_one_case: true },
      })
      .onConflictDoNothing()
      .returning({ id: evalDatasets.id });
    // Cases come with the dataset only, so a case an admin removed later does not come back.
    if (created.length === 0) return;
    await tx.insert(evalCases).values(EVAL_CASES.map((c) => ({ id: `case_${c.name}`, datasetId: DATASET_ID, critical: false, ...c })));
    log(`dataset ${DATASET_NAME}: created with ${EVAL_CASES.length} cases`);
  });
}

/** A second team, to show that every team has its own cases. The pack goes in through the import that people use. */
async function seedTriage(db: Db, log: Log): Promise<void> {
  const [team] = await db.select({ id: teams.id }).from(teams).where(and(eq(teams.name, 'support'), isNull(teams.deletedAt)));
  if (!team) return;
  let [prompt] = await db.select({ id: prompts.id }).from(prompts).where(eq(prompts.name, TRIAGE_NAME));
  if (!prompt) {
    const made = await createPrompt(db, { name: TRIAGE_NAME, description: TRIAGE_DESCRIPTION, template: TRIAGE_V1, notes: TRIAGE_V1_NOTES, makeLive: true, teamId: team.id }, SYSTEM);
    prompt = { id: made.prompt_id };
    await addPromptVersion(db, prompt.id, { template: TRIAGE_V2, notes: TRIAGE_V2_NOTES }, SYSTEM);
    log(`prompt ${TRIAGE_NAME}: version 1 is live, version 2 added`);
  }
  // Also a deleted pack counts as "there", so it does not come back at the next deploy.
  if (await loadPack(db, prompt.id, true)) return;
  const file: unknown = JSON.parse(readFileSync(new URL('./seed-data/ticket-triage.json', import.meta.url), 'utf8'));
  const { changes } = await importPack(db, file, { madeUpData: true }, SYSTEM);
  log(`eval pack of ${TRIAGE_NAME}: imported with ${changes.added.length} cases`);
}

/** A visitor's refund counts for a day. Without an end, every order would be refunded one day and nothing left to try. */
const VISITOR_REFUND_MS = 86_400_000;
const SEED_REFUND = 'refund_seed_';

/** Adds missing orders, takes back old refunds of visitors, and moves the dates of the orders that nobody has refunded. */
export async function refreshDemoOrders(db: Executor, now = new Date()): Promise<{ added: number; refreshed: number }> {
  const orders = buildOrders(now);
  const added = await db.insert(demoOrders).values(orders).onConflictDoNothing().returning({ id: demoOrders.id });
  const old = await db
    .delete(demoRefunds)
    .where(and(lt(demoRefunds.createdAt, new Date(now.getTime() - VISITOR_REFUND_MS)), notLike(demoRefunds.id, `${SEED_REFUND}%`)))
    .returning({ orderId: demoRefunds.orderId });
  if (old.length) await db.update(demoOrders).set({ refundedAt: null }).where(inArray(demoOrders.id, old.map((r) => r.orderId)));
  const refunded = orders.filter((o) => o.refundedAt);
  await db
    .insert(demoRefunds)
    .values(refunded.map((o) => ({ id: `${SEED_REFUND}${o.id}`, orderId: o.id, amountInr: o.amountInr, reason: 'Synthetic earlier refund', createdAt: o.refundedAt as Date })))
    .onConflictDoNothing();
  let refreshed = 0;
  for (const o of orders) {
    const rows = await db
      .update(demoOrders)
      .set({ orderedAt: o.orderedAt, deliveredAt: o.deliveredAt })
      .where(
        and(
          eq(demoOrders.id, o.id),
          notExists(db.select({ one: sql`1` }).from(demoRefunds).where(eq(demoRefunds.orderId, demoOrders.id))),
        ),
      )
      .returning({ id: demoOrders.id });
    refreshed += rows.length;
  }
  return { added: added.length, refreshed };
}

export async function seed(log: Log = console.log): Promise<void> {
  const { db, pool } = createDb({ max: 3, name: 'seed' });
  // Two deploys at once must not both create the same team, so the whole seed holds one lock.
  const lock = await pool.connect();
  try {
    await lock.query("select pg_advisory_lock(hashtext('tomato:seed'))");
    await seedRateCard(db, log);
    await seedTeams(db, log);
    await seedAdmins(db, log);
    await seedPrompt(db, log);
    await seedDataset(db, log);
    await seedTriage(db, log);
    const orders = await refreshDemoOrders(db);
    log(`demo orders: ${orders.added} added, dates of ${orders.refreshed} refreshed`);
    log('Seed finished.');
  } finally {
    await lock.query("select pg_advisory_unlock(hashtext('tomato:seed'))").catch(() => {});
    lock.release();
    await pool.end();
  }
}

// Only when run as a script. The file name is checked because in an app bundle that includes this
// module, `import.meta.url` is the bundle itself and would match its own entry point.
if (/[\\/]seed\.(ts|js)$/.test(process.argv[1] ?? '')) {
  seed().catch((e: unknown) => {
    console.error('Seed failed:', e);
    process.exit(1);
  });
}
