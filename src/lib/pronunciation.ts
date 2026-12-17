import type { Node as PMNode } from "@tiptap/pm/model";
import { modelForTask } from "./ai";
import { streamChat } from "./api";
import { PRONUNCIATION_PROMPT } from "./prompts";
import { NOTE_MARK } from "./scriptPlace";
import type { Settings } from "./types";

/** Yabancı kelime → Türkçe okunuş eşlemesi (proje verisinde belgeden ayrı saklanır). */
export type PronunciationMap = Record<string, string>;

export interface TextMatch {
  start: number;
  end: number;
  key: string;
  reading: string;
  matched: string;
}

export interface DocDecorationSpec {
  from: number;
  to: number;
  key: string;
  reading: string;
  /** Aynı eşleşme biçim (ör. kalın) sınırından bölünürse okunuş rozeti yalnızca son parçada gösterilir. */
  isLastPart: boolean;
}

export interface PronunciationRun {
  promise: Promise<PronunciationMap>;
  cancel: () => void;
}

export interface TokenInfo {
  token: string;
  base: string;
  atSentenceStart: boolean;
  hasApostropheSuffix: boolean;
}

const GAP = "\uFFFC";
const WORD_CHAR = /[\p{L}\p{N}_]/u;
const MAX_READING_LEN = 60;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Sondaki Türkçe kesme işaretli eki ayırır ("Nvidia'nın" → "Nvidia", "O'Reilly" korunur). */
export function stripTurkishSuffix(word: string): string {
  const m = /^(.{2,})[’']([a-zçğıöşü]+)$/u.exec(word);
  if (m) return m[1];
  const mUpper = /^([A-ZÇĞİÖŞÜ0-9.+/#-]{2,})[’']([A-ZÇĞİÖŞÜ]+)$/u.exec(word);
  if (mUpper) return mUpper[1];
  return word;
}

/**
 * Kısa tamamı büyük harfli kısaltmalar (AI, IT, US, API, GPU, C++…) büyük/küçük harfe duyarlı eşleşir;
 * böylece "IT" Türkçe "it" kelimesiyle veya "US" "us" ile çakışmaz.
 */
export function isCaseSensitiveKey(key: string): boolean {
  return key.length <= 6 && /[A-Z]/.test(key) && !/[a-zçğıöşü]/u.test(key);
}

/** Tek bir kelime/okunuş çiftini temizler ve doğrular; geçersiz ya da gereksizse null döner. */
export function normalizePronunciationEntry(rawKey: string, rawReading: string): [string, string] | null {
  if (typeof rawKey !== "string" || typeof rawReading !== "string") return null;
  if (/[\r\n\t]/.test(rawKey) || /[\r\n\t]/.test(rawReading)) return null;
  let key = rawKey.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").replace(/\s+/g, " ").trim();
  key = stripTurkishSuffix(key);
  let reading = rawReading.trim().replace(/^\((.+)\)$/, "$1").replace(/\s+/g, " ").trim();
  if (!key || !reading) return null;
  if (key.length < 2 || reading.length > MAX_READING_LEN) return null;
  if (key.toLowerCase() === reading.toLowerCase()) return null;
  if (!/[\p{L}]/u.test(key) || !/[\p{L}]/u.test(reading)) return null;
  return [key, reading];
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Metindeki son dengeli JSON nesnesini veya dizisini çıkarır. */
function extractBalancedJson(text: string): unknown {
  const candidates: string[] = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fm: RegExpExecArray | null;
  while ((fm = fenceRe.exec(text)) !== null) candidates.push(fm[1].trim());
  candidates.push(text.trim());

  const firstObj = text.indexOf("{");
  const lastObj = text.lastIndexOf("}");
  if (firstObj >= 0 && lastObj > firstObj) candidates.push(text.slice(firstObj, lastObj + 1));

  // Metin içinde birden çok {...} bloğu varsa sondan başa dengeli blokları dene.
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] !== "}") continue;
    let depth = 0;
    let inStr = false;
    let escape = false;
    for (let j = i; j >= 0; j--) {
      const ch = text[j];
      if (inStr) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "}") depth++;
      else if (ch === "{") {
        depth--;
        if (depth === 0) {
          candidates.push(text.slice(j, i + 1));
          break;
        }
      }
    }
    if (candidates.length > 8) break;
  }

  for (const c of candidates) {
    if (!c) continue;
    const parsed = tryParseJson(c);
    if (parsed && typeof parsed === "object") return parsed;
  }
  return null;
}

