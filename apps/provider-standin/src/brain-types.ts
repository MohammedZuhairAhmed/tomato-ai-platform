import type { Json } from './json.ts';

/** Both wire formats are translated into this before the fake model looks at the conversation. */
export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
}

export interface ToolResult {
  id: string;
  text: string;
  isError: boolean;
}

export interface Turn {
  role: 'system' | 'user' | 'assistant';
  text: string;
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
}

export interface Tool {
  name: string;
  description: string;
  schema: Json;
}

export interface Ask {
  /** All system / developer text, joined. */
  system: string;
  turns: Turn[];
  tools: Tool[];
  toolChoice: 'auto' | 'none' | 'required' | { name: string };
  /** false = at most one tool call in this answer. */
  parallel: boolean;
  /** Set for JSON schema output. */
  schema?: Json;
  /** OpenAI's older JSON mode: any JSON object. */
  jsonObject?: boolean;
}

export interface Answer {
  text: string;
  toolCalls: { name: string; args: Json }[];
  /** The text was made to break the requested schema (test markers). */
  brokenJson?: boolean;
}

export const lastUserText = (ask: Ask): string => ask.turns.findLast((t) => t.role === 'user' && t.text.trim() !== '')?.text ?? '';
