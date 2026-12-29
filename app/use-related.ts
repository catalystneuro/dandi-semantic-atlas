import { useEffect, useRef, useState } from "react";

const NONE: string[] = [];

/**
 * Datasets related in meaning to the query. The model is only downloaded once somebody
 * searches, and the browser keeps it for the next visit. Queries never leave the browser.
 */
export const useRelated = (query: string): { related: string[]; status: "ready" | "loading" | "failed" } => {
  const text = query.trim();
  const worker = useRef<Worker | null>(null);
  const [answer, setAnswer] = useState<{ query: string; ids: string[] } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (text.length < 2 || failed) return;
    const timer = setTimeout(() => {
      if (!worker.current) {
        worker.current = new Worker(new URL("./meaning.worker.ts", import.meta.url), { type: "module" });
        worker.current.onmessage = ({ data }) => (data.failed ? setFailed(true) : setAnswer(data));
        worker.current.onerror = () => setFailed(true);
      }
      const url = new URL(`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/data/search.json`, window.location.href).href;
      worker.current.postMessage({ query: text, url });
    }, 200);
    return () => clearTimeout(timer);
  }, [text, failed]);
  useEffect(() => () => { worker.current?.terminate(); worker.current = null; }, []);

  if (text.length < 2) return { related: NONE, status: "ready" };
  if (failed) return { related: NONE, status: "failed" };
  if (answer?.query === text) return { related: answer.ids, status: "ready" };
  // While a word is being finished, keep the last results so that the map does not flicker.
  const typing = answer && (text.startsWith(answer.query) || answer.query.startsWith(text));
  return { related: typing ? answer.ids : NONE, status: "loading" };
};
