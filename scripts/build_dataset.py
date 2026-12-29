#!/usr/bin/env python3
"""Fetch DANDI metadata, embed it, and write the web artifact.

By default this is an *incremental update*. Datasets that are already on the map keep
their position and topic; only new or substantially rewritten ones are embedded and
placed next to their nearest neighbors. UMAP and HDBSCAN amplify tiny numerical
differences between CPUs into a completely different map, so refitting every night
would reshuffle the atlas even when no metadata changed.

Pass --refit to redraw the whole map on purpose (BERTopic-style):
    sentence embeddings -> UMAP (3D) -> HDBSCAN -> c-TF-IDF labels

Clustering and the map layout are derived from the *same* 3D UMAP embedding, so
a dataset's color always matches its position on the map.
"""

from __future__ import annotations

import argparse
import base64
import colorsys
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

API = "https://api.dandiarchive.org/api"
EMBED_MODEL = "Qwen/Qwen3-Embedding-0.6B"
# Documents are title + abstract + metadata, almost always well under this; the cap
# just bounds encode cost on the few very long descriptions.
EMBED_MAX_TOKENS = 2048
# Search by meaning runs in the visitor's browser, so it needs a much smaller model than the
# map. The page reads the model, revision and prompt from the search file, which keeps the
# queries comparable with the vectors stored there.
SEARCH_MODEL = {
    "model": "MongoDB/mdbr-leaf-ir",
    "revision": "4262131b32c3182bd06e67e92ae69d7bd66e0c5c",
    "queryPrompt": "Represent this sentence for searching relevant passages: ",
    "maxTokens": 512,
}
METHOD = "Qwen3 embeddings · UMAP (3D) · HDBSCAN · c-TF-IDF"
# How many embedding-space neighbors vote on the topic of a newly placed dataset.
PLACE_NEIGHBORS = 10
# An edited dataset keeps its place unless its embedding moved further than this
# (cosine similarity), so fixing a typo does not make a point jump across the map.
MOVE_SIMILARITY = 0.9
# How many similar datasets to list for each one. A candidate this close to one already
# listed is skipped, so that a series ("behavior 16C", "18C", ...) takes a single place.
SIMILAR_COUNT = 6
SAME_SERIES_SIMILARITY = 0.9
# Abort, leaving the published map untouched, when DANDI looks unhealthy.
MAX_FAILED_FRACTION = 0.02
MAX_SHRINK_FRACTION = 0.05
CONFIG = Path(__file__).resolve().parents[1] / "config"
# DANDI holds several spellings for some species. Each one listed here is shown as the name
# on the right, or left out if that is None.
SPECIES_NAMES = {
    "House mouse": "Mus musculus - House mouse",
    "Human": "Homo sapiens - Human",
    "Brown rat": "Rattus norvegicus - Norway rat",
    "Rat; norway rat; rats; brown rat": "Rattus norvegicus - Norway rat",
    "Rhesus monkey": "Macaca mulatta - Rhesus monkey",
    "Macaca nemestrina": "Macaca nemestrina - Pig-tailed macaque",
    "Macaca nemestrina - Pigtail macaque": "Macaca nemestrina - Pig-tailed macaque",
    "Macaca fascicularis - Cynomolgus monkeys": "Macaca fascicularis - Cynomolgus monkey",
    "Caenorhabditis elegans": "Caenorhabditis elegans - Roundworm",
    "Danio rerio - Zebra fish": "Danio rerio - Zebrafish",
    "Cricetulus griseus - Cricetulus aureus": "Cricetulus griseus - Chinese hamster",
    "Oryctolagus cuniculus - Rabbits": "Oryctolagus cuniculus - Rabbit",
    "Microtus ochrogaster - Prairie voles": "Microtus ochrogaster - Prairie vole",
    "Unidentified": None,
}
# Curated, colorblind-friendlier base palette; extended procedurally if more topics appear.
BASE_COLORS = ["#2c7a66", "#e07a4e", "#6b66a9", "#d6a73c", "#4386a6", "#a75873", "#76a657", "#8b6b4e", "#41a0a0", "#bc5960", "#8c65a4", "#c07a2c"]
OUTLIER_COLOR = "#9aa4ae"
STOP = {"data", "dataset", "dandiset", "using", "based", "recording", "recordings", "study", "approach", "technique", "series", "neural", "brain", "mouse", "mice"}


