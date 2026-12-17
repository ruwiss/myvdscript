import { streamChat, type StreamHandle } from "./api";
import { buildStyleSystemPrompt } from "./styleReferences";
import {
  buildChunkMessage,
  buildClarifyMessage,
  buildCustomProcessedMessage,
  buildCustomProcessedSystemPrompt,
  buildCustomRawSystemPrompt,
  buildMultiDraftMessage,
  buildMultiOutlineMessage,
  CLARIFY_SYSTEM_PROMPT,
  hasTimedMarks,
  MULTI_OUTLINE_SYSTEM_PROMPT,
  MULTI_SYNTHESIS_SYSTEM_PROMPT,
  parseOutlineSections,
  parseOutlineTitle,
  type MultiPromptSource,
  type OutlineSection,
} from "./prompts";
import { chunkByHeadings, chunkText, parseSegments } from "./segmentParser";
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
  /** Tamamlanan parçaların birleşik çıktısı. */
  acc: string;
  /** Sıradaki (başarısız olan) parçanın indeksi. */
  next: number;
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
 * - "transcript": ham altyazı + varsayılan sistem istemi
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
      };
  let current: StreamHandle | null = null;
  let cancelled = false;
  let wake: (() => void) | null = null;

  const promise = (async () => {
    const cfg = state.settings;
    const kind: ProcessKind = state.kind ?? "transcript";
    const clarify = kind === "clarify";
    const customRaw = kind === "customRaw";
    const customProcessed = kind === "customProcessed";
    const task = clarify ? "clarify" : customRaw || customProcessed ? "customPrompt" : "transcript";
    const system = clarify
      ? CLARIFY_SYSTEM_PROMPT
      : customRaw
        ? buildCustomRawSystemPrompt(state.customPrompt ?? "", {
            timed: hasTimedMarks(state.transcript),
            multi: !!state.multi,
          })
        : customProcessed
          ? buildCustomProcessedSystemPrompt(state.customPrompt ?? "", { multi: !!state.multi })
          : buildStyleSystemPrompt(cfg.systemPrompt, cfg.styleReferences, cfg.styleEnabled);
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

/** Çoklu video sentezinde tek geçişli yazım için toplam altyazı üst sınırı (karakter). */
export const MULTI_DIRECT_CHARS = 48_000;
/** Çoklu video planlama aşamasında tüm kaynaklar için toplam üst sınır (karakter). */
export const MULTI_OUTLINE_MAX_CHARS = 90_000;

export interface MultiVideoInput {
  sourceId: string;
  tag: string;
  title: string;
  transcript: string;
}

export interface MultiResumeState {
  sources: MultiVideoInput[];
  settings: Settings;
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
 * Birden fazla videonun altyazısını iki aşamada tek, yüksek izlenme süreli (retention) Türkçe scripte sentezler:
 * 1) Tematik kurgu planı (outline): tüm kaynakları video sırasına göre dizmeden tek anlatı omurgasında kurgular.
 * 2) Akıcı yazım (draft): planı izleyerek tüm kaynakları `[V1 dk:sn]` işaretleriyle harmanlayarak canlı akıtır.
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
  } = {},
): MultiPipelineRun {
  const deps: PipelineDeps = { ...realDeps, ...opts.deps };
  const directMaxChars = opts.directMaxChars ?? MULTI_DIRECT_CHARS;
  const outlineMaxChars = opts.outlineMaxChars ?? MULTI_OUTLINE_MAX_CHARS;
  const state: MultiResumeState = opts.resume
    ? { ...opts.resume, acts: opts.resume.acts.map((a) => [...a]) }
    : { sources, settings: s, outline: "", acc: "", nextAct: 0, acts: [] };

  let current: StreamHandle | null = null;
  let cancelled = false;
  let wake: (() => void) | null = null;

  const sourceMap: Record<string, string> = {};
  for (const src of state.sources) sourceMap[src.tag.toUpperCase()] = src.sourceId;

  const runWithRetry = async (req: {
    system: string;
    user: string;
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
          temperature: cfg.temperature,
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
    const promptSources: MultiPromptSource[] = state.sources.map((src) => ({
      tag: src.tag,
      title: src.title,
      transcript: src.transcript,
    }));
    const totalChars = state.sources.reduce((n, x) => n + x.transcript.length, 0);

    try {
      // Aşama 1: Tematik kurgu planı (devam etmede zaten hazırsa atlanır).
      if (!state.outline.trim()) {
        onProgress({ phase: "plan", done: 0, total: 2, label: `${state.sources.length} video için kurgu planlanıyor…` });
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

      const totalSteps = 1 + state.acts.length;
      if (state.acc) onSegments(parseSegments(state.acc, sourceMap));

      // Aşama 2: Planı izleyerek yüksek izlenme süreli tek script yazımı.
      const draftSystem = buildStyleSystemPrompt(MULTI_SYNTHESIS_SYSTEM_PROMPT, cfg.styleReferences, cfg.styleEnabled, { multi: true });
      for (let i = state.nextAct; i < state.acts.length; i++) {
        const stepLabel =
          state.acts.length > 1
            ? `Birleşik script yazılıyor (${i + 1}/${state.acts.length})…`
            : "Birleşik script yazılıyor…";
        onProgress({ phase: "ai", done: 1 + i, total: totalSteps, label: stepLabel });
        const base = state.acc ? state.acc + "\n\n" : "";
        const previousTail = state.acc ? state.acc.slice(-1200) : undefined;
        const user = buildMultiDraftMessage({
          outline: state.outline,
          sources: promptSources,
          actSections: state.acts[i],
          previousTail,
          actIndex: i,
          actTotal: state.acts.length,
          maxTotalChars: directMaxChars,
        });
        const out = await runWithRetry({
          system: draftSystem,
          user,
          onText: (full) => onSegments(parseSegments(base + full, sourceMap)),
          onRetryReset: () => onSegments(parseSegments(state.acc, sourceMap)),
        });
        state.acc = base + out.trim();
        state.nextAct = i + 1;
        onSegments(parseSegments(state.acc, sourceMap));
        onProgress({ phase: "ai", done: 1 + state.nextAct, total: totalSteps, label: stepLabel });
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
        { ...state, acts: state.acts.map((a) => [...a]) },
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
