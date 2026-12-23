import { ApiError } from './errors.ts';

const VAR = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export const extractVariables = (template: string): string[] => [
  ...new Set([...template.matchAll(VAR)].map((m) => m[1] as string)),
];

/** Strict `{{name}}` substitution: no logic, and both missing and unknown variables are errors. */
export function renderTemplate(
  template: string,
  variables: Record<string, string | number | boolean>,
): string {
  const wanted = extractVariables(template);
  const missing = wanted.filter((v) => !Object.hasOwn(variables, v));
  const unknown = Object.keys(variables).filter((v) => !wanted.includes(v));
  if (missing.length || unknown.length) {
    const parts = [
      missing.length ? `missing: ${missing.join(', ')}` : '',
      unknown.length ? `unknown: ${unknown.join(', ')}` : '',
    ].filter(Boolean);
    throw new ApiError('missing_prompt_variables', `Prompt variables do not match the template (${parts.join('; ')})`, {
      param: 'variables',
      extra: { missing, unknown },
    });
  }
  return template.replace(VAR, (_, name: string) => String(variables[name]));
}

/** `refund-resolution@3` -> name and pinned version; `refund-resolution` -> live version. */
export function parsePromptRef(ref: string): { name: string; version: number | null } {
  const m = /^(.+?)@(\d{1,9})$/.exec(ref);
  return m?.[1] ? { name: m[1], version: Number(m[2]) } : { name: ref, version: null };
}
