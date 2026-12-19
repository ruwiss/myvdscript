/** Paragraf + kelime düzeyinde metin farkı (git diff benzeri gösterim için). */

export type DiffPart = { t: "same" | "add" | "del"; text: string };
export type DiffBlock =
  | { kind: "same"; text: string }
  | { kind: "add"; text: string }
  | { kind: "del"; text: string }
  | { kind: "change"; parts: DiffPart[] };

export interface DiffResult {
  blocks: DiffBlock[];
  addedWords: number;
  removedWords: number;
}

const paragraphs = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

const norm = (p: string) => p.replace(/\s+/g, " ").trim();
const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

/** Klasik LCS: eşit öğelerin eşleşme yolunu "same/add/del" işlemlerine çevirir. */
function lcsOps<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean): { op: "same" | "add" | "del"; a?: T; b?: T }[] {
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = eq(a[i], b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: { op: "same" | "add" | "del"; a?: T; b?: T }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (eq(a[i], b[j])) {
      out.push({ op: "same", a: a[i], b: b[j] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ op: "del", a: a[i++] });
    } else {
      out.push({ op: "add", b: b[j++] });
    }
  }
  while (i < n) out.push({ op: "del", a: a[i++] });
  while (j < m) out.push({ op: "add", b: b[j++] });
  return out;
}

/** Bu kadar kelime çiftinden büyük paragraflarda kelime farkı yerine tüm paragraf değişti sayılır. */
const WORD_DIFF_LIMIT = 250_000;

function wordDiff(a: string, b: string): DiffPart[] | null {
  const ta = a.split(/(\s+)/).filter(Boolean);
  const tb = b.split(/(\s+)/).filter(Boolean);
  if (ta.length * tb.length > WORD_DIFF_LIMIT) return null;
  const parts: DiffPart[] = [];
  for (const o of lcsOps(ta, tb, (x, y) => x === y)) {
    const text = (o.op === "add" ? o.b : o.a) as string;
    const last = parts[parts.length - 1];
    if (last && last.t === o.op) last.text += text;
    else parts.push({ t: o.op, text });
  }
  // Yalnız boşluktan ibaret farkları "same" say (gürültüyü azaltır).
  return parts.map((p) => (p.t !== "same" && !p.text.trim() ? { ...p, t: "same" as const } : p));
}

export function diffTexts(oldText: string, newText: string): DiffResult {
  const a = paragraphs(oldText);
  const b = paragraphs(newText);
  const ops = lcsOps(a, b, (x, y) => norm(x) === norm(y));
  const blocks: DiffBlock[] = [];
  let addedWords = 0;
  let removedWords = 0;
  let k = 0;
  while (k < ops.length) {
    if (ops[k].op === "same") {
      blocks.push({ kind: "same", text: ops[k].b! });
      k++;
      continue;
    }
    const dels: string[] = [];
    const adds: string[] = [];
    while (k < ops.length && ops[k].op !== "same") {
      if (ops[k].op === "del") dels.push(ops[k].a!);
      else adds.push(ops[k].b!);
      k++;
    }
    // Silinen ve eklenen paragrafları sırayla eşleştirip kelime düzeyinde göster.
    const pairs = Math.min(dels.length, adds.length);
    for (let i = 0; i < pairs; i++) {
      const parts = wordDiff(dels[i], adds[i]);
      const sameRatio = parts ? parts.filter((p) => p.t === "same").reduce((n, p) => n + p.text.length, 0) / Math.max(1, adds[i].length) : 0;
      if (parts && sameRatio >= 0.3) {
        blocks.push({ kind: "change", parts });
        for (const p of parts) {
          if (p.t === "add") addedWords += wordCount(p.text);
          if (p.t === "del") removedWords += wordCount(p.text);
        }
      } else {
        blocks.push({ kind: "del", text: dels[i] }, { kind: "add", text: adds[i] });
        removedWords += wordCount(dels[i]);
        addedWords += wordCount(adds[i]);
      }
    }
    for (const d of dels.slice(pairs)) {
      blocks.push({ kind: "del", text: d });
      removedWords += wordCount(d);
    }
    for (const ad of adds.slice(pairs)) {
      blocks.push({ kind: "add", text: ad });
      addedWords += wordCount(ad);
    }
  }
  return { blocks, addedWords, removedWords };
}
