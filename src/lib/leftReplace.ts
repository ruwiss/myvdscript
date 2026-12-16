import { entityKey, normalizeColorIdx, resolveLeftEntities } from "./leftEntities";
import { findMatchesInText } from "./paneSearch";
import type { Insight, LeftEntity, Project, Segment, Source } from "./types";

export interface TextEditSpan {
  start: number;
  end: number;
  len: number;
}

export interface ReplaceTextResult {
  text: string;
  count: number;
  edits: TextEditSpan[];
}

export interface LeftMatchCount {
  /** Tüm kaynakların görünen segment başlık ve paragraflarındaki eşleşme sayısı. */
  segmentCount: number;
  /** Tüm kaynakların ham altyazılarındaki (`transcriptRaw`) eşleşme sayısı. */
  rawCount: number;
  /** Toplam eşleşme (`segmentCount + rawCount`). */
  total: number;
  /** Görünen metinde en az bir eşleşme bulunan kaynak sekmesi sayısı. */
  segmentSourceCount: number;
  /** Görünen veya ham metinde en az bir eşleşme bulunan toplam kaynak sayısı. */
  sourceCount: number;
}

export interface LeftReplaceResult {
  project: Project;
  segmentCount: number;
  rawCount: number;
  totalCount: number;
  sourceCount: number;
  updatedEntities: number;
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

/**
 * Türkçe büyük/küçük harf duyarsız (`İ/i`, `I/ı`) olarak metindeki tüm örtüşmeyen
 * `find` eşleşmelerini `replacement` ile değiştirir.
 */
export function replaceTextTr(text: string, find: string, replacement: string): ReplaceTextResult {
  if (!text || !find) return { text, count: 0, edits: [] };
  const matches = findMatchesInText(text, find);
  if (!matches.length) return { text, count: 0, edits: [] };

  const edits: TextEditSpan[] = [];
  let out = "";
  let pos = 0;
  for (const m of matches) {
    out += text.slice(pos, m.start) + replacement;
    edits.push({ start: m.start, end: m.end, len: replacement.length });
    pos = m.end;
  }
  out += text.slice(pos);
  return { text: out, count: matches.length, edits };
}

function mapStartOffset(at: number, edits: readonly TextEditSpan[]): number {
  let delta = 0;
  for (const e of edits) {
    if (at <= e.start) break;
    if (at < e.end) return e.start + delta;
    delta += e.len - (e.end - e.start);
  }
  return at + delta;
}

function mapEndOffset(at: number, edits: readonly TextEditSpan[]): number {
  let delta = 0;
  for (const e of edits) {
    if (at <= e.start) break;
    if (at <= e.end) return e.start + delta + e.len;
    delta += e.len - (e.end - e.start);
  }
  return at + delta;
}

/**
 * Çok kelimeli değişimde (ör. "Steve Vai" → "Steve Way") ortak ön/son kelimeleri ayırıp
 * yalnızca değişen parçayı döndürür ("Vai" → "Way"). Tekil terim olarak kayıtlı özel adların
 * rengini korumak için kullanılır.
 */
function extractWordDiff(find: string, replacement: string): { oldDiff: string; newDiff: string } | null {
  const a = find.trim().split(/\s+/).filter(Boolean);
  const b = replacement.trim().split(/\s+/).filter(Boolean);
  if (a.length < 2 || b.length < 2) return null;

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && entityKey(a[prefix]) === entityKey(b[prefix])) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    entityKey(a[a.length - 1 - suffix]) === entityKey(b[b.length - 1 - suffix])
  ) {
    suffix++;
  }
  if (prefix === 0 && suffix === 0) return null;
  const oldDiff = a.slice(prefix, a.length - suffix).join(" ").trim();
  const newDiff = b.slice(prefix, b.length - suffix).join(" ").trim();
  if (!oldDiff || !newDiff) return null;
  return { oldDiff, newDiff };
}

/**
 * Metin değiştirme sonrası özel isim / yabancı terim listesini günceller:
 * - Tam eşleşen veya alt dize olarak `find` içeren tüm terimler (ör. `Steve Vai` içinde `Vai` → `Way`
 *   ⇒ `Steve Way`) yerinde güncellenir ve **birebir aynı `colorIdx`** korunur.
 * - Çok kelimeli değişimde (`Steve Vai` → `Steve Way`) yalnızca değişen sözcük (`Vai`) terim
 *   olarak kayıtlıysa o da `Way` olarak güncellenir ve aynı `colorIdx` korunur.
 * - İlgisiz hiçbir terimin rengi veya sırası değişmez.
 */