/** Model yanıtından `{ kelime: TürkçeOkunuş }` eşlemesini ayıklar. */
export function parsePronunciations(text: string): PronunciationMap {
  const out: PronunciationMap = {};
  const seenLower = new Set<string>();
  const parsed = extractBalancedJson(text);
  if (!parsed || typeof parsed !== "object") return out;

  const push = (k: unknown, v: unknown) => {
    if (typeof k !== "string" || typeof v !== "string") return;
    const norm = normalizePronunciationEntry(k, v);
    if (!norm) return;
    const [key, reading] = norm;
    const low = key.toLowerCase();
    if (seenLower.has(low)) return;
    seenLower.add(low);
    out[key] = reading;
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === "object") {
        const o = item as Record<string, unknown>;
        push(o.word ?? o.kelime ?? o.term, o.reading ?? o.okunus ?? o.okunuş ?? o.pronunciation ?? o.tr);
      }
    }
    return out;
  }

  const obj = parsed as Record<string, unknown>;
  // Model bazen {"okunuslar": {...}} veya {"pronunciations": {...}} diye sarabilir.
  const wrapped = obj.pronunciations ?? obj.okunuslar ?? obj.okunuşlar ?? obj.kelimeler ?? obj.words;
  if (wrapped && typeof wrapped === "object") {
    if (Array.isArray(wrapped)) {
      for (const item of wrapped) {
        if (item && typeof item === "object") {
          const o = item as Record<string, unknown>;
          push(o.word ?? o.kelime ?? o.term, o.reading ?? o.okunus ?? o.okunuş ?? o.pronunciation ?? o.tr);
        }
      }
      return out;
    }
    for (const [k, v] of Object.entries(wrapped as Record<string, unknown>)) push(k, v);
    return out;
  }

  for (const [k, v] of Object.entries(obj)) push(k, v);
  return out;
}

/**
 * Yeni AI sonuçlarını mevcut eşlemeyle birleştirir: kullanıcının mevcut/düzenlediği girdileri
 * ve yoksaydığı kelimeleri korur.
 */
export function mergePronunciations(
  existing: PronunciationMap,
  incoming: PronunciationMap,
  ignored: readonly string[] = [],
): PronunciationMap {
  const existingLower = new Set(Object.keys(existing).map((k) => k.toLowerCase()));
  const ignoredLower = new Set(ignored.map((k) => k.toLowerCase()));
  let changed = false;
  const next: PronunciationMap = { ...existing };
  for (const [rawKey, rawVal] of Object.entries(incoming)) {
    const norm = normalizePronunciationEntry(rawKey, rawVal);
    if (!norm) continue;
    const [key, reading] = norm;
    const low = key.toLowerCase();
    if (existingLower.has(low) || ignoredLower.has(low)) continue;
    next[key] = reading;
    existingLower.add(low);
    changed = true;
  }
  return changed ? next : existing;
}

interface CompiledMatcher {
  re: RegExp;
  exact: Map<string, { key: string; reading: string }>;
  lower: Map<string, { key: string; reading: string }>;
}

const matcherCache = new WeakMap<PronunciationMap, CompiledMatcher | null>();

