import { streamChat, type StreamHandle } from "./api";
import { buildStyleSystemPrompt } from "./styleReferences";
import {
  buildChunkMessage,
  buildClarifyMessage,
  buildCustomProcessedMessage,
  buildCustomProcessedSystemPrompt,
  buildCustomRawSystemPrompt,
  buildExtractMessage,
  buildMultiDraftMessage,
  buildMultiOutlineMessage,
  buildScriptMessage,
  CLARIFY_SYSTEM_PROMPT,
  EXTRACT_SYSTEM_PROMPT,
  hasTimedMarks,
  joinDrafts,
  buildMergeMessage,
  MERGE_SYSTEM_PROMPT,
  MULTI_OUTLINE_SYSTEM_PROMPT,
  MULTI_SYNTHESIS_SYSTEM_PROMPT,
  parseOutlineSections,
  parseOutlineTitle,
  type MultiPromptSource,
  type OutlineSection,
} from "./prompts";
import { chunkByHeadings, chunkText, parseSegments } from "./segmentParser";
import { cleanTranscript } from "./transcriptClean";
import { modelForTask } from "./ai";
import type { Segment, Settings } from "./types";

export interface Progress {
  done: number;
  total: number;
  label?: string;
}

/** Hata ya da iptal sonrası kaldığı yerden devam edebilmek için gereken durum. */
export interface ResumeState {
  transcript: string;
  /** İşlemin başladığı andaki ayarlar (özel istemle birleştirilmiş sistem istemi, parça boyutu, model…). */
  settings: Settings;
  /** Tamamlanan parçaların birleşik çıktısı (iki aşamalı akışta: yazılan senaryo). */
  acc: string;
  /** Sıradaki (başarısız olan) parçanın indeksi (iki aşamalı akışta: sıradaki senaryo yazım parçası). */
  next: number;
  /** İki aşamalı akışta 1. aşamanın (bilgi çıkarımı) tamamlanan parça taslakları. */
  drafts?: string[];
  /** Taslak tamam mı (önbellekten geldiyse parça sayısı değişse de yeniden çıkarılmaz). */
  draftsDone?: boolean;
  /** İşlem türü: altyazıdan metin üretme, anlaşılır hale getirme veya özel istem (ham / işlenmiş). */
  kind?: ProcessKind;
  /** Özel istem modlarında (`customRaw` / `customProcessed`) kullanıcının girdiği istem metni. */
  customPrompt?: string;
  /** Çoklu video kaynak etiket eşlemesi (`{ V1: sourceId }`); anlaşılır kopyada işaretleri korur. */
  sourceMap?: Record<string, string>;
  /** Çoklu video birleşik metni üzerinde mi çalışılıyor? */
  multi?: boolean;
}

/**
 * - "transcript": iki aşamalı akış — altyazı temizlenir, 1) bilgi taslağı çıkarılır, 2) taslaktan senaryo yazılır
 * - "clarify": `### [KONU: …]` biçimli işlenmiş metin + anlaşılırlık istemi
 * - "customRaw": ham altyazı + kullanıcının özel istemi (sistem istemi yerine)
 * - "customProcessed": mevcut işlenmiş metin + kullanıcının özel istemi
 */
export type ProcessKind = "transcript" | "clarify" | "customRaw" | "customProcessed";

/** İşlem hata/iptal ile bittiğinde fırlatılır; kısmi sonuç ve devam durumu taşır. */
export class PipelineError extends Error {
  constructor(
    message: string,
    public readonly cancelled: boolean,
    public readonly partial: Segment[],
    public readonly resume: ResumeState,
  ) {
    super(message);
  }
}

export interface PipelineRun {
  promise: Promise<Segment[]>;
  cancel: () => void;
}

export interface PipelineDeps {
  chat: typeof streamChat;
  sleep: (ms: number) => Promise<void>;
}

