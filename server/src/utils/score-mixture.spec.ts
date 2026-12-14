import { describe, expect, it } from 'vitest';
import { backgroundOf } from 'src/utils/score-mixture.js';

/** `count` scores of a normal distribution (deviation 0.02), the same each time */
const normal = (count: number, mean: number, seed = 1) => {
  const deviation = 0.02;
  let state = seed;
  const uniform = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return (state + 1) / 2_147_483_649;
  };
  return Array.from(
    { length: count },
    () => mean + deviation * Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform()),
  );
};

describe(backgroundOf.name, () => {
  it('should tell the scores of the photos a query is not about when those it is about are half of them', () => {
    const scores = [...normal(1000, 0), ...normal(1000, 0.15, 2)];

    const { mean, deviation } = backgroundOf(scores);

    expect(mean).toBeCloseTo(0, 2);
    expect(deviation).toBeCloseTo(0.02, 2);
    // the photos it is about stand out of them, as they do not out of all
    const all = scores.reduce((sum, score) => sum + score, 0) / scores.length;
    expect(mean + 5 * deviation).toBeLessThan(0.15);
    expect(
      all + 3 * Math.sqrt(scores.reduce((sum, score) => sum + (score - all) ** 2, 0) / scores.length),
    ).toBeGreaterThan(0.15);
  });

  it('should be about all of them when the query is about a few', () => {
    const scores = [...normal(2000, 0), ...normal(20, 0.15, 2)];

    const { mean, deviation } = backgroundOf(scores);

    expect(mean).toBeCloseTo(0, 2);
    expect(deviation).toBeGreaterThan(0.015);
    expect(deviation).toBeLessThan(0.025);
  });

  it('should take all of them when they cannot be told apart', () => {
    expect(backgroundOf([0.5])).toEqual({ mean: 0.5, deviation: 0 });
    const { mean, deviation } = backgroundOf([0.2, 0.2, 0.2]);
    expect(mean).toBeCloseTo(0.2, 10);
    expect(deviation).toBeCloseTo(0, 10);
  });
});
