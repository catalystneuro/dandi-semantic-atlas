"""Tests for the incremental map update. Run: python -m unittest discover tests"""

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).parents[1] / "scripts"))
import build_dataset as atlas  # noqa: E402

VECTORS = {"a": [1, 0, 0], "b": [0, 1, 0], "c": [0, 0, 1]}


def fake_embed(documents):
    """The first letter of a title picks the direction; its length adds a small offset."""
    vectors = np.array([VECTORS[d[0]] for d in documents], dtype=np.float32)
    vectors[:, 0] += [0.001 * len(d) for d in documents]
    return vectors / np.linalg.norm(vectors, axis=1, keepdims=True)


def dataset(identifier, title):
    return {"id": identifier, "title": title, "files": 1, "document": title}


class UpdateTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.output = Path(folder.name) / "map.json"
        self.state = Path(folder.name) / "embeddings.jsonl"
        self.search = Path(folder.name) / "search.json"
        self.search_embedded = []
        self.catalog = {f"{i:06d}": dataset(f"{i:06d}", ("a" if i < 20 else "b") + "x" * (i % 5)) for i in range(40)}
        points = [{"id": k, "x": 0.1 if i < 20 else 0.9, "y": i / 40, "z": 0.5, "cluster": int(i >= 20)} for i, k in enumerate(self.catalog)]
        rows = [{"id": t, "label": f"T{t}", "count": 20, "color": "#000000", "terms": []} for t in (0, 1)]
        self.output.write_text(json.dumps({"generatedAt": "2026-01-01", "clusters": rows, "dandisets": points}))
        self.failing = set()
        config = Path(folder.name) / "config"
        config.mkdir()
        (config / "hidden_datasets.txt").write_text("# comment\n999999  # not in the catalog\n")
        (config / "topic_names.json").write_text(json.dumps({"fittedAt": "2026-01-01", "names": {"0": "Named"}}))
        patch = mock.patch.object(atlas, "CONFIG", config)
        patch.start()
        self.addCleanup(patch.stop)

    def run_update(self, *flags):
        embedded = []

        def embed(documents, model=atlas.EMBED_MODEL, *_):
            (embedded if model == atlas.EMBED_MODEL else self.search_embedded).extend(documents)
            return fake_embed(documents)

        def fetch(record):
            identifier = record["identifier"]
            return None if identifier in self.failing else copy.deepcopy(self.catalog[identifier])

        argv = ["build_dataset.py", "--output", str(self.output), "--embeddings", str(self.state), "--search", str(self.search), *flags]
        with mock.patch.object(atlas, "get_catalog", lambda limit: [{"identifier": k} for k in self.catalog]), \
                mock.patch.object(atlas, "fetch_metadata", fetch), mock.patch.object(atlas, "embed", embed), \
                mock.patch.object(sys, "argv", argv), mock.patch("builtins.print"):
            atlas.main()
        payload = json.loads(self.output.read_text())
        return payload, {d["id"]: (d["x"], d["y"], d["z"], d["cluster"]) for d in payload["dandisets"]}, embedded

    def test_unchanged_text_changes_nothing_and_embeds_nothing(self):
        before = {d["id"]: (d["x"], d["y"], d["z"], d["cluster"]) for d in json.loads(self.output.read_text())["dandisets"]}
        _, first, embedded = self.run_update()
        self.assertEqual(first, before)
        self.assertEqual(len(embedded), 40)
        _, second, embedded = self.run_update()
        self.assertEqual(second, before)
        self.assertEqual(embedded, [])

    def test_new_dataset_joins_its_neighbors_and_nothing_else_moves(self):
        _, before, _ = self.run_update()
        self.catalog["000040"] = dataset("000040", "bnew")
        payload, after, embedded = self.run_update()
        self.assertEqual(embedded, ["bnew"])
        x, _, _, cluster = after.pop("000040")
        self.assertEqual((x, cluster), (0.9, 1))
        self.assertEqual(after, before)
        self.assertEqual([row["count"] for row in payload["clusters"]], [20, 21])

    def test_small_edit_stays_but_rewrite_moves(self):
        _, before, _ = self.run_update()
        self.catalog["000001"] = dataset("000001", "a typo fixed")
        self.catalog["000002"] = dataset("000002", "b now about something else")
        _, after, embedded = self.run_update()
        self.assertEqual(len(embedded), 2)
        self.assertEqual(after["000001"], before["000001"])
        self.assertEqual(after["000002"][3], 1)

    def test_topic_names_apply_only_to_the_map_they_were_written_for(self):
        payload, _, _ = self.run_update()
        self.assertEqual([row["label"] for row in payload["clusters"]], ["Named", "T1"])
        with mock.patch("builtins.print"):
            self.assertEqual(atlas.name_topics([{"id": 0, "label": "auto"}], "another date")[0]["label"], "auto")

    def test_hidden_datasets_are_left_out(self):
        (atlas.CONFIG / "hidden_datasets.txt").write_text("000004  # Test upload\n")
        payload, positions, _ = self.run_update()
        self.assertNotIn("000004", positions)
        self.assertEqual(payload["total"], 39)

    def test_species_spellings_are_merged(self):
        raw = ["House mouse", "Mus musculus - House mouse", "Unidentified", "Apis mellifera - Honey bee"]
        self.assertEqual(atlas.species_names(raw), ["Mus musculus - House mouse", "Apis mellifera - Honey bee"])

    def test_similar_lists_the_nearest_and_one_per_series(self):
        records = [{"id": name} for name in ("query", "near", "series1", "series2", "far")]
        angles = np.radians([0, 30, -40, -42, 80])
        vectors = np.stack([np.cos(angles), np.sin(angles)], axis=1)
        with mock.patch.object(atlas, "SIMILAR_COUNT", 3), mock.patch.object(atlas, "centered", lambda v: v):
            atlas.add_similar(records, vectors, {item["id"]: v for item, v in zip(records, vectors)})
        self.assertEqual(records[0]["similar"], ["near", "series1", "far"])

    def test_similar_uses_both_models_and_copes_with_a_missing_search_vector(self):
        records = [{"id": name} for name in "abcd"]
        vectors = np.eye(4)[[0, 1, 2, 3]] + 0.1
        search = {"a": np.array([1.0, 0, 0]), "b": np.array([0, 1.0, 0]), "c": np.array([0.9, 0.1, 0])}
        with mock.patch.object(atlas, "SIMILAR_COUNT", 3):
            atlas.add_similar(records, vectors / np.linalg.norm(vectors, axis=1, keepdims=True), search)
        self.assertEqual(records[0]["similar"][0], "c")
        self.assertEqual(sorted(records[3]["similar"]), ["a", "b", "c"])

    def test_similar_only_names_datasets_on_the_map(self):
        with mock.patch.object(atlas, "SAME_SERIES_SIMILARITY", 1.1):
            self.run_update()
            del self.catalog["000001"]
            payload, _, _ = self.run_update()
        ids = {d["id"] for d in payload["dandisets"]}
        for item in payload["dandisets"]:
            self.assertEqual(len(item["similar"]), 6)
            self.assertLessEqual(set(item["similar"]), ids - {item["id"]})

    def test_failed_fetch_keeps_the_previous_entry(self):
        _, before, _ = self.run_update()
        with mock.patch.object(atlas, "MAX_FAILED_FRACTION", 0.05):
            self.failing = {"000003"}
            _, after, _ = self.run_update()
        self.assertEqual(after, before)

    def test_search_vectors_follow_the_map(self):
        self.run_update()
        first = json.loads(self.search.read_text())
        self.assertEqual([row["id"] for row in first["datasets"]], sorted(self.catalog))
        self.search_embedded.clear()
        del self.catalog["000005"]
        self.catalog["000001"] = dataset("000001", "a typo fixed")
        self.failing = {"000002"}
        with mock.patch.object(atlas, "MAX_FAILED_FRACTION", 0.05):
            self.run_update()
        self.assertEqual(self.search_embedded, ["a typo fixed"])
        second = json.loads(self.search.read_text())
        self.assertEqual([row["id"] for row in second["datasets"]], sorted(self.catalog))
        changed = [new["id"] for new in second["datasets"] if new not in first["datasets"]]
        self.assertEqual(changed, ["000001"])
        with mock.patch.dict(atlas.SEARCH_MODEL, revision="another"):
            self.search_embedded.clear()
            self.failing = set()
            self.run_update()
        self.assertEqual(len(self.search_embedded), 39)

    def test_outage_or_large_drop_leaves_the_map_untouched(self):
        self.run_update()
        published = self.output.read_text()
        self.failing = {"000001", "000002", "000003"}
        with self.assertRaises(SystemExit):
            self.run_update()
        self.failing = set()
        for identifier in list(self.catalog)[:5]:
            del self.catalog[identifier]
        with self.assertRaises(SystemExit):
            self.run_update()
        self.assertEqual(self.output.read_text(), published)
        self.assertEqual(len(self.run_update("--allow-shrink")[1]), 35)


if __name__ == "__main__":
    unittest.main()
