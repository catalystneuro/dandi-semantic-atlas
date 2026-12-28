import assert from "node:assert/strict";
import test from "node:test";
import { buildIndex, search } from "../app/search.ts";

const item = (id, fields) => ({ id, title: "", description: "", authors: [], keywords: [], species: [], approaches: [], techniques: [], ...fields });
const index = buildIndex([
  item("000001", { title: "Larval swimming", species: ["Danio rerio - Zebra fish"] }),
  item("000002", { title: "Zebrafish tectum", description: "Calcium signals from a mouse-free imaging setup" }),
  item("000003", { title: "Patch-clamp of CA1", authors: ["Buzsáki, György"], approaches: ["electrophysiological approach"] }),
  item("000004", { title: "Integrated circuits", techniques: ["two-photon microscopy"] }),
]);
const find = (query) => search(index, query);

test("spacing and hyphens do not matter", () => {
  assert.deepEqual(find("zebrafish"), ["000002", "000001"]);
  assert.deepEqual(find("zebra fish").sort(), ["000001", "000002"]);
  for (const q of ["patch clamp", "patch-clamp", "patchclamp"]) assert.deepEqual(find(q), ["000003"]);
});
test("words match in any order and any field, ignoring accents", () => {
  assert.deepEqual(find("mouse calcium imaging"), ["000002"]);
  for (const q of ["Buzsaki", "Buzsáki", "gyorgy ca1", "electrophysiological", "physiological"]) assert.deepEqual(find(q), ["000003"]);
  assert.deepEqual(find("two-photon"), ["000004"]);
});
test("short words match only the start of a word", () => assert.deepEqual(find("rat"), []));
test("identifiers can be searched", () => {
  assert.deepEqual(find("DANDI:000004"), ["000004"]);
  assert.deepEqual(find("000004"), ["000004"]);
});
test("an empty query is no filter; an unknown word finds nothing", () => {
  assert.equal(find("  "), null);
  assert.deepEqual(find("zzzz"), []);
});
