import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { combine, MAX_RELATED, nearest, readVectors } from "../app/meaning.ts";

const encode = (numbers) => Buffer.from(Int8Array.from(numbers)).toString("base64");
const vectors = readVectors({ datasets: [
  { id: "same", vector: encode([127, 0]) },
  { id: "close", vector: encode([100, -100]) },
  { id: "unrelated", vector: encode([0, 127]) },
  { id: "opposite", vector: encode([-127, 0]) },
] });

test("nearest lists close datasets only, best first, whatever the length of the query vector", () => {
  assert.deepEqual(nearest(Float32Array.of(5, 0), vectors), ["same", "close"]);
  assert.deepEqual(nearest(Float32Array.of(0, 0), vectors), []);
});
test("combine keeps every result once and puts those in both lists first", () => {
  assert.deepEqual(combine(["a", "b", "c"], ["c", "d"]), ["c", "a", "b", "d"]);
  assert.deepEqual(combine(["a", "b"], []), ["a", "b"]);
});
test("combine adds a limited number of datasets, not counting the word matches", () => {
  const related = Array.from({ length: 50 }, (_, i) => String(i));
  const result = combine(["0", "1", "word"], related);
  assert.equal(result.length, 3 + MAX_RELATED);
  assert.deepEqual(result.slice(0, 2), ["0", "1"]);
});
test("the published search file can be read", () => {
  const search = readVectors(JSON.parse(readFileSync(new URL("../public/data/search.json", import.meta.url), "utf8")));
  assert.ok(search.length > 500);
  assert.deepEqual([...new Set(search.map(({ vector }) => vector.length))], [768]);
});