SESSION = requests.Session()
SESSION.headers["User-Agent"] = "dandi-atlas/1.0"
SESSION.mount("https://", HTTPAdapter(pool_maxsize=12, max_retries=Retry(total=4, backoff_factor=1, status_forcelist=(429, 500, 502, 503, 504))))


def get_json(url: str) -> dict:
    response = SESSION.get(url, timeout=45)
    response.raise_for_status()
    return response.json()


def get_catalog(limit: int | None) -> list[dict]:
    records, url = [], f"{API}/dandisets/?page_size=100&ordering=identifier"
    while url and (limit is None or len(records) < limit):
        page = get_json(url)
        records.extend(page["results"])
        url = page.get("next")
    return records[:limit] if limit else records


def names(items: list | None) -> list[str]:
    return [str(item.get("name", "")).strip() for item in (items or []) if isinstance(item, dict) and item.get("name")]


def species_names(raw: list[str]) -> list[str]:
    """One spelling per species, without repeats."""
    return list(dict.fromkeys(name for name in (SPECIES_NAMES.get(value, value) for value in raw) if name))


def hidden_datasets() -> set[str]:
    lines = (CONFIG / "hidden_datasets.txt").read_text().splitlines()
    return {line.split("#")[0].strip() for line in lines} - {""}


def name_topics(rows: list[dict], fitted_at: str) -> list[dict]:
    """Use the hand-written topic names, which belong to one particular fit of the map."""
    config = json.loads((CONFIG / "topic_names.json").read_text())
    if config["fittedAt"] != fitted_at:
        print("config/topic_names.json was written for another map; using automatic topic names")
        return rows
    return [{**row, "label": config["names"].get(str(row["id"]), row["label"])} for row in rows]


def fetch_metadata(record: dict) -> dict | None:
    """Return the map record for one Dandiset, or None if DANDI could not serve it."""
    identifier = record["identifier"]
    version = "draft" if record.get("draft_version") else (record.get("most_recent_published_version") or {}).get("version", "draft")
    published = (record.get("most_recent_published_version") or {}).get("version")
    try:
        meta = get_json(f"{API}/dandisets/{identifier}/versions/{version}/")
    except Exception as exc:
        print(f"warning: DANDI:{identifier}: {exc}")
        return None
    summary = meta.get("assetsSummary") or {}
    contributors = [c for c in (meta.get("contributor") or []) if isinstance(c, dict) and str(c.get("name", "")).strip()]
    authors = [str(c["name"]).strip() for c in contributors if "dcite:Author" in (c.get("roleName") or [])]
    if not authors:
        # Many Dandisets never tag an explicit Author; fall back to the named people.
        authors = [str(c["name"]).strip() for c in contributors if c.get("schemaKey") != "Organization"]
    keywords = [str(x).strip() for x in (meta.get("keywords") or []) if x]
    about = names(meta.get("about"))
    species = names(summary.get("species"))
    approaches = names(summary.get("approach"))
    techniques = names(summary.get("measurementTechnique"))
    variables = [str(x) for x in (summary.get("variableMeasured") or [])]
    title = meta.get("name") or (record.get("draft_version") or {}).get("name") or f"Dandiset {identifier}"
    description = meta.get("description") or ""
    # Natural-language document: title + abstract carry the embedding signal;
    # trailing metadata sharpens the c-TF-IDF topic labels.
    parts = [title.strip(), description.strip()]
    for prefix, values in (("Anatomy", about), ("Species", species), ("Approaches", approaches), ("Techniques", techniques), ("Keywords", keywords), ("Variables", variables)):
        if values:
            parts.append(f"{prefix}: {', '.join(dict.fromkeys(v for v in values if v))}.")
    document = "\n".join(part for part in parts if part)
    return {
        "id": identifier, "title": title, "description": description, "document": document,
        "authors": authors, "keywords": keywords, "species": species_names(species), "approaches": approaches, "techniques": techniques,
        "bytes": summary.get("numberOfBytes") or 0,
        "files": summary.get("numberOfFiles") or (record.get("draft_version") or record.get("most_recent_published_version") or {}).get("asset_count") or 0,
        "subjects": summary.get("numberOfSubjects") or 0, "modified": record.get("modified", ""),
        # The map describes the draft, but people should land on the citable version if there is one.
        "url": f"https://dandiarchive.org/dandiset/{identifier}/{published or version}",
    }


