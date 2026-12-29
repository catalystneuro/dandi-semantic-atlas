# DANDI Semantic Atlas

An interactive semantic map for discovering datasets in the [DANDI Archive](https://dandiarchive.org). Titles, descriptions, keywords, anatomy, species, approaches, techniques, and measured variables are embedded with a sentence-transformer (Qwen3-Embedding-0.6B), projected to 3D with UMAP, and grouped into topic regions with HDBSCAN. Frequent terms for each region come from c-TF-IDF over its documents.

**Live site:** [catalystneuro.github.io/dandi-semantic-atlas](https://catalystneuro.github.io/dandi-semantic-atlas/)

Only Dandisets containing at least one file are included in the map. Upload tests are left out; they are listed in `config/hidden_datasets.txt`. Topic names are written by hand in `config/topic_names.json`. Changes to either file show up after the next update.

## Search

Search finds the exact words first and adds up to 20 datasets that are related in meaning, so a question such as "how flies decide where to lay eggs" works even if no dataset uses those words. Datasets found only by meaning are marked "Related" in the list.

Search by meaning runs entirely in the browser with a small embedding model, [mdbr-leaf-ir](https://huggingface.co/MongoDB/mdbr-leaf-ir), so it needs no server and queries are never sent anywhere. The model is downloaded from Hugging Face the first time somebody searches, and the browser keeps it for later visits. If it cannot be loaded, exact word search still works. The dataset vectors are in `public/data/search.json` and are updated together with the map.

## Sharing a view

The address bar follows what is on screen, so copying it shares the current search and dataset. For example, [`?dandiset=000054`](https://catalystneuro.github.io/dandi-semantic-atlas/?dandiset=000054) opens one Dandiset and [`?q=zebrafish&color=species`](https://catalystneuro.github.io/dandi-semantic-atlas/?q=zebrafish&color=species) opens a search colored by species.

## Local development

```bash
npm install
npm run dev
```

Run the checks that every pull request must pass:

```bash
npm run lint && npm run typecheck && npm test && npm run build:pages
python -m unittest discover tests
```

To refresh the map data:

```bash
python -m pip install -r requirements.txt
python scripts/build_dataset.py
```

The GitHub workflow in `.github/workflows/update-dandisets.yml` does this every night at 05:17 UTC and commits the result.

### Updating and redrawing the map

The list of similar datasets is recalculated in every update. It compares the full embeddings of both the map model and the search model, which are more precise than distances on the 3D map, and shows one entry from each near-identical series.

An ordinary update keeps the map stable. Datasets that are already on the map keep their position and topic. New datasets are embedded and placed next to their nearest neighbors, as are existing ones whose text has changed substantially. Embeddings are stored in `state/embeddings.jsonl`, so unchanged text is never embedded twice.

As the archive grows, the original topics will describe it less well. To redraw the whole map, run the "Update DANDI atlas" workflow by hand with **refit** checked, or run:

```bash
python scripts/build_dataset.py --refit
```

A redraw can change every position, topic, and color. Topics then go back to automatic names until `config/topic_names.json` is written for the new map.

An update stops without changing the map if metadata requests fail for more than 2% of Dandisets, or if the number of datasets falls by more than 5%. Pass `--allow-shrink` if the drop is expected.

For a faster local preview, use `--limit 150 --refit --output preview.json`.

## License

[MIT](LICENSE)
