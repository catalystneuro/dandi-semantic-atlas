/** Search by meaning: compares a query vector with the stored dataset vectors. Free of React and of the model, so it can be tested with node. */

export type SearchData = {
  model: string; revision: string; queryPrompt: string; maxTokens: number;
  datasets: { id: string; vector: string }[];
};
export type Vectors = { id: string; vector: Float32Array }[];

/** Queries that have nothing to do with neuroscience reach up to 0.30 on this archive with this model. */
export const MIN_SIMILARITY = 0.3;
/** How many datasets to add to those that contain the words. */
export const MAX_RELATED = 20;

const normalize = (vector: Float32Array) => {
  const length = Math.hypot(...vector) || 1;
  return vector.map((value) => value / length);
};

/** The vectors are stored as base64 with one signed byte per number. */
export const readVectors = (data: SearchData): Vectors => data.datasets.map(({ id, vector }) => ({
  id, vector: normalize(Float32Array.from(atob(vector), (char) => (char.charCodeAt(0) << 24) >> 24)),
}));

/** Ids of the datasets closest to the query, nearest first. Empty if nothing is close. */
export const nearest = (query: Float32Array, vectors: Vectors): string[] => {
  const unit = normalize(query);
  return vectors
    .map(({ id, vector }) => ({ id, score: vector.reduce((sum, value, i) => sum + value * unit[i], 0) }))
    .filter(({ score }) => score > MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score)
    .map(({ id }) => id);
};

/**
 * Add the most related datasets to the word matches. The order comes from the ranks in both
 * lists (reciprocal rank fusion), so a dataset that is high in both comes first.
 */
export const combine = (exact: string[], related: string[]): string[] => {
  const matched = new Set(exact);
  const added = new Set(related.filter((id) => !matched.has(id)).slice(0, MAX_RELATED));
  const scores = new Map<string, number>();
  for (const list of [exact, related]) list.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + rank)));
  return [...scores].filter(([id]) => matched.has(id) || added.has(id)).sort((a, b) => b[1] - a[1]).map(([id]) => id);
};