export function updateEntitiesOnReplace(
  entities: readonly LeftEntity[],
  find: string,
  replacement: string,
): { entities: LeftEntity[]; updatedCount: number } {
  if (!entities.length || !find) return { entities: [...entities], updatedCount: 0 };

  const wordDiff = extractWordDiff(find, replacement);
  const diffOldKey = wordDiff ? entityKey(wordDiff.oldDiff) : "";
  const out: LeftEntity[] = [];
  const seen = new Set<string>();
  let updatedCount = 0;

  for (const item of entities) {
    const colorIdx = normalizeColorIdx(item.colorIdx);
    let nextTerm = item.term;
    let changed = false;

    const direct = replaceTextTr(item.term, find, replacement);
    if (direct.count > 0) {
      nextTerm = direct.text.replace(/\s+/g, " ").trim();
      changed = true;
    } else if (
      wordDiff &&
      diffOldKey &&
      entityKey(item.term) === diffOldKey &&
      findMatchesInText(replacement, item.term).length === 0
    ) {
      nextTerm = wordDiff.newDiff;
      changed = true;
    }

    if (changed) {
      updatedCount++;
      // Silme işlemi terimi boş ya da geçersiz bıraktıysa yalnızca bu girdiyi düşür.
      if (nextTerm.length < 2 || !/\p{L}/u.test(nextTerm)) continue;
    }

    const key = entityKey(nextTerm);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ term: nextTerm, colorIdx });
  }

  return { entities: out, updatedCount };
}

/** Projedeki tüm sol panel metinlerinde `find` için Türkçe büyük/küçük harf duyarsız eşleşme sayısını hesaplar. */
export function countLeftMatches(project: Pick<Project, "sources">, find: string): LeftMatchCount {
  if (!find) return { segmentCount: 0, rawCount: 0, total: 0, segmentSourceCount: 0, sourceCount: 0 };
  let segmentCount = 0;
  let rawCount = 0;
  let segmentSourceCount = 0;
  let sourceCount = 0;

  for (const src of project.sources) {
    let srcSeg = 0;
    for (const seg of src.segments) {
      srcSeg += findMatchesInText(seg.title, find).length;
      const parts = seg.text.split(/(\n{2,})/);
      for (let i = 0; i < parts.length; i += 2) {
        const para = parts[i].replace(/\n/g, " ").trim();
        if (!para) continue;
        srcSeg += findMatchesInText(para, find).length;
      }
    }
    const srcRaw = src.transcriptRaw ? findMatchesInText(src.transcriptRaw, find).length : 0;
    segmentCount += srcSeg;
    rawCount += srcRaw;
    if (srcSeg > 0) segmentSourceCount++;
    if (srcSeg > 0 || srcRaw > 0) sourceCount++;
  }

  return {
    segmentCount,
    rawCount,
    total: segmentCount + rawCount,
    segmentSourceCount,
    sourceCount,
  };
}

function replaceInSource(
  source: Source,
  find: string,
  replacement: string,
): { source: Source; segmentCount: number; rawCount: number } {
  let segmentCount = 0;
  const hasNewline = /[\r\n]/.test(find + replacement);
  const paraEditMap = new Map<string, { edits: TextEditSpan[]; newText: string }>();

  let segsChanged = false;
  const nextSegments: Segment[] = source.segments.map((seg) => {
    const titleRes = replaceTextTr(seg.title, find, replacement);
    let segHits = titleRes.count;

    const parts = seg.text.split(/(\n{2,})/);
    const localParaEdits = new Map<number, { edits: TextEditSpan[]; newText: string }>();
    let paraIdx = 0;
    let textChanged = false;

    for (let i = 0; i < parts.length; i += 2) {
      const normalizedPara = parts[i].replace(/\n/g, " ").trim();
      if (!normalizedPara) continue;
      const thisPara = paraIdx++;
      const pRes = replaceTextTr(normalizedPara, find, replacement);
      if (pRes.count > 0) {
        parts[i] = pRes.text;
        segHits += pRes.count;
        textChanged = true;
        const info = { edits: pRes.edits, newText: pRes.text };
        localParaEdits.set(thisPara, info);
        paraEditMap.set(`${seg.id}:${thisPara}`, info);
      }
    }

    if (segHits === 0) return seg;
    segmentCount += segHits;
    segsChanged = true;

    const nextText = textChanged ? parts.join("") : seg.text;
    let nextMarks = seg.marks;
    if (textChanged && seg.marks?.length) {
      if (hasNewline) {
        nextMarks = undefined;
      } else {
        nextMarks = seg.marks.map((m) => {
          const info = localParaEdits.get(m.para);
          if (!info) return m;
          return { ...m, start: clamp(mapStartOffset(m.start, info.edits), 0, info.newText.length) };
        });
      }
    }

    return {
      ...seg,
      title: titleRes.text,
      text: nextText,
      ...(nextMarks !== seg.marks ? { marks: nextMarks } : {}),
    };
  });

  const rawRes = source.transcriptRaw ? replaceTextTr(source.transcriptRaw, find, replacement) : { text: source.transcriptRaw, count: 0, edits: [] };

  let insightsChanged = false;
  const nextInsights: Insight[] = source.insights.map((ins) => {
    const info = paraEditMap.get(`${ins.segmentId}:${ins.para}`);
    if (info && !hasNewline) {
      const start = clamp(mapStartOffset(ins.start, info.edits), 0, info.newText.length);
      const end = clamp(mapEndOffset(ins.end, info.edits), start, info.newText.length);
      const quote = end > start ? info.newText.slice(start, end) : replaceTextTr(ins.quote, find, replacement).text;
      if (start !== ins.start || end !== ins.end || quote !== ins.quote) {
        insightsChanged = true;
        return { ...ins, start, end, quote };
      }
      return ins;
    }
    const qRes = replaceTextTr(ins.quote, find, replacement);
    if (qRes.count > 0) {
      insightsChanged = true;
      return { ...ins, quote: qRes.text };
    }
    return ins;
  });

  if (!segsChanged && rawRes.count === 0 && !insightsChanged) {
    return { source, segmentCount: 0, rawCount: 0 };
  }

  return {
    source: {
      ...source,
      segments: segsChanged ? nextSegments : source.segments,
      transcriptRaw: rawRes.count > 0 ? rawRes.text : source.transcriptRaw,
      insights: insightsChanged ? nextInsights : source.insights,
    },
    segmentCount,
    rawCount: rawRes.count,
  };
}

