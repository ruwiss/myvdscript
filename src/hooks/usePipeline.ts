import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { api, streamChat, type SubOption, type SubtitleList } from "../lib/api";
import { advanceStage } from "../lib/home";
import {
  MultiPipelineError,
  PipelineError,
  processMerge,
  processMultiVideo,
  processTranscript,
  type MergeInput,
  type MultiResumeState,
  type MultiVideoInput,
  type PipelineRun,
  type ProcessKind,
  type ResumeState,
} from "../lib/pipeline";
import { buildCustomRawMultiMessage, buildEditMessage, EDIT_SYSTEM_PROMPT, tagSourceTranscript, type MultiPromptSource } from "../lib/prompts";
import { parseSegments, segmentsToMarkdown } from "../lib/segmentParser";
import {
  activeSource,
  addSource,
  applyProcessed,
  isDerivedSource,
  isMixedSource,
  makeMixedSource,
  makeSource,
  NEW_TITLES,
  patchSource,
  rawSourcesOf,
  restoreHistory,
  sourceLabel,
  sourceTagMap,
  titleFromText,
  withPastedText,
} from "../lib/sources";
import { aiNotReadyMsg, aiReady, modelForTask } from "../lib/ai";
import { extractLeftEntities, mergeLeftEntities } from "../lib/leftEntities";
import { cachedDraft, withDraft } from "../lib/drafts";
import type { Project, ProcState, SavedPromptTarget, Segment, Settings, Source } from "../lib/types";
import { videoIdOf } from "../lib/youtube";

export const IDLE: ProcState = { running: false, phase: null, progress: null, error: null, live: null, sourceId: null, projectId: null, resumable: false };

/** Anlaşılır hale getirilmiş kaynak sekmelerinin başlık öneki. */
const CLARIFIED_PREFIX = "Anlaşılır · ";

/** Seçim bekleyen altyazı listesi (hangi kaynak için istendiği ile birlikte). */
export interface SubPick {
  projectId: string;
  sourceId: string;
  url: string;
  list: SubtitleList;
}

/** Sırada bekleyen "altyazıyı çek ve işle" işi (tekli ya da çoklu video). */
export type QueuedJob =
  | {
      kind?: "single";
      projectId: string;
      sourceId: string;
      url: string;
      title?: string;
      /** false: yalnızca altyazı çekilir, AI çalıştırılmaz (sonradan elle işlenir). */
      ai?: boolean;
    }
  | {
      kind: "multi";
      projectId: string;
      /** Birleşik script sekmesinin kimliği. */
      sourceId: string;
      items: { sourceId: string; url: string }[];
      customTitle?: string;
    }
  | {
      /** Yalnızca altyazıları çeker; `merge` verilmişse ardından mevcut metinle artımlı birleştirme başlar. */
      kind: "fetch";
      projectId: string;
      /** Sıra kimliği (ilk kaynak). */
      sourceId: string;
      items: { sourceId: string; url: string }[];
      merge?: { instruction?: string; targetId?: string; sourceIds?: string[] };
    };

/** Onay bekleyen artımlı birleştirme sonucu (fark görünümünde gösterilir). */
export interface MergeReview {
  projectId: string;
  /** Güncellenecek birleşik sekme; yoksa onayda `baseSourceId` + yeni kaynaklarla yeni birleşik sekme açılır. */
  targetId: string | null;
  baseSourceId: string | null;
  sourceIds: string[];
  instruction: string;
  oldText: string;
  newText: string;
}

/** `V1`, `V3` gibi etiketlerin en büyük numarası (yeni kaynağa çakışmayan etiket vermek için). */
function maxTag(refs: { tag: string }[]): number {
  return refs.reduce((m, r) => Math.max(m, Number(/^V(\d+)$/i.exec(r.tag)?.[1] ?? 0)), 0);
}

/** Birleştirmede mevcut metin: tek başlıksız bölümse düz metin, değilse `### [KONU: …]` biçimi (işaretsiz). */
export function scriptTextOf(segments: Segment[]): string {
  if (segments.length === 1 && (segments[0].title === "Metin" || !segments[0].title.trim())) return segments[0].text.trim();
  return segments.map((s) => `### [KONU: ${s.title}]\n\n${s.text.trim()}`).join("\n\n");
}

interface Resumable {
  projectId: string;
  sourceId: string;
  label: string;
  state: ResumeState;
  /** Önceki sürüm bu işleme için zaten geçmişe eklendi mi (devam sonucunda tekrar eklenmesin). */
  historyPushed: boolean;
}

interface MultiResumable {
  projectId: string;
  sourceId: string;
  label: string;
  customTitle?: string;
  state: MultiResumeState;
  historyPushed: boolean;
}

interface Opts {
  projectRef: MutableRefObject<Project | null>;
  mutate: (fn: (p: Project) => Project, render?: boolean) => void;
  /** Açık olsun olmasın bir projeyi günceller (açık değilse diskte). */
  updateProject: (id: string, fn: (p: Project) => Project) => Promise<void>;
  settingsRef: MutableRefObject<Settings>;
  toast: (msg: string, kind?: "error" | "info") => void;
  openSettings: () => void;
}

/**
 * Altyazı çekme ve AI ile işleme hattı. Her işlem başladığı projeye ve kaynağa yazar; kullanıcı
 * başka projeye geçse ya da ana sayfaya dönse de arka planda sürer. Aynı anda tek işlem çalışır;
 * meşgulken başlatılan bağlantılar sıraya alınır ve sırayla işlenir.
 */
