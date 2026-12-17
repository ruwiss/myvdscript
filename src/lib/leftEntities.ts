import { modelForTask } from "./ai";
import { streamChat } from "./api";
import { foldTr, foldTrQuery } from "./paneSearch";
import { LEFT_ENTITIES_PROMPT } from "./prompts";
import { stripTurkishSuffix } from "./pronunciation";
import { paragraphsOf } from "./segmentParser";
import type { LeftEntity, Segment, Settings } from "./types";

/** Sol panelde özel isimler / yabancı terimler için ayrılan birbirinden belirgin renk sayısı. */
export const LEFT_ENTITY_COLOR_COUNT = 12;

export interface EntityMatch {
  start: number;
  end: number;
  term: string;
  colorIdx: number;
}

export interface LeftEntityExtractionRun {
  promise: Promise<string[]>;
  cancel: () => void;
}

export interface LeftEntityExtractDeps {
  chat: typeof streamChat;
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;
const MAX_TERM_LEN = 80;
const MAX_TERM_WORDS = 6;
const MAX_EXTRACT_CHUNK_CHARS = 12_000;
const MAX_EXTRACT_CHUNKS = 6;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const normalizeApostrophes = (s: string) => s.replace(/’/g, "'");

export function normalizeColorIdx(idx: number): number {
  const n = Number.isFinite(idx) ? Math.trunc(idx) : 0;
  return ((n % LEFT_ENTITY_COLOR_COUNT) + LEFT_ENTITY_COLOR_COUNT) % LEFT_ENTITY_COLOR_COUNT;
}

/** Türkçe büyük/küçük harf duyarsız karşılaştırma anahtarı (`İ/i`, `I/ı`, kıvrık kesme işareti uyumlu). */
export function entityKey(term: string): string {
  return normalizeApostrophes(foldTrQuery(term.trim().replace(/\s+/g, " ")));
}

/** Ham bir özel isim/terimi temizler ve doğrular; geçersizse null döner. */
export function normalizeEntityTerm(raw: string): string | null {
  if (typeof raw !== "string") return null;
  if (/[\r\n\t]/.test(raw)) return null;
  let clean = raw
    .trim()
    .replace(/^["'“”‘’()[\],;:!?]+|["'“”‘’()[\],;:!?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  clean = stripTurkishSuffix(clean).trim();
  if (clean.length < 2 || clean.length > MAX_TERM_LEN) return null;
  if (clean.split(" ").length > MAX_TERM_WORDS) return null;
  if (!/\p{L}/u.test(clean)) return null;
  return clean;
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Model yanıtındaki JSON dizi veya nesnesini (kod çiti ya da çevreleyen metin olsa da) çıkarır. */
function extractJsonValue(text: string): unknown {
  const candidates: string[] = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fm: RegExpExecArray | null;
  while ((fm = fenceRe.exec(text)) !== null) candidates.push(fm[1].trim());
  candidates.push(text.trim());

  const firstArr = text.indexOf("[");
  const lastArr = text.lastIndexOf("]");
  if (firstArr >= 0 && lastArr > firstArr) candidates.push(text.slice(firstArr, lastArr + 1));

  const firstObj = text.indexOf("{");
  const lastObj = text.lastIndexOf("}");
  if (firstObj >= 0 && lastObj > firstObj) candidates.push(text.slice(firstObj, lastObj + 1));

  for (const c of candidates) {
    if (!c) continue;
    const parsed = tryParseJson(c);
    if (parsed !== null && typeof parsed === "object") return parsed;
  }
  return null;
}

/** AI çıkarım yanıtından benzersiz özel isim ve yabancı terim listesini ayıklar. */
export function parseLeftEntities(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const parsed = extractJsonValue(text);
  if (!parsed || typeof parsed !== "object") return out;

  const push = (val: unknown) => {
    if (typeof val !== "string") return;
    const norm = normalizeEntityTerm(val);
    if (!norm) return;
    const key = entityKey(norm);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };

  const pushFromList = (list: unknown[]) => {
    for (const item of list) {
      if (typeof item === "string") {
        push(item);
      } else if (item && typeof item === "object") {
        const o = item as Record<string, unknown>;
        push(o.term ?? o.name ?? o.word ?? o.kelime ?? o.isim ?? o.entity);
      }
    }
  };

  if (Array.isArray(parsed)) {
    pushFromList(parsed);
    return out;
  }

  const obj = parsed as Record<string, unknown>;
  const wrapped =
    obj.entities ?? obj.terms ?? obj.names ?? obj.isimler ?? obj.kelimeler ?? obj.words ?? obj.items ?? obj.terimler;
  if (Array.isArray(wrapped)) {
    pushFromList(wrapped);
    return out;
  }
  if (wrapped && typeof wrapped === "object") {
    for (const k of Object.keys(wrapped as Record<string, unknown>)) push(k);
    return out;
  }

  for (const k of Object.keys(obj)) push(k);
  return out;
}

/**
 * Yeni terimleri mevcut `LeftEntity[]` listesiyle birleştirir:
 * - Mevcut terimlerin `colorIdx` değerleri ve sırası ASLA değişmez.
 * - Her yeni benzersiz terime en az kullanılmış renk indeksi atanır (ilk 12 terim tamamen farklı renkler alır).
 */
export function mergeLeftEntities(
  existing: readonly LeftEntity[],
  incomingTerms: readonly string[],
): LeftEntity[] {
  const counts = new Array<number>(LEFT_ENTITY_COLOR_COUNT).fill(0);
  const seen = new Set<string>();
  const base: LeftEntity[] = [];

  for (const item of existing) {
    const key = entityKey(item.term);
    if (!key || seen.has(key)) continue;
    const colorIdx = normalizeColorIdx(item.colorIdx);
    seen.add(key);
    counts[colorIdx]++;
    base.push({ term: item.term.trim(), colorIdx });
  }

  let added = false;
  for (const raw of incomingTerms) {
    const term = normalizeEntityTerm(raw);
    if (!term) continue;
    const key = entityKey(term);
    if (!key || seen.has(key)) continue;

    let bestIdx = 0;
    for (let i = 1; i < LEFT_ENTITY_COLOR_COUNT; i++) {
      if (counts[i] < counts[bestIdx]) bestIdx = i;
    }
    counts[bestIdx]++;
    seen.add(key);
    base.push({ term, colorIdx: bestIdx });
    added = true;
  }

  return added ? base : (existing as LeftEntity[]);
}

/**
 * Sol panelde renklendirilecek etkin terim listesini üretir:
 * proje düzeyindeki `leftEntities` listesini korur ve sağ paneldeki `pronunciations`
 * kelimelerini de (henüz listede olmayanlara ayrı renkler vererek) ekler.
 */
export function resolveLeftEntities(
  leftEntities?: readonly LeftEntity[],
  pronunciations?: Record<string, string>,
): LeftEntity[] {
  const base = leftEntities ?? [];
  const pronKeys = pronunciations ? Object.keys(pronunciations) : [];
  if (!pronKeys.length) return base.length ? [...base] : [];
  return mergeLeftEntities(base, pronKeys);
}

interface CompiledEntityMatcher {
  re: RegExp;
  byKey: Map<string, { term: string; colorIdx: number }>;
}

const matcherCache = new WeakMap<readonly LeftEntity[], CompiledEntityMatcher | null>();

function compileEntityMatcher(entities: readonly LeftEntity[]): CompiledEntityMatcher | null {
  if (matcherCache.has(entities)) return matcherCache.get(entities) ?? null;

  const byKey = new Map<string, { term: string; colorIdx: number; folded: string }>();
  for (const e of entities) {
    const folded = entityKey(e.term);
    if (folded.length < 2 || byKey.has(folded)) continue;
    byKey.set(folded, { term: e.term.trim(), colorIdx: normalizeColorIdx(e.colorIdx), folded });
  }

  if (!byKey.size) {
    matcherCache.set(entities, null);
    return null;
  }

  // En uzun terim önce eşleşir ("Steve Vai" > "Steve" / "Vai", "Claude Code" > "Claude").
  const sorted = [...byKey.values()].sort((a, b) => b.folded.length - a.folded.length);
  const pattern = sorted.map((e) => esc(e.folded)).join("|");
  const re = new RegExp(pattern, "gu");

  const lookup = new Map<string, { term: string; colorIdx: number }>();
  for (const e of sorted) lookup.set(e.folded, { term: e.term, colorIdx: e.colorIdx });

  const compiled: CompiledEntityMatcher = { re, byKey: lookup };
  matcherCache.set(entities, compiled);
  return compiled;
}

/**
 * Düz metinde tüm özel isim / yabancı terim eşleşmelerini bulur:
 * - Türkçe büyük/küçük harf duyarsız (`İ/i`, `I/ı`)
 * - Unicode kelime sınırları (`[\p{L}\p{N}_]`)
 * - Türkçe kesme işaretli ek uyumlu (`Steve Vai'nin` → yalnızca `Steve Vai` vurgulanır)
 * - En uzun eşleşme öncelikli (çok kelimeli adlar tek renkli aralık olarak eşleşir)
 */
export function findEntityRangesInText(text: string, entities: readonly LeftEntity[]): EntityMatch[] {
  if (!text || !entities.length) return [];
  const compiled = compileEntityMatcher(entities);
  if (!compiled) return [];

  const { folded: rawFolded, starts, ends } = foldTr(text);
  const folded = normalizeApostrophes(rawFolded);
  const { re, byKey } = compiled;
  re.lastIndex = 0;

  const out: EntityMatch[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(folded)) !== null) {
    const matched = m[0];
    if (!matched) {
      re.lastIndex++;
      continue;
    }
    const fStart = m.index;
    const fEnd = fStart + matched.length;
    const start = starts[fStart];
    const end = ends[fEnd - 1];

    // Kelime ortasında eşleşmeyi reddet; atlanan iç eşleşmeler için bir karakter ileri sar.
    if ((start > 0 && WORD_CHAR.test(text[start - 1])) || (end < text.length && WORD_CHAR.test(text[end]))) {
      re.lastIndex = fStart + 1;
      continue;
    }

    const entry = byKey.get(matched);
    if (!entry) continue;
    out.push({ start, end, term: entry.term, colorIdx: entry.colorIdx });
  }
  return out;
}

/** Segmentlerden çıkarım için hafif metin parçaları oluşturur. */
function segmentBlocks(segments: readonly Segment[]): string[] {
  const blocks: string[] = [];
  for (const s of segments) {
    const title = s.title.trim();
    const paras = paragraphsOf(s.text);
    const body = [title, ...paras].filter(Boolean).join("\n");
    if (body) blocks.push(body);
  }
  const chunks: string[] = [];
  let cur = "";
  for (const b of blocks) {
    if (cur && cur.length + b.length + 2 > MAX_EXTRACT_CHUNK_CHARS) {
      chunks.push(cur);
      cur = b.slice(0, MAX_EXTRACT_CHUNK_CHARS);
      if (chunks.length >= MAX_EXTRACT_CHUNKS) break;
    } else {
      cur = cur ? `${cur}\n\n${b}` : b.slice(0, MAX_EXTRACT_CHUNK_CHARS);
    }
  }
  if (cur && chunks.length < MAX_EXTRACT_CHUNKS) chunks.push(cur);
  return chunks;
}

export function buildLeftEntitiesMessage(body: string, existingTerms?: readonly string[]): string {
  if (!existingTerms?.length) return `Kaynak metin:\n\n${body}`;
  const list = existingTerms.slice(0, 120).join(", ");
  return `Zaten bilinen terimler (bunları tekrar döndürme): ${list}\n\nKaynak metin:\n\n${body}`;
}

/**
 * İşlenmiş sol panel metninden özel isimleri ve yabancı terimleri arka planda hafif bir AI çağrısıyla çıkarır.
 * Hata durumunda çağıran sessizce yoksayabilir; ana metin işleme hattını engellemez.
 */
export function extractLeftEntities(
  segments: readonly Segment[],
  settings: Settings,
  opts?: { existingTerms?: readonly string[]; deps?: Partial<LeftEntityExtractDeps> },
): LeftEntityExtractionRun {
  const chat = opts?.deps?.chat ?? streamChat;
  let cancelled = false;
  let cancelCur: (() => void) | null = null;

  const promise = (async () => {
    const chunks = segmentBlocks(segments);
    if (!chunks.length) return [];

    const collected: string[] = [];
    const seen = new Set<string>();
    const skip: string[] = [];
    for (const raw of opts?.existingTerms ?? []) {
      const k = entityKey(raw);
      if (k && !seen.has(k)) {
        seen.add(k);
        skip.push(raw);
      }
    }

    for (const chunk of chunks) {
      if (cancelled) throw new Error("İptal edildi");
      const h = chat({
        ai: settings,
        model: modelForTask(settings, "entities"),
        system: LEFT_ENTITIES_PROMPT,
        user: buildLeftEntitiesMessage(chunk, skip),
        temperature: 0.1,
      });
      cancelCur = h.cancel;
      const text = await h.done;
      cancelCur = null;
      for (const term of parseLeftEntities(text)) {
        const k = entityKey(term);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        collected.push(term);
        skip.push(term);
      }
    }
    return collected;
  })();

  return {
    promise,
    cancel: () => {
      cancelled = true;
      cancelCur?.();
    },
  };
}