function compileMatcher(map: PronunciationMap): CompiledMatcher | null {
  if (matcherCache.has(map)) return matcherCache.get(map) ?? null;
  const entries: { key: string; reading: string }[] = [];
  for (const [k, v] of Object.entries(map)) {
    const key = k.trim();
    const reading = v.trim();
    if (!key || !reading) continue;
    entries.push({ key, reading });
  }
  if (!entries.length) {
    matcherCache.set(map, null);
    return null;
  }
  // En uzun anahtar önce eşleşir ("Claude Code" > "Claude", "Next.js" > "Next").
  entries.sort((a, b) => b.key.length - a.key.length);
  const exact = new Map<string, { key: string; reading: string }>();
  const lower = new Map<string, { key: string; reading: string }>();
  for (const e of entries) {
    if (isCaseSensitiveKey(e.key)) {
      if (!exact.has(e.key)) exact.set(e.key, e);
    } else {
      const low = e.key.toLowerCase();
      if (!lower.has(low)) lower.set(low, e);
    }
  }
  const pattern = entries.map((e) => esc(e.key)).join("|");
  const re = new RegExp(`(${pattern})(?:[’'][a-zçğıöşü]+|[’'][A-ZÇĞİÖŞÜ]+)?`, "giu");
  const compiled: CompiledMatcher = { re, exact, lower };
  matcherCache.set(map, compiled);
  return compiled;
}

/**
 * Düz metinde okunuş eşleşmelerini Unicode kelime sınırları ve Türkçe kesme işaretli ekleriyle bulur.
 * Örn. "Nvidia'nın" → eşleşme aralığı tüm "Nvidia'nın" sözcüğünü kapsar, anahtar "Nvidia" olur.
 */
export function findPronunciationRangesInText(text: string, map: PronunciationMap): TextMatch[] {
  const compiled = compileMatcher(map);
  if (!compiled || !text) return [];
  const { re, exact, lower } = compiled;
  re.lastIndex = 0;
  const out: TextMatch[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const full = m[0];
    const base = m[1];
    const start = m.index;
    const end = start + full.length;
    if (start > 0 && WORD_CHAR.test(text[start - 1])) continue;
    if (end < text.length && WORD_CHAR.test(text[end])) continue;
    const entry = exact.get(base) ?? lower.get(base.toLowerCase());
    if (!entry) continue;
    // Metinde hemen ardından zaten aynı okunuş parantez içinde yazılmışsa tekrar gösterme.
    const after = /^\s*\(\s*([^)]+)\s*\)/.exec(text.slice(end));
    if (after && after[1].trim().toLowerCase() === entry.reading.toLowerCase()) continue;
    out.push({ start, end, key: entry.key, reading: entry.reading, matched: full });
  }
  return out;
}

/**
 * ProseMirror belgesinde okunuş dekorasyonu uygulanacak aralıkları çıkarır.
 * Kod blokları (`codeBlock`) ve seslendirilmeyen AI notları (`scriptNote`) atlanır.
 */
export function findPronunciationDecorationSpecs(doc: PMNode, map: PronunciationMap): DocDecorationSpec[] {
  if (!compileMatcher(map)) return [];
  const specs: DocDecorationSpec[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "codeBlock") return false;
    if (!node.isTextblock) return true;
    let text = "";
    const posMap: number[] = [];
    const skip: boolean[] = [];
    const childIdx: number[] = [];
    let ci = 0;
    node.forEach((child, offset) => {
      const at = pos + 1 + offset;
      const idx = ci++;
      if (child.isText) {
        const isNote = child.marks.some((m) => m.type.name === NOTE_MARK);
        const t = child.text ?? "";
        for (let i = 0; i < t.length; i++) {
          posMap.push(at + i);
          skip.push(isNote);
          childIdx.push(idx);
        }
        text += t;
      } else {
        text += GAP;
        posMap.push(-1);
        skip.push(true);
        childIdx.push(-1);
      }
    });
    if (!text) return false;
    for (const m of findPronunciationRangesInText(text, map)) {
      let valid = true;
      for (let k = m.start; k < m.end; k++) {
        if (posMap[k] < 0 || skip[k]) {
          valid = false;
          break;
        }
      }
      if (!valid) continue;
      // Eşleşme birden çok text düğümüne (ör. **Nvidia**'nın) yayılıyorsa ::after yalnız son parçaya konur.
      let segStart = m.start;
      for (let k = m.start + 1; k <= m.end; k++) {
        const endOfMatch = k === m.end;
        const switched = endOfMatch || childIdx[k] !== childIdx[segStart];
        if (switched) {
          specs.push({
            from: posMap[segStart],
            to: posMap[k - 1] + 1,
            key: m.key,
            reading: m.reading,
            isLastPart: endOfMatch,
          });
          segStart = k;
        }
      }
    }
    return false;
  });
  return specs;
}

