import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { onYtdlpStatus, streamChat } from "../lib/api";
import { segStyle } from "../lib/colors";
import { buildInsightMessage, CUSTOM_PROMPT_PLACEHOLDER } from "../lib/prompts";
import { markAt, paragraphsOf, sentenceAtTime } from "../lib/segmentParser";
import { activeSource, isDerivedSource, isMixedSource, rawSourcesOf, resolveMarkSourceId, sourceLabel } from "../lib/sources";
import { speak } from "../lib/speech";
import { VOICE_RECORD_EVENT } from "../lib/voice";
import type { Insight, ProcState, Project, SavedPrompt, SavedPromptTarget, SentenceMark, Segment, Settings, Source } from "../lib/types";
import { extractVideoLinks, getVideoState, subscribeVideo, videoIdOf } from "../lib/youtube";
import { AiCheck, PromptDialog } from "./Dialogs";
import { CustomPromptDialog } from "./CustomPromptDialog";
import { aiNotReadyMsg, aiReady, modelForTask } from "../lib/ai";
import { InsightCard } from "./InsightCard";
import { TextEditDialog } from "./TextEditDialog";
import { SpeakIcon } from "./SpeakIcon";
import { PaneSearchBar, renderHighlightedText, SearchIcon, usePaneSearch } from "./PaneSearchBar";
import { clampMatchIndex, findMatchesInText, type IndexedMatch, type PaneSearchRequest } from "../lib/paneSearch";
import { findEntityRangesInText, resolveLeftEntities, type EntityMatch } from "../lib/leftEntities";
import { LeftReplaceDialog } from "./LeftReplaceDialog";
import { MergeSourcesDialog } from "./MergeDialogs";

/** Seslendirme tek seferde en fazla bu kadar karakteri okur (sağ panelle aynı sınır). */
const SPEAK_MAX_CHARS = 200;

interface Props {
  project: Project;
  settings: Settings;
  models: string[];
  proc: ProcState;
  /** Bu kaynak, başka bir işlem bitince işlenmek üzere sırada mı? */
  queued: boolean;
  onDequeue: () => void;
  onInsights: (sourceId: string, insights: Insight[]) => void;
  chatOpen: boolean;
  onToggleChat: () => void;
  onExplainInChat: (quote: string, context: string) => void;
  onReprocess: () => void;
  onEditText: (sourceId: string, segments: Segment[]) => void;
  onCustomRun: (prompt: string) => void;
  onCustomPrompt: (opts: { name?: string; prompt: string; target: SavedPromptTarget; savedPromptId?: string }) => void;
  onSavedPrompts: (list: SavedPrompt[]) => void;
  /** Metni, konuyu bilmeyen biri için daha anlaşılır hale getirip yeni kaynak sekmesi olarak ekler. */
  onClarify: () => void;
  onCancel: () => void;
  onResume: () => void;
  /** Etkin (boş) kaynak için bağlantı + isteğe bağlı başlıkla başlat (tek ya da çoklu link). */
  onFetchUrls: (urls: string[], title?: string, opts?: AddOpts) => void;
  onSelectSource: (id: string) => void;
  onAddUrls: (urls: string[], title?: string, opts?: AddOpts) => void;
  /** Projedeki tüm kaynak videoları tek akıcı scriptte (sıfırdan) birleştirir. */
  onSynthesize: () => void;
  /** Seçilen kaynakları mevcut metinle artımlı birleştirir (sonuç onaya sunulur). */
  onMergeSources: (sourceIds: string[], opts: { instruction?: string; targetId?: string }) => void;
  /** Orta panelde oynatılan kaynak videonun kimliği (çoklu scriptte cümle vurgusu için). */
  activeVideoSourceId: string | null;
  onSelectMixVideo: (sourceId: string) => void;
  /** Verilen kaynak videoda belirtilen saniye aralığını oynatır (gerekirse video panelini o videoya geçirir). */
  onPlayMark: (sourceId: string, from: number, to?: number) => void;
  /** Etkin (boş) kaynak için yapıştırılan metinle başlat. */
  onFetchText: (text: string, title?: string) => void;
  onAddTextSource: (text: string, title?: string, opts?: AddOpts) => void;
  onRemoveSource: (id: string) => void;
  onPickSubtitle: () => void;
  onRestore: (index: number) => void;
  onToast: (msg: string, kind?: "error" | "info") => void;
  /** Projedeki tüm sol panel metinlerinde büyük/küçük harf duyarsız bul-değiştir uygular. */
  onReplaceLeft: (find: string, replacement: string) => void;
  searchRequest?: PaneSearchRequest | null;
}

/** Kaynak eklerken: AI çalışsın mı, mevcut metinle birleştirilirken özel talimat. */
export interface AddOpts {
  ai?: boolean;
  instruction?: string;
}

/** Form altındaki AI seçeneği: `merge` ise mevcut metinle birleştirme talimatı da sorulur. */
interface AiOption {
  label: string;
  hint?: string;
  merge?: boolean;
}

function AiOptionFields({ opt, ai, setAi, instruction, setInstruction }: { opt: AiOption; ai: boolean; setAi: (v: boolean) => void; instruction: string; setInstruction: (v: string) => void }) {
  return (
    <div className="ai-opt">
      <AiCheck checked={ai} onChange={setAi} label={opt.label} hint={opt.hint} />
      {opt.merge && ai && (
        <textarea
          className="input ai-opt-instr"
          rows={2}
          spellCheck={false}
          placeholder="Birleştirme talimatı (isteğe bağlı) — ör. “Sadece 4:30–9:00 arasındaki benchmark kısmını al”, “Yalnızca örnekleri ekle, girişe dokunma”"
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
        />
      )}
    </div>
  );
}

interface Sel {
  segmentId: string;
  para: number;
  start: number;
  end: number;
  quote: string;
  context: string;
  rect: { left: number; top: number; width: number };
}

interface ParaOpts {
  segId: string;
  para: number;
  source: Pick<Source, "id" | "mixedFrom">;
  marks?: SentenceMark[];
  cur: { start: number; end: number } | null;
  hits?: IndexedMatch[];
  activeHit?: number;
  entities?: EntityMatch[];
}

/** Başlık metninde hem özel isim/yabancı terim renklerini hem Ctrl+F arama vurgularını birlikte üretir. */
function renderTitleWithEntities(
  text: string,
  entities: EntityMatch[] | undefined,
  hits: IndexedMatch[] | undefined,
  activeHit: number,
): React.ReactNode {
  if (!entities?.length) return renderHighlightedText(text, hits, activeHit);
  const cuts = new Set<number>([0, text.length]);
  for (const e of entities) cuts.add(e.start).add(e.end);
  for (const h of hits ?? []) cuts.add(h.start).add(h.end);
  const pts = [...cuts].filter((c) => c >= 0 && c <= text.length).sort((a, b) => a - b);
  const out: React.ReactNode[] = [];
  for (let k = 0; k + 1 < pts.length; k++) {
    const a = pts[k];
    const b = pts[k + 1];
    if (a === b) continue;
    const piece = text.slice(a, b);
    const ent = entities.find((e) => a >= e.start && a < e.end);
    const hit = hits?.find((h) => a >= h.start && a < h.end);
    let node: React.ReactNode = ent ? (
      <span className={`ent-term ent-c${ent.colorIdx}`} data-entity={ent.term}>
        {piece}
      </span>
    ) : (
      piece
    );
    if (hit) {
      node = (
        <mark
          className={"search-hit" + (hit.index === activeHit ? " search-hit-active" : "")}
          data-search-hit={a === hit.start ? hit.index : undefined}
        >
          {node}
        </mark>
      );
    }
    out.push(<span key={k}>{node}</span>);
  }
  return out;
}

