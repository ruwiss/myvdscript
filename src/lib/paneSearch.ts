/**
 * Sol ve sağ panel için bağımsız panel içi arama (Ctrl+F / Cmd+F) mantığı.
 * Türkçe harf eşleştirmesi (`İ`/`i`, `I`/`ı`, `Ş`/`ş`, `Ğ`/`ğ`, `Ü`/`ü`, `Ö`/`ö`, `Ç`/`ç`)
 * orijinal karakter ofsetlerini koruyarak yapılır.
 */

export type PaneId = "left" | "right";

export interface TextMatch {
  start: number;
  end: number;
}

export interface IndexedMatch extends TextMatch {
  index: number;
  /** Eşleşme birden çok parçaya bölündüyse ilk parça (kaydırma hedefi). */
  isStart?: boolean;
}

export interface SearchToken {
  key: string;
  text: string;
  /** Bir sonraki parçayla araya konacak ayırıcı (ör. boşluk veya satır sonu). */
  sepAfter?: string;
}

export interface TokenMatchResult {
  total: number;
  byKey: Map<string, IndexedMatch[]>;
}

export interface TextSlice {
  text: string;
  hit?: { index: number; isStart: boolean };
}

export interface PaneSearchRequest {
  tick: number;
  seed?: string;
}

export interface PaneSearchState {
  open: boolean;
  query: string;
  activeIndex: number;
  /** Açıkken Ctrl+F yeniden basıldığında girdiyi tekrar odaklayıp seçmek için sayaç. */
  focusTick: number;
  /** Aynı eşleşmeye (ör. total === 1) yeniden Enter ile gidildiğinde kaydırmayı tetikler. */
  navTick: number;
}

export interface DualPaneSearchState {
  left: PaneSearchState;
  right: PaneSearchState;
  lastPane: PaneId;
}

interface FoldedText {
  folded: string;
  /** folded[k] karakterinin kaynak metindeki başlangıç UTF-16 indeksi. */
  starts: number[];
  /** folded[k] karakterinin kaynak metindeki bitiş UTF-16 indeksi (hariç). */
  ends: number[];
}

const COMBINING_DOT_ABOVE = "\u0307";

/**
 * Metni Türkçe kurallarına göre küçük harfe katlar ve her katlanmış karakterin
 * orijinal metindeki `[start, end)` UTF-16 aralığını saklar.
 */
export function foldTr(text: string): FoldedText {
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];

  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    // Ayrışmış İ / i + birleştirici nokta (I\u0307, i\u0307) -> tek 'i'
    if ((ch === "I" || ch === "i") && text[i + 1] === COMBINING_DOT_ABOVE) {
      folded += "i";
      starts.push(i);
      ends.push(i + 2);
      i += 2;
      continue;
    }

    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const raw = text.slice(i, i + step);
    const low = raw.toLocaleLowerCase("tr");
    folded += low;
    for (let k = 0; k < low.length; k++) {
      starts.push(i);
      ends.push(i + step);
    }
    i += step;
  }

  return { folded, starts, ends };
}

/** Arama sorgusunu Türkçe kurallarına göre küçük harfe katlar. */
export function foldTrQuery(query: string): string {
  return foldTr(query).folded;
}

/** Metindeki tüm örtüşmeyen Türkçe büyük/küçük harf duyarsız eşleşmeleri döndürür. */
export function findMatchesInText(text: string, query: string): TextMatch[] {
  if (!query || !text) return [];
  const needle = foldTrQuery(query);
  if (!needle) return [];

  const { folded, starts, ends } = foldTr(text);
  const out: TextMatch[] = [];
  let pos = 0;
  while (pos <= folded.length - needle.length) {
    const found = folded.indexOf(needle, pos);
    if (found < 0) break;
    const endIdx = found + needle.length - 1;
    out.push({ start: starts[found], end: ends[endIdx] });
    pos = found + needle.length;
  }
  return out;
}

/**
 * Birden çok metin parçası (kelimeler, notlar, başlıklar) üzerinde tek bir birleşik metin gibi arama yapar
 * ve her eşleşmeyi ilgili parçalara yerel `[start, end)` aralıklarıyla geri eşler.
 */
export function findTokenMatches(tokens: SearchToken[], query: string): TokenMatchResult {
  const byKey = new Map<string, IndexedMatch[]>();
  if (!query || !tokens.length) return { total: 0, byKey };

  const spans: { key: string; start: number; end: number }[] = [];
  let joined = "";
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const start = joined.length;
    joined += tok.text;
    const end = joined.length;
    if (end > start) spans.push({ key: tok.key, start, end });
    if (tok.sepAfter && i + 1 < tokens.length) joined += tok.sepAfter;
  }

  const matches = findMatchesInText(joined, query);
  if (!matches.length) return { total: 0, byKey };

  let spanIdx = 0;
  for (let mi = 0; mi < matches.length; mi++) {
    const m = matches[mi];
    while (spanIdx < spans.length && spans[spanIdx].end <= m.start) spanIdx++;
    let first = true;
    for (let si = spanIdx; si < spans.length && spans[si].start < m.end; si++) {
      const sp = spans[si];
      const localStart = Math.max(m.start, sp.start) - sp.start;
      const localEnd = Math.min(m.end, sp.end) - sp.start;
      if (localEnd <= localStart) continue;
      let list = byKey.get(sp.key);
      if (!list) {
        list = [];
        byKey.set(sp.key, list);
      }
      list.push({ start: localStart, end: localEnd, index: mi, isStart: first });
      first = false;
    }
  }

  return { total: matches.length, byKey };
}

