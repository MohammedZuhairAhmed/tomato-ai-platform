import { describe, expect, it } from 'vitest';
import { cosine, embed } from '../src/embeddings.ts';

const score = (a: string, b: string): number => cosine(embed(a), embed(b));

describe('embeddings', () => {
  it('are unit length, 1536 wide and repeatable', () => {
    const v = embed('What is the refund policy?');
    expect(v).toHaveLength(1536);
    expect(Math.hypot(...v)).toBeCloseTo(1, 6);
    expect(embed('What is the refund policy?')).toEqual(v);
    expect(Math.hypot(...embed('refund policy', 256))).toBeCloseTo(1, 6);
  });

  it.each([
    ['What is the refund policy?', 'Can you tell me the refund policy please'],
    ['How do I cancel an order?', 'please explain how to cancel my orders'],
    ['restaurants delivering pizza in Mumbai', 'Which restaurant delivers pizzas in mumbai?'],
    ['Track my delivery', 'tracking the delivery!'],
  ])('paraphrase: %s ~ %s', (a, b) => expect(score(a, b)).toBeGreaterThanOrEqual(0.95));

  it.each([
    ['What is the refund policy?', 'Best biryani restaurants near Indiranagar'],
    ['How do I cancel an order?', 'What is the capital of France?'],
  ])('unrelated: %s / %s', (a, b) => expect(score(a, b)).toBeLessThan(0.2));

  it('keeps different facts apart', () => {
    expect(score('What is the capital of France?', 'What is the capital of Germany?')).toBeLessThan(0.7);
    expect(score('refund within 7 days', 'refund within 10 days')).toBeLessThan(0.9);
    expect(score('is it eligible', 'is it not eligible')).toBeLessThan(0.9);
  });

  it('copes with filler-only, empty-looking and Hindi text', () => {
    for (const text of ['What is this?', '???', 'रिफंड कब मिलेगा']) expect(Math.hypot(...embed(text))).toBeCloseTo(1, 6);
    expect(score('रिफंड कब मिलेगा', 'रिफंड कब मिलेगा?')).toBeCloseTo(1, 6);
  });
});