/**
 * Projedeki TÜM sol panel metinlerinde (tüm kaynak sekmeleri: videolar, anlaşılır kopyalar,
 * Birleşik Script — segment başlıkları, paragraflar, zaman işaretleri, açıklama alıntıları ve
 * ham altyazılar) Türkçe büyük/küçük harf duyarsız toplu değiştirme yapar ve renklendirilmiş
 * özel isimlerin renklerini birebir korur.
 */
export function applyLeftReplace(project: Project, find: string, replacement: string): LeftReplaceResult {
  if (!find) {
    return { project, segmentCount: 0, rawCount: 0, totalCount: 0, sourceCount: 0, updatedEntities: 0 };
  }

  let segmentCount = 0;
  let rawCount = 0;
  let sourceCount = 0;
  let sourcesChanged = false;

  const nextSources = project.sources.map((src) => {
    const r = replaceInSource(src, find, replacement);
    if (r.segmentCount > 0 || r.rawCount > 0) {
      segmentCount += r.segmentCount;
      rawCount += r.rawCount;
      sourceCount++;
      sourcesChanged = true;
      return r.source;
    }
    return src;
  });

  const totalCount = segmentCount + rawCount;
  if (totalCount === 0) {
    return { project, segmentCount: 0, rawCount: 0, totalCount: 0, sourceCount: 0, updatedEntities: 0 };
  }

  // Sağ panel okunuşlarından gelen terimler de renkliyse, değişim onlara dokunuyorsa
  // renk indekslerini koruyarak proje düzeyindeki `leftEntities` içine sabitle.
  const baseEntities = project.leftEntities ?? [];
  const resolved = resolveLeftEntities(project.leftEntities, project.pronunciations);
  const baseKeys = new Set(baseEntities.map((e) => entityKey(e.term)));
  const resolvedCheck = updateEntitiesOnReplace(resolved, find, replacement);
  const baseCheck = updateEntitiesOnReplace(baseEntities, find, replacement);

  const pronOnlyAffected =
    resolved.length > baseEntities.length &&
    resolved.some((e) => !baseKeys.has(entityKey(e.term))) &&
    resolvedCheck.updatedCount > baseCheck.updatedCount;

  const nextEntities = pronOnlyAffected
    ? resolvedCheck.entities
    : baseCheck.updatedCount > 0
      ? baseCheck.entities
      : project.leftEntities;
  const updatedEntities = pronOnlyAffected ? resolvedCheck.updatedCount : baseCheck.updatedCount;

  const nextProject: Project = {
    ...project,
    sources: sourcesChanged ? nextSources : project.sources,
    ...(nextEntities !== project.leftEntities ? { leftEntities: nextEntities } : {}),
  };

  return {
    project: nextProject,
    segmentCount,
    rawCount,
    totalCount,
    sourceCount,
    updatedEntities,
  };
}
