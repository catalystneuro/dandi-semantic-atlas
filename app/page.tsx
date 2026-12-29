"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { combine } from "./meaning";
import { buildIndex, search } from "./search";
import { useRelated } from "./use-related";

type Dandiset = {
  id: string; title: string; description: string; x: number; y: number; z: number;
  cluster: number; authors: string[]; keywords: string[]; species: string[]; approaches: string[];
  techniques: string[]; bytes: number; files: number; subjects: number;
  modified: string; url: string;
  similar?: string[]; // nearest first; missing in data made before this was added
};

type Cluster = { id: number; label: string; count: number; color: string; terms: string[] };
type ArchiveData = { generatedAt: string; total: number; method: string; clusters: Cluster[]; dandisets: Dandiset[] };

type ColorMode = "topic" | "species";
// A legend/coloring group — either a topic region or a species, depending on the mode.
type Group = { key: string; label: string; color: string; count: number; terms: string[] };
const SPECIES_PALETTE = ["#2c7a66", "#e07a4e", "#6b66a9", "#d6a73c", "#4386a6", "#a75873", "#76a657", "#8b6b4e", "#41a0a0", "#bc5960", "#8c65a4", "#c07a2c"];
const OTHER_COLOR = "#9aa4ae";

type View = { zoom: number; rotX: number; rotY: number };
const DEFAULT_VIEW: View = { zoom: 1, rotX: -0.18, rotY: 0.42 };
const clampTilt = (rotX: number) => Math.max(-1.35, Math.min(1.35, rotX));

/** Turn the map so that a dataset faces the viewer, which puts it in the middle of the frame. */
const viewFacing = (d: Dandiset): View => {
  const px = d.x - .5; const py = d.y - .5; const pz = d.z - .5;
  return { zoom: 1, rotX: clampTilt(Math.atan2(py, Math.hypot(px, pz))), rotY: Math.atan2(px, pz) };
};

/** Rotate a dataset and apply perspective. The result is in map units, centered on zero. */
const project = (d: Dandiset, view: View) => {
  const px = (d.x - .5) * 2; const py = (d.y - .5) * 2; const pz = (d.z - .5) * 2;
  const cy = Math.cos(view.rotY); const sy = Math.sin(view.rotY);
  const cx = Math.cos(view.rotX); const sx = Math.sin(view.rotX);
  const x1 = px * cy - pz * sy; const z1 = px * sy + pz * cy;
  const y1 = py * cx - z1 * sx; const depth = py * sx + z1 * cx;
  const perspective = 1 / (1.7 - depth * .34);
  return { x: x1 * perspective, y: y1 * perspective, depth, perspective };
};

const formatBytes = (bytes: number) => {
  if (!bytes) return "—";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1000)), units.length - 1);
  return `${(bytes / 1000 ** i).toFixed(i > 2 ? 1 : 0)} ${units[i]}`;
};

function Description({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => { const el = ref.current; if (el) setOverflowing(el.scrollHeight > el.clientHeight + 2); }, [text]);
  return <>
    <p ref={ref} className={expanded ? "description" : "description clamped"}>{text}</p>
    {(overflowing || expanded) && <button className="desc-toggle" onClick={() => setExpanded((e) => !e)}>{expanded ? "Show less" : "Show more"}</button>}
  </>;
}

