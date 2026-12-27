export interface Weights {
  cost: number;
  speed: number;
  quality: number;
}

/**
 * Sets one weight and gives the rest to the other two, in the proportion they have in `base`, so that the sum
 * stays 100. `base` is how it was before the typing began: "100" is typed as 1, 10, 100, and each of them
 * would otherwise wear down the proportion.
 */
export function balance(base: Weights, key: keyof Weights, value: number): Weights {
  const own = Math.min(100, Math.max(0, Math.round(value) || 0));
  const [a, b] = (['cost', 'speed', 'quality'] as const).filter((k) => k !== key) as [keyof Weights, keyof Weights];
  const rest = 100 - own;
  const sum = base[a] + base[b];
  const first = Math.round(sum > 0 ? (rest * base[a]) / sum : rest / 2);
  return { ...base, [key]: own, [a]: first, [b]: rest - first };
}