const fmtClock = (sec: number) => {
  const t = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

/**
 * Paragrafı; açıklama vurgularını, çalan cümleyi ve cümle zamanlarını (data-t / data-src) birlikte üretir.
 * Her parça, bulunduğu cümlenin zamanını data-t ile taşır; çift tıklayınca oradan başlamak için kullanılır.
 */
function renderPara(text: string, insights: Insight[], onOpen: (id: string, e: React.MouseEvent) => void, o: ParaOpts) {
  const list = insights
    .filter((i) => i.segmentId === o.segId && i.para === o.para)
    .sort((a, b) => a.start - b.start);
  const ivs: Insight[] = [];
  let pos = 0;
  for (const ins of list) {
    if (ins.start < pos || ins.end > text.length || ins.end <= ins.start) continue;
    ivs.push(ins);
    pos = ins.end;
  }
  const cuts = new Set<number>([0, text.length]);
  for (const i of ivs) cuts.add(i.start).add(i.end);
  for (const m of o.marks ?? []) if (m.para === o.para && m.start <= text.length) cuts.add(m.start);
  if (o.cur) cuts.add(o.cur.start).add(o.cur.end);
  for (const h of o.hits ?? []) cuts.add(h.start).add(h.end);
  for (const e of o.entities ?? []) cuts.add(e.start).add(e.end);
  const pts = [...cuts].filter((c) => c >= 0 && c <= text.length).sort((a, b) => a - b);

  const mixed = isMixedSource(o.source);
  const out: React.ReactNode[] = [];
  for (let k = 0; k + 1 < pts.length; k++) {
    const a = pts[k];
    const b = pts[k + 1];
    if (a === b) continue;
    const piece = text.slice(a, b);
    const ins = ivs.find((i) => a >= i.start && a < i.end);
    const inCur = !!o.cur && a >= o.cur.start && a < o.cur.end;
    const hit = o.hits?.find((h) => a >= h.start && a < h.end);
    const ent = o.entities?.find((e) => a >= e.start && a < e.end);
    const mark = markAt(o.marks, o.para, a);
    const srcId = mark ? resolveMarkSourceId(o.source, mark) : null;
    const tip = mixed && mark ? `${mark.sourceTag ?? "Video"} · ${fmtClock(mark.t)} (oynatmak için çift tıkla)` : undefined;
    let node: React.ReactNode = ent ? (
      <span className={`ent-term ent-c${ent.colorIdx}`} data-entity={ent.term}>
        {piece}
      </span>
    ) : (
      piece
    );
    if (inCur) node = <span className="cur">{node}</span>;
    if (hit) {
      node = (
        <mark
          className={"search-hit" + (hit.index === o.activeHit ? " search-hit-active" : "")}
          data-search-hit={a === hit.start ? hit.index : undefined}
        >
          {node}
        </mark>
      );
    }
    if (ins) {
      node = (
        <mark className="hl" data-insight={ins.id} onClick={(e) => onOpen(ins.id, e)}>
          {node}
        </mark>
      );
    }
    out.push(
      <span key={k} data-t={mark?.t} data-src={srcId ?? undefined} data-tag={mark?.sourceTag} title={tip}>
        {node}
      </span>,
    );
  }
  return out;
}

/** Bağlantı + isteğe bağlı başlık girişi (ilk kaynak ve "＋ Kaynak" için ortak; çoklu link yapıştırmayı destekler). */
function LinkForm({
  initialUrl = "",
  initialTitle = "",
  submitLabel,
  autoFocus,
  aiOption,
  onSubmit,
}: {
  initialUrl?: string;
  initialTitle?: string;
  submitLabel: string;
  autoFocus?: boolean;
  aiOption?: AiOption;
  onSubmit: (urls: string[], title?: string, opts?: AddOpts) => void;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [title, setTitle] = useState(initialTitle);
  const [ai, setAi] = useState(true);
  const [instruction, setInstruction] = useState("");
  const parsed = useMemo(() => extractVideoLinks(url), [url]);
  const urls = parsed.links.length ? parsed.links.map((x) => x.url) : url.trim() ? [url.trim()] : [];
  const multi = parsed.links.length > 1;
  const useAi = !aiOption || ai;
  const go = () => urls.length && onSubmit(urls, title.trim() || undefined, { ai: useAi, instruction: instruction.trim() || undefined });
  return (
    <div className="link-start-wrap">
      <div className="link-start">
        <input
          className="input"
          placeholder="https://www.youtube.com/watch?v=… (birden fazla link yapıştırılabilir)"
          spellCheck={false}
          autoFocus={autoFocus}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && go()}
        />
        <input
          className="input"
          placeholder="Başlık (isteğe bağlı)"
          spellCheck={false}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && go()}
        />
        <button className="btn primary" disabled={!urls.length} onClick={go}>
          {multi ? (useAi && !aiOption?.merge ? `${parsed.links.length} videoyu birleştir` : `${parsed.links.length} videoyu ekle`) : submitLabel}
        </button>
      </div>
      {aiOption && <AiOptionFields opt={aiOption} ai={ai} setAi={setAi} instruction={instruction} setInstruction={setInstruction} />}
      {multi && (
        <div className="multi-link-summary compact">
          <span className="multi-link-count">
            {parsed.links.length} video algılandı ·{" "}
            {!useAi ? "Yalnızca eklenecek" : aiOption?.merge ? "Mevcut metinle birleştirilecek" : "Tek script olarak birleştirilecek"}
          </span>
          {parsed.duplicateCount > 0 && <span className="muted">{parsed.duplicateCount} tekrar atlandı</span>}
        </div>
      )}
    </div>
  );
}

