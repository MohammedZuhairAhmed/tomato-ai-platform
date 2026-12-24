import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { LoopLag } from '../src/resilience/loop-lag.ts';

let lag: LoopLag;
afterEach(() => lag.close());

const work = (ms: number): void => {
  const until = performance.now() + ms;
  while (performance.now() < until);
};

it('refuses while every turn of the event loop is long, and accepts again soon after', async () => {
  lag = new LoopLag(30, undefined, 200);
  await sleep(300);
  expect(lag.tooHigh).toBe(false);
  for (let i = 0; i < 8; i++) {
    work(80);
    await sleep(0);
  }
  await sleep(1);
  expect(lag.ms).toBeGreaterThan(30);
  expect(lag.tooHigh).toBe(true);
  await sleep(500);
  expect(lag.tooHigh).toBe(false);
});

it('does not mind one long pause', async () => {
  lag = new LoopLag(30, undefined, 400);
  await sleep(100);
  work(120);
  for (let i = 0; i < 8 && lag.ms === 0; i++) await sleep(50);
  expect(lag.tooHigh).toBe(false);
});

it('can be switched off', async () => {
  lag = new LoopLag(0, undefined, 50);
  for (let i = 0; i < 4; i++) {
    work(60);
    await sleep(0);
  }
  expect(lag.tooHigh).toBe(false);
});