def scale(values):
    """Normalize an (n, 2) array into the unit square for the web layout."""
    low, high = values.min(axis=0), values.max(axis=0)
    span = high - low
    span[span == 0] = 1
    return (values - low) / span


def palette(count: int) -> list[str]:
    """Return `count` distinct hex colors, extending the curated base procedurally."""
    colors = list(BASE_COLORS[:count])
    while len(colors) < count:
        hue = (len(colors) * 0.61803398875) % 1.0
        r, g, b = colorsys.hsv_to_rgb(hue, 0.52, 0.72)
        colors.append(f"#{int(r * 255):02x}{int(g * 255):02x}{int(b * 255):02x}")
    return colors


def clean_terms(raw_terms: list[str], limit: int = 5) -> list[str]:
    """Drop stopwords and near-duplicate stems from a cluster's c-TF-IDF terms."""
    terms: list[str] = []
    for term in raw_terms:
        term = term.strip().lower()
        if not term or term in STOP or any(word in STOP for word in term.split()):
            continue
        stem = term[:5]
        if any(stem == picked[:5] or term in picked or picked in term for picked in terms):
            continue
        terms.append(term)
        if len(terms) == limit:
            break
    return terms


def document_hash(document: str) -> str:
    return hashlib.sha256(document.encode()).hexdigest()[:16]


def load_embeddings(path: Path) -> dict[str, tuple[str, np.ndarray]]:
    """Read {id: (document hash, unit vector)}; empty if absent or made by another model."""
    if not path.exists():
        return {}
    header, *lines = path.read_text().splitlines()
    if json.loads(header) != {"model": EMBED_MODEL, "maxTokens": EMBED_MAX_TOKENS}:
        print("stored embeddings were made with different settings; ignoring them")
        return {}
    stored = {}
    for line in lines:
        row = json.loads(line)
        vector = np.frombuffer(base64.b64decode(row["vector"]), dtype="<f2").astype(np.float32)
        stored[row["id"]] = (row["hash"], vector / np.linalg.norm(vector))
    return stored


def save_embeddings(path: Path, stored: dict[str, tuple[str, np.ndarray]]) -> None:
    """Write one line per dataset, so git only has to store the lines that changed."""
    lines = [json.dumps({"model": EMBED_MODEL, "maxTokens": EMBED_MAX_TOKENS})]
    for identifier, (digest, vector) in sorted(stored.items()):
        encoded = base64.b64encode(vector.astype("<f2").tobytes()).decode()
        lines.append(json.dumps({"id": identifier, "hash": digest, "vector": encoded}))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines) + "\n")


def embed(documents: list[str], model: str = EMBED_MODEL, max_tokens: int = EMBED_MAX_TOKENS, revision: str | None = None) -> np.ndarray:
    import torch
    from sentence_transformers import SentenceTransformer

    print(f"embedding {len(documents)} documents with {model}…")
    # The checkpoint is stored as bfloat16, which is emulated (and many times slower) on
    # CPUs without native support, including some GitHub runners. float32 is fast everywhere.
    encoder = SentenceTransformer(model, revision=revision, model_kwargs={"dtype": torch.float32})
    encoder.max_seq_length = max_tokens
    return encoder.encode(documents, normalize_embeddings=True, show_progress_bar=True)


