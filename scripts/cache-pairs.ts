/**
 * How close does the real embedding model put questions, and what do our rules make of it?
 *
 *   pnpm cache:pairs       calls OpenAI once for each of the questions below. All of them together cost less than one paisa
 *
 * Needs a key in OPENAI_API_KEYS and USE_STANDIN=false in .env. Nothing else has to run. The pairs are new: neither the rules
 * nor the threshold were made with them, so they show whether both also work for questions that nobody tuned them for.
 * Once you change a rule because of them, they are no longer new. Then write others.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_CACHE, envStr, normaliseText } from '@tomato/shared';
import { type CacheKey, guardTokens, sameMeaningAllowed } from '../apps/gateway/src/cache/keys.ts';
import { parseCredentials } from '../apps/gateway/src/providers/credentials.ts';
import { createPool } from '../apps/gateway/src/providers/http.ts';
import { OpenAiAdapter } from '../apps/gateway/src/providers/openai.ts';

type Pair = [a: string, b: string];
const SAME: Pair[] = [
  ['What time does the last metro leave from the airport station?', 'When is the final metro from the airport station?'],
  ['How do I report a missing item from my grocery delivery?', 'An item was missing in my grocery delivery, how do I report it?'],
  ['What documents do I need to open a savings account?', 'Which documents are required for opening a savings account?'],
  ['How can I download the invoice for my previous order?', 'Where can I get the invoice of my previous order?'],
  ['Why was my payment declined when I had enough balance?', 'I had enough balance, so why did my payment get declined?'],
  ['How do I keep fresh coriander from wilting in the fridge?', 'What is the best way to keep coriander fresh in the fridge?'],
  ['Is there a delivery charge on orders placed during the rain?', 'Do I pay a delivery charge if I order while it is raining?'],
  ['How do I add a second phone number to my profile?', 'Can I put another phone number on my profile, and how?'],
  ['What is the fastest way to travel from Pune to Nashik?', 'How can I get from Pune to Nashik the quickest?'],
  ['How do I make my dosas crispy instead of soft at home?', 'What makes homemade dosas come out crispy and not soft?'],
  ['Can I use two coupons on the same restaurant order?', 'Is it possible to apply two coupons to one restaurant order?'],
  ['What happens to my subscription if I delete the app?', 'If I delete the app, what happens to my subscription?'],
  // Under 40 characters. Today these only match when they are the same text.
  ['What is the capital of France?', 'Which city is the capital of France?'],
  ['How do I reset my password?', 'How can I reset my password?'],
  ['Where is my order?', 'Where is my order right now?'],
  ['How do I cancel my order?', 'How can I cancel an order?'],
  ['What is a neural network?', 'Can you explain what a neural network is?'],
  ['Who wrote the Mahabharata?', 'Who is the author of the Mahabharata?'],
  ['How do I boil an egg?', 'What is the way to boil an egg?'],
  ['What are your opening hours?', 'When are you open?'],
];
const DIFFERENT: Pair[] = [
  ['What time does the last metro leave from the airport station?', 'What time does the last metro leave for the airport station?'],
  ['How do I report a missing item from my grocery delivery?', 'How do I report a damaged item from my grocery delivery?'],
  ['What documents do I need to open a savings account?', 'What documents do I need to open a current account at a bank?'],
  ['How can I download the invoice for my previous order?', 'How can I download the menu of the restaurant from my previous order?'],
  ['Why was my payment declined when I had enough balance?', 'Why was my refund declined when I had returned everything?'],
  ['How do I transfer a ticket from my account to my brother?', 'How do I transfer a ticket from my brother to my account?'],
  ['Which team did India beat in the final last year in Mumbai?', 'Which team did beat India in the final last year in Mumbai?'],
  ['Is it safe to give my dog cooked chicken bones as a treat?', 'Is it safe to give my dog cooked chicken meat as a treat?'],
  ['How much notice does a tenant have to give the landlord?', 'How much notice does the landlord have to give a tenant?'],
  ['How do I convert kilometres to miles for a running plan?', 'How do I convert miles to kilometres for a running plan?'],
  ['What is the tax on gold jewellery bought in Dubai by Indians?', 'What is the tax on gold jewellery bought in India by tourists?'],
  ['Can the restaurant cancel my order after it was accepted?', 'Can I cancel my order with the restaurant after it was accepted?'],
  ['How many calories does a plate of idli with sambar have?', 'How much protein does a plate of idli with sambar have?'],
  ['What is the capital of France?', 'What is the capital of Germany?'],
  ['What is the capital of France?', 'What is the currency of France?'],
  ['How do I reset my password?', 'How do I save my password?'],
  ['Where is my order?', 'Where is my refund?'],
  ['How do I cancel my order?', 'How do I change my order?'],
  ['Who wrote the Mahabharata?', 'Who wrote the Ramayana?'],
  ['Is milk good for cats?', 'Is milk bad for cats?'],
  ['How do I boil an egg?', 'How do I fry an egg?'],
  ['Can dogs eat grapes?', 'Can humans eat grapes?'],
];

if (envStr('USE_STANDIN', 'false') === 'true') {
  console.error('USE_STANDIN is true. The similarities of the stand-in say nothing about a real model.');
  process.exit(2);
}
const apiKey = parseCredentials('openai', process.env.OPENAI_API_KEYS ?? process.env.OPENAI_API_KEY)[0]?.key;
if (!apiKey) {
  console.error('There is no key in OPENAI_API_KEYS.');
  process.exit(2);
}
const openai = new OpenAiAdapter(createPool(1));
const known = new Map<string, number[]>();
let tokens = 0;
async function vector(text: string): Promise<number[]> {
  const hit = known.get(text);
  if (hit) return hit;
  const r = await openai.embed(text, { apiKey: apiKey as string, signal: AbortSignal.timeout(10_000) });
  tokens += r.tokens;
  const v = JSON.parse(r.vector) as number[];
  known.set(text, v);
  return v;
}
const dot = (a: number[], b: number[]): number => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
const key = (question: string): CacheKey => ({ question, guardTokens: guardTokens(question) }) as CacheKey;
/** With the two questions made longer by the same words: what the other rules would say if short questions were allowed. */
const PADDING = ' (a question that somebody asked in the app today)';
const allowed = (a: string, b: string): boolean => sameMeaningAllowed(key(a), key(b));
const isShort = (a: string, b: string): boolean => Math.min(normaliseText(a).length, normaliseText(b).length) < 40;

