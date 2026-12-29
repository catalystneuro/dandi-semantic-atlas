/** Runs the search model outside the page, so typing and the map stay smooth while it loads. */
import { AutoModel, AutoTokenizer, env } from "@huggingface/transformers";
import { nearest, readVectors, type SearchData } from "./meaning";

// Use the copy of the runtime that is part of this site, not the one on a public CDN.
if (env.backends.onnx.wasm) env.backends.onnx.wasm.wasmPaths = undefined;

const load = async (url: string) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const data: SearchData = await response.json();
  const { model: name, revision } = data;
  const [tokenizer, model] = await Promise.all([
    AutoTokenizer.from_pretrained(name, { revision }),
    AutoModel.from_pretrained(name, { revision, dtype: "q8", device: "wasm" }),
  ]);
  return { data, vectors: readVectors(data), tokenizer, model };
};

let loading: ReturnType<typeof load> | undefined;
let latest = "";

self.onmessage = async ({ data: { query, url } }: MessageEvent<{ query: string; url: string }>) => {
  latest = query;
  try {
    const { data, vectors, tokenizer, model } = await (loading ??= load(url));
    if (query !== latest) return; // more was typed in the meantime
    const output = await model(tokenizer([data.queryPrompt + query], { truncation: true, max_length: data.maxTokens }));
    self.postMessage({ query, ids: nearest(output.sentence_embedding.data, vectors) });
  } catch (error) {
    console.error("Search by meaning failed:", error);
    self.postMessage({ failed: true });
  }
};
