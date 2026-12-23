import type { Answer } from './brain-types.ts';
import { chars, tokens } from './text.ts';

/** A tool call as it goes over the wire: `args` is JSON text, possibly cut off. */
export interface OutCall {
  name: string;
  args: string;
}

export interface Output {
  /** Hidden reasoning, counted as output tokens. */
  thinkingTokens: number;
  text: string;
  calls: OutCall[];
  outputTokens: number;
  /** The token limit ended the answer early. */
  cut: boolean;
}

/** Hidden reasoning per effort level, a fixed number so that costs can be predicted in tests. */
export const THINKING_TOKENS: Record<string, number> = { none: 0, low: 16, medium: 64, high: 256, xhigh: 512, max: 1024 };

/**
 * Applies the token limit. Reasoning is paid from the same limit first, as in the real APIs:
 * a small limit can therefore end with no visible text at all.
 */
export function fit(answer: Answer, thinking: number, limit: number): Output {
  const thinkingTokens = Math.min(thinking, limit);
  let left = (limit - thinkingTokens) * 4;
  let cut = thinking > limit;
  const take = (text: string): string => {
    const all = chars(text);
    const part = all.slice(0, left);
    if (part.length < all.length) cut = true;
    left -= part.length;
    return part.join('');
  };

  const text = take(answer.text);
  const calls: OutCall[] = [];
  for (const call of answer.toolCalls) {
    const name = call.name;
    if (left < chars(name).length) {
      cut = true;
      break;
    }
    left -= chars(name).length;
    calls.push({ name, args: take(JSON.stringify(call.args)) });
  }
  return { thinkingTokens, text, calls, outputTokens: thinkingTokens + tokens(text + calls.map((c) => c.name + c.args).join('')), cut };
}
