import type { Ask } from './brain-types.ts';
import { lastUserText } from './brain-types.ts';

/**
 * Sorts a support message when the system prompt asks for "category" and "urgency". A prompt that lists
 * the allowed values gets careful answers. Without the list the fake model only knows a few English
 * words and calls everything normal, as a first draft of a prompt often does. So evals can tell two
 * versions of a prompt apart.
 */
export const isTriage = (ask: Ask): boolean => ask.system.includes('"category"') && ask.system.includes('"urgency"');

const CAREFUL: [string, RegExp][] = [
  ['food_quality', /cold|spoil|stale|allerg|peanut|raw|undercooked|ठंडा|kharab|thanda/i],
  ['payment', /charged|payment|card|upi|पैसे कट|paise kat/i],
  ['refund', /refund|money back|पैसे वापस|paise wapas/i],
  ['account', /log ?in|account|password|profile/i],
  ['delivery', /late|parcel|rider|where is|deliver|nahi aaya|नहीं आया/i],
];
const NAIVE: [string, RegExp][] = [
  ['delivery', /parcel|deliver|late/i],
  ['payment', /charged|payment/i],
  ['food', /cold|pizza|curry|soup/i],
];

export function triage(ask: Ask): string {
  const message = lastUserText(ask);
  const listed = /category is one of:/i.test(ask.system);
  const category = (listed ? CAREFUL : NAIVE).find(([, words]) => words.test(message))?.[0] ?? (listed ? 'other' : 'general');
  if (!listed) return /answer only with the word (\w+)/i.exec(message)?.[1] ?? JSON.stringify({ category, urgency: 'normal' });
  const urgency = /swelling|allergic|hospital|poison/i.test(message) ? 'high' : category === 'other' ? 'low' : 'normal';
  return JSON.stringify({ category, urgency });
}