def update_search(path: Path, documents: dict[str, str], hashes: dict[str, str], save: bool = True) -> dict[str, np.ndarray]:
    """Write and return the vectors for search by meaning, embedding only new or changed text.

    `hashes` names every dataset on the map. One that DANDI could not serve today has no
    document, so it keeps the vector it had.
    """
    previous = json.loads(path.read_text()) if path.exists() else {}
    same_model = {key: previous.get(key) for key in SEARCH_MODEL} == SEARCH_MODEL
    rows = {row["id"]: row for row in previous["datasets"]} if same_model else {}
    stale = [identifier for identifier, digest in hashes.items() if identifier in documents and rows.get(identifier, {}).get("hash") != digest]
    if stale:
        vectors = embed([documents[i] for i in stale], SEARCH_MODEL["model"], SEARCH_MODEL["maxTokens"], SEARCH_MODEL["revision"])
        for identifier, vector in zip(stale, vectors):
            # One byte per number is precise enough here. Only the direction of a vector matters.
            small = np.round(vector / np.abs(vector).max() * 127).astype(np.int8)
            rows[identifier] = {"id": identifier, "hash": hashes[identifier], "vector": base64.b64encode(small.tobytes()).decode()}
    rows = {identifier: rows[identifier] for identifier in sorted(hashes) if identifier in rows}
    vectors = {identifier: np.frombuffer(base64.b64decode(row["vector"]), dtype=np.int8).astype(np.float32) for identifier, row in rows.items()}
    if not save:
        return vectors
    # One line per dataset, so git only has to store the lines that changed.
    lines = ",\n".join(json.dumps(row) for row in rows.values())
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f'{json.dumps(SEARCH_MODEL)[:-1]}, "datasets": [\n{lines}\n]}}\n')
    return vectors


def centered(vectors: np.ndarray) -> np.ndarray:
    """Unit vectors without the part that all datasets share, which says nothing about how they differ."""
    vectors = vectors - vectors.mean(axis=0)
    return vectors / np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-9)


def place(vector: np.ndarray, anchor_vectors: np.ndarray, anchor_points: np.ndarray, anchor_labels: np.ndarray) -> tuple[np.ndarray, int]:
    """Position one dataset on the existing map from its nearest neighbors.

    The neighbors vote on a topic, weighted by similarity. The position then averages only
    the closest neighbors *within that topic*, so a point never lands in the empty space
    between two regions. Unclustered datasets are scattered, so those sit by the closest one.
    """
    similarity = anchor_vectors @ vector
    nearest = np.argsort(-similarity, kind="stable")[:PLACE_NEIGHBORS]
    votes: dict[int, float] = {}
    for index in nearest:
        label = int(anchor_labels[index])
        votes[label] = votes.get(label, 0.0) + float(similarity[index])
    winner = max(votes, key=lambda label: votes[label])
    members = [index for index in nearest if anchor_labels[index] == winner][: 1 if winner == -1 else 3]
    weights = np.clip(similarity[members], 1e-6, None)
    return np.average(anchor_points[members], axis=0, weights=weights), winner


def add_similar(records: list[dict], embeddings: np.ndarray, search_vectors: dict[str, np.ndarray]) -> None:
    """List each dataset's nearest neighbors, using the full embeddings instead of the 3D map.

    The map and search models make different mistakes, so the average of both similarities ranks
    better than either one. The map model alone decides what counts as the same series.
    """
    similarity = embeddings @ embeddings.T
    known = [i for i, item in enumerate(records) if item["id"] in search_vectors]
    ranking = centered(embeddings)
    ranking = ranking @ ranking.T
    # A dataset without a search vector keeps the similarity of the map model.
    search = centered(np.stack([search_vectors[records[i]["id"]] for i in known]))
    ranking[np.ix_(known, known)] = (ranking[np.ix_(known, known)] + search @ search.T) / 2
    for i, item in enumerate(records):
        picked: list[int] = []
        for j in np.argsort(-ranking[i], kind="stable"):
            if j != i and all(similarity[j, k] < SAME_SERIES_SIMILARITY for k in picked):
                picked.append(int(j))
                if len(picked) == SIMILAR_COUNT:
                    break
        item["similar"] = [records[j]["id"] for j in picked]