/** Kendi metnini yapıştırma: başlık (isteğe bağlı) + metin alanı. Ctrl+Enter ile gönderilir. */
function TextForm({
  submitLabel,
  autoFocus,
  aiOption,
  onSubmit,
}: {
  submitLabel: string;
  autoFocus?: boolean;
  aiOption?: AiOption;
  onSubmit: (text: string, title?: string, opts?: AddOpts) => void;
}) {
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [ai, setAi] = useState(true);
  const [instruction, setInstruction] = useState("");
  const go = () => text.trim() && onSubmit(text.trim(), title.trim() || undefined, { ai: !!aiOption && ai, instruction: instruction.trim() || undefined });
  return (
    <div className="text-start">
      <input
        className="input"
        placeholder="Başlık (isteğe bağlı)"
        spellCheck={false}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <textarea
        className="input"
        placeholder="Metni buraya yapıştırın…"
        autoFocus={autoFocus}
        rows={8}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && go()}
      />
      {aiOption && <AiOptionFields opt={aiOption} ai={ai} setAi={setAi} instruction={instruction} setInstruction={setInstruction} />}
      <div className="text-start-foot">
        <span className="muted">{text.trim() ? `${text.trim().length.toLocaleString("tr-TR")} karakter · ` : ""}Ctrl+Enter</span>
        <button className="btn primary" disabled={!text.trim()} onClick={go}>
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

/** Kaynak girişi: YouTube bağlantısı ya da yapıştırılan metin. */
function SourceForm({
  initialUrl,
  initialTitle,
  submitLabel,
  autoFocus,
  urlAi,
  textAi,
  onUrls,
  onText,
}: {
  initialUrl?: string;
  initialTitle?: string;
  submitLabel: string;
  autoFocus?: boolean;
  /** Video bağlantısı için AI seçeneği. */
  urlAi?: AiOption;
  /** Metin için AI seçeneği (yalnızca mevcut metinle birleştirmede). */
  textAi?: AiOption;
  onUrls: (urls: string[], title?: string, opts?: AddOpts) => void;
  onText: (text: string, title?: string, opts?: AddOpts) => void;
}) {
  const [mode, setMode] = useState<"url" | "text">("url");
  return (
    <div className="source-form">
      <div className="seg-toggle" role="tablist">
        <button role="tab" aria-selected={mode === "url"} className={mode === "url" ? "on" : ""} onClick={() => setMode("url")}>
          Video bağlantısı
        </button>
        <button role="tab" aria-selected={mode === "text"} className={mode === "text" ? "on" : ""} onClick={() => setMode("text")}>
          Metin yapıştır
        </button>
      </div>
      {mode === "url" ? (
        <LinkForm initialUrl={initialUrl} initialTitle={initialTitle} submitLabel={submitLabel} autoFocus={autoFocus} aiOption={urlAi} onSubmit={onUrls} />
      ) : (
        <TextForm submitLabel={submitLabel} autoFocus aiOption={textAi} onSubmit={onText} />
      )}
    </div>
  );
}

export function LeftPane({
  project,
  settings,
  models,
  proc,
  queued,
  onDequeue,
  onInsights,
  chatOpen,
  onToggleChat,
  onExplainInChat,
  onReprocess,
  onCustomRun,
  onCustomPrompt,
  onSavedPrompts,
  onClarify,
  onEditText,
  onCancel,
  onResume,
  onFetchUrls,
  onSelectSource,
  onAddUrls,
  onSynthesize,
  onMergeSources,
  activeVideoSourceId,
  onSelectMixVideo,
  onPlayMark,
  onFetchText,
  onAddTextSource,
  onRemoveSource,
  onPickSubtitle,
  onRestore,
  onToast,
  onReplaceLeft,
  searchRequest,
}: Props) {
  const source = activeSource(project);
  // Çalışan işlem başka bir kaynağa aitse bu sekmede boşta görünür; canlı akış yalnız kendi kaynağında gösterilir.
  const mine = proc.sourceId === source.id;
  const busyHere = proc.running && mine;
  const segments = mine && proc.live ? proc.live : source.segments;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [customPromptOpen, setCustomPromptOpen] = useState(false);
  const [replaceSeed, setReplaceSeed] = useState<string | null>(null);
  const [sel, setSel] = useState<Sel | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [live, setLive] = useState<{ id: string; text: string; error?: string } | null>(null);
  const [tick, setTick] = useState(0);
  const [procMenu, setProcMenu] = useState(false);
  const procRef = useRef<HTMLDivElement>(null);
  const [activeSeg, setActiveSeg] = useState(0);
  const [adding, setAdding] = useState(false);
  const runRef = useRef<{ id: string; cancel: () => void } | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const insightsRef = useRef(source.insights);
  insightsRef.current = source.insights;

  const paras = useMemo(() => new Map(segments.map((s) => [s.id, paragraphsOf(s.text)])), [segments]);

  // Sol panelde renklendirilecek özel isim & yabancı terimler (AI çıkarımı + sağ panel okunuşları).
  const leftEntities = useMemo(
    () => resolveLeftEntities(project.leftEntities, project.pronunciations),
    [project.leftEntities, project.pronunciations],
  );
  const entityMatches = useMemo(() => {
    const titles = new Map<string, EntityMatch[]>();
    const paraMap = new Map<string, EntityMatch[]>();
    if (!leftEntities.length) return { titles, paras: paraMap };
    for (const seg of segments) {
      const tm = findEntityRangesInText(seg.title, leftEntities);
      if (tm.length) titles.set(seg.id, tm);
      const list = paras.get(seg.id) ?? [];
      for (let pi = 0; pi < list.length; pi++) {
        const pm = findEntityRangesInText(list[pi], leftEntities);
        if (pm.length) paraMap.set(`${seg.id}:${pi}`, pm);
      }
    }
    return { titles, paras: paraMap };
  }, [segments, paras, leftEntities]);

  const search = usePaneSearch({
    request: searchRequest,
    paneRef,
    restoreFocus: () => scrollRef.current?.focus({ preventScroll: true }),
  });

  useEffect(() => {
    search.reset();
  }, [project.id, search.reset]);

  const effectiveQuery = search.state.open ? search.state.query : "";
  const searchHits = useMemo(() => {
    const titles = new Map<string, IndexedMatch[]>();
    const paraHits = new Map<string, IndexedMatch[]>();
    if (!effectiveQuery) return { total: 0, titles, paras: paraHits };
    let idx = 0;
    for (const seg of segments) {
      const tMatches = findMatchesInText(seg.title, effectiveQuery);
      if (tMatches.length) {
        titles.set(seg.id, tMatches.map((m) => ({ ...m, index: idx++, isStart: true })));
      }
      const list = paras.get(seg.id) ?? [];
      for (let pi = 0; pi < list.length; pi++) {
        const pMatches = findMatchesInText(list[pi], effectiveQuery);
        if (pMatches.length) {
          paraHits.set(`${seg.id}:${pi}`, pMatches.map((m) => ({ ...m, index: idx++, isStart: true })));
        }
      }
    }
    return { total: idx, titles, paras: paraHits };
  }, [effectiveQuery, segments, paras]);
  const activeHit = clampMatchIndex(search.state.activeIndex, searchHits.total);

  useEffect(() => {
    if (!search.state.open || !effectiveQuery || searchHits.total === 0) return;
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-search-hit="${activeHit}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
  }, [search.state.open, effectiveQuery, activeHit, searchHits.total, search.state.navTick, source.id]);

  // Proje ya da kaynak değişince açık kart/seçim kapanır (açıklama sonucu yanlış kaynağa yazılmasın).
  useEffect(() => {
    runRef.current?.cancel();
    setActiveId(null);
    setSel(null);
    setLive(null);
    setAdding(false);
    setCustomOpen(false);
    setCustomPromptOpen(false);
    setEditOpen(false);
    setReplaceSeed(null);
    setActiveSeg(0);
  }, [project.id, source.id]);

  const readSelection = useCallback(() => {
    const s = window.getSelection();
    if (!s || s.isCollapsed || !s.rangeCount) return setSel(null);
    const range = s.getRangeAt(0);
    const scroll = scrollRef.current;
    if (!scroll || !scroll.contains(range.commonAncestorContainer)) return setSel(null);
    const startEl = (range.startContainer.nodeType === 3 ? range.startContainer.parentElement : (range.startContainer as Element))?.closest<HTMLElement>("p[data-para]");
    if (!startEl) return setSel(null);
    const segmentId = startEl.dataset.seg!;
    const para = Number(startEl.dataset.para);
    const pre = document.createRange();
    pre.selectNodeContents(startEl);
    pre.setEnd(range.startContainer, range.startOffset);
    const start = pre.toString().length;
    const paraText = paras.get(segmentId)?.[para] ?? "";
    const quote = s.toString().replace(/\s+/g, " ").trim();
    if (!quote) return setSel(null);
    const endEl = (range.endContainer.nodeType === 3 ? range.endContainer.parentElement : (range.endContainer as Element))?.closest("p[data-para]");
    let end = start + s.toString().length;
    if (endEl !== startEl) end = paraText.length;
    end = Math.min(end, paraText.length);
    const list = paras.get(segmentId) ?? [];
    const context = [list[para - 1], list[para], list[para + 1]].filter(Boolean).join("\n\n");
    const r = range.getBoundingClientRect();
    setSel({ segmentId, para, start, end, quote, context, rect: { left: r.left, top: r.top, width: r.width } });
  }, [paras]);

  useEffect(() => {
    const onUp = () => setTimeout(readSelection, 0);
    const el = scrollRef.current;
    el?.addEventListener("mouseup", onUp);
    el?.addEventListener("keyup", onUp);
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".sel-pop")) setSel(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      el?.removeEventListener("mouseup", onUp);
      el?.removeEventListener("keyup", onUp);
      document.removeEventListener("mousedown", onDown);
    };
  }, [readSelection]);

  const runInsight = useCallback(
    (insight: Insight, model: string, context: string) => {
      const sourceId = source.id;
      runRef.current?.cancel();
      const h = streamChat({
        ai: settings,
        model,
        system: settings.insightPrompt,
        user: buildInsightMessage(insight.quote, context),
        temperature: settings.temperature,
        onText: (t) => setLive({ id: insight.id, text: t }),
      });
      runRef.current = { id: insight.id, cancel: h.cancel };
      setLive({ id: insight.id, text: "" });
      h.done
        .then((text) => {
          const res = { id: crypto.randomUUID(), model, text: text.trim(), createdAt: Date.now() };
          onInsights(sourceId, insightsRef.current.map((i) => (i.id === insight.id ? { ...i, results: [...i.results, res] } : i)));
          setLive(null);
        })
        .catch((e) => {
          if (e.message === "İptal edildi") return;
          setLive({ id: insight.id, text: "", error: e.message });
        });
    },
    [settings, onInsights, source.id],
  );

  // Seçili metni ayrı bir kart yerine orta sohbet ("Sor") panelinde açıklatır.
  const explain = () => {
    if (!sel) return;
    if (!aiReady(settings, "chat")) return onToast(aiNotReadyMsg(settings), "error");
    const { quote, context } = sel;
    window.getSelection()?.removeAllRanges();
    setSel(null);
    onExplainInChat(quote, context);
  };

  const speakSel = () => {
    if (!sel) return;
    void speak(sel.quote).then((ok) => ok || onToast("Ses çalınamadı (internet bağlantısını kontrol et)", "error"));
  };

  // Seçili kelime veya ifadeyi tüm sol metinlerde toplu değiştirmek için iletişim kutusunu açar.
  const openReplaceSel = () => {
    if (!sel) return;
    setReplaceSeed(sel.quote);
    window.getSelection()?.removeAllRanges();
    setSel(null);
  };

  // Orta paneldeki gömülü video: çalan cümlenin vurgusu (çoklu scriptte etkin videoya göre eşleşir).
  const vs = useSyncExternalStore(subscribeVideo, getVideoState, getVideoState);
  const mixed = isMixedSource(source);
  const activeVideoSrc = mixed
    ? (project.sources.find((s) => s.id === activeVideoSourceId) ?? null)
    : source;
  const videoId = activeVideoSrc ? videoIdOf(activeVideoSrc.url) : null;
  const hasVideo = !!videoId && segments.some((s) => s.marks?.length);
  // Vurgu yalnızca video çalarken: duraklayınca ya da cümle bitince seçili kalmaz.
  const activeSent = useMemo(() => {
    if (!hasVideo || vs.videoId !== videoId || !vs.ready || !vs.playing) return null;
    const filterSrcId = mixed ? activeVideoSrc?.id : undefined;
    let best: { segId: string; para: number; start: number; end: number; t: number } | null = null;
    for (const s of segments) {
      const lens = (paras.get(s.id) ?? []).map((p) => p.length);
      const r = sentenceAtTime(s.marks, lens, vs.time, filterSrcId);
      if (!r) continue;
      const t = markAt(s.marks, r.para, r.start)?.t ?? 0;
      if (!best || t > best.t) best = { segId: s.id, ...r, t };
    }
    return best;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vs.time, vs.ready, vs.playing, vs.videoId, hasVideo, mixed, activeVideoSrc?.id, segments, paras]);

  useEffect(() => {
    const close = (e: MouseEvent) => !procRef.current?.contains(e.target as Node) && setProcMenu(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  // Vurguya tek tık açıklama kartını açar; çift tıkla karışmasın diye kısa bir gecikmeyle açılır.
  const openTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(openTimer.current), []);
  const onMarkClick = (id: string, e: React.MouseEvent) => {
    window.clearTimeout(openTimer.current);
    if (e.detail > 1) return;
    openTimer.current = window.setTimeout(() => {
      if (!window.getSelection()?.toString()) setActiveId(id);
    }, 280);
  };

  // Metni çift tıklayınca o cümle çalar ve cümle bitince durur. Tek tık normal metin seçimi içindir.
  // Açıklama vurgulu cümlelerde de geçerlidir: kart açılmaz, video o cümleye gider.
  const onParaDoubleClick = (e: React.MouseEvent<HTMLParagraphElement>) => {
    const el = e.target as HTMLElement;
    const span = el.closest<HTMLElement>("[data-t]");
    const tAttr = span?.dataset.t;
    if (tAttr == null || !hasVideo) return;
    if (el.closest("mark.hl")) {
      window.clearTimeout(openTimer.current);
      setActiveId(null);
    }
    // Çift tık tarayıcıda kelime seçimi de başlatır; oynatma için bu seçimi ve balonu temizle.
    window.getSelection()?.removeAllRanges();
    setSel(null);
    const t = Number(tAttr);
    const targetSrcId = span?.dataset.src || activeVideoSrc?.id || source.id;
    const segId = el.closest<HTMLElement>("p[data-seg]")?.dataset.seg;
    const marks = segments.find((s) => s.id === segId)?.marks;
    let nextSameT: number | undefined;
    for (const m of marks ?? []) {
      if (m.t <= t) continue;
      if (mixed && (resolveMarkSourceId(source, m) !== targetSrcId || m.t - t > 45)) continue;
      if (nextSameT === undefined || m.t < nextSameT) nextSameT = m.t;
    }
    const end = nextSameT ?? t + (mixed ? 20 : 25);
    onPlayMark(targetSrcId, t, end);
  };

  // Seçim balonu ekranın dışına taşmasın diye yatay konumu sınırlanır.
  const selLeft = sel ? Math.min(Math.max(sel.rect.left + sel.rect.width / 2, 165), window.innerWidth - 165) : 0;

  const contextOf = (i: Insight) => {
    const list = paras.get(i.segmentId) ?? [];
    return [list[i.para - 1], list[i.para], list[i.para + 1]].filter(Boolean).join("\n\n");
  };

  const active = source.insights.find((i) => i.id === activeId) ?? null;

  const closeCard = () => setActiveId(null);
  const removeInsight = (id: string) => {
    if (runRef.current?.id === id) runRef.current.cancel();
    onInsights(source.id, source.insights.filter((i) => i.id !== id));
    setActiveId(null);
    setLive(null);
  };

  // Aktif segment (içindekiler çubuğu) + kart konumunun yenilenmesi
  const onScroll = () => {
    setTick((t) => t + 1);
    const sc = scrollRef.current;
    if (!sc) return;
    const secs = Array.from(sc.querySelectorAll<HTMLElement>("section.seg"));
    const top = sc.getBoundingClientRect().top + 60;
    let idx = 0;
    secs.forEach((s, i) => {
      if (s.getBoundingClientRect().top <= top) idx = i;
    });
    setActiveSeg(idx);
  };

  const goto = (i: number) => {
    scrollRef.current?.querySelectorAll("section.seg")[i]?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // Akış sırasında en alta yapışık kal
  const stickRef = useRef(true);
  useLayoutEffect(() => {
    const sc = scrollRef.current;
    if (sc && busyHere && stickRef.current) sc.scrollTop = sc.scrollHeight;
  }, [segments, busyHere]);

  const anchorRect = active ? scrollRef.current?.querySelector(`[data-insight="${active.id}"]`)?.getBoundingClientRect() ?? null : null;
  void tick;

  const total = segments.reduce((n, s) => n + s.text.length + 1, 0) || 1;
  const pct = proc.progress ? Math.round((proc.progress.done / Math.max(1, proc.progress.total)) * 100) : 0;

  // Altyazı aşamasında geçen süre ve yt-dlp'nin anlık durumu (yeniden deneme vb.).
  const [note, setNote] = useState("");
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!proc.running) {
      setNote("");
      setElapsed(0);
      return;
    }
    const started = Date.now();
    const tick = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    let unlisten: (() => void) | undefined;
    let alive = true;
    onYtdlpStatus(setNote).then((f) => (alive ? (unlisten = f) : f()));
    return () => {
      alive = false;
      clearInterval(tick);
      unlisten?.();
    };
  }, [proc.running]);

  const busyElsewhere = proc.running && !mine;
  const hasContent = !!source.transcriptRaw || segments.length > 0;
  const rawSources = useMemo(() => rawSourcesOf(project), [project]);
  const canSynthesize = rawSources.filter((s) => s.url.trim() || s.transcriptRaw.trim() || s.segments.length > 0).length >= 2;
  const hasMixedTab = project.sources.some((s) => isMixedSource(s) && !isDerivedSource(s));
  const canUseRaw = useMemo(() => {
    if (mixed) {
      return (source.mixedFrom ?? []).some((ref) => {
        const s = project.sources.find((x) => x.id === ref.sourceId);
        return !!(s && (s.transcriptRaw.trim() || s.segments.length > 0));
      });
    }
    if (source.transcriptRaw.trim()) return true;
    let node: Source | undefined = source;
    const seen = new Set<string>([source.id]);
    while (node && (node.clarifiedFrom || node.promptFrom)) {
      const parentId: string = node.clarifiedFrom ?? node.promptFrom!;
      if (seen.has(parentId)) break;
      seen.add(parentId);
      node = project.sources.find((x) => x.id === parentId);
      if (node?.transcriptRaw.trim()) return true;
    }
    return false;
  }, [mixed, source, project.sources]);
  const canUseProcessed = segments.length > 0;
  const savedPrompts = settings.savedPrompts ?? [];
  const reprocessMeta = source.clarifiedFrom
    ? { label: "Yeniden anlaşılır yap", sub: "Kaynak metinden yeniden sadeleştir" }
    : source.promptFrom && source.promptText
      ? { label: "Bu istemle yeniden işle", sub: source.promptTarget === "raw" ? "Ham transkript üzerinden tekrar üret" : "İşlenmiş metin üzerinden tekrar üret" }
      : mixed
        ? { label: "Sıfırdan yeniden birleştir", sub: "Tüm kaynaklardan yeniden yaz (taslaklar önbellekten)" }
        : segments.length
          ? { label: "Yeniden işle", sub: "Varsayılan istemle" }
          : { label: "AI ile senaryoya dönüştür", sub: "Bilgi çıkarımı + senaryo yazımı" };
  const failedSources = useMemo(
    () => (mixed ? rawSources.filter((s) => !!s.fetchError && !s.transcriptRaw.trim()) : []),
    [mixed, rawSources],
  );
  const showTabs = project.sources.length > 1 || !!source.url || hasContent;
  /** Birleşik sekmedeki kaynakların V1/V2 etiketleri (sekmelerde rozet). */
  const mixRefTag = useMemo(() => {
    const m = new Map<string, string>();
    const mix = project.sources.find((s) => isMixedSource(s) && !isDerivedSource(s));
    for (const r of mix?.mixedFrom ?? []) m.set(r.sourceId, r.tag);
    return m;
  }, [project.sources]);
  /** Artımlı birleştirmenin hedefi: birleşik sekme (metni varsa) ya da işlenmiş bir kaynak. */
  const mixTarget = project.sources.find((s) => isMixedSource(s) && !isDerivedSource(s) && s.segments.length > 0) ?? null;
  const hasScriptTarget = !!mixTarget || rawSources.some((s) => s.segments.length > 0);
  const mergeCandidates = useMemo(() => {
    const inMix = new Set((mixTarget?.mixedFrom ?? []).map((r) => r.sourceId));
    const baseId = mixTarget ? null : (rawSources.find((s) => s.id === source.id && s.segments.length) ?? rawSources.find((s) => s.segments.length))?.id;
    return rawSources.filter((s) => !inMix.has(s.id) && s.id !== baseId && (s.url.trim() || s.transcriptRaw.trim() || s.segments.length > 0));
  }, [mixTarget, rawSources, source.id]);
  const [mergeOpen, setMergeOpen] = useState(false);
  const history = source.history ?? [];
  const fmtTime = (t: number) => new Date(t).toLocaleString("tr-TR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const closeMenu = () => setProcMenu(false);

  return (
    <div className="pane left-pane" ref={paneRef}>
      <div className="pane-head">
        <span className="pane-title">Kaynak metin</span>
        <button
          type="button"
          className={"icon-btn pane-search-btn" + (search.state.open ? " on" : "")}
          onClick={search.toggle}
          title="Sol panelde ara (Ctrl+F)"
          aria-label="Sol panelde ara"
          aria-pressed={search.state.open}
        >
          <SearchIcon />
        </button>
        {(segments.length > 0 || !!source.transcriptRaw.trim()) && (
          <button
            className={"btn small chat-toggle" + (chatOpen ? " on" : "")}
            onClick={onToggleChat}
            title="Bu metin hakkında AI'a soru sor (orta panelde açılır)"
          >
            ✦ Sor{(source.chat?.length ?? 0) > 0 ? ` (${Math.ceil((source.chat?.length ?? 0) / 2)})` : ""}
          </button>
        )}
        {segments.length > 0 && <button className="btn small" disabled={proc.running || queued} onClick={() => setEditOpen(true)}>Metin düzelt</button>}
        {busyHere ? (
          <>
            <span className="muted">
              {proc.phase === "transcript"
                ? `${proc.progress?.label || "Altyazı çekiliyor…"} · ${elapsed} sn`
                : proc.phase === "subs"
                  ? `Altyazı listesi alınıyor… ${elapsed} sn`
                  : proc.phase === "plan"
                    ? `${proc.progress?.label || "Kurgu planlanıyor…"} ${elapsed} sn`
                    : proc.progress?.label || `İşleniyor ${proc.progress?.done ?? 0}/${proc.progress?.total ?? "?"}`}
            </span>
            <button className="btn small" onClick={onCancel}>İptal</button>
          </>
        ) : queued ? (
          <>
            <span className="muted">Sırada: önceki işlem bitince başlayacak</span>
            <button className="btn small" onClick={onDequeue}>Sıradan çıkar</button>
          </>
        ) : busyElsewhere ? (
          <span className="muted">Başka bir kaynak işleniyor…</span>
        ) : (
          (hasContent || !!source.url || mixed) && (
            <div className="dropdown" ref={procRef}>
              <button
                className={"btn small" + (!segments.length && (source.transcriptRaw.trim() || canSynthesize) ? " primary" : "")}
                onClick={() => setProcMenu(!procMenu)}
                title={segments.length ? "Metni AI ile yeniden işle, birleştir veya özel istemle çalıştır" : "Altyazıyı AI ile işle veya kaynakları birleştir"}
              >
                {segments.length ? "Yeniden işle ▾" : "AI ile işle ▾"}
              </button>
              {procMenu && (
                <div className="menu right proc-menu">
                  {(source.transcriptRaw || mixed || source.clarifiedFrom || (source.promptFrom && source.promptText)) && (
                    <button
                      onClick={() => {
                        closeMenu();
                        onReprocess();
                      }}
                    >
                      {reprocessMeta.label} <span className="muted">{reprocessMeta.sub}</span>
                    </button>
                  )}
                  {hasScriptTarget && mergeCandidates.length > 0 && (
                    <button
                      onClick={() => {
                        closeMenu();
                        setMergeOpen(true);
                      }}
                    >
                      Kaynakları mevcut metne ekle… <span className="muted">{mergeCandidates.length} kaynak · talimatlı, onaylı birleştirme</span>
                    </button>
                  )}
                  {canSynthesize && !mixed && !hasMixedTab && (
                    <button
                      onClick={() => {
                        closeMenu();
                        onSynthesize();
                      }}
                    >
                      Tüm kaynakları birleştir <span className="muted">Tek senaryo olarak sıfırdan</span>
                    </button>
                  )}
                  {(canUseRaw || canUseProcessed) && (
                    <button
                      onClick={() => {
                        closeMenu();
                        setCustomPromptOpen(true);
                      }}
                    >
                      Özel istemle işle… <span className="muted">Kayıtlı veya yeni istemle ayrı sekmede</span>
                    </button>
                  )}
                  {segments.length > 0 && (
                    <button
                      onClick={() => {
                        closeMenu();
                        onClarify();
                      }}
                    >
                      Daha anlaşılır hale getir <span className="muted">Konuyu bilmeyen biri için, yeni sekmede</span>
                    </button>
                  )}
                  {segments.length > 0 && (
                    <button
                      onClick={() => {
                        closeMenu();
                        setCustomOpen(true);
                      }}
                    >
                      AI ile yerinde düzenle… <span className="muted">Mevcut metni aynı sekmede güncelle</span>
                    </button>
                  )}
                  {savedPrompts.length > 0 && (
                    <>
                      <div className="menu-sep" />
                      <div className="menu-label muted">Kayıtlı istemler (yeni sekme)</div>
                      {savedPrompts.map((sp) => {
                        const allowed = sp.target === "raw" ? canUseRaw : canUseProcessed;
                        return (
                          <button
                            key={sp.id}
                            disabled={!allowed}
                            title={
                              allowed
                                ? sp.prompt
                                : sp.target === "raw"
                                  ? "Bu kaynakta ham transkript yok"
                                  : "Bu sekmede işlenmiş metin yok"
                            }
                            onClick={() => {
                              closeMenu();
                              onCustomPrompt({ name: sp.name, prompt: sp.prompt, target: sp.target, savedPromptId: sp.id });
                            }}
                          >
                            <span className="proc-saved-row">
                              <span className="ellipsis">{sp.name}</span>
                              <span className={"cp-badge " + sp.target}>{sp.target === "raw" ? "Ham" : "İşlenmiş"}</span>
                            </span>
                            <span className="muted ellipsis proc-saved-preview">{sp.prompt}</span>
                          </button>
                        );
                      })}
                    </>
                  )}
                  {source.url.trim() && (
                    <button
                      onClick={() => {
                        closeMenu();
                        onPickSubtitle();
                      }}
                    >
                      Başka altyazı seç… <span className="muted">Videodaki diğer diller</span>
                    </button>
                  )}
                  {history.length > 0 && (
                    <>
                      <div className="menu-sep" />
                      <div className="menu-label muted">Önceki işlemeye dön</div>
                      {history.map((h, i) => (
                        <button
                          key={i}
                          onClick={() => {
                            closeMenu();
                            onRestore(i);
                          }}
                          title={`${h.segments.length} bölüm`}
                        >
                          <span>{fmtTime(h.createdAt)}</span> <span className="muted">{h.label}</span>
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>
          )
        )}
      </div>
      {showTabs && (
        <div className="source-tabs" role="tablist">
          <div className="source-tabs-scroll">
            {project.sources.map((s, i) => {
              const tabMixed = isMixedSource(s);
              const tabErr = !!s.fetchError && !s.transcriptRaw.trim();
              const derived = isDerivedSource(s);
              const tag = mixRefTag.get(s.id);
              const kind = tabMixed && !derived ? "mix" : derived ? "derived" : s.url.trim() ? "video" : "text";
              const icon = kind === "mix" ? "✦" : kind === "derived" ? "↳" : kind === "video" ? "▶" : "¶";
              const label = kind === "mix" ? s.title.trim() || "Birleşik" : sourceLabel(s, i);
              return (
                <div
                  key={s.id}
                  className={
                    `source-tab k-${kind}` +
                    (s.id === source.id ? " on" : "") +
                    (proc.running && proc.sourceId === s.id ? " busy" : "") +
                    (tabErr ? " err" : "")
                  }
                >
                  <button
                    className="source-tab-btn"
                    role="tab"
                    aria-selected={s.id === source.id}
                    title={tabErr ? `${label}\nHata: ${s.fetchError}` : s.url ? `${label}\n${s.url}` : label}
                    onClick={() => onSelectSource(s.id)}
                  >
                    <span className="source-tab-icon" aria-hidden="true">{icon}</span>
                    {tag && <span className="mix-tag">{tag}</span>}
                    <span className="source-tab-label">{label}</span>
                  </button>
                  {(project.sources.length > 1 || s.url || s.transcriptRaw || s.segments.length > 0) && (
                    <button
                      className="source-tab-x"
                      disabled={proc.running}
                      title={proc.running ? "İşlem bitince kaynak silinebilir" : "Kaynağı sil"}
                      aria-label="Kaynağı sil"
                      onClick={() => onRemoveSource(s.id)}
                    >
                      ×
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          <button
            className={"source-add" + (adding ? " on" : "")}
            disabled={proc.running}
            title={proc.running ? "İşlem bitince yeni kaynak eklenebilir" : "Video ya da metin kaynağı ekle"}
            aria-label="Kaynak ekle"
            onClick={() => setAdding((a) => !a)}
          >
            ＋
          </button>
        </div>
      )}
      {mixed && failedSources.length > 0 && (
        <div className="mix-bar" role="region" aria-label="Alınamayan kaynaklar">
          {failedSources.map((fs, i) => (
            <button
              key={fs.id}
              type="button"
              className="mix-chip fail"
              onClick={() => onSelectSource(fs.id)}
              title={`Altyazı alınamadı: ${fs.fetchError}\nDüzeltmek veya başka altyazı seçmek için tıkla`}
            >
              <span>! {sourceLabel(fs, i)} (alınamadı)</span>
            </button>
          ))}
        </div>
      )}
      {adding && (
        <div className="source-add-form">
          <SourceForm
            submitLabel="Ekle"
            autoFocus
            urlAi={
              hasScriptTarget
                ? { label: "Mevcut metinle birleştir", hint: "Yeni kaynağın bilgileri mevcut metne yedirilir; değişiklikleri onaylamadan uygulanmaz.", merge: true }
                : { label: "AI ile işle", hint: "İşaretsizse yalnızca altyazı çekilir; AI'ı sonra menüden çalıştırırsınız." }
            }
            textAi={hasScriptTarget ? { label: "Mevcut metinle birleştir", hint: "Metnin bilgileri mevcut metne yedirilir; onaylamadan uygulanmaz.", merge: true } : undefined}
            onUrls={(urls, t, o) => {
              setAdding(false);
              onAddUrls(urls, t, o);
            }}
            onText={(text, t, o) => {
              setAdding(false);
              onAddTextSource(text, t, o);
            }}
          />
        </div>
      )}
      {mergeOpen && (
        <MergeSourcesDialog
          candidates={mergeCandidates}
          labelOf={(s) => sourceLabel(s, project.sources.indexOf(s))}
          targetLabel={mixTarget ? mixTarget.title.trim() || "Birleşik Script" : sourceLabel(source, project.sources.indexOf(source))}
          onCancel={() => setMergeOpen(false)}
          onConfirm={(ids, instruction) => {
            setMergeOpen(false);
            onMergeSources(ids, { instruction: instruction || undefined, targetId: mixTarget?.id });
          }}
        />
      )}
      {busyHere && (proc.phase === "transcript" || proc.phase === "subs") && (
        <div className="ytdlp-note muted">{note || proc.progress?.label || "İşlem başlatılıyor…"}</div>
      )}
      {busyHere && (proc.phase === "ai" || proc.phase === "plan" || (proc.phase === "transcript" && (proc.progress?.total ?? 0) > 1)) && (
        <div className="progress"><div style={{ width: `${Math.max(4, pct)}%` }} /></div>
      )}
      {proc.error && mine && (
        <div className="banner error">
          <span>{proc.error}</span>
          <span className="banner-actions">
            {proc.resumable && (
              <button className="btn small" onClick={onResume}>Kaldığı yerden devam et</button>
            )}
            {(source.transcriptRaw || source.url.trim() || mixed) && (
              <button className="btn small" onClick={onReprocess}>Yeniden dene</button>
            )}
          </span>
        </div>
      )}
      {!proc.error && !busyHere && source.fetchError && !source.transcriptRaw && (
        <div className="banner error">
          <span>Altyazı alınamadı: {source.fetchError}</span>
          <span className="banner-actions">
            {source.url.trim() && (
              <button className="btn small" onClick={onPickSubtitle}>Başka altyazı seç…</button>
            )}
            {source.url.trim() && (
              <button className="btn small" onClick={onReprocess}>Yeniden dene</button>
            )}
          </span>
        </div>
      )}

      <PaneSearchBar
        open={search.state.open}
        query={search.state.query}
        activeIndex={activeHit}
        total={searchHits.total}
        focusTick={search.state.focusTick}
        placeholder="Kaynak metinde ara…"
        ariaLabel="Sol panelde ara"
        onQueryChange={search.setQuery}
        onNext={() => search.step(1, searchHits.total)}
        onPrev={() => search.step(-1, searchHits.total)}
        onClose={() => search.close(true)}
      />

      <div className="reader-wrap">
        {segments.length > 1 && (
          <nav className="toc">
            {segments.map((s, i) => (
              <button
                key={s.id}
                className={i === activeSeg ? "on" : ""}
                style={{ flexGrow: Math.max(1, ((s.text.length + 1) / total) * 100), background: segStyle(i, 1).stripe }}
                title={s.title}
                onClick={() => goto(i)}
              />
            ))}
          </nav>
        )}
        <div
          className="reader-scroll"
          ref={scrollRef}
          tabIndex={-1}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            onScroll();
          }}
        >
          <div className="reader-col">
            {segments.length === 0 && !busyHere && !queued && (
              mixed ? (
                <div className="empty start-empty">
                  <p className="start-title">Birleşik script henüz oluşturulmadı</p>
                  <p className="muted">
                    Kaynak videolardaki altyazılar hazır olduğunda tüm videoları tek akıcı senaryoda birleştirebilirsin.
                  </p>
                  <div className="row" style={{ gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
                    <button className="btn primary" disabled={proc.running || !canSynthesize} onClick={onSynthesize}>
                      ✦ Şimdi birleştir
                    </button>
                    {canUseRaw && (
                      <button className="btn" disabled={proc.running} onClick={() => setCustomPromptOpen(true)}>
                        Özel istemle işle…
                      </button>
                    )}
                  </div>
                </div>
              ) : source.transcriptRaw.trim() ? (
                <div className="empty start-empty">
                  <p className="start-title">Ham altyazı hazır</p>
                  <p className="muted">
                    Bu kaynağın ham altyazısı indirildi ({source.transcriptRaw.trim().length.toLocaleString("tr-TR")} karakter).
                    {hasMixedTab ? " Çoklu birleştirme bu altyazıyı otomatik olarak kullanır; istersen bu videoyu tek başına da işleyebilirsin." : ""}
                  </p>
                  <div className="row" style={{ gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
                    <button className="btn primary" disabled={proc.running} onClick={onReprocess}>
                      Varsayılan istemle işle
                    </button>
                    <button className="btn" disabled={proc.running} onClick={() => setCustomPromptOpen(true)}>
                      Özel istemle işle…
                    </button>
                  </div>
                </div>
              ) : (
                <div className="empty start-empty">
                  <p className="start-title">Henüz kaynak metin yok</p>
                  <p className="muted">Bir ya da birden fazla YouTube bağlantısı yapıştırın (altyazılar çekilip Türkçe'ye düzenlenir/birleştirilir) ya da kendi metninizi olduğu gibi ekleyin.</p>
                  <SourceForm
                    key={source.id}
                    initialUrl={source.url}
                    initialTitle={source.title}
                    submitLabel="Başlat"
                    urlAi={{ label: "AI ile işle", hint: "İşaretsizse yalnızca video(lar) ve altyazıları eklenir; AI'ı sonra “Yeniden işle” menüsünden çalıştırırsınız." }}
                    onUrls={onFetchUrls}
                    onText={onFetchText}
                  />
                </div>
              )
            )}
            {segments.map((seg, i) => {
              const st = segStyle(i, settings.segmentTint);
              const segTags = mixed
                ? [...new Set((seg.marks ?? []).map((m) => m.sourceTag).filter((x): x is string => !!x))]
                : [];
              return (
                <section
                  key={seg.id}
                  className="seg"
                  data-segid={seg.id}
                  style={{ background: st.bg }}
                >
                  <div className="seg-label" style={{ color: st.label }}>
                    <span>{renderTitleWithEntities(seg.title, entityMatches.titles.get(seg.id), searchHits.titles.get(seg.id), activeHit)}</span>
                    {segTags.length > 0 && (
                      <span className="seg-sources">
                        {segTags.map((tag) => {
                          const ref = source.mixedFrom?.find((m) => m.tag.toUpperCase() === tag.toUpperCase());
                          return (
                            <button
                              key={tag}
                              type="button"
                              className={"seg-src-badge" + (ref?.sourceId === activeVideoSrc?.id ? " on" : "")}
                              title={ref ? `${tag} videosunu orta panelde aç` : tag}
                              onClick={() => ref && onSelectMixVideo(ref.sourceId)}
                            >
                              {tag}
                            </button>
                          );
                        })}
                      </span>
                    )}
                    <button
                      className="seg-mic"
                      onClick={() =>
                        window.dispatchEvent(new CustomEvent(VOICE_RECORD_EVENT, { detail: { sourceId: source.id, segmentId: seg.id, title: seg.title } }))
                      }
                      title="Bu bölümü kendi sözlerinle seslendir (ses kaydı başlatır)"
                      aria-label="Bu bölüm için ses kaydı al"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 11a7 7 0 0 0 14 0M12 18v3" />
                      </svg>
                    </button>
                  </div>
                  {(paras.get(seg.id) ?? []).map((p, pi) => (
                    <p key={pi} data-seg={seg.id} data-para={pi} onDoubleClick={onParaDoubleClick}>
                      {renderPara(p, source.insights, onMarkClick, {
                        segId: seg.id,
                        para: pi,
                        source,
                        marks: seg.marks,
                        cur:
                          activeSent && activeSent.segId === seg.id && activeSent.para === pi
                            ? { start: activeSent.start, end: activeSent.end }
                            : null,
                        hits: searchHits.paras.get(`${seg.id}:${pi}`),
                        activeHit,
                        entities: entityMatches.paras.get(`${seg.id}:${pi}`),
                      })}
                    </p>
                  ))}
                </section>
              );
            })}
          </div>
        </div>
      </div>

      {sel && (
        <div
          className="sel-pop"
          style={{ left: selLeft, top: Math.max(8, sel.rect.top - 40) }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button onClick={explain}>✦ Açıkla</button>
          <button className="speak" onClick={openReplaceSel} title="Seçili metni tüm sol kaynaklarda büyük/küçük harf duyarsız değiştir">Değiştir</button>
          {sel.quote.length <= SPEAK_MAX_CHARS && /\p{L}/u.test(sel.quote) && (
            <button className="speak" onClick={speakSel} title="Seçili metni dinle" aria-label="Seçili metni dinle">
              <SpeakIcon />
              <span>Seslendir</span>
            </button>
          )}
        </div>
      )}

      {editOpen && !proc.running && <TextEditDialog segments={source.segments} onApply={(next) => onEditText(source.id, next)} onClose={() => setEditOpen(false)} />}

      {replaceSeed !== null && (
        <LeftReplaceDialog
          project={project}
          entities={leftEntities}
          initialFind={replaceSeed}
          onApply={onReplaceLeft}
          onClose={() => setReplaceSeed(null)}
        />
      )}

      {customOpen && (
        <PromptDialog
          title="AI ile yerinde düzenle"
          hint="Mevcut metnin tamamı ve bağlam için ham altyazı AI’a gönderilir. Yazdığınız talimata göre mevcut metin aynı sekmede güncellenir. Önceki sürüm geçmişte saklanır. Ctrl+Enter ile gönderin."
          placeholder={CUSTOM_PROMPT_PLACEHOLDER}
          confirmLabel="Çalıştır"
          onCancel={() => setCustomOpen(false)}
          onSubmit={(prompt) => {
            setCustomOpen(false);
            onCustomRun(prompt);
          }}
        />
      )}

      {customPromptOpen && (
        <CustomPromptDialog
          savedPrompts={savedPrompts}
          canUseRaw={canUseRaw}
          canUseProcessed={canUseProcessed}
          isMulti={mixed}
          onSavePrompts={onSavedPrompts}
          onCancel={() => setCustomPromptOpen(false)}
          onRun={(opts) => {
            setCustomPromptOpen(false);
            onCustomPrompt(opts);
          }}
        />
      )}

      {active && (
        <InsightCard
          insight={active}
          anchor={anchorRect}
          models={models}
          defaultModel={modelForTask(settings, "chat")}
          live={live && live.id === active.id ? live : null}
          onClose={closeCard}
          onDelete={() => removeInsight(active.id)}
          onRerun={(model) => runInsight(active, model, contextOf(active))}
        />
      )}
    </div>
  );
}
