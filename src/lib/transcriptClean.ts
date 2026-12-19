/**
 * yt-dlp'den gelen altyazıyı LLM'e verilmeden önce sadeleştirir:
 * - `[dk:sn]`, `[sa:dk:sn]`, `[V1 dk:sn]` zaman işaretlerini, VTT zaman satırlarını ve satır içi `<00:00:01.000>` / `<c>` etiketlerini atar,
 * - `[Music]`, `[Müzik]`, `♪` gibi ses notlarını atar,
 * - aynı satırın tekrarını ve oto-altyazıdaki kayan (bir önceki satırın devamını tekrar eden) satırları ayıklar,
 * - kalan konuşmayı okunur paragraflar halinde birleştirir.
 */

const TIME_MARK = /\[(?:(?:V|Video\s*)\d{1,2}\s*[:\-–—]?\s*)?\d{1,2}(?::\d{2}){1,2}(?:[.,]\d+)?\]/gi;
const VTT_CUE_LINE = /^\s*(?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d+)?\s*-->/;
const BARE_TIME = /^\s*(?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d+)?\s+/;
const INLINE_TAG = /<[^>]*>/g;
const SOUND_NOTE =
  /[[(]\s*(?:music|müzik|applause|alkış(?:lar)?|laughter|laughs|kahkaha|gülüşmeler|gülme|cheering|silence|sessizlik|inaudible|anlaşılmıyor|__)\s*[\])]|[♪♫]+/gi;
const HEADER_LINE = /^(?:WEBVTT|Kind:|Language:|NOTE\b|STYLE\b)/;

/** Tekrar karşılaştırması için kelimeyi küçük harfe çevirip noktalamadan arındırır. */
const norm = (w: string) => w.toLocaleLowerCase("tr").replace(/[^\p{L}\p{N}]+/gu, "");

/** Paragraf hedef uzunluğu (karakter); cümle sonunda bölünür, çok uzarsa kelime sınırında. */
const PARA_SOFT = 600;
const PARA_HARD = 1000;
/** Yakın geçmişte aynısı geçen satır (oto-altyazı tekrarı) bu kadar satır geriye bakılarak atılır. */
const RECENT_LINES = 6;
/** Kayan satır örtüşmesinde en az bu kadar kelime eşleşmeli (satırın tamamı daha kısaysa onun uzunluğu). */
const MIN_OVERLAP = 2;

/** `[dk:sn]` / `[sa:dk:sn]` / `[V1 dk:sn]` işaretinden saniye; yoksa null. */
function lineTime(line: string): number | null {
  const m = /\[(?:(?:V|Video\s*)\d{1,2}\s*[:\-–—]?\s*)?(\d{1,2}(?::\d{2}){1,2})(?:[.,]\d+)?\]/i.exec(line);
  if (!m) return null;
  return m[1].split(":").reduce((t, x) => t * 60 + Number(x), 0);
}

const fmtTime = (sec: number) => {
  const t = Math.max(0, Math.floor(sec));
  const h = Math.floor(t / 3600);
  const mm = String(Math.floor((t % 3600) / 60)).padStart(2, "0");
  const ss = String(t % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

/**
 * `keepTimes`: her paragrafın başına, ilk satırının zamanını `[dk:sn]` olarak yazar (satır başına değil).
 * Kullanıcı "videonun 5-8. dakikalarını al" gibi bir talimat verdiğinde modelin kısmı bulabilmesi içindir.
 */
export function cleanTranscript(raw: string, opts: { keepTimes?: boolean } = {}): string {
  const words: string[] = [];
  const keys: string[] = [];
  const times: (number | null)[] = [];
  const recent: string[] = [];

  for (const rawLine of raw.replace(/\r\n?/g, "\n").split("\n")) {
    if (VTT_CUE_LINE.test(rawLine) || HEADER_LINE.test(rawLine.trim())) continue;
    if (/^\s*\d+\s*$/.test(rawLine)) continue; // SRT/VTT sıra numarası
    const t = lineTime(rawLine);
    const line = rawLine
      .replace(INLINE_TAG, " ")
      .replace(TIME_MARK, " ")
      .replace(BARE_TIME, " ")
      .replace(SOUND_NOTE, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!line) continue;

    const lw = line.split(" ");
    const lk = lw.map(norm);
    const lineKey = lk.join(" ");
    if (!lineKey.trim()) continue;
    // Aynı satır kısa süre önce geçtiyse (oto-altyazı tekrarı) atla.
    if (recent.includes(lineKey)) continue;

    // Kayan satır: yeni satırın başı, birikmiş metnin sonuyla örtüşüyorsa yalnız devamını ekle.
    let overlap = 0;
    const maxK = Math.min(lk.length, keys.length);
    for (let k = maxK; k >= 1; k--) {
      if (k < MIN_OVERLAP && k < lk.length) break;
      let same = true;
      for (let j = 0; j < k; j++) {
        if (keys[keys.length - k + j] !== lk[j]) {
          same = false;
          break;
        }
      }
      if (same) {
        overlap = k;
        break;
      }
    }

    recent.push(lineKey);
    if (recent.length > RECENT_LINES) recent.shift();
    for (let j = overlap; j < lw.length; j++) {
      words.push(lw[j]);
      keys.push(lk[j]);
      times.push(t);
    }
  }

  // Art arda tekrarlanan tek kelimeleri ("the the", "bu bu") tek kelimeye indir.
  const dedup: { w: string; t: number | null }[] = [];
  for (let i = 0; i < words.length; i++) {
    if (i > 0 && keys[i] && keys[i] === keys[i - 1] && !/[.!?…,;:]$/.test(words[i - 1])) continue;
    dedup.push({ w: words[i], t: times[i] });
  }

  const paras: string[] = [];
  let cur = "";
  let curT: number | null = null;
  const flush = () => {
    if (!cur) return;
    paras.push(opts.keepTimes && curT != null ? `[${fmtTime(curT)}] ${cur}` : cur);
    cur = "";
    curT = null;
  };
  for (const { w, t } of dedup) {
    if (!cur) curT = t;
    cur = cur ? `${cur} ${w}` : w;
    if ((cur.length >= PARA_SOFT && /[.!?…]["')»”]?$/.test(w)) || cur.length >= PARA_HARD) flush();
  }
  flush();
  return paras.join("\n\n");
}