def update_map(records: list[dict], embeddings: np.ndarray, previous: dict, moved: set[str]) -> list[dict]:
    """Keep every known dataset where it is, place the rest, and return the topic rows."""
    old = {item["id"]: item for item in previous["dandisets"]}
    anchors = [i for i, item in enumerate(records) if item["id"] in old and item["id"] not in moved]
    if not anchors:
        raise SystemExit("error: no dataset is on the existing map; run with --refit")
    anchor_set = set(anchors)
    for i in anchors:
        records[i].update({key: old[records[i]["id"]][key] for key in ("x", "y", "z", "cluster")})
    points = np.array([[records[i][axis] for axis in "xyz"] for i in anchors])
    labels = np.array([records[i]["cluster"] for i in anchors])
    for i, item in enumerate(records):
        if i in anchor_set:
            continue
        point, label = place(embeddings[i], embeddings[anchors], points, labels)
        item.update({axis: round(float(value), 5) for axis, value in zip("xyz", point)})
        item["cluster"] = label
        print(f"placed DANDI:{item['id']} in topic {label}: {item['title'][:80]}")
    counts = {row["id"]: 0 for row in previous["clusters"]}
    for item in records:
        counts[item["cluster"]] += 1
    # Labels, colors and order stay as fitted, so the legend is stable too.
    return [{**row, "count": counts[row["id"]]} for row in previous["clusters"] if counts[row["id"]]]


