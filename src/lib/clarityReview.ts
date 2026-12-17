import type { Node as PMNode } from "@tiptap/pm/model";
import { streamChat } from "./api";
import { modelForTask } from "./ai";
import { CLARITY_REVIEW_PROMPT } from "./prompts";
import { NOTE_MARK } from "./scriptPlace";
import type { Settings } from "./types";

/** Senaryodaki bir metin bloğu (paragraf, başlık, liste maddesi…): düz metni ve her karakterin belge konumu. */
export interface Block {
  id: number;
  text: string;
  /** text[i] karakterinin belgedeki konumu; metin olmayan satır içi düğümler (resim, satır sonu) -1. */
  pos: number[];
  /** text[i] AI notu (seslendirilmeyen) içinde mi? */
  note: boolean[];
}

/** AI'ın önerdiği değişiklik: belgedeki [from, to) aralığı `replacement` ile değişecek. */
export interface Suggestion {
  id: string;
  from: number;
  to: number;
  original: string;
  replacement: string;
  reason: string;
}

/** Metin olmayan satır içi düğümlerin yer tutucusu (eşleşme bunların üzerinden geçemez). */
const GAP = "￼";

/** Belgedeki metin bloklarını sırasıyla çıkarır (boş ya da yalnız not olan bloklar atlanır). */
export function collectBlocks(doc: PMNode): Block[] {
  const out: Block[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let text = "";
    const map: number[] = [];
    const note: boolean[] = [];
    node.forEach((child, offset) => {
      const at = pos + 1 + offset;
      if (child.isText) {
        const isNote = child.marks.some((m) => m.type.name === NOTE_MARK);
        const t = child.text ?? "";
        for (let i = 0; i < t.length; i++) {
          map.push(at + i);
          note.push(isNote);
        }
        text += t;
      } else {
        text += GAP;
        map.push(-1);
        note.push(false);
      }
    });
    const spoken = text.split("").filter((c, i) => c !== GAP && !note[i]).join("");
    if (/[\p{L}\p{N}]/u.test(spoken)) out.push({ id: out.length + 1, text, pos: map, note });
    return false;
  });
  return out;
}

/** AI'a giden blok metni: resimler boşluk, notlar [NOT: …] olarak görünür (notlar değiştirilmemeli). */
export function blockPrompt(b: Block): string {
  let s = "";
  let inNote = false;
  for (let i = 0; i < b.text.length; i++) {
    if (b.note[i] !== inNote) {
      s += b.note[i] ? "[NOT: " : "]";
      inNote = b.note[i];
    }
    s += b.text[i] === GAP ? " " : b.text[i];
  }
  return inNote ? s + "]" : s;
}

/** Blokları toplam uzunluğu `max` karakteri aşmayan gruplara ayırır (blok bölünmez). */
export function chunkBlocks(blocks: Block[], max: number): Block[][] {
  const out: Block[][] = [];
  let cur: Block[] = [];
  let len = 0;
  for (const b of blocks) {
    if (cur.length && len + b.text.length > max) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(b);
    len += b.text.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const QUOTES: Record<string, string> = { "“": '"', "”": '"', "„": '"', "‘": "'", "’": "'", "…": "..." };
const normQ = (s: string) => s.replace(/[“”„‘’…]/g, (c) => QUOTES[c]);

/**
 * `find`'ın blok metnindeki yeri [başlangıç, bitiş). Önce birebir, sonra boşluk ve tırnak farklarını
 * yok sayarak aranır. Resim/not üzerinden geçen ya da bulunamayan eşleşme için null.
 */
export function locate(b: Block, find: string): [number, number] | null {
  const f = find.trim();
  if (!f) return null;
  let range: [number, number] | null = null;
  const i = b.text.indexOf(f);
  if (i >= 0) range = [i, i + f.length];
  else {
    // Tırnak normalleştirmesi uzunluğu değiştirebilir ("…" → "..."): yalnız aynı uzunlukta kalırsa kullanılır.
    const text = normQ(b.text).length === b.text.length ? normQ(b.text) : b.text;
    const words = normQ(f).split(/\s+/).filter(Boolean).map(esc);
    const m = new RegExp(words.join("\\s+")).exec(text);
    if (m) range = [m.index, m.index + m[0].length];
  }
  if (!range) return null;
  for (let k = range[0]; k < range[1]; k++) if (b.pos[k] < 0 || b.note[k]) return null;
  return range;
}

/** Model yanıtındaki öneri listesini ayıklar. */
export function parseReview(text: string): { id: number; find: string; replace: string; reason: string }[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let list: unknown;
  try {
    list = (JSON.parse(text.slice(start, end + 1)) as { oneriler?: unknown }).oneriler;
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap((x: any) => {
    const id = Number(x?.id);
    const find = typeof x?.bul === "string" ? x.bul : "";
    const replace = typeof x?.yerine === "string" ? x.yerine.trim() : "";
    const reason = typeof x?.neden === "string" ? x.neden.trim() : "";
    return Number.isFinite(id) && find.trim() && replace && find.trim() !== replace ? [{ id, find, replace, reason }] : [];
  });
}

/** Yanıttaki önerileri belge aralıklarına çevirir; bulunamayan ve birbiriyle çakışanlar atlanır. */
export function toSuggestions(blocks: Block[], text: string): Suggestion[] {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const out: Suggestion[] = [];
  for (const r of parseReview(text)) {
    const b = byId.get(r.id);
    const range = b && locate(b, r.find);
    if (!b || !range) continue;
    const from = b.pos[range[0]];
    const to = b.pos[range[1] - 1] + 1;
    const original = b.text.slice(range[0], range[1]);
    if (original === r.replace) continue;
    if (out.some((s) => from < s.to && to > s.from)) continue;
    out.push({ id: crypto.randomUUID(), from, to, original, replacement: r.replace, reason: r.reason });
  }
  return out;
}

export interface ReviewRun {
  promise: Promise<Suggestion[]>;
  cancel: () => void;
}

/** Senaryonun tamamını parça parça AI'a gönderir ve anlaşılırlık önerilerini toplar. */
export function reviewClarity(doc: PMNode, s: Settings, onProgress: (done: number, total: number) => void): ReviewRun {
  let cancelled = false;
  let cancelCur: (() => void) | null = null;
  const promise = (async () => {
    const blocks = collectBlocks(doc);
    const chunks = chunkBlocks(blocks, Math.max(1500, s.chunkChars || 6000));
    const all: Suggestion[] = [];
    onProgress(0, chunks.length);
    for (let i = 0; i < chunks.length; i++) {
      if (cancelled) throw new Error("İptal edildi");
      const user = JSON.stringify({ paragraflar: chunks[i].map((b) => ({ id: b.id, metin: blockPrompt(b) })) }, null, 1);
      const h = streamChat({ ai: s, model: modelForTask(s, "clarityReview"), system: CLARITY_REVIEW_PROMPT, user, temperature: 0.2 });
      cancelCur = h.cancel;
      const text = await h.done;
      cancelCur = null;
      for (const sg of toSuggestions(chunks[i], text)) if (!all.some((x) => sg.from < x.to && sg.to > x.from)) all.push(sg);
      onProgress(i + 1, chunks.length);
    }
    return all.sort((a, b) => a.from - b.from);
  })();
  return {
    promise,
    cancel: () => {
      cancelled = true;
      cancelCur?.();
    },
  };
}
