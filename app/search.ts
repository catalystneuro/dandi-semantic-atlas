/** Text search over the Dandiset metadata. Kept free of React so it can be tested with node. */

export type Searchable = {
  id: string; title: string; description: string; authors: string[]; keywords: string[];
  species: string[]; approaches: string[]; techniques: string[];
};
export type SearchIndex = Map<string, { title: string; text: string }>;

/** Lowercase, strip accents, and split on anything that is not a letter or digit. */
const tokenize = (value: string) =>
  value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Tokens of each field, followed by every adjacent pair joined together. The pairs let
 * "zebrafish" find "zebra fish" and "patchclamp" find "patch-clamp".
 */
const searchText = (fields: string[]) => {
  const words: string[] = []; const pairs: string[] = [];
  for (const field of fields) {
    const tokens = tokenize(field);
    words.push(...tokens);
    for (let i = 1; i < tokens.length; i++) pairs.push(tokens[i - 1] + tokens[i]);
  }
  return ` ${words.join(" ")} | ${pairs.join(" ")} `;
};

export const buildIndex = (items: Searchable[]): SearchIndex => new Map(items.map((d) => [d.id, {
  title: searchText([d.title]),
  text: searchText([`DANDI:${d.id}`, d.title, d.description, ...d.authors, ...d.keywords, ...d.species, ...d.approaches, ...d.techniques]),
}]));

/** Short words match the start of a word only, so "rat" does not find "integrated". */
const hasWord = (text: string, word: string) => text.includes(word.length < 5 ? ` ${word}` : word);

/** Every query word must appear; two neighboring words may also appear as one ("zebra fish"). */
const matches = (text: string, words: string[], from = 0): boolean => {
  if (from >= words.length) return true;
  if (hasWord(text, words[from]) && matches(text, words, from + 1)) return true;
  return from + 1 < words.length && text.includes(` ${words[from]}${words[from + 1]}`) && matches(text, words, from + 2);
};

/** Matching ids with the best title matches first, or null when the query is empty. */
export const search = (index: SearchIndex, query: string): string[] | null => {
  const words = tokenize(query);
  if (!words.length) return null;
  const hits: { id: string; score: number }[] = [];
  for (const [id, { title, text }] of index) {
    if (matches(text, words)) hits.push({ id, score: matches(title, words) ? words.length + 1 : words.filter((w) => hasWord(title, w)).length });
  }
  return hits.sort((a, b) => b.score - a.score).map((hit) => hit.id);
};