def fit_map(records: list[dict], documents: list[str], embeddings: np.ndarray) -> list[dict]:
    """Lay out and cluster every dataset from scratch, and return the topic rows."""
    # Heavy ML imports are local so an ordinary update never loads them.
    from bertopic import BERTopic
    from bertopic.backend import BaseEmbedder
    from bertopic.vectorizers import ClassTfidfTransformer
    from hdbscan import HDBSCAN
    from sklearn.feature_extraction.text import CountVectorizer
    from sklearn.feature_extraction.text import ENGLISH_STOP_WORDS
    from umap import UMAP

    # A single 3D UMAP drives BOTH the map layout and the clustering, so colors and
    # positions can never disagree. HDBSCAN then finds natural, uneven topic regions
    # and flags genuine outliers (label -1) instead of forcing a mega-cluster.
    n = len(records)
    umap_model = UMAP(n_components=3, n_neighbors=min(15, max(2, n - 1)), min_dist=0.0, metric="cosine", random_state=42)
    # Keep this small so tight, genuinely distinct groups (e.g. C. elegans) survive as their
    # own topics instead of being swept into the outlier pile. EOM selection then keeps the
    # regions stable without fragmenting into dozens of near-duplicate specks.
    min_cluster_size = max(6, n // 85)
    hdbscan_model = HDBSCAN(min_cluster_size=min_cluster_size, min_samples=1, metric="euclidean", cluster_selection_method="eom", prediction_data=True)
    vectorizer_model = CountVectorizer(stop_words=list(ENGLISH_STOP_WORDS | STOP), ngram_range=(1, 2), min_df=2 if n > 50 else 1)
    topic_model = BERTopic(
        embedding_model=BaseEmbedder(),
        umap_model=umap_model,
        hdbscan_model=hdbscan_model,
        vectorizer_model=vectorizer_model,
        ctfidf_model=ClassTfidfTransformer(reduce_frequent_words=True),
        top_n_words=10,
        calculate_probabilities=False,
        verbose=True,
    )
    labels, _ = topic_model.fit_transform(documents, embeddings)
    labels = np.asarray(labels)

    points = scale(np.asarray(umap_model.embedding_, dtype=float))

    topic_ids = sorted(tid for tid in set(labels.tolist()) if tid != -1)
    colors = palette(len(topic_ids))
    color_of = {tid: colors[i] for i, tid in enumerate(topic_ids)}
    color_of[-1] = OUTLIER_COLOR

    cluster_rows = []
    for tid in topic_ids:
        raw = [term for term, _ in (topic_model.get_topic(tid) or [])]
        terms = clean_terms(raw)
        label = " · ".join(word.title() for word in terms[:2]) or f"Topic {tid + 1}"
        cluster_rows.append({"id": int(tid), "label": label, "count": int((labels == tid).sum()), "color": color_of[tid], "terms": terms})
    cluster_rows.sort(key=lambda row: row["count"], reverse=True)
    outliers = int((labels == -1).sum())
    if outliers:
        cluster_rows.append({"id": -1, "label": "Unclustered", "count": outliers, "color": OUTLIER_COLOR, "terms": []})

    for item, point, tid in zip(records, points, labels):
        item.update({"x": round(float(point[0]), 5), "y": round(float(point[1]), 5), "z": round(float(point[2]), 5), "cluster": int(tid)})
    return cluster_rows


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--limit", type=int, help="Fetch only this many records (useful for previews)")
    parser.add_argument("--output", default="public/data/dandisets.json")
    parser.add_argument("--embeddings", default="state/embeddings.jsonl", help="Stored embeddings, reused for unchanged text")
    parser.add_argument("--search", default="public/data/search.json", help="Vectors for search by meaning, reused for unchanged text")
    parser.add_argument("--refit", action="store_true", help="Redraw the whole map: every position, topic and color may change")
    parser.add_argument("--allow-shrink", action="store_true", help="Accept a large drop in the number of datasets")
    args = parser.parse_args()

    output, embeddings_path = Path(args.output), Path(args.embeddings)
    previous = json.loads(output.read_text()) if output.exists() else None
    old = {item["id"]: item for item in previous["dandisets"]} if previous else {}
    refit = args.refit or previous is None

    hidden = hidden_datasets()
    catalog = [record for record in get_catalog(args.limit) if record["identifier"] not in hidden]
    with ThreadPoolExecutor(max_workers=12) as pool:
        fetched = list(pool.map(fetch_metadata, catalog))
    failed = [record["identifier"] for record, result in zip(catalog, fetched) if result is None]
    if len(failed) > MAX_FAILED_FRACTION * len(catalog):
        raise SystemExit(f"error: metadata failed for {len(failed)} of {len(catalog)} Dandisets; keeping the published map")
    records = [record for record in fetched if record and record["files"] > 0]

    stored = load_embeddings(embeddings_path)
    documents = {item["id"]: item.pop("document") for item in records}
    hashes = {identifier: document_hash(document) for identifier, document in documents.items()}
    # A dataset DANDI could not serve today keeps yesterday's entry (or waits, if it is new).
    # A refit needs its text, so there it is left out until the next update.
    if not refit:
        for identifier in failed:
            if identifier in old and identifier in stored:
                records.append(dict(old[identifier]))
                hashes[identifier] = stored[identifier][0]
    records.sort(key=lambda item: item["id"])

    if previous and not args.limit and not args.allow_shrink and len(records) < (1 - MAX_SHRINK_FRACTION) * len(old):
        raise SystemExit(f"error: only {len(records)} datasets, down from {len(old)}; pass --allow-shrink if this is expected")

    stale = [item["id"] for item in records if item["id"] not in stored or stored[item["id"]][0] != hashes[item["id"]]]
    moved = set()
    if stale:
        for identifier, vector in zip(stale, embed([documents[identifier] for identifier in stale])):
            if identifier in stored and float(stored[identifier][1] @ vector) < MOVE_SIMILARITY:
                moved.add(identifier)
            stored[identifier] = (hashes[identifier], vector)
    embeddings = np.stack([stored[item["id"]][1] for item in records])

    now = datetime.now(timezone.utc).isoformat()
    if refit:
        cluster_rows = fit_map(records, [documents[item["id"]] for item in records], embeddings)
        fitted_at = now
    else:
        cluster_rows = update_map(records, embeddings, previous, moved)
        fitted_at = previous.get("fittedAt") or previous["generatedAt"]

    cluster_rows = name_topics(cluster_rows, fitted_at)
    search_vectors = update_search(Path(args.search), documents, {item["id"]: hashes[item["id"]] for item in records}, save=not args.limit)
    add_similar(records, embeddings, search_vectors)
    payload = {"generatedAt": now, "fittedAt": fitted_at, "total": len(records), "method": METHOD, "clusters": cluster_rows, "dandisets": records}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False) + "\n")
    if not args.limit:
        save_embeddings(embeddings_path, {item["id"]: stored[item["id"]] for item in records})
    added = sum(item["id"] not in old for item in records)
    print(f"{'refitted' if refit else 'updated'} {len(records)} datasets ({len(stale)} embedded, {added} new, {len(moved)} moved, {len(failed)} fetch failures) in {output}")


if __name__ == "__main__":
    main()