/** Düz metni eşleşme aralıklarına göre parçalara böler (JSX vurgulaması için). */
export function sliceTextWithHits(text: string, hits?: IndexedMatch[]): TextSlice[] {
  if (!hits?.length) return text ? [{ text }] : [];
  const out: TextSlice[] = [];
  let pos = 0;
  for (const h of hits) {
    const start = Math.max(pos, Math.min(h.start, text.length));
    const end = Math.max(start, Math.min(h.end, text.length));
    if (start > pos) out.push({ text: text.slice(pos, start) });
    if (end > start) {
      out.push({ text: text.slice(start, end), hit: { index: h.index, isStart: h.isStart ?? true } });
    }
    pos = end;
  }
  if (pos < text.length) out.push({ text: text.slice(pos) });
  return out;
}

/** Aktif eşleşme indeksini geçerli `[0, total - 1]` aralığına sıkıştırır. */
export function clampMatchIndex(index: number, total: number): number {
  if (total <= 0) return 0;
  if (index < 0) return 0;
  if (index >= total) return total - 1;
  return index;
}

/** Önceki / sonraki eşleşmeye sararak (wrap-around) geçer. */
export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return 0;
  const base = clampMatchIndex(current, total);
  return (((base + delta) % total) + total) % total;
}

/** Arama çubuğu sayacı (`1/12`, `0/0` ya da sorgu boşsa `""`). */
export function formatMatchCounter(query: string, activeIndex: number, total: number): string {
  if (!query) return "";
  if (total <= 0) return "0/0";
  return `${clampMatchIndex(activeIndex, total) + 1}/${total}`;
}

export function createPaneSearchState(): PaneSearchState {
  return { open: false, query: "", activeIndex: 0, focusTick: 0, navTick: 0 };
}

export function createDualSearchState(defaultPane: PaneId = "right"): DualPaneSearchState {
  return {
    left: createPaneSearchState(),
    right: createPaneSearchState(),
    lastPane: defaultPane,
  };
}

export function openPaneSearch(state: DualPaneSearchState, pane: PaneId, seedQuery?: string): DualPaneSearchState {
  const prev = state[pane];
  const hasSeed = !!seedQuery && seedQuery.length > 0;
  const nextPane: PaneSearchState = {
    open: true,
    query: hasSeed ? seedQuery : prev.query,
    activeIndex: hasSeed && seedQuery !== prev.query ? 0 : prev.activeIndex,
    focusTick: prev.focusTick + 1,
    navTick: prev.navTick,
  };
  return { ...state, [pane]: nextPane, lastPane: pane };
}

export function closePaneSearch(state: DualPaneSearchState, pane: PaneId): DualPaneSearchState {
  const prev = state[pane];
  if (!prev.open) return state;
  return { ...state, [pane]: { ...prev, open: false } };
}

export function togglePaneSearch(state: DualPaneSearchState, pane: PaneId): DualPaneSearchState {
  return state[pane].open ? closePaneSearch(state, pane) : openPaneSearch(state, pane);
}

export function setPaneQuery(state: DualPaneSearchState, pane: PaneId, query: string): DualPaneSearchState {
  const prev = state[pane];
  if (prev.query === query && prev.activeIndex === 0) return state;
  return { ...state, [pane]: { ...prev, query, activeIndex: 0 } };
}

export function navigatePaneSearch(state: DualPaneSearchState, pane: PaneId, delta: 1 | -1, total: number): DualPaneSearchState {
  const prev = state[pane];
  const nextIndex = stepMatchIndex(prev.activeIndex, total, delta);
  return { ...state, [pane]: { ...prev, activeIndex: nextIndex, navTick: prev.navTick + 1 } };
}

export function setLastPane(state: DualPaneSearchState, pane: PaneId): DualPaneSearchState {
  return state.lastPane === pane ? state : { ...state, lastPane: pane };
}

/** Ctrl+F / Cmd+F kısayolunu tanır (Türkçe Q/F klavyelerle uyumlu). */
export function isFindShortcut(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "f" || e.key === "F");
}

/** Odaktaki öğeye göre Ctrl+F'in hangi paneli hedeflediğini belirler. */
export function resolveTargetPane(
  activeEl: Node | null,
  leftRoot: Pick<Node, "contains"> | null,
  rightRoot: Pick<Node, "contains"> | null,
  lastPane: PaneId,
): PaneId {
  if (activeEl && leftRoot?.contains(activeEl)) return "left";
  if (activeEl && rightRoot?.contains(activeEl)) return "right";
  return lastPane;
}

/** Hedef panel içinde kısa tek satırlık metin seçimi varsa arama sorgusuna ön dolgu olarak döndürür. */
export function extractSeedQuery(targetRoot: Element | null, maxLen = 100): string | undefined {
  if (!targetRoot || typeof window === "undefined") return undefined;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.anchorNode) return undefined;
  if (!targetRoot.contains(sel.anchorNode)) return undefined;
  const el = sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentElement : (sel.anchorNode as Element | null);
  if (el?.closest?.(".pane-search")) return undefined;
  const raw = sel.toString();
  if (!raw || raw.length > maxLen || /[\r\n]/.test(raw)) return undefined;
  return raw;
}
