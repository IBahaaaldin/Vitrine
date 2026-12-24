import { describe, expect, it } from 'vitest';
import { differentialRound } from './support/differential.ts';

// A fixed sample, to keep the suite fast and repeatable. `npm run fuzz` explores further.
describe('agrees with SQLite', () => {
  it.each(Array.from({ length: 25 }, (_, i) => i + 1))('on random database %i', (seed) => {
    expect(differentialRound(seed, 30).queries).toBeGreaterThanOrEqual(30);
  });
});