/** Belgeden seslendirilecek metin paragraflarını çıkarır (kod bloğu ve AI notu hariç). */
export function extractSpokenParagraphs(doc: PMNode): string[] {
  const out: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === "codeBlock") return false;
    if (!node.isTextblock) return true;
    let text = "";
    node.forEach((child) => {
      if (child.isText) {
        if (!child.marks.some((m) => m.type.name === NOTE_MARK)) text += child.text ?? "";
      } else {
        text += " ";
      }
    });
    const clean = text.replace(/\s+/g, " ").trim();
    if (/[\p{L}]/u.test(clean)) out.push(clean);
    return false;
  });
  return out;
}

/** Yazıldığı gibi okunan yaygın Türkçe ve yerleşik kelimeler (otomatik tetiklemeyi gereksiz çalıştırmaz). */
const COMMON_TR_WORDS = new Set([
  "ve", "bir", "bu", "da", "de", "ile", "ama", "gibi", "daha", "var", "yok", "ne", "ki", "mi",
  "ben", "sen", "biz", "siz", "her", "hep", "olarak", "kadar", "ise", "ya", "veya", "hem", "bile",
  "yani", "burada", "zaman", "yeni", "eski", "ilk", "son", "video", "internet", "telefon", "sistem",
  "model", "program", "proje", "normal", "link", "test", "kod", "ekran", "kanal", "platform",
  "kamera", "mikrofon", "ses", "metin", "not", "mod", "plan", "form", "marka", "firma", "teknik",
  "dijital", "medya", "sosyal", "veri", "dosya", "mobil", "oyun", "film", "haber", "spor", "tarih",
  "saat", "dakika", "saniye", "hafta", "sene", "ay", "ev", "para", "yer", "yol", "el", "ad", "isim",
  "soru", "cevap", "konu", "fikir", "bilgi", "sebep", "neden", "nerede", "kim", "kimin", "neyi",
  "buna", "bunu", "bunun", "onda", "onu", "onun", "bize", "bizi", "bizim", "size", "sizi", "sizin",
  "bana", "beni", "benim", "sana", "seni", "senin", "onlar", "onlara", "bunlar", "herkes", "kimse",
  "kendi", "az", "fazla", "eksik", "uzun", "iyi", "kolay", "zor", "basit", "net", "tam", "tek",
  "iki", "dort", "on", "bin", "milyon", "milyar", "evet", "tamam", "merhaba", "selam", "dostlar",
  "sonra", "hala", "zaten", "tabii", "tabi", "elbette", "mesela", "muhtemelen", "belki", "galiba",
  "sanki", "algoritma", "senaryo", "kategori", "liste", "seviye", "kalite", "detay", "analiz",
  "performans", "versiyon", "enerji", "teknoloji", "akademi", "ekonomi", "strateji", "problem",
  "standart", "otomatik", "manuel", "dinamik", "statik", "pratik", "teorik", "grafik", "efekt",
]);

/** Yabancı kökenli kelimelerde sık görülen, Türkçede bulunmayan harf örüntüleri. */
const FOREIGN_PATTERN =
  /(?:th|sh|ch|ph|gh|ck|wh|qu|oo|ee|ea|ou|ow|ew|aw|igh|tion|sion|ment$|ing$|ness$|able$|ible$|ware$|sync|bench|cloud|frame|stack|prompt|deploy|cache|queue|build|merge|branch|commit|debug|parse|token|agent|stream|thread|async|await|fetch|query|route|script|style|theme|render|server|client|docker|kernel|plugin|widget|layout|scroll|cursor|toggle|buffer|socket|packet|cipher|vector|tensor|matrix|shader|module|bundle|linter|schema|native|hybrid|remote|bridge|engine|driver|daemon|helper|runner|worker|loader|parser|router|logger|metric|studio|copilot|claude|gemini|openai|nvidia|python|github|google|chrome|safari|vercel|stripe|svelte|angular|flutter|kotlin|laravel|django|spring|ubuntu|debian|fedora|alpine|apache|oracle|amazon|reddit|twitch|tiktok|spotify|netflix|discord|notion|linear|canva|figma|blender|unity|unreal|kubernetes|typescript|javascript|anthropic)/i;