function MapCanvas({ data, groups, keyOf, activeKeys, matching, searching, selected, onSelect, view, setView }: {
  data: ArchiveData; groups: Group[]; keyOf: (d: Dandiset) => string; activeKeys: Set<string>;
  matching: Set<string> | null; searching: boolean; selected: Dandiset | null; onSelect: (d: Dandiset) => void;
  view: View; setView: React.Dispatch<React.SetStateAction<View>>;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState<Dandiset | null>(null);
  const drag = useRef<{ x: number; y: number; rotX: number; rotY: number } | null>(null);
  const colorMap = useMemo(() => new Map(groups.map((g) => [g.key, g.color])), [groups]);

  const visible = useMemo(() => data.dandisets.filter((d) => activeKeys.has(keyOf(d)) && (!matching || matching.has(d.id))),
    [data, activeKeys, keyOf, matching]);

  // How far the points reach in the opening view, so that none of them starts outside the frame.
  const reach = useMemo(() => data.dandisets.reduce((max, d) => {
    const p = project(d, DEFAULT_VIEW);
    return { x: Math.max(max.x, Math.abs(p.x)), y: Math.max(max.y, Math.abs(p.y)) };
  }, { x: .01, y: .01 }), [data]);

  const pointAt = useCallback((d: Dandiset, w: number, h: number) => {
    const p = project(d, view);
    const size = Math.min(Math.min(w, h) * .82, (w / 2 - 14) / reach.x, (h / 2 - 14) / reach.y) * view.zoom;
    return { x: w / 2 + p.x * size, y: h / 2 + p.y * size, depth: p.depth, scale: Math.max(.72, Math.min(1.28, p.perspective * 1.7)) };
  }, [view, reach]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const frame = frameRef.current;
    if (!canvas || !frame) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const draw = () => {
      const rect = frame.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      canvas.width = rect.width * ratio; canvas.height = rect.height * ratio;
      canvas.style.width = `${rect.width}px`; canvas.style.height = `${rect.height}px`;
      ctx.scale(ratio, ratio); ctx.clearRect(0, 0, rect.width, rect.height);
      ctx.fillStyle = "#f7f8f4"; ctx.fillRect(0, 0, rect.width, rect.height);
      ctx.strokeStyle = "rgba(25,42,38,.055)"; ctx.lineWidth = 1;
      for (let x = 0; x < rect.width; x += 42) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, rect.height); ctx.stroke(); }
      for (let y = 0; y < rect.height; y += 42) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(rect.width, y); ctx.stroke(); }
      const projected = visible.map((d) => ({ d, p: pointAt(d, rect.width, rect.height) }))
        // Far points first; the selected one last, so it is never covered.
        .sort((a, b) => Number(a.d.id === selected?.id) - Number(b.d.id === selected?.id) || a.p.depth - b.p.depth);
      projected.forEach(({ d, p }) => {
        const isSelected = selected?.id === d.id; const isHovered = hovered?.id === d.id;
        if (isSelected || isHovered) {
          ctx.beginPath(); ctx.arc(p.x, p.y, (isSelected ? 11 : 9) * p.scale, 0, Math.PI * 2);
          ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.fill();
          if (isSelected) { ctx.strokeStyle = "#172a25"; ctx.lineWidth = 1.5; ctx.stroke(); }
        }
        ctx.beginPath(); ctx.arc(p.x, p.y, (isSelected ? 6.5 : isHovered ? 5.5 : 3.4) * p.scale, 0, Math.PI * 2);
        ctx.fillStyle = colorMap.get(keyOf(d)) ?? "#55766f"; ctx.globalAlpha = isSelected || isHovered ? 1 : .55 + p.scale * .2; ctx.fill(); ctx.globalAlpha = 1;
      });
    };
    draw();
    const observer = new ResizeObserver(draw); observer.observe(frame);
    return () => observer.disconnect();
  }, [visible, colorMap, keyOf, selected, hovered, pointAt]);

  const findPoint = (clientX: number, clientY: number) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    let best: Dandiset | null = null; let distance = 13;
    visible.forEach((d) => { const p = pointAt(d, rect.width, rect.height); const n = Math.hypot(p.x - (clientX - rect.left), p.y - (clientY - rect.top)); if (n < distance) { best = d; distance = n; } });
    return best;
  };

  const hoveredCluster = hovered ? data.clusters.find((c) => c.id === hovered.cluster) : null;

  return <div className="map-frame" ref={frameRef}>
    <canvas ref={canvasRef} aria-label={`Rotatable three-dimensional map of ${visible.length} DANDI datasets`}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d) { setView((v) => ({ ...v, rotY: d.rotY + (e.clientX - d.x) * .008, rotX: clampTilt(d.rotX + (e.clientY - d.y) * .008) })); return; }
        setHovered(findPoint(e.clientX, e.clientY));
      }}
      onPointerDown={(e) => { const hit = findPoint(e.clientX, e.clientY); if (hit) onSelect(hit); else { e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY, rotX: view.rotX, rotY: view.rotY }; } }}
      onPointerUp={() => { drag.current = null; }} onPointerLeave={() => { drag.current = null; setHovered(null); }} />
    <div className="map-caption"><span className="pulse" /> {visible.length.toLocaleString()} {visible.length === 1 ? "dataset" : "datasets"} · drag to rotate</div>
    {matching?.size === 0 && <div className="no-matches" role="status">{searching ? <b>Looking for related datasets…</b> : <><b>No datasets match this search</b><span>Try other words, or describe the data you need.</span></>}</div>}
    <div className="zoom-controls" aria-label="Map zoom controls">
      <button onClick={() => setView((v) => ({ ...v, zoom: Math.min(2.8, v.zoom * 1.22) }))} aria-label="Zoom in">+</button>
      <button onClick={() => setView((v) => ({ ...v, zoom: Math.max(.7, v.zoom / 1.22) }))} aria-label="Zoom out">−</button>
      <button className="reset" onClick={() => setView(DEFAULT_VIEW)}>Reset</button>
    </div>
    {hovered && <div className="tooltip"><b>{hovered.title}</b><span>DANDI:{hovered.id}</span>{hoveredCluster && <span className="topic"><i style={{ background: hoveredCluster.color }} />{hoveredCluster.label}</span>}</div>}
  </div>;
}

