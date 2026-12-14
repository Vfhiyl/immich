/**
The mean and standard deviation of the scores of the photos a query is not about, from the scores of a sample of a
library (higher: more similar): the lower of two normal distributions fitted to them by expectation-maximization (a
score distribution model of information retrieval, Arampatzis et al., SIGIR 2009), the photos it is about making the
other. Unlike the mean and deviation of all of them, it holds when those are much of the library (half of it photos of
children, for "小朋友"). As misc/measure/search-tiers.py fits it: from the 25th and the 90th percentile, at most
`iterations` steps, no deviation under a twentieth of that of all
*/
export const backgroundOf = (scores: number[], iterations = 100): { mean: number; deviation: number } => {
  const count = scores.length;
  const overallMean = scores.reduce((sum, score) => sum + score, 0) / count;
  const overallDeviation = Math.sqrt(scores.reduce((sum, score) => sum + (score - overallMean) ** 2, 0) / count);
  const overall = { mean: overallMean, deviation: overallDeviation };
  if (count < 2 || overallDeviation < 1e-12) {
    return overall;
  }

  const sorted = scores.toSorted((a, b) => a - b);
  const percentile = (p: number) => {
    const at = (p / 100) * (count - 1);
    const below = Math.floor(at);
    const above = Math.min(below + 1, count - 1);
    return sorted[below] + (sorted[above] - sorted[below]) * (at - below);
  };
  const floor = overallDeviation * 0.05;
  const means = [percentile(25), percentile(90)];
  const deviations = [overallDeviation, overallDeviation];
  const weights = [0.5, 0.5];
  const responsibility = [new Float64Array(count), new Float64Array(count)];

  for (let step = 0; step < iterations; step++) {
    // expectation: how likely each score is of each distribution
    for (let index = 0; index < count; index++) {
      const densities = [0, 1].map(
        (k) => (weights[k] * Math.exp(-0.5 * ((scores[index] - means[k]) / deviations[k]) ** 2)) / deviations[k],
      );
      const total = Math.max(densities[0] + densities[1], Number.MIN_VALUE);
      responsibility[0][index] = densities[0] / total;
      responsibility[1][index] = densities[1] / total;
    }
    // maximization: each distribution from the scores by how likely they are of it
    for (const k of [0, 1]) {
      let total = 0;
      let sum = 0;
      for (let index = 0; index < count; index++) {
        total += responsibility[k][index];
        sum += responsibility[k][index] * scores[index];
      }
      if (total < 1e-9) {
        return overall;
      }
      const mean = sum / total;
      let squares = 0;
      for (let index = 0; index < count; index++) {
        squares += responsibility[k][index] * (scores[index] - mean) ** 2;
      }
      weights[k] = total / count;
      means[k] = mean;
      deviations[k] = Math.sqrt(Math.max(squares / total, floor ** 2));
    }
  }

  const low = means[0] <= means[1] ? 0 : 1;
  return { mean: means[low], deviation: deviations[low] };
};