export function usePipeline({ projectRef, mutate, updateProject, settingsRef, toast, openSettings }: Opts) {
  const [proc, setProc] = useState<ProcState>(IDLE);
  const procRef = useRef(proc);
  procRef.current = proc;
  const [subPick, setSubPick] = useState<SubPick | null>(null);
  const [mergeReview, setMergeReview] = useState<MergeReview | null>(null);
  const [queue, setQueue] = useState<QueuedJob[]>([]);
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const runRef = useRef<{ cancel: () => void } | null>(null);
  const resumeRef = useRef<Resumable | null>(null);
  const multiResumeRef = useRef<MultiResumable | null>(null);
  /** İptal edilemeyen bekleyen işlemler (altyazı çekme/liste) için jeton: değişirse sonuç yok sayılır. */
  const opRef = useRef(0);
  /** run'ın, işleme bitince otomatik "Anlaşılır" sekmesini başlatmak için çağırdığı işlev (döngüsel bağımlılık). */
  const clarifyRef = useRef<(pid: string, sourceId: string, activate: boolean) => Promise<boolean>>(async () => false);
  /** Altyazı çekme işi bitince artımlı birleştirmeyi başlatan işlev (startFetch'ten sonra tanımlanır). */
  const synthesizeRef = useRef<(targetMixId?: string) => Promise<void>>(async () => {});
  const mergeCoreRef = useRef<(pid: string, sourceIds: string[], o: { instruction?: string; targetId?: string }) => Promise<void>>(async () => {});
  /** Arka planda çalışan özel isim / yabancı terim çıkarım görevleri (proje silinince veya kapanışta iptal). */
  const entityRunsRef = useRef<Set<{ projectId: string; cancel: () => void }>>(new Set());

  /** Sol metin AI işlemesi bittiğinde özel isim ve yabancı terimleri sessizce çıkarıp projeye ekler. */
  const extractEntitiesBg = useCallback(
    (pid: string, segs: Segment[]) => {
      const cfg = settingsRef.current;
      if (!segs.length || !aiReady(cfg, "entities")) return;
      const cur = projectRef.current?.id === pid ? projectRef.current : null;
      const existingTerms = (cur?.leftEntities ?? []).map((e) => e.term);
      const handle = extractLeftEntities(segs, cfg, { existingTerms });
      const entry = { projectId: pid, cancel: handle.cancel };
      entityRunsRef.current.add(entry);
      handle.promise
        .then((terms) => {
          if (!terms.length) return;
          return updateProject(pid, (p) => {
            const merged = mergeLeftEntities(p.leftEntities ?? [], terms);
            return merged === p.leftEntities ? p : { ...p, leftEntities: merged };
          });
        })
        .catch(() => {
          /* sessiz: ana transkript işleme hattını asla bozmaz */
        })
        .finally(() => {
          entityRunsRef.current.delete(entry);
        });
    },
    [settingsRef, projectRef, updateProject],
  );

  const setQ = (q: QueuedJob[]) => {
    queueRef.current = q;
    setQueue(q);
  };

  /** Otomatik aşama (ayar açıksa): aşamayı yalnızca ileri taşır; proje açık olmasa da. */
  const bumpStage = useCallback(
    (pid: string, target: string) => {
      const st = settingsRef.current;
      if (!st.autoStage) return;
      void updateProject(pid, (p) => {
        const to = advanceStage(st.stages, p.stage, target);
        return to ? { ...p, stage: to } : p;
      }).catch(() => {});
    },
    [updateProject, settingsRef],
  );

  /** Kaynak (açık projede) silindiyse sonuç yazılmaz. Açık olmayan projede patchSource zaten yok sayar. */
  const sourceGone = useCallback(
    (pid: string, sourceId: string) => {
      const p = projectRef.current;
      return !!p && p.id === pid && !p.sources.some((x) => x.id === sourceId);
    },
    [projectRef],
  );

  /** Proje silme/temizleme için: o projenin (ya da hepsinin) çalışan ve sıradaki işlerini durdur. */
  const cancelRun = useCallback((projectId?: string) => {
    setQ(projectId ? queueRef.current.filter((j) => j.projectId !== projectId) : []);
    for (const entry of [...entityRunsRef.current]) {
      if (!projectId || entry.projectId === projectId) {
        entry.cancel();
        entityRunsRef.current.delete(entry);
      }
    }
    const cur = procRef.current;
    if (projectId && cur.projectId !== projectId) return;
    opRef.current++;
    runRef.current?.cancel();
    runRef.current = null;
    resumeRef.current = null;
    multiResumeRef.current = null;
    if (cur.running) setProc(IDLE);
  }, []);

  /** Proje açılınca: başka projenin hata/seçici durumu temizlenir, çalışan işlem sürer. */
  const reset = useCallback(() => {
    setSubPick(null);
    setProc((p) => (p.running ? p : IDLE));
  }, []);

  /** Kullanıcı İptal'e bastı. AI çalışıyorsa kısmi sonuç tutulur; altyazı aşamasında sonuç yok sayılır. */
  const cancel = useCallback(() => {
    if (runRef.current) runRef.current.cancel();
    else {
      opRef.current++;
      setProc(IDLE);
    }
  }, []);

  const run = useCallback(
    async (
      pid: string,
      sourceId: string,
      text: string,
      o: {
        label: string;
        resume?: Resumable;
        kind?: ProcessKind;
        customPrompt?: string;
        sourceMap?: Record<string, string>;
        multi?: boolean;
      },
    ) => {
      const s: Settings = settingsRef.current;
      const kind = o.kind ?? o.resume?.state.kind;
      const task = kind === "clarify" ? "clarify" : kind === "customRaw" || kind === "customProcessed" ? "customPrompt" : "transcript";
      if (!o.resume) {
        if (!aiReady(s, task)) {
          setProc({ ...IDLE, sourceId, projectId: pid, error: `${aiNotReadyMsg(s)}.` });
          openSettings();
          return;
        }
      }
      resumeRef.current = null;
      multiResumeRef.current = null;
      setProc({ running: true, phase: "ai", progress: { done: 0, total: 1 }, error: null, live: [], sourceId, projectId: pid, resumable: false });
      // 1. aşama önbelleği: kaynağın altyazısı değişmediyse taslak yeniden çıkarılmaz.
      const cur = projectRef.current?.id === pid ? projectRef.current.sources.find((x) => x.id === sourceId) : undefined;
      const sameRaw = !!cur && cur.transcriptRaw.trim() === text.trim();
      const pipeline = processTranscript(
        text,
        s,
        (segs: Segment[]) => setProc((p) => ({ ...p, live: segs })),
        (progress) => setProc((p) => ({ ...p, progress })),
        {
          resume: o.resume?.state,
          kind,
          customPrompt: o.customPrompt,
          sourceMap: o.sourceMap,
          multi: o.multi,
          drafts: !o.resume && (kind ?? "transcript") === "transcript" && sameRaw ? cachedDraft(cur!) : undefined,
          onDrafts: (parts) =>
            void updateProject(pid, (p) => patchSource(p, sourceId, (x) => (x.transcriptRaw.trim() === text.trim() ? withDraft(x, text, parts) : x))).catch(() => {}),
        },
      );
      runRef.current = pipeline;
      let historyPushed = o.resume?.historyPushed ?? false;
      try {
        const segs = await pipeline.promise;
        if (sourceGone(pid, sourceId)) return setProc(IDLE);
        await updateProject(pid, (p) => patchSource(p, sourceId, (src) => applyProcessed(src, segs, o.label, Date.now(), historyPushed)));
        bumpStage(pid, "processed");
        extractEntitiesBg(pid, segs);
        // Yeni ana AI metni geldiyse "Anlaşılır" sekmesi de (ayar açıksa) hemen ardından üretilir.
        if (
          kind !== "clarify" &&
          kind !== "customRaw" &&
          kind !== "customProcessed" &&
          segs.length &&
          settingsRef.current.autoClarify &&
          (await clarifyRef.current(pid, sourceId, false))
        ) {
          return;
        }
        setProc(IDLE);
      } catch (e: any) {
        if (sourceGone(pid, sourceId)) return setProc(IDLE);
        const pe = e instanceof PipelineError ? e : null;
        const partial = pe?.partial ?? [];
        if (partial.length) {
          const keep = historyPushed;
          await updateProject(pid, (p) => patchSource(p, sourceId, (src) => applyProcessed(src, partial, o.label, Date.now(), keep))).catch(() => {});
          historyPushed = true;
        }
        if (pe) resumeRef.current = { projectId: pid, sourceId, label: o.label, state: pe.resume, historyPushed };
        setProc({
          ...IDLE,
          sourceId,
          projectId: pid,
          resumable: !!pe,
          error: pe?.cancelled ? "İşlem iptal edildi — kısmi sonuç tutuldu." : `AI hatası: ${e?.message ?? e}`,
        });
      } finally {
        if (runRef.current === pipeline) runRef.current = null;
      }
    },
    [settingsRef, openSettings, bumpStage, extractEntitiesBg, updateProject, sourceGone, projectRef],
  );

  /** Çoklu video sentezini (plan + akıcı script yazımı) yürütür ve sonucu birleşik sekmeye yazar. */
  const runMulti = useCallback(
    async (
      pid: string,
      mixSourceId: string,
      inputs: MultiVideoInput[],
      o: { label: string; customTitle?: string; resume?: MultiResumable },
    ) => {
      const s: Settings = settingsRef.current;
      if (!o.resume && !aiReady(s)) {
        setProc({ ...IDLE, sourceId: mixSourceId, projectId: pid, error: `${aiNotReadyMsg(s)}.` });
        openSettings();
        return;
      }
      resumeRef.current = null;
      multiResumeRef.current = null;
      setProc({
        running: true,
        phase: "plan",
        progress: { done: 0, total: 2, label: `${inputs.length} videodan bilgi çıkarılıyor…` },
        error: null,
        live: [],
        sourceId: mixSourceId,
        projectId: pid,
        resumable: false,
      });
      // 1. aşama önbelleği: altyazısı değişmemiş kaynakların taslağı yeniden çıkarılmaz.
      const cachedInputs = inputs.map((x) => {
        const src = projectRef.current?.id === pid ? projectRef.current.sources.find((y) => y.id === x.sourceId) : undefined;
        const drafts = src ? cachedDraft(src, x.transcript) : undefined;
        return drafts ? { ...x, drafts } : x;
      });
      const pipeline = processMultiVideo(
        o.resume ? inputs : cachedInputs,
        s,
        (segs: Segment[]) => setProc((p) => ({ ...p, live: segs })),
        (progress) => setProc((p) => ({ ...p, phase: progress.phase, progress: { done: progress.done, total: progress.total, label: progress.label } })),
        {
          resume: o.resume?.state,
          onDrafts: (sid, parts) => {
            const t = inputs.find((x) => x.sourceId === sid)?.transcript ?? "";
            void updateProject(pid, (p) => patchSource(p, sid, (x) => withDraft(x, t, parts))).catch(() => {});
          },
        },
      );
      runRef.current = pipeline;
      let historyPushed = o.resume?.historyPushed ?? false;
      try {
        const res = await pipeline.promise;
        if (sourceGone(pid, mixSourceId)) return setProc(IDLE);
        const refs = inputs.map((x) => ({ sourceId: x.sourceId, tag: x.tag }));
        const finalTitle = o.customTitle?.trim() || res.suggestedTitle?.trim() || "";
        await updateProject(pid, (p) => {
          const q = patchSource(p, mixSourceId, (src) => ({
            ...applyProcessed(src, res.segments, o.label, Date.now(), historyPushed),
            mixedFrom: refs,
          }));
          if (finalTitle && NEW_TITLES.includes(q.title)) return { ...q, title: finalTitle };
          return q;
        });
        bumpStage(pid, "processed");
        extractEntitiesBg(pid, res.segments);
        if (res.segments.length && settingsRef.current.autoClarify && (await clarifyRef.current(pid, mixSourceId, false))) return;
        setProc(IDLE);
      } catch (e: any) {
        if (sourceGone(pid, mixSourceId)) return setProc(IDLE);
        const pe = e instanceof MultiPipelineError ? e : null;
        const partial = pe?.partial ?? [];
        if (partial.length) {
          const keep = historyPushed;
          const refs = inputs.map((x) => ({ sourceId: x.sourceId, tag: x.tag }));
          await updateProject(pid, (p) =>
            patchSource(p, mixSourceId, (src) => ({ ...applyProcessed(src, partial, o.label, Date.now(), keep), mixedFrom: refs })),
          ).catch(() => {});
          historyPushed = true;
        }
        if (pe) {
          multiResumeRef.current = {
            projectId: pid,
            sourceId: mixSourceId,
            label: o.label,
            customTitle: o.customTitle,
            state: pe.resume,
            historyPushed,
          };
        }
        setProc({
          ...IDLE,
          sourceId: mixSourceId,
          projectId: pid,
          resumable: !!pe,
          error: pe?.cancelled ? "İşlem iptal edildi — kısmi sonuç tutuldu." : `AI hatası: ${e?.message ?? e}`,
        });
      } finally {
        if (runRef.current === pipeline) runRef.current = null;
      }
    },
    [settingsRef, openSettings, bumpStage, extractEntitiesBg, updateProject, sourceGone, projectRef],
  );

  /** Açık projenin etkin kaynağı için AI işlemesi. */
  const runActive = useCallback(
    (sourceId: string, text: string, o: { label: string; resume?: Resumable }) => {
      const pid = projectRef.current?.id;
      if (pid) void run(pid, sourceId, text, o);
    },
    [projectRef, run],
  );

  /** Hata/iptal sonrası kaldığı parçadan devam eder. */
  const resume = useCallback(() => {
    const pid = projectRef.current?.id;
    const mr = multiResumeRef.current;
    if (mr && mr.projectId === pid) {
      void runMulti(mr.projectId, mr.sourceId, mr.state.sources, { label: mr.label, customTitle: mr.customTitle, resume: mr });
      return;
    }
    const r = resumeRef.current;
    if (!r || r.projectId !== pid) return;
    void run(r.projectId, r.sourceId, r.state.transcript, { label: r.label, resume: r });
  }, [projectRef, run, runMulti]);

  /** Altyazıyı al (sıra: İngilizce > Türkçe > diğer) ve AI ile işle. Kuyruğu yok sayar; çağıran meşguliyeti kontrol eder. */
  const startFetch = useCallback(
    async (job: QueuedJob) => {
      const token = ++opRef.current;
      setSubPick(null);
      if (job.kind === "multi") {
        const { projectId: pid, sourceId: mixSourceId, items, customTitle } = job;
        setProc({
          ...IDLE,
          running: true,
          phase: "transcript",
          progress: { done: 0, total: items.length, label: `Altyazı çekiliyor (1/${items.length})` },
          sourceId: mixSourceId,
          projectId: pid,
        });
        const ready: MultiVideoInput[] = [];
        const failed: { url: string; err: string }[] = [];
        for (let i = 0; i < items.length; i++) {
          if (opRef.current !== token) return;
          const item = items[i];
          setProc((prev) => ({
            ...prev,
            running: true,
            phase: "transcript",
            progress: { done: i, total: items.length, label: `Altyazı çekiliyor (${i + 1}/${items.length})` },
            sourceId: mixSourceId,
            projectId: pid,
          }));
          try {
            const tr = await api.fetchDefaultTranscript(item.url);
            if (opRef.current !== token) return;
            const title = tr.title?.trim() || "";
            const tag = `V${ready.length + 1}`;
            await updateProject(pid, (p) =>
              patchSource(p, item.sourceId, (s) => ({
                ...s,
                url: item.url,
                transcriptRaw: tr.text,
                title: s.title.trim() || title,
                procLabel: `Altyazı: ${tr.lang}`,
                fetchError: undefined,
              })),
            );
            ready.push({ sourceId: item.sourceId, tag, title: title || item.url, transcript: tr.text });
          } catch (e: any) {
            if (opRef.current !== token) return;
            const msg = String(e?.message ?? e);
            failed.push({ url: item.url, err: msg });
            await updateProject(pid, (p) =>
              patchSource(p, item.sourceId, (s) => ({ ...s, url: item.url, fetchError: msg })),
            ).catch(() => {});
          }
        }
        if (opRef.current !== token) return;

        if (!ready.length) {
          setProc({
            ...IDLE,
            sourceId: mixSourceId,
            projectId: pid,
            error: `Hiçbir videonun altyazısı alınamadı (${failed[0]?.err ?? "bilinmeyen hata"}). Ayrı video sekmelerinden altyazı seçip tekrar birleştirebilirsiniz.`,
          });
          return;
        }

        const refs = ready.map((r) => ({ sourceId: r.sourceId, tag: r.tag }));
        await updateProject(pid, (p) => {
          const q = patchSource(p, mixSourceId, (s) => ({ ...s, mixedFrom: refs }));
          const fallbackTitle = customTitle?.trim() || (ready.length === 1 ? ready[0].title : "");
          return fallbackTitle && NEW_TITLES.includes(q.title) ? { ...q, title: fallbackTitle } : q;
        });

        if (failed.length) {
          toast(`${failed.length} videonun altyazısı alınamadı; ${ready.length} video ile devam ediliyor`, "error");
        } else {
          toast(`${ready.length} videonun altyazısı alındı, tek script olarak birleştiriliyor`);
        }

        if (ready.length === 1) {
          const only = ready[0];
          const tagged = tagSourceTranscript(only.transcript, only.tag);
          await run(pid, mixSourceId, tagged, {
            label: "1 video (diğerleri alınamadı)",
            sourceMap: { [only.tag]: only.sourceId },
          });
          return;
        }

        await runMulti(pid, mixSourceId, ready, { label: `${ready.length} video birleşimi`, customTitle });
        return;
      }

      if (job.kind === "fetch") {
        const { projectId: pid, items, merge } = job;
        const first = items[0]?.sourceId ?? job.sourceId;
        const label = (i: number) => (items.length > 1 ? `Altyazı çekiliyor (${i + 1}/${items.length})` : "Altyazı çekiliyor…");
        setProc({ ...IDLE, running: true, phase: "transcript", progress: { done: 0, total: items.length, label: label(0) }, sourceId: first, projectId: pid });
        let ok = 0;
        let lastErr = "";
        for (let i = 0; i < items.length; i++) {
          if (opRef.current !== token) return;
          const item = items[i];
          setProc((prev) => ({ ...prev, progress: { done: i, total: items.length, label: label(i) } }));
          try {
            const tr = await api.fetchDefaultTranscript(item.url);
            if (opRef.current !== token) return;
            const title = tr.title?.trim() || "";
            await updateProject(pid, (p) => {
              const q = patchSource(p, item.sourceId, (s) => ({
                ...s,
                url: item.url,
                transcriptRaw: tr.text,
                title: s.title.trim() || title,
                procLabel: `Altyazı: ${tr.lang}`,
                fetchError: undefined,
              }));
              return title && NEW_TITLES.includes(q.title) ? { ...q, title } : q;
            });
            ok++;
          } catch (e: any) {
            if (opRef.current !== token) return;
            lastErr = String(e?.message ?? e);
            await updateProject(pid, (p) => patchSource(p, item.sourceId, (s) => ({ ...s, url: item.url, fetchError: lastErr }))).catch(() => {});
          }
        }
        if (opRef.current !== token) return;
        if (!ok) {
          setProc({ ...IDLE, sourceId: first, projectId: pid, error: `Altyazı alınamadı: ${lastErr || "bilinmeyen hata"}` });
          return;
        }
        if (ok < items.length) toast(`${items.length - ok} videonun altyazısı alınamadı`, "error");
        setProc(IDLE);
        if (merge) {
          await mergeCoreRef.current(pid, merge.sourceIds ?? items.map((x) => x.sourceId), merge);
          return;
        }
        toast(ok > 1 ? `${ok} videonun altyazısı alındı · AI ile işlemek için “Yeniden işle” menüsünü kullanın` : "Altyazı alındı · AI ile işlemek için “Yeniden işle” menüsünü kullanın");
        return;
      }

      const { projectId: pid, sourceId, url, title: manualTitle, ai = true } = job;
      setProc({ ...IDLE, running: true, phase: "transcript", sourceId, projectId: pid });
      try {
        // Başarısız olsa da kaynak bağlantısını hatırlasın (Yeniden dene).
        await updateProject(pid, (p) => patchSource(p, sourceId, (s) => (s.url === url && !s.fetchError ? s : { ...s, url, fetchError: undefined })));
        const tr = await api.fetchDefaultTranscript(url);
        if (opRef.current !== token) return;
        const title = manualTitle?.trim() || tr.title?.trim() || "";
        await updateProject(pid, (p) => {
          const q = patchSource(p, sourceId, (s) => ({
            ...s,
            url,
            transcriptRaw: tr.text,
            title: manualTitle?.trim() || s.title.trim() || title,
            fetchError: undefined,
          }));
          return title && NEW_TITLES.includes(q.title) ? { ...q, title } : q;
        });
        if (opRef.current !== token) return;
        if (!ai) {
          await updateProject(pid, (p) => patchSource(p, sourceId, (s) => ({ ...s, procLabel: `Altyazı: ${tr.lang}` })));
          setProc(IDLE);
          toast(`Altyazı alındı (${tr.lang}) · AI ile işlemek için “Yeniden işle” menüsünü kullanın`);
          return;
        }
        toast(projectRef.current?.id === pid ? `Altyazı alındı (${tr.lang})` : `“${title || url}” altyazısı alındı, işleniyor`);
        await run(pid, sourceId, tr.text, { label: `Altyazı: ${tr.lang}` });
      } catch (e: any) {
        if (opRef.current !== token) return;
        setProc({ ...IDLE, sourceId, projectId: pid, error: String(e?.message ?? e) });
      }
    },
    [updateProject, run, runMulti, toast, projectRef],
  );

  /** Bağlantıdan altyazı çekip işler; başka işlem sürüyorsa sıraya alır. */
  const fetchForSource = useCallback(
    (sourceId: string, url: string, title?: string, projectId?: string, ai = true) => {
      const pid = projectId ?? projectRef.current?.id;
      if (!pid) return;
      const job: QueuedJob = { kind: "single", projectId: pid, sourceId, url, title, ai };
      if (procRef.current.running || queueRef.current.length) {
        if (queueRef.current.some((j) => j.sourceId === sourceId)) return toast("Bu bağlantı zaten sırada");
        setQ([...queueRef.current, job]);
        toast(`Sıraya eklendi (${queueRef.current.length}. sırada); önceki işlem bitince başlayacak`);
        return;
      }
      void startFetch(job);
    },
    [projectRef, startFetch, toast],
  );

  /** Birden fazla video bağlantısını çekip tek birleşik scripte sentezler; meşgulse sıraya alır. */
  const fetchMultiForProject = useCallback(
    (projectId: string, mixSourceId: string, items: { sourceId: string; url: string }[], customTitle?: string) => {
      const job: QueuedJob = { kind: "multi", projectId, sourceId: mixSourceId, items, customTitle };
      if (procRef.current.running || queueRef.current.length) {
        if (queueRef.current.some((j) => j.sourceId === mixSourceId)) return toast("Bu çoklu video işi zaten sırada");
        setQ([...queueRef.current, job]);
        toast(`Çoklu video projesi sıraya eklendi (${queueRef.current.length}. sırada)`);
        return;
      }
      void startFetch(job);
    },
    [startFetch, toast],
  );

  // Çalışan işlem bitince (başarılı, hatalı ya da iptal) sıradaki iş başlar.
  useEffect(() => {
    if (proc.running || !queue.length) return;
    const [next, ...rest] = queue;
    setQ(rest);
    void startFetch(next);
  }, [proc.running, queue, startFetch]);

  /** Altyazıları (AI olmadan) çeker; `merge` verilirse ardından mevcut metinle artımlı birleştirme başlar. Meşgulse sıraya alır. */
  const fetchSourcesOnly = useCallback(
    (projectId: string, items: { sourceId: string; url: string }[], merge?: { instruction?: string; targetId?: string; sourceIds?: string[] }) => {
      if (!items.length) return;
      const job: QueuedJob = { kind: "fetch", projectId, sourceId: items[0].sourceId, items, merge };
      if (procRef.current.running || queueRef.current.length) {
        setQ([...queueRef.current, job]);
        toast(`Sıraya eklendi (${queueRef.current.length}. sırada)`);
        return;
      }
      void startFetch(job);
    },
    [startFetch, toast],
  );

  /** Sıradaki bir işi çıkarır. */
  const dequeue = useCallback((sourceId: string) => setQ(queueRef.current.filter((j) => j.sourceId !== sourceId)), []);

  /**
   * Açık projedeki tüm gerçek kaynakları (video/metin) tek, akıcı ve yüksek izlenme süreli birleşik scriptte sentezler.
   * Altyazısı henüz çekilmemiş video kaynakları varsa önce onların altyazısını çeker.
   */
  const synthesizeProject = useCallback(
    async (targetMixId?: string, customTitle?: string) => {
      const p = projectRef.current;
      if (!p || procRef.current.running) return;
      const cfg = settingsRef.current;
      if (!aiReady(cfg, "transcript")) {
        openSettings();
        toast(aiNotReadyMsg(cfg), "error");
        return;
      }
      const raws = rawSourcesOf(p).filter((s) => s.transcriptRaw.trim() || s.url.trim() || s.segments.length > 0);
      if (raws.length < 2) {
        toast("Birleştirmek için en az 2 kaynak video ya da metin gerekli", "error");
        return;
      }

      const pid = p.id;
      const existingMix =
        (targetMixId ? p.sources.find((s) => s.id === targetMixId && !isDerivedSource(s)) : null) ??
        p.sources.find((s) => isMixedSource(s) && !isDerivedSource(s));
      const initialRefs = raws.map((s, i) => ({ sourceId: s.id, tag: `V${i + 1}` }));
      let mixId: string;
      if (existingMix) {
        mixId = existingMix.id;
        mutate((cur) => ({
          ...patchSource(cur, mixId, (s) => ({ ...s, mixedFrom: initialRefs })),
          activeSourceId: mixId,
        }));
      } else {
        const mix = makeMixedSource(initialRefs, "Birleşik Script");
        mixId = mix.id;
        mutate((cur) => ({ ...cur, sources: [mix, ...cur.sources], activeSourceId: mix.id }));
      }

      const token = ++opRef.current;
      const missing = raws.filter((s) => !s.transcriptRaw.trim() && !s.segments.length && s.url.trim());
      const fetched = new Map<string, { text: string; title: string }>();
      let failCount = 0;

      if (missing.length) {
        setProc({
          ...IDLE,
          running: true,
          phase: "transcript",
          progress: { done: 0, total: missing.length, label: `Eksik altyazılar çekiliyor (1/${missing.length})` },
          sourceId: mixId,
          projectId: pid,
        });
        for (let i = 0; i < missing.length; i++) {
          if (opRef.current !== token) return;
          const s = missing[i];
          setProc((prev) => ({
            ...prev,
            progress: { done: i, total: missing.length, label: `Eksik altyazılar çekiliyor (${i + 1}/${missing.length})` },
          }));
          try {
            const tr = await api.fetchDefaultTranscript(s.url);
            if (opRef.current !== token) return;
            const title = tr.title?.trim() || s.title;
            fetched.set(s.id, { text: tr.text, title });
            await updateProject(pid, (cur) =>
              patchSource(cur, s.id, (x) => ({
                ...x,
                transcriptRaw: tr.text,
                title: x.title.trim() || title,
                procLabel: `Altyazı: ${tr.lang}`,
                fetchError: undefined,
              })),
            );
          } catch (e: any) {
            if (opRef.current !== token) return;
            failCount++;
            const msg = String(e?.message ?? e);
            await updateProject(pid, (cur) => patchSource(cur, s.id, (x) => ({ ...x, fetchError: msg }))).catch(() => {});
          }
        }
      }

      if (opRef.current !== token) return;
      const inputs: MultiVideoInput[] = [];
      for (const s of raws) {
        const got = fetched.get(s.id);
        const transcript = (got?.text ?? s.transcriptRaw).trim() || (s.segments.length ? segmentsToMarkdown(s.segments) : "");
        if (!transcript) continue;
        const tag = `V${inputs.length + 1}`;
        inputs.push({ sourceId: s.id, tag, title: (got?.title || s.title).trim() || sourceLabel(s, inputs.length), transcript });
      }

      if (inputs.length < 2) {
        setProc({
          ...IDLE,
          sourceId: mixId,
          projectId: pid,
          error:
            inputs.length === 0
              ? "Hiçbir kaynaktan altyazı alınamadı."
              : "Birleştirme için en az 2 kaynağın altyazısı hazır olmalı; eksik kaynağın sekmesinden altyazı seçip tekrar deneyin.",
        });
        return;
      }

      if (failCount) toast(`${failCount} kaynağın altyazısı alınamadı; ${inputs.length} kaynak birleştiriliyor`, "error");
      // Gerçekleşen V1/V2 etiketlerini akış başlamadan önce birleşik sekmeye işle (kısmi/canlı eşleşme uyumu).
      const readyRefs = inputs.map((x) => ({ sourceId: x.sourceId, tag: x.tag }));
      await updateProject(pid, (cur) => patchSource(cur, mixId, (s) => ({ ...s, mixedFrom: readyRefs }))).catch(() => {});
      await runMulti(pid, mixId, inputs, { label: `${inputs.length} video birleşimi`, customTitle });
    },
    [projectRef, settingsRef, openSettings, toast, mutate, updateProject, runMulti],
  );
  synthesizeRef.current = (id?: string) => synthesizeProject(id);

  /**
   * Artımlı birleştirme: mevcut anlatım metnini (birleşik sekme ya da işlenmiş tek kaynak) koruyarak yeni
   * kaynak(lar)ın bilgisini yedirir. Sonuç hemen yazılmaz; fark görünümünde kullanıcı onayına sunulur.
   * Mevcut metin yoksa tüm kaynaklardan sıfırdan birleştirme / tekli işleme yapılır.
   */
  const mergeCore = useCallback(
    async (pid: string, sourceIds: string[], o: { instruction?: string; targetId?: string }) => {
      const p = projectRef.current?.id === pid ? projectRef.current : null;
      if (!p) return toast("Birleştirme için projenin açık olması gerekir", "error");
      const cfg = settingsRef.current;
      const newSet = new Set(sourceIds);
      const target =
        (o.targetId ? p.sources.find((x) => x.id === o.targetId && isMixedSource(x) && !isDerivedSource(x)) : undefined) ??
        p.sources.find((x) => isMixedSource(x) && !isDerivedSource(x)) ??
        null;
      const act = activeSource(p);
      const baseCands = rawSourcesOf(p).filter((x) => !newSet.has(x.id) && x.segments.length > 0);
      const base = target?.segments.length ? null : (baseCands.find((x) => x.id === act.id) ?? baseCands[0] ?? null);
      const baseSegs = target?.segments.length ? target.segments : (base?.segments ?? []);
      const news = sourceIds
        .map((id) => p.sources.find((x) => x.id === id))
        .filter((x): x is Source => !!x && (!!x.transcriptRaw.trim() || x.segments.length > 0));
      if (!news.length) return toast("Birleştirilecek kaynakta metin yok", "error");

      if (!baseSegs.length) {
        // Birleştirilecek mevcut metin yok: tüm kaynaklardan sıfırdan üret.
        const ready = rawSourcesOf(p).filter((x) => x.transcriptRaw.trim() || x.segments.length > 0);
        if (ready.length >= 2) return void (await synthesizeRef.current(target?.id));
        const only = news[0];
        if (only.transcriptRaw.trim()) await run(pid, only.id, only.transcriptRaw, { label: "Varsayılan istem" });
        return;
      }

      const refs = target?.mixedFrom ?? (base ? [{ sourceId: base.id, tag: "V1" }] : []);
      let n = maxTag(refs);
      const inputs: MergeInput[] = news.map((x) => {
        const transcript = x.transcriptRaw.trim() || segmentsToMarkdown(x.segments);
        const tag = refs.find((r) => r.sourceId === x.id)?.tag ?? `V${++n}`;
        return { sourceId: x.id, tag, title: x.title.trim() || sourceLabel(x, p.sources.indexOf(x)), transcript, drafts: cachedDraft(x, transcript) };
      });
      const holder = target?.id ?? base!.id;
      const oldText = scriptTextOf(baseSegs);
      resumeRef.current = null;
      multiResumeRef.current = null;
      setProc({ ...IDLE, running: true, phase: "ai", progress: { done: 0, total: 1, label: "Birleştirme hazırlanıyor…" }, sourceId: holder, projectId: pid });
      const job = processMerge(oldText, inputs, cfg, () => {}, (progress) => setProc((prev) => ({ ...prev, progress })), {
        instruction: o.instruction,
        onDrafts: (sid, parts) => {
          const t = inputs.find((x) => x.sourceId === sid)?.transcript ?? "";
          void updateProject(pid, (q) => patchSource(q, sid, (x) => withDraft(x, t, parts))).catch(() => {});
        },
      });
      runRef.current = job;
      try {
        const newText = await job.promise;
        if (runRef.current !== job) return;
        setProc(IDLE);
        setMergeReview({
          projectId: pid,
          targetId: target?.id ?? null,
          baseSourceId: base?.id ?? null,
          sourceIds: news.map((x) => x.id),
          instruction: o.instruction?.trim() ?? "",
          oldText,
          newText,
        });
      } catch (e: any) {
        if (runRef.current !== job) return;
        const msg = String(e?.message ?? e);
        setProc({
          ...IDLE,
          sourceId: holder,
          projectId: pid,
          error: msg === "İptal edildi" ? "Birleştirme iptal edildi — mevcut metin korundu." : `Birleştirme hatası: ${msg} — mevcut metin korundu.`,
        });
      } finally {
        if (runRef.current === job) runRef.current = null;
      }
    },
    [projectRef, settingsRef, toast, run, updateProject],
  );
  mergeCoreRef.current = mergeCore;

  /** Menüden: seçilen kaynakları mevcut metinle (isteğe bağlı talimatla) birleştirir; altyazısı eksikse önce çeker. */
  const mergeSources = useCallback(
    (sourceIds: string[], o: { instruction?: string; targetId?: string } = {}) => {
      const p = projectRef.current;
      if (!p || !sourceIds.length) return;
      if (procRef.current.running) return toast("Önceki işlem bitince birleştirebilirsiniz", "error");
      const cfg = settingsRef.current;
      if (!aiReady(cfg, "transcript")) {
        openSettings();
        return toast(aiNotReadyMsg(cfg), "error");
      }
      const missing = sourceIds
        .map((id) => p.sources.find((x) => x.id === id))
        .filter((x): x is Source => !!x && !x.transcriptRaw.trim() && !x.segments.length && !!x.url.trim())
        .map((x) => ({ sourceId: x.id, url: x.url.trim() }));
      if (missing.length) return fetchSourcesOnly(p.id, missing, { ...o, sourceIds });
      void mergeCore(p.id, sourceIds, o);
    },
    [projectRef, settingsRef, openSettings, toast, fetchSourcesOnly, mergeCore],
  );

  /** Fark görünümünde onaylanan birleştirmeyi uygular (önceki sürüm geçmişe girer). */
  const acceptMerge = useCallback(
    async (finalText?: string) => {
      const r = mergeReview;
      if (!r) return;
      setMergeReview(null);
      const segs = parseSegments(finalText ?? r.newText);
      if (!segs.length) return toast("Birleştirilmiş metin boş", "error");
      const label = `Birleştirme: +${r.sourceIds.length} kaynak`;
      await updateProject(r.projectId, (p) => {
        const target = r.targetId ? p.sources.find((x) => x.id === r.targetId) : undefined;
        if (target) {
          const refs = [...(target.mixedFrom ?? [])];
          for (const id of r.sourceIds) if (!refs.some((x) => x.sourceId === id)) refs.push({ sourceId: id, tag: `V${maxTag(refs) + 1}` });
          return { ...patchSource(p, target.id, (src) => ({ ...applyProcessed(src, segs, label), mixedFrom: refs })), activeSourceId: target.id };
        }
        const ids = [r.baseSourceId, ...r.sourceIds].filter((x): x is string => !!x && p.sources.some((y) => y.id === x));
        const mix = applyProcessed(makeMixedSource(ids.map((id, i) => ({ sourceId: id, tag: `V${i + 1}` })), "Birleşik Script"), segs, label);
        return { ...p, sources: [mix, ...p.sources], activeSourceId: mix.id };
      });
      bumpStage(r.projectId, "processed");
      extractEntitiesBg(r.projectId, segs);
      toast("Birleştirme uygulandı");
    },
    [mergeReview, updateProject, bumpStage, extractEntitiesBg, toast],
  );

  /** Birleştirmeyi reddeder; metin değişmez (çıkarılan taslaklar önbellekte kalır, tekrar denemek ucuzdur). */
  const rejectMerge = useCallback(() => {
    if (!mergeReview) return;
    setMergeReview(null);
    toast("Birleştirme reddedildi — metin değişmedi");
  }, [mergeReview, toast]);

  /** Fark görünümünden farklı bir talimatla yeniden üretir. */
  const retryMerge = useCallback(
    (instruction: string) => {
      const r = mergeReview;
      if (!r) return;
      setMergeReview(null);
      void mergeCore(r.projectId, r.sourceIds, { instruction, targetId: r.targetId ?? undefined });
    },
    [mergeReview, mergeCore],
  );

  /**
   * Özel / kayıtlı istemi çalıştırır ve sonucu her zaman ayrı bir kaynak sekmesinde açar:
   * - `target === "raw"`: varsayılan sistem istemi yerine bu istemle ham transkript(ler)i işler (orijinal sekme korunur).
   * - `target === "processed"`: aktif sekmedeki işlenmiş metin üzerine bu istemi uygular (yeni sekmede açılır).
   */
  const runCustomPrompt = useCallback(
    async (opts: { name?: string; prompt: string; target: SavedPromptTarget; savedPromptId?: string }) => {
      const p = projectRef.current;
      const promptText = opts.prompt.trim();
      if (!p || procRef.current.running || !promptText) return;
      const cfg = settingsRef.current;
      if (!aiReady(cfg, "customPrompt")) {
        openSettings();
        toast(aiNotReadyMsg(cfg), "error");
        return;
      }
      const src = activeSource(p);
      const labelPrefix = opts.name?.trim() || "Özel";

      // Türetilmiş sekmelerde (Anlaşılır / başka özel istem) ham transkript hedefi için asıl kaynağı bul.
      const resolveOrigin = (cur: Project, start: Source): Source => {
        let node = start;
        const visited = new Set<string>([node.id]);
        while (node.clarifiedFrom || node.promptFrom) {
          const parentId = node.clarifiedFrom ?? node.promptFrom!;
          if (visited.has(parentId)) break;
          const parent = cur.sources.find((x) => x.id === parentId);
          if (!parent) break;
          visited.add(parent.id);
          node = parent;
        }
        return node;
      };

      if (opts.target === "raw") {
        const origin = resolveOrigin(p, src);
        const mixedOrigin = isMixedSource(origin) || isMixedSource(src);
        if (mixedOrigin) {
          const refs = origin.mixedFrom?.length
            ? origin.mixedFrom
            : src.mixedFrom?.length
              ? src.mixedFrom
              : rawSourcesOf(p).map((s, i) => ({ sourceId: s.id, tag: `V${i + 1}` }));
          const multiInputs: MultiPromptSource[] = [];
          const actualRefs: { sourceId: string; tag: string }[] = [];
          for (const ref of refs) {
            const rawSrc = p.sources.find((x) => x.id === ref.sourceId);
            if (!rawSrc) continue;
            const text = rawSrc.transcriptRaw.trim() || (rawSrc.segments.length ? segmentsToMarkdown(rawSrc.segments) : "");
            if (!text) continue;
            const tag = `V${multiInputs.length + 1}`;
            actualRefs.push({ sourceId: rawSrc.id, tag });
            multiInputs.push({
              tag,
              title: rawSrc.title.trim() || sourceLabel(rawSrc, p.sources.indexOf(rawSrc)),
              transcript: text,
            });
          }
          if (!multiInputs.length) {
            toast("Çoklu kaynaklar için ham transkript bulunamadı", "error");
            return;
          }
          const payload = buildCustomRawMultiMessage(multiInputs);
          const sMap = sourceTagMap(actualRefs);
          let targetId = "";
          await updateProject(p.id, (cur) => {
            const reusable =
              src.promptTarget === "raw" && opts.savedPromptId && src.promptId === opts.savedPromptId
                ? src
                : opts.savedPromptId
                  ? cur.sources.find((s) => s.promptFrom === origin.id && s.promptId === opts.savedPromptId && s.promptTarget === "raw")
                  : undefined;
            if (reusable) {
              targetId = reusable.id;
              const q = patchSource(cur, reusable.id, (s) => ({
                ...s,
                title: `${labelPrefix} · ${sourceLabel(origin, Math.max(0, cur.sources.indexOf(origin)))}`,
                mixedFrom: actualRefs,
                promptText,
                promptTarget: "raw",
                ...(opts.savedPromptId ? { promptId: opts.savedPromptId } : {}),
              }));
              return { ...q, activeSourceId: reusable.id };
            }
            const baseName = sourceLabel(origin, Math.max(0, cur.sources.indexOf(origin)));
            const next: Source = {
              ...makeMixedSource(actualRefs, `${labelPrefix} · ${baseName}`),
              promptFrom: origin.id,
              ...(opts.savedPromptId ? { promptId: opts.savedPromptId } : {}),
              promptText,
              promptTarget: "raw",
            };
            targetId = next.id;
            return addSource(cur, next);
          });
          if (!targetId) return;
          await run(p.id, targetId, payload, {
            label: `${labelPrefix} (Ham · ${multiInputs.length} video)`,
            kind: "customRaw",
            customPrompt: promptText,
            sourceMap: sMap,
            multi: true,
          });
          return;
        }

        const rawText = origin.transcriptRaw.trim() || src.transcriptRaw.trim();
        if (!rawText) {
          toast("Bu kaynakta ham transkript bulunamadı", "error");
          return;
        }
        let targetId = "";
        await updateProject(p.id, (cur) => {
          const reusable =
            src.promptTarget === "raw" && opts.savedPromptId && src.promptId === opts.savedPromptId
              ? src
              : opts.savedPromptId
                ? cur.sources.find((s) => s.promptFrom === origin.id && s.promptId === opts.savedPromptId && s.promptTarget === "raw")
                : undefined;
          const baseName = sourceLabel(origin, Math.max(0, cur.sources.indexOf(origin)));
          if (reusable) {
            targetId = reusable.id;
            const q = patchSource(cur, reusable.id, (s) => ({
              ...s,
              title: `${labelPrefix} · ${baseName}`,
              url: origin.url,
              transcriptRaw: rawText,
              chaptersTr: s.chaptersTr ?? origin.chaptersTr,
              promptText,
              promptTarget: "raw",
              ...(opts.savedPromptId ? { promptId: opts.savedPromptId } : {}),
            }));
            return { ...q, activeSourceId: reusable.id };
          }
          const next: Source = {
            ...makeSource(origin.url, `${labelPrefix} · ${baseName}`),
            transcriptRaw: rawText,
            chaptersTr: origin.chaptersTr,
            promptFrom: origin.id,
            ...(opts.savedPromptId ? { promptId: opts.savedPromptId } : {}),
            promptText,
            promptTarget: "raw",
          };
          targetId = next.id;
          return addSource(cur, next);
        });
        if (!targetId) return;
        await run(p.id, targetId, rawText, {
          label: `${labelPrefix} (Ham)`,
          kind: "customRaw",
          customPrompt: promptText,
        });
        return;
      }

      // target === "processed": aktif sekmedeki işlenmiş metin üzerine çalışır ve sonucu ayrı sekmede açar.
      if (!src.segments.length) {
        toast("İşlenmiş metin üzerine çalıştırmak için önce metnin işlenmiş olması gerekir", "error");
        return;
      }
      const md = segmentsToMarkdown(src.segments);
      const isMulti = isMixedSource(src);
      const sMap = isMulti ? sourceTagMap(src.mixedFrom) : undefined;
      let targetId = "";
      await updateProject(p.id, (cur) => {
        const reusable =
          src.promptTarget === "processed" && opts.savedPromptId && src.promptId === opts.savedPromptId
            ? src
            : opts.savedPromptId
              ? cur.sources.find((s) => s.promptFrom === src.id && s.promptId === opts.savedPromptId && s.promptTarget === "processed")
              : undefined;
        const baseName = sourceLabel(src, Math.max(0, cur.sources.indexOf(src)));
        if (reusable) {
          targetId = reusable.id;
          const q = patchSource(cur, reusable.id, (s) => ({
            ...s,
            url: src.url,
            transcriptRaw: src.transcriptRaw,
            chaptersTr: s.chaptersTr ?? src.chaptersTr,
            mixedFrom: src.mixedFrom,
            promptText,
            promptTarget: "processed",
            ...(opts.savedPromptId ? { promptId: opts.savedPromptId } : {}),
          }));
          return { ...q, activeSourceId: reusable.id };
        }
        const next: Source = {
          ...makeSource(src.url, `${labelPrefix} · ${baseName}`),
          transcriptRaw: src.transcriptRaw,
          chaptersTr: src.chaptersTr,
          promptFrom: src.id,
          ...(opts.savedPromptId ? { promptId: opts.savedPromptId } : {}),
          promptText,
          promptTarget: "processed",
          ...(src.mixedFrom?.length ? { mixedFrom: src.mixedFrom } : {}),
        };
        targetId = next.id;
        return addSource(cur, next);
      });
      if (!targetId) return;
      await run(p.id, targetId, md, {
        label: `${labelPrefix} (İşlenmiş)`,
        kind: "customProcessed",
        customPrompt: promptText,
        sourceMap: sMap,
        multi: isMulti,
      });
    },
    [projectRef, settingsRef, openSettings, toast, updateProject, run],
  );

  /** Etkin kaynağın altyazısını varsayılan istemle yeniden işler (altyazı yoksa bağlantıdan yeniden çeker). */
  const reprocess = useCallback(() => {
    const p = projectRef.current;
    if (!p) return;
    const src = activeSource(p);
    if (src.clarifiedFrom) {
      const parent = p.sources.find((s) => s.id === src.clarifiedFrom);
      if (parent?.segments.length) {
        void clarifyRef.current(p.id, parent.id, true);
        return;
      }
      if (src.segments.length) {
        void clarifyRef.current(p.id, src.id, true);
        return;
      }
    }
    if (src.promptFrom && src.promptText) {
      const saved = src.promptId ? settingsRef.current.savedPrompts.find((sp) => sp.id === src.promptId) : undefined;
      void runCustomPrompt({
        name: saved?.name ?? src.title.split(" · ")[0],
        prompt: saved?.prompt ?? src.promptText,
        target: saved?.target ?? src.promptTarget ?? "processed",
        savedPromptId: saved?.id ?? src.promptId,
      });
      return;
    }
    if (isMixedSource(src)) {
      void synthesizeProject(src.id);
      return;
    }
    if (src.transcriptRaw) runActive(src.id, src.transcriptRaw, { label: "Varsayılan istem" });
    else if (src.url.trim()) fetchForSource(src.id, src.url.trim());
  }, [projectRef, settingsRef, runActive, fetchForSource, synthesizeProject, runCustomPrompt]);

  /**
   * "Daha anlaşılır hale getir": kaynağın işlenmiş metnini, konuyu bilmeyen biri için sadeleştirir.
   * Mevcut metne dokunmaz; sonuç, aynı videoyu taşıyan "Anlaşılır · …" sekmesine yazılır. Bu kaynak için
   * böyle bir sekme varsa o kullanılır (önceki sürümü geçmişe girer), yoksa yeni sekme açılır.
   * `activate`: sekmeye geçilsin mi (otomatik çalışmada kullanıcının sekmesi değişmez).
   * Başlatılamazsa (kaynak/metin yok) false döner.
   */
  const clarifySource = useCallback(
    async (pid: string, sourceId: string, activate: boolean): Promise<boolean> => {
      let target: string | null = null;
      let md = "";
      let sMap: Record<string, string> | undefined;
      let isMulti = false;
      await updateProject(pid, (p) => {
        const src = p.sources.find((s) => s.id === sourceId);
        if (!src?.segments.length) return p;
        md = segmentsToMarkdown(src.segments);
        isMulti = isMixedSource(src);
        sMap = isMulti ? sourceTagMap(src.mixedFrom) : undefined;
        // Anlaşılır sekmesinin kendisi yeniden sadeleştiriliyorsa sonuç yine kendisine yazılır.
        const existing = src.clarifiedFrom ? src : p.sources.find((s) => s.clarifiedFrom === src.id);
        if (existing) {
          target = existing.id;
          const q = patchSource(p, existing.id, (s) => ({
            ...s,
            url: src.url,
            transcriptRaw: src.transcriptRaw,
            chaptersTr: s.chaptersTr ?? src.chaptersTr,
            mixedFrom: src.mixedFrom,
          }));
          return activate ? { ...q, activeSourceId: existing.id } : q;
        }
        const base = sourceLabel(src, p.sources.indexOf(src));
        const next: Source = {
          ...makeSource(src.url, CLARIFIED_PREFIX + base),
          transcriptRaw: src.transcriptRaw,
          chaptersTr: src.chaptersTr,
          clarifiedFrom: src.id,
          ...(src.mixedFrom?.length ? { mixedFrom: src.mixedFrom } : {}),
        };
        target = next.id;
        const q = addSource(p, next);
        return activate ? q : { ...q, activeSourceId: p.activeSourceId };
      });
      if (!target) return false;
      await run(pid, target, md, { label: "Daha anlaşılır", kind: "clarify", sourceMap: sMap, multi: isMulti });
      return true;
    },
    [updateProject, run],
  );
  clarifyRef.current = clarifySource;

  /** Menüden: etkin kaynağı daha anlaşılır hale getirir ve "Anlaşılır" sekmesine geçer. */
  const clarify = useCallback(() => {
    const p = projectRef.current;
    if (!p || procRef.current.running) return;
    const src = activeSource(p);
    if (!src.segments.length) return;
    const cfg = settingsRef.current;
    if (!aiReady(cfg, "clarify")) {
      setProc({ ...IDLE, sourceId: src.id, projectId: p.id, error: `${aiNotReadyMsg(cfg)}.` });
      openSettings();
      return;
    }
    void clarifySource(p.id, src.id, true);
  }, [projectRef, settingsRef, openSettings, clarifySource]);

  const customRun = useCallback(
    async (prompt: string) => {
      const p = projectRef.current;
      if (!p || procRef.current.running || !prompt.trim()) return;
      const src = activeSource(p);
      if (!src.segments.length) return;
      const cfg = settingsRef.current;
      if (!aiReady(cfg, "customPrompt")) { openSettings(); return; }
      const sMap = isMixedSource(src) ? sourceTagMap(src.mixedFrom) : undefined;
      const multiSources = isMixedSource(src)
        ? (src.mixedFrom ?? [])
            .map((ref) => {
              const s = p.sources.find((x) => x.id === ref.sourceId);
              if (!s) return null;
              return { tag: ref.tag, title: s.title || ref.tag, transcript: tagSourceTranscript(s.transcriptRaw, ref.tag) };
            })
            .filter((x): x is { tag: string; title: string; transcript: string } => !!x)
        : undefined;
      resumeRef.current = null;
      multiResumeRef.current = null;
      setProc({ ...IDLE, running: true, phase: "ai", progress: { done: 0, total: 1 }, sourceId: src.id, projectId: p.id });
      const handle = streamChat({
        ai: cfg, model: modelForTask(cfg, "customPrompt"), temperature: cfg.temperature,
        system: EDIT_SYSTEM_PROMPT,
        user: buildEditMessage(segmentsToMarkdown(src.segments), src.transcriptRaw, prompt, multiSources),
        onText: () => {},
      });
      let cancelled = false;
      const job: PipelineRun = {
        promise: handle.done.then((text) => parseSegments(text, sMap)),
        cancel: () => { cancelled = true; handle.cancel(); },
      };
      runRef.current = job;
      try {
        const result = await job.promise;
        if (runRef.current !== job) return;
        if (cancelled) throw new Error("İptal edildi");
        if (!result.length || !result.some((s) => s.text.trim())) throw new Error("AI boş metin döndürdü");
        if (!sourceGone(p.id, src.id)) {
          await updateProject(p.id, (q) => patchSource(q, src.id, (s) => applyProcessed(s, result, "AI ile düzenleme")));
          extractEntitiesBg(p.id, result);
        }
        setProc(IDLE);
      } catch (e: any) {
        if (runRef.current !== job) return;
        setProc({ ...IDLE, sourceId: src.id, projectId: p.id, error: `${e?.message ?? e} — mevcut metin korundu.` });
      } finally {
        if (runRef.current === job) runRef.current = null;
      }
    },
    [projectRef, settingsRef, openSettings, extractEntitiesBg, updateProject, sourceGone],
  );

  const editText = useCallback((sourceId: string, segments: Segment[]) => {
    if (procRef.current.running) return;
    mutate((p) => patchSource(p, sourceId, (s) => applyProcessed(s, segments, "Hızlı metin düzeltme")));
  }, [mutate]);

  /** Etkin kaynak boşsa (ilk bağlantı) onu kullanır; birden çok link verilmişse hepsini ekleyip birleştirir. */
  const fetchActive = useCallback(
    (url: string, title?: string) => {
      const p = projectRef.current;
      if (p) fetchForSource(activeSource(p).id, url, title);
    },
    [projectRef, fetchForSource],
  );

  /** Boş projede birden fazla link yapıştırıldıysa tüm kaynakları oluşturup tek scriptte sentezler. */
  const fetchUrlsActive = useCallback(
    (urls: string[], title?: string, opts: { ai?: boolean } = {}) => {
      const p = projectRef.current;
      if (!p || !urls.length) return;
      const ai = opts.ai ?? true;
      if (urls.length === 1) return fetchForSource(activeSource(p).id, urls[0], title, undefined, ai);
      const act = activeSource(p);
      const firstEmpty = !act.url.trim() && !act.transcriptRaw.trim() && !act.segments.length && !isMixedSource(act);
      const created = urls.map((u, i) => (i === 0 && firstEmpty ? { ...act, url: u } : makeSource(u, "")));
      if (!ai) {
        // Yalnızca videolar eklenir; birleştirme sonradan "Yeniden işle → Kaynakları birleştir" ile yapılır.
        mutate((cur) => {
          const rest = firstEmpty ? cur.sources.filter((s) => s.id !== act.id) : cur.sources;
          const q = { ...cur, sources: [...rest, ...created], activeSourceId: created[0].id };
          return title?.trim() && NEW_TITLES.includes(q.title) ? { ...q, title: title.trim() } : q;
        });
        fetchSourcesOnly(p.id, created.map((s) => ({ sourceId: s.id, url: s.url })));
        return;
      }
      const refs = created.map((s, i) => ({ sourceId: s.id, tag: `V${i + 1}` }));
      const mix = makeMixedSource(refs, "Birleşik Script");
      mutate((cur) => {
        const rest = firstEmpty ? cur.sources.filter((s) => s.id !== act.id) : cur.sources;
        return { ...cur, sources: [mix, ...rest, ...created], activeSourceId: mix.id };
      });
      fetchMultiForProject(
        p.id,
        mix.id,
        created.map((s) => ({ sourceId: s.id, url: s.url })),
        title,
      );
    },
    [projectRef, fetchForSource, mutate, fetchMultiForProject, fetchSourcesOnly],
  );

  /** Yeni kaynak ekler, etkinleştirir ve altyazısını çekip işler. */
  const addSourceFromUrl = useCallback(
    (url: string, title?: string) => {
      const src = makeSource(url, title?.trim() ?? "");
      mutate((p) => addSource(p, src));
      fetchForSource(src.id, url, title);
    },
    [mutate, fetchForSource],
  );

  /** Birden fazla yeni video kaynağı ekleyip mevcut projedeki tüm videolarla birleştirmeyi başlatır. */
  const addSourcesFromUrls = useCallback(
    (urls: string[], title?: string, opts: { ai?: boolean; instruction?: string } = {}) => {
      const p = projectRef.current;
      if (!p || !urls.length) return;
      const ai = opts.ai ?? true;
      const existingRaws = rawSourcesOf(p).filter((s) => s.url.trim() || s.transcriptRaw.trim() || s.segments.length > 0);
      const existingIds = new Set(existingRaws.map((s) => videoIdOf(s.url)).filter((v): v is string => !!v));
      const existingUrls = new Set(existingRaws.map((s) => s.url.trim()).filter(Boolean));
      const freshUrls = urls
        .map((u) => u.trim())
        .filter((u) => {
          if (!u) return false;
          const vid = videoIdOf(u);
          if (vid && existingIds.has(vid)) return false;
          if (existingUrls.has(u)) return false;
          if (vid) existingIds.add(vid);
          existingUrls.add(u);
          return true;
        });
      if (!freshUrls.length) {
        toast("Bu video(lar) projede zaten ekli", "info");
        return;
      }
      const hasScript =
        p.sources.some((s) => isMixedSource(s) && !isDerivedSource(s) && s.segments.length > 0) || existingRaws.some((s) => s.segments.length > 0);
      if (!ai || hasScript) {
        const added = freshUrls.map((u) => makeSource(u, freshUrls.length === 1 ? (title?.trim() ?? "") : ""));
        const items = added.map((s) => ({ sourceId: s.id, url: s.url }));
        if (!ai) {
          // Yalnızca altyazı: AI sonradan elle çalıştırılır.
          mutate((cur) => ({ ...cur, sources: [...cur.sources, ...added], activeSourceId: added[0].id }));
          fetchSourcesOnly(p.id, items);
        } else {
          // Mevcut metin var: her şeyi baştan yazmak yerine yalnız yeni kaynaklar artımlı birleştirilir (onaylı).
          mutate((cur) => ({ ...cur, sources: [...cur.sources, ...added] }));
          fetchSourcesOnly(p.id, items, { instruction: opts.instruction, sourceIds: added.map((s) => s.id) });
        }
        return;
      }
      if (freshUrls.length === 1 && existingRaws.length === 0) return addSourceFromUrl(freshUrls[0], title);
      if (freshUrls.length === 1 && !p.sources.some((s) => isMixedSource(s))) return addSourceFromUrl(freshUrls[0], title);
      const created = freshUrls.map((u) => makeSource(u, ""));
      const allSources = [...existingRaws, ...created];
      const refs = allSources.map((s, i) => ({ sourceId: s.id, tag: `V${i + 1}` }));
      const existingMix = p.sources.find((s) => isMixedSource(s) && !isDerivedSource(s));
      const mix = existingMix ? { ...existingMix, mixedFrom: refs } : makeMixedSource(refs, "Birleşik Script");
      mutate((cur) => {
        const nextSources = existingMix
          ? [...cur.sources.map((s) => (s.id === existingMix.id ? mix : s)), ...created]
          : [mix, ...cur.sources, ...created];
        return { ...cur, sources: nextSources, activeSourceId: mix.id };
      });
      const toFetch = allSources
        .filter((s) => !s.transcriptRaw.trim() && s.url.trim())
        .map((s) => ({ sourceId: s.id, url: s.url }));
      if (toFetch.length === allSources.length) {
        fetchMultiForProject(p.id, mix.id, toFetch, title);
      } else {
        // Bazı kaynakların altyazısı zaten hazırsa eksik olanları çekip tümünü sentezle.
        void synthesizeProject(mix.id, title);
      }
    },
    [projectRef, addSourceFromUrl, mutate, fetchMultiForProject, fetchSourcesOnly, synthesizeProject, toast],
  );

  /** Yapıştırılan metni AI'a göndermeden, olduğu gibi kaynağın metni yapar; proje adı yoksa başlığı alır. */
  const putText = (p: Project, sourceId: string, text: string, title?: string): Project => {
    const name = title?.trim() || titleFromText(text);
    const q = patchSource(p, sourceId, (s) => withPastedText(s, text, name));
    return name && NEW_TITLES.includes(q.title) ? { ...q, title: name } : q;
  };

  /** Etkin (boş) kaynağa yapıştırılan metni yazar. */
  const textActive = useCallback(
    (text: string, title?: string) => {
      if (!text.trim()) return;
      mutate((p) => putText(p, activeSource(p).id, text, title));
    },
    [mutate],
  );

  /** Yapıştırılan metinle yeni kaynak ekler ve etkinleştirir. */
  const addSourceFromText = useCallback(
    (text: string, title?: string, opts: { ai?: boolean; instruction?: string } = {}) => {
      if (!text.trim()) return;
      const p = projectRef.current;
      const hasScript =
        !!p &&
        (p.sources.some((s) => isMixedSource(s) && !isDerivedSource(s) && s.segments.length > 0) ||
          rawSourcesOf(p).some((s) => s.segments.length > 0));
      const src = makeSource("", "");
      if ((opts.ai ?? true) && hasScript) {
        // Mevcut metinle artımlı birleştir: kullanıcı yeni sekmeye değil, birleşik metne bakmaya devam eder.
        mutate((q) => ({ ...putText(addSource(q, src), src.id, text, title), activeSourceId: q.activeSourceId }));
        mergeSources([src.id], { instruction: opts.instruction });
        return;
      }
      mutate((q) => putText(addSource(q, src), src.id, text, title));
    },
    [mutate, projectRef, mergeSources],
  );

  /** "Başka altyazı seç…": etkin kaynağın altyazı listesini getirir ve seçici açar. */
  const pickSubtitle = useCallback(async () => {
    const p = projectRef.current;
    if (!p) return;
    const src = activeSource(p);
    if (!src.url.trim()) return toast("Bu kaynağın video bağlantısı yok", "error");
    const pid = p.id;
    const token = ++opRef.current;
    setProc({ ...IDLE, running: true, phase: "subs", sourceId: src.id, projectId: pid });
    try {
      const list = await api.listSubtitles(src.url);
      if (opRef.current !== token) return;
      setProc(IDLE);
      if (!list.options.length) return toast("Bu videoda altyazı bulunamadı", "error");
      if (projectRef.current?.id === pid) setSubPick({ projectId: pid, sourceId: src.id, url: src.url, list });
    } catch (e: any) {
      if (opRef.current !== token) return;
      setProc({ ...IDLE, sourceId: src.id, projectId: pid, error: String(e?.message ?? e) });
    }
  }, [projectRef, toast]);

  /** Seçilen altyazıyı indirir, kaynağın altyazısı yapar ve AI ile işler (önceki sürüm geçmişe girer). */
  const downloadSubtitle = useCallback(
    async (opt: SubOption) => {
      const pick = subPick;
      if (!pick) return;
      const pid = pick.projectId;
      const token = ++opRef.current;
      setSubPick(null);
      setProc({ ...IDLE, running: true, phase: "transcript", sourceId: pick.sourceId, projectId: pid });
      try {
        const tr = await api.fetchTranscript(pick.url, opt.lang, opt.auto);
        if (opRef.current !== token) return;
        await updateProject(pid, (p) =>
          patchSource(p, pick.sourceId, (s) => ({
            ...s,
            transcriptRaw: tr.text,
            title: s.title.trim() || pick.list.title,
            fetchError: undefined,
          })),
        );
        toast(`Altyazı alındı (${tr.lang}${tr.auto ? ", otomatik" : ""})`);
        await run(pid, pick.sourceId, tr.text, { label: `Altyazı: ${tr.lang}${tr.auto ? " (otomatik)" : ""}` });
      } catch (e: any) {
        if (opRef.current !== token) return;
        setProc({ ...IDLE, sourceId: pick.sourceId, projectId: pid, error: String(e?.message ?? e) });
      }
    },
    [subPick, updateProject, run, toast],
  );

  /** Geçmişteki bir işleme sürümünü geri getirir (mevcut sürüm onunla yer değiştirir). */
  const restoreVersion = useCallback(
    (index: number) => {
      const p = projectRef.current;
      if (!p) return;
      mutate((q) => patchSource(q, activeSource(q).id, (s) => restoreHistory(s, index)));
    },
    [projectRef, mutate],
  );

  /** Silinen kaynağın işlemi sürüyorsa durdurur, sıradaysa çıkarır. */
  const abortSource = useCallback(
    (sourceId: string) => {
      dequeue(sourceId);
      if (procRef.current.sourceId !== sourceId) return;
      opRef.current++;
      runRef.current?.cancel();
      runRef.current = null;
      resumeRef.current = null;
      multiResumeRef.current = null;
      setProc(IDLE);
    },
    [dequeue],
  );

  // Pencere kapanırken çalışan işlem iptal edilsin.
  useEffect(() => () => {
    runRef.current?.cancel();
    for (const entry of entityRunsRef.current) entry.cancel();
    entityRunsRef.current.clear();
  }, []);

  return {
    proc,
    queue,
    subPick,
    setSubPick,
    mergeReview,
    mergeSources,
    acceptMerge,
    rejectMerge,
    retryMerge,
    fetchSourcesOnly,
    cancelRun,
    reset,
    cancel,
    resume,
    reprocess,
    customRun,
    runCustomPrompt,
    clarify,
    editText,
    fetchActive,
    fetchUrlsActive,
    fetchForSource,
    fetchMultiForProject,
    synthesizeProject,
    dequeue,
    addSourceFromUrl,
    addSourcesFromUrls,
    addSourceFromText,
    textActive,
    pickSubtitle,
    downloadSubtitle,
    restoreVersion,
    abortSource,
  };
}