export default function Home() {
  const [data, setData] = useState<ArchiveData | null>(null);
  const [query, setQuery] = useState("");
  const [suggesting, setSuggesting] = useState(false);
  const [view, setView] = useState<View>(DEFAULT_VIEW);
  const searchRef = useRef<HTMLInputElement>(null);
  const detailsRef = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState<Dandiset | null>(null);
  const [colorMode, setColorMode] = useState<ColorMode>("topic");
  // Groups switched off in the legend. Everything is shown at first and after changing the color mode.
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(new Set());
  const [showAbout, setShowAbout] = useState(false);

  /** Show what the address asks for: ?q=<search>&dandiset=<id>&color=species */
  const restoreFromAddress = (d: ArchiveData) => {
    const params = new URLSearchParams(window.location.search);
    const linked = d.dandisets.find((item) => item.id === params.get("dandiset")?.trim()) ?? null;
    setQuery(params.get("q") ?? "");
    setColorMode(params.get("color") === "species" ? "species" : "topic");
    setHiddenKeys(new Set());
    setSelected(linked);
    if (linked) setView(viewFacing(linked));
  };

  useEffect(() => {
    const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
    fetch(`${basePath}/data/dandisets.json`).then((r) => r.json()).then((d: ArchiveData) => {
      restoreFromAddress(d);
      setData(d);
    });
  }, []);

  // The Back button returns to the dataset a similar one was opened from.
  useEffect(() => {
    if (!data) return;
    const onBack = () => restoreFromAddress(data);
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, [data]);

  // A new dataset is read from the top, however far down the last one was scrolled.
  useEffect(() => { detailsRef.current?.scrollTo(0, 0); }, [selected]);

  // Keep the address bar in step, so the current view can always be shared by copying it.
  useEffect(() => {
    if (!data) return;
    const params = new URLSearchParams(window.location.search);
    const put = (key: string, value: string) => { if (value) params.set(key, value); else params.delete(key); };
    put("q", query.trim()); put("dandiset", selected?.id ?? ""); put("color", colorMode === "species" ? "species" : "");
    const next = `${window.location.pathname}${params.size ? `?${params}` : ""}${window.location.hash}`;
    // Typing changes the address on every key, and Safari limits how often that may happen.
    const timer = setTimeout(() => window.history.replaceState(window.history.state, "", next), 250);
    return () => clearTimeout(timer);
  }, [data, query, selected, colorMode]);

  // "/" jumps to the search box from anywhere on the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]");
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || typing || showAbout) return;
      e.preventDefault(); searchRef.current?.focus(); searchRef.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showAbout]);

  const index = useMemo(() => buildIndex(data?.dandisets ?? []), [data]);
  const byId = useMemo(() => new Map(data?.dandisets.map((d) => [d.id, d])), [data]);
  const exact = useMemo(() => search(index, query), [index, query]);
  // The word matches are shown at once; datasets related in meaning join them when they arrive.
  const { related, status: meaningStatus } = useRelated(query);
  const ranked = useMemo(() => exact && combine(exact, related).filter((id) => byId.has(id)), [exact, related, byId]);
  const exactIds = useMemo(() => new Set(exact), [exact]);
  const matching = useMemo(() => (ranked ? new Set(ranked) : null), [ranked]);
  const suggestions = useMemo(() => {
    if (!ranked || query.trim().length < 2) return [];
    return ranked.slice(0, 20).map((id) => byId.get(id)!);
  }, [byId, ranked, query]);

  // The legend/coloring groups: topic regions straight from the data, or species derived on the fly.
  const primarySpecies = (d: Dandiset) => (d.species[0] || "Unspecified").trim();
  const { groups, keyOf } = useMemo<{ groups: Group[]; keyOf: (d: Dandiset) => string }>(() => {
    if (!data) return { groups: [], keyOf: () => "" };
    if (colorMode === "species") {
      const counts = new Map<string, number>();
      data.dandisets.forEach((d) => { const s = primarySpecies(d); counts.set(s, (counts.get(s) ?? 0) + 1); });
      const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
      const top = sorted.slice(0, SPECIES_PALETTE.length);
      const colorByName = new Map(top.map(([s], i) => [s, SPECIES_PALETTE[i]]));
      const groups: Group[] = top.map(([s, c]) => ({ key: s, label: s, color: colorByName.get(s)!, count: c, terms: [] }));
      const otherCount = sorted.slice(SPECIES_PALETTE.length).reduce((n, [, c]) => n + c, 0);
      if (otherCount) groups.push({ key: "__other__", label: "Other species", color: OTHER_COLOR, count: otherCount, terms: [] });
      return { groups, keyOf: (d: Dandiset) => (colorByName.has(primarySpecies(d)) ? primarySpecies(d) : "__other__") };
    }
    const groups: Group[] = data.clusters.map((c) => ({ key: String(c.id), label: c.label, color: c.color, count: c.count, terms: c.terms }));
    return { groups, keyOf: (d: Dandiset) => String(d.cluster) };
  }, [data, colorMode]);

  const activeKeys = useMemo(() => new Set(groups.map((g) => g.key).filter((key) => !hiddenKeys.has(key))), [groups, hiddenKeys]);
  const changeColorMode = (mode: ColorMode) => { if (mode !== colorMode) { setColorMode(mode); setHiddenKeys(new Set()); } };

  if (!data) return <main className="loading"><span className="mark">d</span><p>Charting the archive…</p></main>;

  const toggleGroup = (key: string) => setHiddenKeys((old) => { const next = new Set(old); if (!next.delete(key)) next.add(key); return next; });
  // Clearing the search brings the neighbors of the chosen dataset back into view.
  const showDataset = (d: Dandiset) => {
    setSelected(d); setView(viewFacing(d)); setQuery(""); setSuggesting(false);
    setHiddenKeys((old) => { const next = new Set(old); next.delete(keyOf(d)); return next; });
  };
  const openSimilar = (d: Dandiset) => {
    // Leave the current address in the history; the new one replaces this copy of it.
    window.history.pushState(null, "", window.location.href);
    showDataset(d);
    detailsRef.current?.focus({ preventScroll: true }); // the clicked button is about to go away
  };
  const clusterOf = new Map(data.clusters.map((c) => [c.id, c]));
  const similar = (selected?.similar ?? []).flatMap((id) => byId.get(id) ?? []);
  const selectedCluster = selected ? data.clusters.find((c) => c.id === selected.cluster) : null;

  return <main className="app-shell">
    <header>
      <a className="brand" href="https://dandiarchive.org" target="_blank" rel="noreferrer"><span className="mark">d</span><span><b>DANDI Semantic Atlas</b></span></a>
      <div className="header-actions"><span className="updated">Updated {new Date(data.generatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</span><button onClick={() => setShowAbout(true)}>About this map</button></div>
    </header>
    <section className="intro">
      <div><p className="eyebrow">A semantic field guide</p><h1>Find data by following ideas.</h1><p>Each point is a Dandiset. Nearby datasets share scientific language, species, methods, and anatomy.</p></div>
      <div className="search-wrap" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setSuggesting(false); }}
        onKeyDown={(e) => { if (e.key === "Escape") { setSuggesting(false); searchRef.current?.focus(); } }}>
        <label htmlFor="search">Search by word or describe the data you need</label>
        <div className="search"><span>⌕</span><input id="search" ref={searchRef} value={query} autoComplete="off" onFocus={() => setSuggesting(true)} onChange={(e) => { setQuery(e.target.value); setSuggesting(true); }} onKeyDown={(e) => { if (e.key === "Enter") setSuggesting(false); }} placeholder="Try “zebrafish” or “how flies decide where to lay eggs”" />
          {query ? <button className="clear-search" onClick={() => { setQuery(""); searchRef.current?.focus(); }} aria-label="Clear search">×</button> : <kbd>/</kbd>}</div>
        {suggesting && query.trim().length > 1 && (suggestions.length > 0 || meaningStatus !== "ready") && <div className="suggestions" onMouseDown={(e) => e.preventDefault()}>
          <div className="suggestion-list">{suggestions.map((d) => <button key={d.id} onClick={() => showDataset(d)}><span>{d.title}</span><small>{!exactIds.has(d.id) && <i>Related</i>}DANDI:{d.id}</small></button>)}</div>
          {meaningStatus !== "ready" && <p role="status">{meaningStatus === "loading" ? "Looking for related datasets…" : "Related datasets are unavailable. Only exact word matches are shown."}</p>}
        </div>}
      </div>
    </section>
    <section className="workspace">
      <aside className="clusters">
        <div className="color-mode" role="group" aria-label="Color points by">
          <button className={colorMode === "topic" ? "active" : ""} onClick={() => changeColorMode("topic")}>Topic</button>
          <button className={colorMode === "species" ? "active" : ""} onClick={() => changeColorMode("species")}>Species</button>
        </div>
        <div className="aside-title"><span>{colorMode === "species" ? "Species" : "Topic regions"}</span><button onClick={() => setHiddenKeys(activeKeys.size === groups.length ? new Set(groups.map((g) => g.key)) : new Set())}>{activeKeys.size === groups.length ? "Clear" : "All"}</button></div>
        <div className="cluster-list">{groups.map((g) => <button key={g.key} title={g.terms.length ? `Frequent terms: ${g.terms.join(", ")}` : undefined} className={activeKeys.has(g.key) ? "cluster active" : "cluster"} onClick={() => toggleGroup(g.key)}><span className="dot" style={{ background: g.color }} /><span><b>{g.label}</b><small>{g.count} {g.count === 1 ? "dataset" : "datasets"}</small></span></button>)}</div>
        <div className="method-note"><b>How to read it</b><p>Distance suggests semantic similarity. Colors show {colorMode === "species" ? "the primary species of each dataset" : "machine-found topic regions"}.</p></div>
      </aside>
      <MapCanvas data={data} groups={groups} keyOf={keyOf} activeKeys={activeKeys} matching={matching} searching={meaningStatus === "loading"} selected={selected} onSelect={setSelected} view={view} setView={setView} />
      <aside className={selected ? "details open" : "details"} ref={detailsRef} tabIndex={-1} aria-label="Dataset details">
        {selected ? <>
          <button className="close" onClick={() => setSelected(null)} aria-label="Close details">×</button>
          <p className="dandi-id">DANDI:{selected.id}</p><h2>{selected.title}</h2>
          {selectedCluster && <p className="topic-region"><i style={{ background: selectedCluster.color }} />{selectedCluster.label}</p>}
          <Description key={selected.id} text={selected.description || "No description supplied."} />
          <div className="stats"><div><b>{selected.files.toLocaleString()}</b><span>files</span></div><div><b>{formatBytes(selected.bytes)}</b><span>size</span></div><div><b>{selected.subjects || "—"}</b><span>subjects</span></div></div>
          {selected.authors.length > 0 && <div className="meta"><span>Authors</span><p>{selected.authors.join(", ")}</p></div>}
          {selected.species.length > 0 && <div className="meta"><span>Species</span><p>{selected.species.join(", ")}</p></div>}
          {selected.approaches.length > 0 && <div className="meta"><span>Approaches</span><p>{selected.approaches.join(", ")}</p></div>}
          {selected.techniques.length > 0 && <div className="meta"><span>Techniques</span><p>{selected.techniques.slice(0, 4).join(", ")}</p></div>}
          <div className="tags">{selected.keywords.slice(0, 6).map((k) => <span key={k}>{k}</span>)}</div>
          <a className="open-dandi" href={selected.url} target="_blank" rel="noreferrer">Open on DANDI <span>↗</span></a>
          {similar.length > 0 && <section className="similar" aria-labelledby="similar-title"><h3 id="similar-title">Similar datasets</h3>
            <ul>{similar.map((d) => <li key={d.id}><button onClick={() => openSimilar(d)}><i style={{ background: clusterOf.get(d.cluster)?.color }} /><span><b>{d.title}</b><small>DANDI:{d.id}{d.species[0] ? ` · ${d.species[0].split(" - ").pop()}` : ""}</small></span></button></li>)}</ul></section>}
        </> : <div className="empty-detail"><span>◎</span><b>Select a point</b><p>Click any dataset on the map to read its abstract and metadata.</p></div>}
      </aside>
    </section>
    <footer><span>{data.method}</span><a href="https://github.com/catalystneuro/dandi-semantic-atlas" target="_blank" rel="noreferrer">Source on GitHub ↗</a><a href="https://github.com/dandi/dandi-archive" target="_blank" rel="noreferrer">About DANDI ↗</a></footer>
    {showAbout && <div className="modal-backdrop" onMouseDown={() => setShowAbout(false)}><section className="modal" onMouseDown={(e) => e.stopPropagation()}><button className="close" onClick={() => setShowAbout(false)}>×</button><p className="eyebrow">About the atlas</p><h2>A map made from meaning</h2><p>DANDI Semantic Atlas turns titles, descriptions, keywords, anatomy, species, and experimental methods into a numerical representation. Dimensionality reduction places similar records near one another; clustering identifies broad topic regions.</p><p>Search finds exact words and datasets that are related in meaning. It runs in your browser, so your queries are not sent anywhere.</p><p>The source metadata comes directly from the DANDI Archive and is rebuilt nightly. This is an exploratory aid, not a taxonomy or ranking.</p><button className="modal-done" onClick={() => setShowAbout(false)}>Start exploring</button></section></div>}
  </main>;
}