/** Parça başına yeniden deneme beklemeleri (ms): ilk hatadan sonra 2 sn, ikincisinden sonra 5 sn. */
export const RETRY_DELAYS = [2000, 5000];

const CANCEL_MSG = "İptal edildi";

/** 1. aşamada (bilgi çıkarımı) bir istekte gönderilecek en az transkript uzunluğu (karakter). */
export const EXTRACT_CHUNK_CHARS = 12_000;
/** 2. aşamada (senaryo yazımı) tek istekte verilecek en fazla taslak uzunluğu; aşılırsa senaryo parça parça yazılır. */
export const SCRIPT_PART_CHARS = 12_000;

/** Senaryo yazımı yaratıcı bir iş: ayardaki sıcaklık bundan düşükse 2. aşamada bu değer kullanılır. */
export const SCRIPT_MIN_TEMPERATURE = 0.7;
/** Türkçe anlatım, kaynak konuşmadan (çoğunlukla İngilizce) daha az kelimeyle aynı süreyi doldurur. */
const TURKISH_WORD_RATIO = 0.75;

/** Senaryo çıktısından başlık satırlarını (`### …`, `[KONU: …]`, yalnız kalın ara başlık) atar; senaryo düz anlatımdır. */
export function stripHeadings(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !/^\s*(?:#{1,6}\s.*|\[KONU\s*:[^\]]*\]\s*|\*\*[^*]{1,80}\*\*:?\s*)$/i.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Temizlenmiş transkripti 1. aşama parçalarına böler. */
export function extractChunks(transcript: string, chunkChars: number): string[] {
  return chunkText(cleanTranscript(transcript), Math.max(chunkChars, EXTRACT_CHUNK_CHARS));
}

/** 1. aşama taslaklarını sırayı bozmadan, her biri `max` karakteri aşmayan senaryo yazım parçalarına gruplar. */
export function groupDrafts(drafts: string[], max = SCRIPT_PART_CHARS): string[][] {
  const groups: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const d of drafts) {
    if (cur.length && len + d.length > max) {
      groups.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(d);
    len += d.length;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

const realDeps: PipelineDeps = {
  chat: streamChat,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * Altyazıyı parçalara bölüp sırayla AI'a gönderir; her delta'da canlı segmentleri bildirir.
 * Başarısız parça iki kez (2 sn, 5 sn bekleyerek) yeniden denenir; yine olmazsa PipelineError fırlatılır
 * ve `resume` ile aynı parçadan devam edilebilir.
 */
export function processTranscript(
  transcript: string,
  s: Settings,
  onSegments: (segs: Segment[]) => void,
  onProgress: (p: Progress) => void,
  opts: {
    resume?: ResumeState;
    deps?: Partial<PipelineDeps>;
    kind?: ProcessKind;
    customPrompt?: string;
    sourceMap?: Record<string, string>;
    multi?: boolean;
    /** Önbellekteki 1. aşama taslağı: verilirse bilgi çıkarımı atlanır. */
    drafts?: string[];
    /** 1. aşama tamamlanınca taslak parçaları (önbelleğe yazmak için). */
    onDrafts?: (parts: string[]) => void;
  } = {},
): PipelineRun {
  const deps: PipelineDeps = { ...realDeps, ...opts.deps };
  const state: ResumeState = opts.resume
    ? { ...opts.resume }
    : {
        transcript,
        settings: s,
        acc: "",
        next: 0,
        kind: opts.kind,
        customPrompt: opts.customPrompt,
        sourceMap: opts.sourceMap,
        multi: opts.multi,
        ...(opts.drafts?.length ? { drafts: [...opts.drafts], draftsDone: true } : {}),
      };
  let current: StreamHandle | null = null;
  let cancelled = false;
  let wake: (() => void) | null = null;

  /** Geçici hatalarda 2 sn / 5 sn bekleyerek iki kez yeniden dener; iptal edilirse hemen çıkar. */
  const callWithRetry = async (req: {
    system: string;
    user: string;
    task: Parameters<typeof modelForTask>[1];
    temperature?: number;
    onText?: (full: string) => void;
    onRetryReset?: () => void;
  }) => {
    const cfg = state.settings;
    for (let attempt = 0; ; attempt++) {
      if (cancelled) throw new Error(CANCEL_MSG);
      try {
        current = deps.chat({
          ai: cfg,
          model: modelForTask(cfg, req.task),
          system: req.system,
          user: req.user,
          temperature: req.temperature ?? cfg.temperature,
          onText: req.onText,
        });
        return await current.done;
      } catch (e: any) {
        if (cancelled || e?.message === CANCEL_MSG) throw new Error(CANCEL_MSG);
        if (attempt >= RETRY_DELAYS.length) throw e;
        req.onRetryReset?.();
        await new Promise<void>((res) => {
          wake = res;
          deps.sleep(RETRY_DELAYS[attempt]).then(res);
        });
        wake = null;
      }
    }
  };

  /**
   * İki aşamalı akış:
   * 0) Altyazıdaki zaman damgaları ve tekrar eden satırlar temizlenir.
   * 1) Bilgi çıkarımı: temiz transkript parça parça modele verilir, madde madde Türkçe taslak alınır (çeviri yok).
   * 2) Senaryo yazımı: modele YALNIZCA bu taslak verilir; kayıtlı üslup örneklerine göre sıfırdan senaryo yazılır.
   */
  const runTwoStage = async (): Promise<Segment[]> => {
    const cfg = state.settings;
    const cleaned = cleanTranscript(state.transcript);
    const chunks = chunkText(cleaned, Math.max(cfg.chunkChars, EXTRACT_CHUNK_CHARS));
    const sourceWords = cleaned.split(/\s+/).filter(Boolean).length;
    const drafts = (state.drafts = [...(state.drafts ?? [])]);
    const extractCount = state.draftsDone ? 0 : chunks.length;
    const totalOf = (parts: number) => extractCount + parts;
    try {
      // 1. aşama: bilgi çıkarımı (önbellekten geldiyse ya da devam etmede tamamlanan parçalar atlanır).
      for (let i = drafts.length; !state.draftsDone && i < chunks.length; i++) {
        const label = chunks.length > 1 ? `Bilgi çıkarılıyor (${i + 1}/${chunks.length})…` : "Bilgi çıkarılıyor…";
        onProgress({ done: i, total: totalOf(1), label });
        const out = await callWithRetry({ system: EXTRACT_SYSTEM_PROMPT, user: buildExtractMessage(chunks[i], i, chunks.length), task: "transcript" });
        drafts.push(out.trim());
      }
      if (!state.draftsDone) {
        state.draftsDone = true;
        opts.onDrafts?.([...drafts]);
      }

      // 2. aşama: yalnızca taslaktan senaryo yazımı.
      const groups = groupDrafts(drafts);
      const system = buildStyleSystemPrompt(cfg.systemPrompt, cfg.styleReferences, cfg.styleEnabled);
      const draftLen = drafts.reduce((n, d) => n + d.length, 0) || 1;
      if (state.acc) onSegments(parseSegments(state.acc));
      for (let g = state.next; g < groups.length; g++) {
        const label = groups.length > 1 ? `Senaryo yazılıyor (${g + 1}/${groups.length})…` : "Senaryo yazılıyor…";
        onProgress({ done: extractCount + g, total: totalOf(groups.length), label });
        const base = state.acc ? state.acc + "\n\n" : "";
        const out = await callWithRetry({
          system,
          user: buildScriptMessage({
            draft: groups.length > 1 ? joinDrafts(groups[g]) : joinDrafts(drafts),
            partIndex: g,
            partTotal: groups.length,
            previousTail: state.acc ? state.acc.slice(-1200) : undefined,
            targetWords: Math.round(
              (sourceWords * TURKISH_WORD_RATIO * groups[g].reduce((n, d) => n + d.length, 0)) / draftLen,
            ),
          }),
          task: "transcript",
          temperature: Math.max(cfg.temperature, SCRIPT_MIN_TEMPERATURE),
          onText: (full) => onSegments(parseSegments(base + stripHeadings(full))),
          onRetryReset: () => onSegments(parseSegments(state.acc)),
        });
        state.acc = base + stripHeadings(out);
        state.next = g + 1;
        onSegments(parseSegments(state.acc));
        onProgress({ done: extractCount + g + 1, total: totalOf(groups.length), label });
      }
      return parseSegments(state.acc);
    } catch (e: any) {
      const isCancel = cancelled || e?.message === CANCEL_MSG;
      throw new PipelineError(isCancel ? CANCEL_MSG : String(e?.message ?? e), isCancel, parseSegments(state.acc), {
        ...state,
        drafts: [...(state.drafts ?? [])],
      });
    }
  };

  const promise = (async () => {
    const cfg = state.settings;
    const kind: ProcessKind = state.kind ?? "transcript";
    if (kind === "transcript") return runTwoStage();
    const clarify = kind === "clarify";
    const customRaw = kind === "customRaw";
    const customProcessed = kind === "customProcessed";
    const task = clarify ? "clarify" : "customPrompt";
    const system = clarify
      ? CLARIFY_SYSTEM_PROMPT
      : customRaw
        ? buildCustomRawSystemPrompt(state.customPrompt ?? "", {
            timed: hasTimedMarks(state.transcript),
            multi: !!state.multi,
          })
        : buildCustomProcessedSystemPrompt(state.customPrompt ?? "", { multi: !!state.multi });
    // Çoklu video ham özel istemde tüm kaynaklar tek blok halinde verilmiştir; parçalara bölünmez.
    const chunks = clarify
      ? chunkByHeadings(state.transcript, cfg.chunkChars)
      : customProcessed
        ? chunkByHeadings(state.transcript, Math.max(cfg.chunkChars, 32_000))
        : customRaw && state.multi
          ? [state.transcript]
          : chunkText(state.transcript, cfg.chunkChars);
    onProgress({ done: state.next, total: chunks.length });
    if (state.acc) onSegments(parseSegments(state.acc, state.sourceMap));
    try {
      for (let i = state.next; i < chunks.length; i++) {
        const prev = parseSegments(state.acc, state.sourceMap);
        const prevTitle = prev.length ? prev[prev.length - 1].title : null;
        const base = state.acc ? state.acc + "\n\n" : "";
        let out = "";
        for (let attempt = 0; ; attempt++) {
          if (cancelled) throw new Error(CANCEL_MSG);
          try {
            const user = clarify
              ? buildClarifyMessage(chunks[i], i, chunks.length, !!state.multi)
              : customProcessed
                ? buildCustomProcessedMessage(chunks[i], i, chunks.length, !!state.multi)
                : customRaw && state.multi
                  ? chunks[i]
                  : buildChunkMessage(chunks[i], prevTitle, i, chunks.length);
            current = deps.chat({
              ai: cfg,
              model: modelForTask(cfg, task),
              system,
              user,
              temperature: cfg.temperature,
              onText: (full) => onSegments(parseSegments(base + full, state.sourceMap)),
            });
            out = await current.done;
            break;
          } catch (e: any) {
            if (cancelled || e?.message === CANCEL_MSG) throw new Error(CANCEL_MSG);
            if (attempt >= RETRY_DELAYS.length) throw e;
            onSegments(parseSegments(state.acc, state.sourceMap)); // yarım kalan parça çıktısını at
            await new Promise<void>((res) => {
              wake = res;
              deps.sleep(RETRY_DELAYS[attempt]).then(res);
            });
            wake = null;
          }
        }
        state.acc = base + out.trim();
        state.next = i + 1;
        onSegments(parseSegments(state.acc, state.sourceMap));
        onProgress({ done: i + 1, total: chunks.length });
      }
      return parseSegments(state.acc, state.sourceMap);
    } catch (e: any) {
      const isCancel = cancelled || e?.message === CANCEL_MSG;
      throw new PipelineError(isCancel ? CANCEL_MSG : String(e?.message ?? e), isCancel, parseSegments(state.acc, state.sourceMap), { ...state });
    }
  })();

  return {
    promise,
    cancel: () => {
      cancelled = true;
      current?.cancel();
      wake?.();
    },
  };
}

/** Çoklu video senaryosunun tek geçişte yazılabileceği toplam bilgi taslağı üst sınırı (karakter); aşılırsa perdelere bölünür. */
export const MULTI_DIRECT_CHARS = 16_000;
/** Çoklu video planlama aşamasında tüm kaynak taslakları için toplam üst sınır (karakter). */
export const MULTI_OUTLINE_MAX_CHARS = 90_000;

export interface MultiVideoInput {
  sourceId: string;
  tag: string;
  title: string;
  transcript: string;
  /** Önbellekteki 1. aşama taslağı; varsa bu kaynak için bilgi çıkarımı atlanır. */
  drafts?: string[];
}

export interface MultiResumeState {
  sources: MultiVideoInput[];
  settings: Settings;
  /** 1. aşama: her kaynağın (etiketine göre) tamamlanan bilgi taslağı parçaları. */
  drafts?: Record<string, string[]>;
  outline: string;
  acc: string;
  nextAct: number;
  acts: OutlineSection[][];
}

export interface MultiPipelineResult {
  segments: Segment[];
  suggestedTitle: string | null;
  outline: string;
}

export interface MultiProgress extends Progress {
  phase: "plan" | "ai";
}

export class MultiPipelineError extends Error {
  constructor(
    message: string,
    public readonly cancelled: boolean,
    public readonly partial: Segment[],
    public readonly resume: MultiResumeState,
  ) {
    super(message);
  }
}

export interface MultiPipelineRun {
  promise: Promise<MultiPipelineResult>;
  cancel: () => void;
}

/** Planlanan bölümleri çok uzun kaynak setlerinde dengeli tematik perdelere (2–3 aşama) böler. */
function planActs(outline: string, totalChars: number, directMaxChars: number): OutlineSection[][] {
  if (totalChars <= directMaxChars) return [[]];
  const sections = parseOutlineSections(outline);
  if (sections.length < 4) return [sections];
  const actCount = Math.min(3, Math.max(2, Math.ceil(totalChars / directMaxChars)));
  const perAct = Math.ceil(sections.length / actCount);
  const acts: OutlineSection[][] = [];
  for (let i = 0; i < sections.length; i += perAct) {
    acts.push(sections.slice(i, i + perAct));
  }
  return acts.length ? acts : [[]];
}

/**
 * Birden fazla videoyu tek, yüksek izlenme süreli (retention) Türkçe senaryoya dönüştürür:
 * 1) Bilgi çıkarımı: her videonun altyazısı temizlenir, madde madde Türkçe bilgi taslağı çıkarılır (çeviri yok).
 * 2) Senaryo yazımı: modele YALNIZCA bu taslaklar verilir; önce tematik kurgu planı (başlık + bölümler) çıkarılır,
 *    sonra plan izlenerek kayıtlı üslup örneklerine göre sıfırdan tek akıcı senaryo yazılır.
 */
export function processMultiVideo(
  sources: MultiVideoInput[],
  s: Settings,
  onSegments: (segs: Segment[]) => void,
  onProgress: (p: MultiProgress) => void,
  opts: {
    resume?: MultiResumeState;
    deps?: Partial<PipelineDeps>;
    directMaxChars?: number;
    outlineMaxChars?: number;
    /** Bir kaynağın 1. aşama taslağı yeni çıkarıldığında (önbelleğe yazmak için). */
    onDrafts?: (sourceId: string, parts: string[]) => void;
  } = {},
): MultiPipelineRun {
  const deps: PipelineDeps = { ...realDeps, ...opts.deps };
  const directMaxChars = opts.directMaxChars ?? MULTI_DIRECT_CHARS;
  const outlineMaxChars = opts.outlineMaxChars ?? MULTI_OUTLINE_MAX_CHARS;
  const state: MultiResumeState = opts.resume
    ? { ...opts.resume, acts: opts.resume.acts.map((a) => [...a]) }
    : { sources, settings: s, drafts: {}, outline: "", acc: "", nextAct: 0, acts: [] };
  state.drafts = Object.fromEntries(Object.entries(state.drafts ?? {}).map(([k, v]) => [k, [...v]]));

  let current: StreamHandle | null = null;
  let cancelled = false;
  let wake: (() => void) | null = null;

  const sourceMap: Record<string, string> = {};
  for (const src of state.sources) sourceMap[src.tag.toUpperCase()] = src.sourceId;

  const runWithRetry = async (req: {
    system: string;
    user: string;
    temperature?: number;
    onText?: (full: string) => void;
    onRetryReset?: () => void;
  }): Promise<string> => {
    const cfg = state.settings;
    for (let attempt = 0; ; attempt++) {
      if (cancelled) throw new Error(CANCEL_MSG);
      try {
        current = deps.chat({
          ai: cfg,
          model: modelForTask(cfg, "transcript"),
          system: req.system,
          user: req.user,
          temperature: req.temperature ?? cfg.temperature,
          onText: req.onText,
        });
        return await current.done;
      } catch (e: any) {
        if (cancelled || e?.message === CANCEL_MSG) throw new Error(CANCEL_MSG);
        if (attempt >= RETRY_DELAYS.length) throw e;
        req.onRetryReset?.();
        await new Promise<void>((res) => {
          wake = res;
          deps.sleep(RETRY_DELAYS[attempt]).then(res);
        });
        wake = null;
      }
    }
  };

  const promise = (async (): Promise<MultiPipelineResult> => {
    const cfg = state.settings;
    const drafts = state.drafts!;

    try {
      // 1. aşama: her videodan bilgi taslağı (devam etmede tamamlanan parçalar atlanır).
      const plans = state.sources.map((src) => ({
        src,
        key: src.tag.toUpperCase(),
        chunks: src.drafts?.length ? [] : extractChunks(src.transcript, cfg.chunkChars),
      }));
      const extractTotal = plans.reduce((n, x) => n + x.chunks.length, 0);
      let extractDone = 0;
      for (const { src, key, chunks } of plans) {
        if (src.drafts?.length) {
          drafts[key] = [...src.drafts];
          continue;
        }
        const list = (drafts[key] = drafts[key] ?? []);
        const fresh = list.length < chunks.length;
        extractDone += Math.min(list.length, chunks.length);
        for (let i = list.length; i < chunks.length; i++) {
          const part = chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : "";
          onProgress({ phase: "plan", done: extractDone, total: extractTotal + 2, label: `${key} için bilgi çıkarılıyor${part}…` });
          const out = await runWithRetry({ system: EXTRACT_SYSTEM_PROMPT, user: buildExtractMessage(chunks[i], i, chunks.length, src.title) });
          list.push(out.trim());
          extractDone++;
        }
        if (fresh) opts.onDrafts?.(src.sourceId, [...list]);
      }

      // 2. aşama: yalnızca taslaklar üzerinden kurgu ve senaryo.
      const promptSources: MultiPromptSource[] = state.sources.map((src) => ({
        tag: src.tag,
        title: src.title,
        transcript: joinDrafts(drafts[src.tag.toUpperCase()] ?? []),
      }));
      const totalChars = promptSources.reduce((n, x) => n + x.transcript.length, 0);

      // Tematik kurgu planı (devam etmede zaten hazırsa atlanır).
      if (!state.outline.trim()) {
        onProgress({ phase: "plan", done: extractTotal, total: extractTotal + 2, label: `${state.sources.length} video için kurgu planlanıyor…` });
        const outlineOut = await runWithRetry({
          system: MULTI_OUTLINE_SYSTEM_PROMPT,
          user: buildMultiOutlineMessage(promptSources, outlineMaxChars),
        });
        state.outline = outlineOut.trim();
        state.acts = planActs(state.outline, totalChars, directMaxChars);
        state.nextAct = 0;
      } else if (!state.acts.length) {
        state.acts = planActs(state.outline, totalChars, directMaxChars);
      }

      const totalSteps = extractTotal + 1 + state.acts.length;
      if (state.acc) onSegments(parseSegments(state.acc, sourceMap));

      // Aşama 2: Planı izleyerek yüksek izlenme süreli tek script yazımı.
      const draftSystem = buildStyleSystemPrompt(MULTI_SYNTHESIS_SYSTEM_PROMPT, cfg.styleReferences, cfg.styleEnabled, { multi: true });
      for (let i = state.nextAct; i < state.acts.length; i++) {
        const stepLabel =
          state.acts.length > 1
            ? `Birleşik script yazılıyor (${i + 1}/${state.acts.length})…`
            : "Birleşik script yazılıyor…";
        onProgress({ phase: "ai", done: extractTotal + 1 + i, total: totalSteps, label: stepLabel });
        const base = state.acc ? state.acc + "\n\n" : "";
        const previousTail = state.acc ? state.acc.slice(-1200) : undefined;
        const user = buildMultiDraftMessage({
          outline: state.outline,
          sources: promptSources,
          actSections: state.acts[i],
          previousTail,
          actIndex: i,
          actTotal: state.acts.length,
          maxTotalChars: outlineMaxChars,
        });
        const out = await runWithRetry({
          system: draftSystem,
          user,
          temperature: Math.max(cfg.temperature, SCRIPT_MIN_TEMPERATURE),
          onText: (full) => onSegments(parseSegments(base + stripHeadings(full), sourceMap)),
          onRetryReset: () => onSegments(parseSegments(state.acc, sourceMap)),
        });
        state.acc = base + stripHeadings(out);
        state.nextAct = i + 1;
        onSegments(parseSegments(state.acc, sourceMap));
        onProgress({ phase: "ai", done: extractTotal + 1 + state.nextAct, total: totalSteps, label: stepLabel });
      }

      return {
        segments: parseSegments(state.acc, sourceMap),
        suggestedTitle: parseOutlineTitle(state.outline),
        outline: state.outline,
      };
    } catch (e: any) {
      const isCancel = cancelled || e?.message === CANCEL_MSG;
      throw new MultiPipelineError(
        isCancel ? CANCEL_MSG : String(e?.message ?? e),
        isCancel,
        parseSegments(state.acc, sourceMap),
        {
          ...state,
          drafts: Object.fromEntries(Object.entries(state.drafts ?? {}).map(([k, v]) => [k, [...v]])),
          acts: state.acts.map((a) => [...a]),
        },
      );
    }
  })();

  return {
    promise,
    cancel: () => {
      cancelled = true;
      current?.cancel();
      wake?.();
    },
  };
}

export interface MergeInput {
  sourceId: string;
  tag: string;
  title: string;
  transcript: string;
  /** Önbellekteki tam taslak (talimatsız birleştirmede kullanılır). */
  drafts?: string[];
}

export interface MergeRun {
  promise: Promise<string>;
  cancel: () => void;
}

/**
 * Artımlı birleştirme: mevcut anlatım metnini koruyarak yalnızca yeni kaynak(lar)ın bilgisini yedirir.
 * 1) Her yeni kaynak için bilgi taslağı (önbellek varsa ve talimat yoksa yeniden çıkarılmaz; talimat varsa
 *    yalnızca talimatın istediği kısım, paragraf zamanlarıyla birlikte çıkarılır).
 * 2) Tek çağrıda güncellenmiş metnin tamamı üretilir; sonuç kullanıcı onayına (fark görünümü) sunulur.
 */
export function processMerge(
  current: string,
  inputs: MergeInput[],
  s: Settings,
  onText: (full: string) => void,
  onProgress: (p: Progress) => void,
  opts: { instruction?: string; deps?: Partial<PipelineDeps>; onDrafts?: (sourceId: string, parts: string[]) => void } = {},
): MergeRun {
  const deps: PipelineDeps = { ...realDeps, ...opts.deps };
  const instruction = opts.instruction?.trim() || "";
  let current_: StreamHandle | null = null;
  let cancelled = false;
  let wake: (() => void) | null = null;

  const call = async (req: { system: string; user: string; onText?: (full: string) => void; onRetryReset?: () => void }) => {
    for (let attempt = 0; ; attempt++) {
      if (cancelled) throw new Error(CANCEL_MSG);
      try {
        current_ = deps.chat({ ai: s, model: modelForTask(s, "transcript"), system: req.system, user: req.user, temperature: s.temperature, onText: req.onText });
        return await current_.done;
      } catch (e: any) {
        if (cancelled || e?.message === CANCEL_MSG) throw new Error(CANCEL_MSG);
        if (attempt >= RETRY_DELAYS.length) throw e;
        req.onRetryReset?.();
        await new Promise<void>((res) => {
          wake = res;
          deps.sleep(RETRY_DELAYS[attempt]).then(res);
        });
        wake = null;
      }
    }
  };

  const promise = (async () => {
    // Talimat varsa kaynak kısmen istenebilir: önbellek kullanılmaz, paragraf zamanları korunur.
    const plans = inputs.map((src) => {
      const useCache = !instruction && !!src.drafts?.length;
      const chunks = useCache
        ? []
        : chunkText(cleanTranscript(src.transcript, { keepTimes: !!instruction }), Math.max(s.chunkChars, EXTRACT_CHUNK_CHARS));
      return { src, chunks, cached: useCache ? src.drafts! : null };
    });
    const extractTotal = plans.reduce((n, x) => n + x.chunks.length, 0);
    let done = 0;
    const sources: { tag: string; title: string; draft: string }[] = [];
    for (const { src, chunks, cached } of plans) {
      const parts: string[] = cached ? [...cached] : [];
      for (let i = 0; i < chunks.length; i++) {
        const part = chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : "";
        onProgress({ done, total: extractTotal + 1, label: `${src.tag} için bilgi çıkarılıyor${part}…` });
        const out = await call({ system: EXTRACT_SYSTEM_PROMPT, user: buildExtractMessage(chunks[i], i, chunks.length, src.title, instruction || undefined) });
        parts.push(out.trim());
        done++;
      }
      if (!cached && !instruction && parts.length) opts.onDrafts?.(src.sourceId, parts);
      sources.push({ tag: src.tag, title: src.title, draft: joinDrafts(parts) });
    }
    onProgress({ done: extractTotal, total: extractTotal + 1, label: "Mevcut metinle birleştiriliyor…" });
    const system = buildStyleSystemPrompt(MERGE_SYSTEM_PROMPT, s.styleReferences, s.styleEnabled);
    const out = await call({
      system,
      user: buildMergeMessage({ current, sources, instruction }),
      onText,
      onRetryReset: () => onText(""),
    });
    onProgress({ done: extractTotal + 1, total: extractTotal + 1, label: "Birleştirme hazır" });
    const text = out.trim();
    if (!text) throw new Error("AI boş metin döndürdü");
    return text;
  })().catch((e: any) => {
    throw new Error(cancelled || e?.message === CANCEL_MSG ? CANCEL_MSG : String(e?.message ?? e));
  });

  return {
    promise,
    cancel: () => {
      cancelled = true;
      current_?.cancel();
      wake?.();
    },
  };
}