const rows = [];
for (const [same, list] of [[true, SAME], [false, DIFFERENT]] as const) {
  for (const [a, b] of list) rows.push({ same, a, b, similarity: dot(await vector(a), await vector(b)), short: isShort(a, b), allowed: allowed(a, b), allowed_if_long: allowed(a + PADDING, b + PADDING) });
}
type Row = (typeof rows)[number];
for (const r of rows.toSorted((x, y) => y.similarity - x.similarity)) console.log(`  ${r.similarity.toFixed(3)}  ${r.same ? 'same     ' : 'different'}  ${r.allowed ? 'may match     ' : r.allowed_if_long ? 'too short     ' : 'kept apart    '}  ${r.a}  ~  ${r.b}`);

const table = (title: string, list: Row[], ok: (r: Row) => boolean): void => {
  console.log(`\n${title}\n  threshold   same, hit   different, hit (a wrong answer)`);
  for (const t of [0.8, 0.84, 0.86, 0.88, 0.9, 0.92, 0.95]) {
    const n = (same: boolean): string => `${list.filter((r) => r.same === same && r.similarity >= t && ok(r)).length} of ${list.filter((r) => r.same === same).length}`;
    console.log(`  ${t.toFixed(2)}        ${n(true).padEnd(9)}   ${n(false)}`);
  }
};
table('With the rules as they are', rows, (r) => r.allowed);
table('Only questions under 40 characters, if they were allowed', rows.filter((r) => r.short), (r) => r.allowed_if_long);
console.log(`\nThe default threshold is ${DEFAULT_CACHE.threshold}. ${tokens} tokens were used.`);
mkdirSync('reports', { recursive: true });
writeFileSync('reports/cache-pairs.json', JSON.stringify({ at: new Date().toISOString(), rows }, null, 2));
process.exit(0);