const TOKEN_RE = /[A-Za-z0-9çğıöşüÇĞİÖŞÜ]+(?:[.+/#-][A-Za-z0-9çğıöşüÇĞİÖŞÜ]+)*(?:\+\+|#)?(?:[’'][a-zçğıöşüA-ZÇĞİÖŞÜ]+)?/gu;

/** Bir paragrafı sözcüklere ayırır ve cümle başı / kesme işaretli ek bilgilerini çıkarır. */
export function tokenizeWords(text: string): TokenInfo[] {
  const out: TokenInfo[] = [];
  let m: RegExpExecArray | null;
  TOKEN_RE.lastIndex = 0;
  while ((m = TOKEN_RE.exec(text)) !== null) {
    const token = m[0];
    const before = text.slice(0, m.index).trimEnd();
    const atSentenceStart = !before || /[.!?:…—–\-•\n]$/.test(before);
    const base = stripTurkishSuffix(token);
    out.push({ token, base, atSentenceStart, hasApostropheSuffix: base !== token });
  }
  return out;
}

/**
 * Otomatik arka plan AI çağrısı için "yabancı görünümlü" sözcük sezgiseli.
 * Amaç: sıradan Türkçe yazarken gereksiz API çağrısı yapmamak, yabancı terim/marka/kısaltma
 * geçince otomatik tetiklemek (elle Yenile ise tüm metni tarar).
 */
export function isForeignCandidate(tok: TokenInfo): boolean {
  const w = tok.base;
  if (w.length < 2) return false;
  if (/^\d+(?:[.,/:-]\d+)*$/.test(w)) return false;
  // Yalnız Türkçeye özgü harfler (ğ, ş, ı, İ) barındıran sözcükler Türkçedir.
  if (/[ğşıİĞŞ]/.test(w)) return false;
  const low = w.toLowerCase();
  if (COMMON_TR_WORDS.has(low)) return false;

  // 1) Türk alfabesinde olmayan harfler (q, w, x)
  if (/[qwx]/i.test(w)) return true;
  // 2) Teknik noktalama (Next.js, C++, C#, CI/CD, yt-dlp, GPT-4o)
  if (/[.+/#]/.test(w) && /[A-Za-z]/.test(w)) return true;
  if (/-/.test(w) && /[A-Za-z]/.test(w) && /^[A-Za-z0-9-]+$/.test(w)) return true;
  // 3) CamelCase / PascalCase iç büyük harf (TypeScript, OpenAI, GitHub, iPhone, macOS)
  if (/[a-z][A-Z]/.test(w) || /[A-Z]{2,}[a-z]/.test(w)) return true;
  // 4) Tamamı büyük harfli kısaltma (AI, API, CLI, GPU, LLM, MCP, SQL…)
  if (w.length >= 2 && w.length <= 6 && /^[A-Z][A-Z0-9]+$/.test(w)) return true;
  // 5) Yalnız ASCII harf/rakamdan oluşan kelimeye kesme işaretiyle ek gelmişse (Nvidia'nın, Claude'u)
  if (tok.hasApostropheSuffix && /^[A-Za-z][A-Za-z0-9]*$/.test(w)) return true;
  // 6) Cümle ortasında büyük harfle başlayan ASCII özel ad (Claude, Nvidia, Docker, Figma…)
  if (!tok.atSentenceStart && /^[A-Z][a-z]{1,}$/.test(w)) return true;
  // 7) Türkçe dışı harf/ek örüntüleri (benchmark, middleware, cache, queue, streaming…)
  if (/^[A-Za-z]{3,}$/.test(w) && FOREIGN_PATTERN.test(w)) return true;
  return false;
}

/** Paragraflardaki tüm benzersiz kök kelimeleri (küçük harf) çıkarır (önbellek için). */
export function collectDocumentWords(paragraphs: string[]): string[] {
  const set = new Set<string>();
  for (const p of paragraphs) {
    for (const tok of tokenizeWords(p)) {
      if (tok.base.length >= 2) set.add(tok.base.toLowerCase());
    }
  }
  return [...set];
}

/**
 * Henüz kontrol edilmemiş yabancı görünümlü kelime içeren paragrafları seçer.
 * Önbellek sayesinde bilinen kelimeler için tekrar API çağrısı yapılmaz.
 */
export function findPendingParagraphs(
  paragraphs: string[],
  knownLower: ReadonlySet<string>,
): { paragraphs: string[]; candidates: string[]; wordsInPending: string[] } {
  const pending: string[] = [];
  const candSet = new Set<string>();
  const wordSet = new Set<string>();
  for (const p of paragraphs) {
    const tokens = tokenizeWords(p);
    const hits = tokens.filter((t) => isForeignCandidate(t) && !knownLower.has(t.base.toLowerCase()));
    if (!hits.length) continue;
    pending.push(p);
    for (const h of hits) candSet.add(h.base);
    for (const t of tokens) if (t.base.length >= 2) wordSet.add(t.base.toLowerCase());
  }
  return { paragraphs: pending, candidates: [...candSet], wordsInPending: [...wordSet] };
}

/** Paragrafları toplam uzunluğu `max` karakteri aşmayan parçalara ayırır. */
export function chunkParagraphs(paragraphs: string[], max: number): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const p of paragraphs) {
    if (cur.length && len + p.length > max) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(p);
    len += p.length + 2;
  }
  if (cur.length) out.push(cur);
  return out;
}

export function buildPronunciationMessage(paragraphs: string[], skipWords?: readonly string[]): string {
  const body = paragraphs.join("\n\n");
  if (!skipWords?.length) return `Senaryo metni:\n\n${body}`;
  const list = skipWords.slice(0, 120).join(", ");
  return `Zaten bilinen kelimeler (bunları tekrar döndürme): ${list}\n\nSenaryo metni:\n\n${body}`;
}

/** Verilen senaryo paragraflarını AI'a gönderip yabancı kelimelerin Türkçe okunuşlarını toplar. */
export function analyzePronunciations(
  paragraphs: string[],
  s: Settings,
  opts?: { skipWords?: readonly string[]; onProgress?: (done: number, total: number) => void },
): PronunciationRun {
  let cancelled = false;
  let cancelCur: (() => void) | null = null;
  const promise = (async () => {
    const clean = paragraphs.map((p) => p.trim()).filter(Boolean);
    if (!clean.length) return {};
    const chunks = chunkParagraphs(clean, Math.max(1500, s.chunkChars || 6000));
    let merged: PronunciationMap = {};
    const skip = new Set<string>(opts?.skipWords ?? []);
    opts?.onProgress?.(0, chunks.length);
    for (let i = 0; i < chunks.length; i++) {
      if (cancelled) throw new Error("İptal edildi");
      const h = streamChat({
        ai: s,
        model: modelForTask(s, "pronunciation"),
        system: PRONUNCIATION_PROMPT,
        user: buildPronunciationMessage(chunks[i], [...skip]),
        temperature: 0.1,
      });
      cancelCur = h.cancel;
      const text = await h.done;
      cancelCur = null;
      const found = parsePronunciations(text);
      merged = mergePronunciations(merged, found);
      for (const k of Object.keys(found)) skip.add(k);
      opts?.onProgress?.(i + 1, chunks.length);
    }
    return merged;
  })();
  return {
    promise,
    cancel: () => {
      cancelled = true;
      cancelCur?.();
    },
  };
}
