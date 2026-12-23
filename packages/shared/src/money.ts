/**
 * Money units.
 *   1 credit       = Rs 0.001   (what people see)
 *   1 millicredit  = Rs 0.000001 (what is stored, always an integer)
 * A cheap 40-token request costs about 1.3 credits. Rounding that up to 2 whole credits would
 * overcharge by 54%, so every sum is kept in millicredits and only formatted as credits or rupees.
 */
export const CREDIT_INR_RATE = 0.001;
export const MC_PER_CREDIT = 1000;
export const MC_PER_INR = MC_PER_CREDIT / CREDIT_INR_RATE;

export const inrToMc = (inr: number): number => Math.round(inr * MC_PER_INR);
export const mcToInr = (mc: number): number => mc / MC_PER_INR;
export const mcToCredits = (mc: number): number => mc / MC_PER_CREDIT;

export function formatInr(mc: number): string {
  const inr = mcToInr(mc);
  const abs = Math.abs(inr);
  const digits = abs === 0 || abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
  return `₹${inr.toFixed(digits)}`;
}
