import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { ConfirmDialog, NewProjectDialog, TextDialog } from "./components/Dialogs";
import { HomePage } from "./components/HomePage";
import { LeftPane } from "./components/LeftPane";
import { RightPane, type RightTab } from "./components/RightPane";
import { SettingsDialog } from "./components/SettingsDialog";
import { SubtitlePicker } from "./components/SubtitlePicker";
import { TopBar } from "./components/TopBar";
import { VideoPanel } from "./components/VideoPanel";
import { ChatPanel, type ChatExplainRequest } from "./components/ChatPanel";
import { MergeReviewDialog } from "./components/MergeDialogs";
import { usePipeline } from "./hooks/usePipeline";
import { useVideoStats } from "./hooks/useVideoStats";
import { useProjectStore, type PipelineLifecycle } from "./hooks/useProjectStore";
import { useSplitLayout } from "./hooks/useSplitLayout";
import { api, onYoutubeAccessIssue, type ProjectPatch } from "./lib/api";
import { createAutosaver } from "./lib/autosave";
import { exportDoc, type CopyMode } from "./lib/copyExport";
import { fontCss } from "./lib/fonts";
import { migrateStages } from "./lib/settingsDefaults";
import { DEFAULT_INSIGHT_PROMPT, DEFAULT_SYSTEM_PROMPT, isLegacyInsightPrompt, isLegacySystemPrompt } from "./lib/prompts";
import { activeSource, isDerivedSource, isMixedSource, makeMixedSource, makeSource, patchSource, removeSource, resolveMarkSourceId, sourceLabel, subtitleLang } from "./lib/sources";
import { exportTimed } from "./lib/timed";
import { refreshWhisper, subscribeWhisper, sttReady, whisperStatus } from "./lib/stt";
import { keysClaimed } from "./lib/keyScope";
import { extractSeedQuery, isFindShortcut, resolveTargetPane, type PaneId, type PaneSearchRequest } from "./lib/paneSearch";
import { applyLeftReplace } from "./lib/leftReplace";
import { disfluentWords } from "./lib/disfluency";
import type { ChatMessage, ImageMeta, Insight, Settings, TimedDoc, VoiceTake } from "./lib/types";
import { playVideoAt, videoIdOf } from "./lib/youtube";
import { DEFAULT_SETTINGS } from "./lib/settingsDefaults";
import { aiSummary, modelChoices, normalizeCli } from "./lib/ai";
import { CENTER_CHAT_FALLBACK_RATIO, clampCenterChatRatio, resolveCenterChatHeight } from "./lib/chat";

const DEFAULTS = DEFAULT_SETTINGS;
const CLEANUP_SNOOZE_KEY = "sa.cleanupSnoozedUntil";
const CENTER_CHAT_OPEN_KEY = "sa.chatOpen";
const VIDEO_WIDE_KEY = "sa.videoWide";
const CENTER_CHAT_H_KEY = "sa.centerChatH";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function loadCenterChatRatio(): number | null {
  try {
    const raw = localStorage.getItem(CENTER_CHAT_H_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0.1 && n < 0.96 ? n : null;
  } catch {
    return null;
  }
}

function previousMonth(now: Date): number {
  const cutoff = new Date(now);
  cutoff.setDate(1);
  cutoff.setMonth(cutoff.getMonth() - 1);
  const lastDay = new Date(cutoff.getFullYear(), cutoff.getMonth() + 1, 0).getDate();
  cutoff.setDate(Math.min(now.getDate(), lastDay));
  return cutoff.getTime();
}

type Dialog =
  | { kind: "newProject" }
  | { kind: "rename"; id: string }
  | { kind: "delete"; id: string }
  | { kind: "duplicate"; urls: string[]; customTitle?: string; ai?: boolean; existingId: string; existingTitle: string; matchCount: number }
  | { kind: "clear" }
  | { kind: "removeSource"; id: string }
  | null;

interface Toast { id: number; msg: string; kind: "error" | "info" }

export default function App() {
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const settingsRef = useRef(settings);
  const [hasKey, setHasKey] = useState(false);
  const [hasGroqKey, setHasGroqKey] = useState(false);
  const whisper = useSyncExternalStore(subscribeWhisper, whisperStatus);
  /** Ses → yazı kullanılabilir mi (Groq anahtarı ya da indirilmiş yerel model)? */
  const sttOk = useMemo(
    () => sttReady(settings, hasGroqKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [settings.sttEngine, settings.whisperModel, hasGroqKey, whisper],
  );
  const [hasYoutubeKey, setHasYoutubeKey] = useState(false);
  const [view, setView] = useState<"home" | "project">("home");
  const [tab, setTab] = useState<RightTab>("write");
  const [models, setModels] = useState<string[]>([]);
  const getDocRef = useRef<() => any>(() => null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsSection, setSettingsSection] = useState<"ai" | "youtube">("ai");
  const [youtubeIssue, setYoutubeIssue] = useState(false);
  const [cleanupCutoff] = useState(() => previousMonth(new Date()));
  const [cleanupDismissed, setCleanupDismissed] = useState(() => Number(localStorage.getItem(CLEANUP_SNOOZE_KEY)) > Date.now());
  const [cleaning, setCleaning] = useState(false);
  const [openSignal, setOpenSignal] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [ready, setReady] = useState(false);
  const [wordCount, setWordCount] = useState("");
  const leftWrapRef = useRef<HTMLDivElement>(null);
  const rightWrapRef = useRef<HTMLDivElement>(null);
  const lastPaneRef = useRef<PaneId>("right");
  const [leftSearchReq, setLeftSearchReq] = useState<PaneSearchRequest | null>(null);
  const [rightSearchReq, setRightSearchReq] = useState<PaneSearchRequest | null>(null);
  /** Çoklu video birleşik sekmesindeyken orta panelde seçili olan kaynak videonun kimliği. */
  const [mixVideoId, setMixVideoId] = useState<string | null>(null);
  const [videoWide, setVideoWide] = useState(() => localStorage.getItem(VIDEO_WIDE_KEY) === "1");
  const [wideMetrics, setWideMetrics] = useState({ top: 45, midHead: 45, rightHead: 45 });
  /** Orta panelde açılan AI sohbet ("Sor" / "Açıkla") durumu ve dikey yeniden boyutlandırma. */
  const [chatOpen, setChatOpen] = useState(() => localStorage.getItem(CENTER_CHAT_OPEN_KEY) === "1");
  const [chatFocusTick, setChatFocusTick] = useState(0);
  const [chatExplainReq, setChatExplainReq] = useState<ChatExplainRequest | null>(null);
  const [chatCustomRatio, setChatCustomRatio] = useState<number | null>(loadCenterChatRatio);
  const [draggingChat, setDraggingChat] = useState(false);
  const midRef = useRef<HTMLDivElement>(null);
  const [midMetrics, setMidMetrics] = useState({ containerHeight: 0, playerHeight: 0 });

  const settingsSaver = useMemo(() => createAutosaver<Settings>((s) => api.saveSettings(s), () => {}, 500), []);

  const toast = useCallback((msg: string, kind: "error" | "info" = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === "error" ? 7000 : 3000);
  }, []);

  const patchSettings = useCallback(
    (patch: Partial<Settings>) => {
      const next = { ...settingsRef.current, ...patch };
      settingsRef.current = next;
      setSettings(next);
      settingsSaver.schedule(next);
    },
    [settingsSaver],
  );

  // Proje durumu ile işleme hattı birbirine bağlıdır (proje silinince işlemi durur); kanca ref ile kurulur.
  const lifecycle = useRef<PipelineLifecycle>({ cancel: () => {}, reset: () => {} });
  const { projects, project, projectRef, status, saver, mutate, updateProject, openProject, loadInitial, createProject, deleteById, editProject, clearAll } =
    useProjectStore({ patchSettings, lifecycle });
  const pipe = usePipeline({ projectRef, mutate, updateProject, settingsRef, toast, openSettings: () => setShowSettings(true) });
  useEffect(() => {
    const subscription = onYoutubeAccessIssue(() => setYoutubeIssue(true));
    return () => { void subscription.then((unlisten) => unlisten()).catch(() => {}); };
  }, []);

  const oldProjects = cleanupDismissed || !ready ? [] : projects.filter((p) => p.createdAt > 0 && p.createdAt < cleanupCutoff);
  const videoStats = useVideoStats(projects, ready);
  // Eski sürümlerde bozuk kaydedilmiş başlıklar (�) videonun güncel başlığıyla bir kez onarılır.
  useEffect(() => {
    for (const m of projects) {
      if (!m.title.includes("�")) continue;
      const fixed = m.sources.map((s) => videoStats.stats[videoIdOf(s.url) ?? ""]?.title).find(Boolean);
      if (fixed && fixed !== m.title) editProject(m.id, { title: fixed }).catch(() => {});
    }
  }, [projects, videoStats.stats, editProject]);
  lifecycle.current = {
    cancel: pipe.cancelRun,
    reset: () => {
      pipe.reset();
      setTab("write");
    },
  };

  const refreshModels = useCallback(async () => {
    try {
      setModels(await api.listModels(settingsRef.current.baseUrl));
    } catch {
      /* sessiz: anahtar/adres henüz girilmemiş olabilir */
    }
  }, []);

  // ---- Açılış ----
  useEffect(() => {
    (async () => {
      const loaded = await api.loadSettings();
      const s: Settings = normalizeCli({ ...DEFAULTS, ...loaded });
      if (!Array.isArray(s.stages) || !s.stages.length) s.stages = DEFAULTS.stages;
      else s.stages = migrateStages(s.stages);
      if (!Array.isArray(s.defaultChecklist)) s.defaultChecklist = DEFAULTS.defaultChecklist;
      if (!s.systemPrompt.trim() || isLegacySystemPrompt(s.systemPrompt)) s.systemPrompt = DEFAULT_SYSTEM_PROMPT;
      if (!s.insightPrompt.trim() || isLegacyInsightPrompt(s.insightPrompt)) s.insightPrompt = DEFAULT_INSIGHT_PROMPT;
      settingsRef.current = s;
      setSettings(s);
      setHasKey(await api.hasApiKey());
      setHasGroqKey(await api.hasGroqKey());
      void refreshWhisper();
      setHasYoutubeKey(await api.hasYoutubeKey());
      await loadInitial();
      setReady(true);
      refreshModels(); // yerel sunucular anahtarsız da çalışabilir
    })().catch((e) => {
      toast(`Başlatma hatası: ${e}`, "error");
      setReady(true);
    });
  }, [refreshModels, toast, loadInitial]);

  // ---- Ayarları CSS değişkenlerine uygula ----
  useEffect(() => {
    const r = document.documentElement.style;
    r.setProperty("--ui-font", fontCss(settings.uiFont));
    r.setProperty("--read-font", fontCss(settings.readFont));
    r.setProperty("--write-font", fontCss(settings.writeFont));
    r.setProperty("--font-size", `${settings.fontSize}px`);
    r.setProperty("--line-height", String(settings.lineHeight));
    r.setProperty("--text-width", `${settings.textWidth}px`);
  }, [settings]);

  // ---- Pencere kapanırken kaydet ----
  useEffect(() => {
    const win = getCurrentWindow();
    const un = win.onCloseRequested(async (e) => {
      e.preventDefault();
      try {
        await Promise.all([saver.flush(), settingsSaver.flush()]);
      } finally {
        await win.destroy();
      }
    });
    return () => {
      un.then((f) => f());
    };
  }, [saver, settingsSaver]);

  // ---- Proje işlemleri ----
  /** Yeni projeye aşama "Fikir" ve varsayılan kontrol listesi verilir. */
  const newProjectExtra = (): ProjectPatch => ({
    stage: settingsRef.current.stages[0]?.id ?? "idea",
    checklist: settingsRef.current.defaultChecklist.map((text) => ({ id: crypto.randomUUID(), text, done: false })),
  });

  const openNewProject = () => {
    if (!creatingProject) setDialog({ kind: "newProject" });
  };

  const newBlank = async (title: string, stage: string, note: string) => {
    setDialog(null);
    setCreatingProject(true);
    try {
      await createProject(title, "", { ...newProjectExtra(), stage, note });
      setView("project");
    } catch (e) {
      toast(`Proje oluşturulamadı: ${e}`, "error");
    } finally {
      setCreatingProject(false);
    }
  };

  const startFromLinks = async (rawUrls: string[], customTitle?: string, ai = true) => {
    const urls = rawUrls.map((u) => u.trim()).filter(Boolean);
    if (!urls.length) return;
    setDialog(null);
    setCreatingProject(true);
    try {
      const busy = pipe.proc.running || pipe.queue.length > 0;
      if (urls.length === 1) {
        const url = urls[0];
        if (busy) {
          const p = await createProject("Yükleniyor…", url, newProjectExtra(), false);
          pipe.fetchForSource(p.sources[0].id, url, undefined, p.id, ai);
          return;
        }
        const p = await createProject("Yükleniyor…", url, newProjectExtra());
        setView("project");
        pipe.fetchForSource(p.sources[0].id, url, undefined, p.id, ai);
        return;
      }

      if (!ai) {
        // Yalnızca videolar eklenir; birleştirme sonradan elle başlatılır.
        const p = await createProject(customTitle?.trim() || "Yükleniyor…", urls[0], newProjectExtra(), !busy);
        const videoSources = urls.map((u, i) => (i === 0 ? { ...p.sources[0], url: u } : makeSource(u, "")));
        await updateProject(p.id, (cur) => ({ ...cur, sources: videoSources, activeSourceId: videoSources[0].id }));
        if (!busy) setView("project");
        pipe.fetchSourcesOnly(p.id, videoSources.map((s) => ({ sourceId: s.id, url: s.url })));
        return;
      }

      const initialTitle = customTitle?.trim() || "Yükleniyor…";
      const p = await createProject(initialTitle, urls[0], newProjectExtra(), !busy);
      const videoSources = urls.map((u, i) => (i === 0 ? { ...p.sources[0], url: u } : makeSource(u, "")));
      const refs = videoSources.map((s, i) => ({ sourceId: s.id, tag: `V${i + 1}` }));
      const mix = makeMixedSource(refs, "Birleşik Script");
      await updateProject(p.id, (cur) => ({ ...cur, sources: [mix, ...videoSources], activeSourceId: mix.id }));
      if (!busy) setView("project");
      pipe.fetchMultiForProject(
        p.id,
        mix.id,
        videoSources.map((s) => ({ sourceId: s.id, url: s.url })),
        customTitle,
      );
    } catch (e) {
      toast(`${e}`, "error");
    } finally {
      setCreatingProject(false);
    }
  };

  /** Aynı video(lar) başka projede varsa önce uyarır. */
  const newFromLinks = (rawUrls: string[], customTitle?: string, ai = true) => {
    const urls = rawUrls.map((u) => u.trim()).filter(Boolean);
    if (!urls.length) return;
    const vids = urls.map((u) => videoIdOf(u)).filter((v): v is string => !!v);
    let dup: { id: string; title: string; count: number } | null = null;
    if (vids.length) {
      for (const m of projects) {
        const mIds = new Set(m.sources.map((s) => videoIdOf(s.url)).filter((v): v is string => !!v));
        const count = vids.filter((v) => mIds.has(v)).length;
        if (count > 0 && (!dup || count > dup.count)) dup = { id: m.id, title: m.title, count };
      }
    }
    if (dup) {
      setDialog({ kind: "duplicate", urls, customTitle, ai, existingId: dup.id, existingTitle: dup.title, matchCount: dup.count });
    } else {
      void startFromLinks(urls, customTitle, ai);
    }
  };

  const openFromHome = (id: string) => {
    // Açık proje yeniden yüklenmez: arka plandaki işlem kesilmesin, kaydedilmemiş değişiklik kaybolmasın.
    if (projectRef.current?.id === id) return setView("project");
    openProject(id)
      .then(() => setView("project"))
      .catch((e) => toast(`${e}`, "error"));
  };

  const goHome = useCallback(() => {
    setView("home");
    void saver.flush();
  }, [saver]);

  const edit = (id: string, patch: ProjectPatch) => {
    editProject(id, patch).catch((e) => toast(`Kaydedilemedi: ${e}`, "error"));
  };

  const renameProject = (title: string) => {
    const id = dialog?.kind === "rename" ? dialog.id : null;
    setDialog(null);
    if (id) edit(id, { title });
  };

  const deleteProject = async () => {
    const id = dialog?.kind === "delete" ? dialog.id : null;
    setDialog(null);
    if (!id) return;
    try {
      const wasOpen = projectRef.current?.id === id;
      await deleteById(id);
      if (wasOpen) setView("home");
    } catch (e) {
      toast(`Silinemedi: ${e}`, "error");
    }
  };

  const cleanupProjects = async (confirm: boolean) => {
    if (cleaning) return;
    if (!confirm) {
      localStorage.setItem(CLEANUP_SNOOZE_KEY, String(Date.now() + WEEK_MS));
      setCleanupDismissed(true);
      return;
    }
    setCleaning(true);
    let removed = 0;
    let failed = 0;
    try {
      for (const { id } of oldProjects) {
        try {
          await deleteById(id);
          removed++;
        } catch {
          failed++;
        }
      }
      if (removed) toast(`${removed} eski proje silindi`);
      if (failed) toast(`${failed} proje silinemedi. Tekrar deneyebilirsin.`, "error");
      else setCleanupDismissed(true);
    } finally {
      setCleaning(false);
    }
  };

  const clearEverything = async () => {
    setDialog(null);
    try {
      await clearAll();
      setView("home");
      toast("Tüm projeler temizlendi");
    } catch (e) {
      toast(`Temizlenemedi: ${e}`, "error");
    }
  };

  const confirmRemoveSource = () => {
    const id = dialog?.kind === "removeSource" ? dialog.id : null;
    setDialog(null);
    if (!id) return;
    pipe.abortSource(id);
    mutate((p) => removeSource(p, id));
  };

  // ---- Kopyala (aktif sekmeye göre) ----
  const copy = useCallback(
    async (mode: CopyMode) => {
      const p = projectRef.current;
      if (!p) return toast("Kopyalanacak proje yok", "error");
      const timedActive = tab === "timed" && !!p.timed;
      const text = timedActive
        ? exportTimed(p.timed ?? null, p.imageMeta, mode, disfluentWords(p.timed))
        : exportDoc(getDocRef.current() ?? p.editorDoc, p.imageMeta, mode);
      if (!text.trim()) return toast(timedActive ? "Zamanlı metin boş" : "Senaryo boş", "error");
      try {
        await writeText(text);
      } catch (e) {
        toast(`Kopyalanamadı: ${e}`, "error");
      }
    },
    [toast, tab, projectRef],
  );

  // ---- Kısayollar ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey) return;
      // Tam ekran video / kare görüntüleyici açıkken uygulama kısayolları çalışmaz.
      if (keysClaimed() === "exclusive") return;
      if (e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpenSignal((n) => n + 1);
      } else if (e.key.toLowerCase() === "h" && !e.shiftKey) {
        e.preventDefault();
        goHome();
      } else if (e.shiftKey && e.key.toLowerCase() === "c") {
        e.preventDefault();
        copy("markdown");
      } else if (e.key === ",") {
        e.preventDefault();
        setShowSettings(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [copy, goHome]);

  // ---- Panel içi arama (Ctrl+F / Cmd+F): sol ve sağ panel birbirinden bağımsız ----
  useEffect(() => {
    const onFind = (e: KeyboardEvent) => {
      if (!isFindShortcut(e)) return;
      if (view !== "project" || !projectRef.current) return;
      if (keysClaimed() === "exclusive") return;
      if (document.querySelector(".modal-back")) return;
      e.preventDefault();
      e.stopPropagation();
      const target = resolveTargetPane(document.activeElement, leftWrapRef.current, rightWrapRef.current, lastPaneRef.current);
      lastPaneRef.current = target;
      const seed = extractSeedQuery(target === "left" ? leftWrapRef.current : rightWrapRef.current);
      if (target === "left") setLeftSearchReq((r) => ({ tick: (r?.tick ?? 0) + 1, seed }));
      else setRightSearchReq((r) => ({ tick: (r?.tick ?? 0) + 1, seed }));
    };
    window.addEventListener("keydown", onFind, true);
    return () => window.removeEventListener("keydown", onFind, true);
  }, [view, projectRef]);

  // ---- Etkin kaynak ve bölme çubuğu ----
  const source = project ? activeSource(project) : null;
  useEffect(() => {
    setMixVideoId(null);
    setChatExplainReq(null);
  }, [project?.id]);

  // Çoklu video sekmesinde orta panel seçili kaynak videoyu (yoksa ilk oynatılabilir kaynağı) gösterir.
  const videoSource = useMemo(() => {
    if (!project || !source) return null;
    if (!isMixedSource(source)) return source;
    const byId = (id: string | null) => {
      if (!id) return null;
      const found = project.sources.find((s) => s.id === id);
      return found && videoIdOf(found.url) ? found : null;
    };
    const picked = byId(mixVideoId);
    if (picked) return picked;
    for (const ref of source.mixedFrom ?? []) {
      const s = byId(ref.sourceId);
      if (s) return s;
    }
    return project.sources.find((s) => !isMixedSource(s) && !!videoIdOf(s.url)) ?? null;
  }, [project, source, mixVideoId]);

  const videoSegments = useMemo(() => {
    if (!source || !videoSource) return [];
    if (!isMixedSource(source)) return source.segments;
    if (videoSource.segments.length) return videoSource.segments;
    // Bireysel sekme ayrıca işlenmediyse tüm işaretleri koruyarak geçir (diğer video cümleleri sınır işareti olarak gerekir).
    return source.segments;
  }, [source, videoSource]);

  const videoSourceFilterId =
    source && videoSource && isMixedSource(source) && !videoSource.segments.length ? videoSource.id : undefined;

  const videoMarks = useMemo(() => {
    if (!source || !videoSource) return [];
    const list = videoSegments.flatMap((s) =>
      (s.marks ?? [])
        .filter((m) => !videoSourceFilterId || resolveMarkSourceId(source, m) === videoSourceFilterId)
        .map((m) => m.t),
    );
    return [...new Set(list)].sort((a, b) => a - b);
  }, [source, videoSource, videoSegments, videoSourceFilterId]);
  const effectiveSegments = useMemo(() => {
    if (!source) return [];
    return pipe.proc.sourceId === source.id && pipe.proc.live ? pipe.proc.live : source.segments;
  }, [source, pipe.proc.sourceId, pipe.proc.live]);

  const chatSourceLegend = useMemo(() => {
    if (!project || !source || !isMixedSource(source)) return undefined;
    const list = (source.mixedFrom ?? [])
      .map((ref) => {
        const s = project.sources.find((x) => x.id === ref.sourceId);
        if (!s) return null;
        return { tag: ref.tag, title: s.title.trim() || sourceLabel(s, project.sources.indexOf(s)) };
      })
      .filter((x): x is { tag: string; title: string } => !!x);
    return list.length ? list : undefined;
  }, [project, source]);

  const chatRawSources = useMemo(() => {
    if (!project || !source || !isMixedSource(source)) return undefined;
    const list = (source.mixedFrom ?? [])
      .map((ref) => {
        const s = project.sources.find((x) => x.id === ref.sourceId);
        if (!s || !s.transcriptRaw.trim()) return null;
        return {
          tag: ref.tag,
          title: s.title.trim() || sourceLabel(s, project.sources.indexOf(s)),
          transcript: s.transcriptRaw,
        };
      })
      .filter((x): x is { tag: string; title: string; transcript: string } => !!x);
    return list.length ? list : undefined;
  }, [project, source]);

  const chatTitle = useMemo(() => {
    if (!project || !source) return "";
    if (isMixedSource(source) || isDerivedSource(source)) return project.title.trim() || source.title.trim();
    return source.title.trim() || project.title.trim();
  }, [project, source]);

  const hasVideoPane = !!videoSource && !!videoIdOf(videoSource.url);
  const showCenterChat = chatOpen && !!source && (effectiveSegments.length > 0 || !!source.transcriptRaw.trim());
  const hasCenterPane = hasVideoPane || showCenterChat;
  const { splitRef, L, M, startDrag } = useSplitLayout(settings, patchSettings, hasCenterPane);
  const wideOn = videoWide && hasVideoPane;
  const toggleVideoWide = useCallback(() => {
    setVideoWide((v) => {
      localStorage.setItem(VIDEO_WIDE_KEY, v ? "0" : "1");
      return !v;
    });
  }, []);
  // Geniş video modu: video bandı orta panel başlığının altından başlar; sağ panelin araç çubuğu bandın altına iner.
  useLayoutEffect(() => {
    const split = splitRef.current;
    if (!wideOn || !split) return;
    const measure = () => {
      const box = split.getBoundingClientRect();
      const mh = split.querySelector<HTMLElement>(".split-mid .video-pane-head");
      const rp = split.querySelector<HTMLElement>(".split-right .pane");
      const midHead = mh ? mh.getBoundingClientRect().bottom - box.top : 45;
      // Sağ panel başlığı (araç çubuğu) bandın altına, yazı alanının hemen üstüne iner.
      const rightHead = rp ? rp.getBoundingClientRect().top - box.top : 0;
      const top = midHead;
      setWideMetrics((prev) => (prev.top === top && prev.midHead === midHead && prev.rightHead === rightHead ? prev : { top, midHead, rightHead }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(split);
    const mh = split.querySelector<HTMLElement>(".split-mid .video-pane-head");
    if (mh) ro.observe(mh);
    return () => ro.disconnect();
  }, [wideOn, splitRef, project?.id, source?.id, view]);
  const videoSwitcher = useMemo(() => {
    if (!project || !source || !isMixedSource(source) || !videoSource) return undefined;
    const items = (source.mixedFrom ?? [])
      .map((ref) => {
        const s = project.sources.find((x) => x.id === ref.sourceId);
        return s && videoIdOf(s.url) ? { id: s.id, tag: ref.tag, title: s.title.trim() || sourceLabel(s, project.sources.indexOf(s)) } : null;
      })
      .filter((x): x is { id: string; tag: string; title: string } => !!x);
    return items.length > 1 ? { items, activeId: videoSource.id, onSelect: setMixVideoId } : undefined;
  }, [project, source, videoSource]);

  const videoKey = videoSource ? (videoIdOf(videoSource.url) ?? videoSource.id) : "";
  useEffect(() => {
    const mid = midRef.current;
    if (!mid || !hasVideoPane || !showCenterChat) return;
    const measure = () => {
      const containerHeight = mid.clientHeight;
      const head = mid.querySelector<HTMLElement>(".video-pane > .pane-head");
      const playerTop = mid.querySelector<HTMLElement>(".video-player-top");
      const playerHeight = (head?.offsetHeight ?? 0) + (playerTop?.offsetHeight ?? 0);
      setMidMetrics((prev) =>
        prev.containerHeight === containerHeight && prev.playerHeight === playerHeight
          ? prev
          : { containerHeight, playerHeight },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(mid);
    const head = mid.querySelector<HTMLElement>(".video-pane > .pane-head");
    const playerTop = mid.querySelector<HTMLElement>(".video-player-top");
    if (head) ro.observe(head);
    if (playerTop) ro.observe(playerTop);
    return () => ro.disconnect();
  }, [hasVideoPane, showCenterChat, videoKey, view, project?.id, source?.id]);

  useEffect(() => {
    if (!showCenterChat || !hasVideoPane) return;
    const sc = midRef.current?.querySelector<HTMLElement>(".video-scroll");
    if (sc && sc.scrollTop > 0) sc.scrollTop = 0;
  }, [showCenterChat, hasVideoPane]);

  const closeCenterChat = useCallback(() => {
    setChatOpen(false);
    localStorage.setItem(CENTER_CHAT_OPEN_KEY, "0");
  }, []);

  const toggleCenterChat = useCallback(() => {
    setChatOpen((prev) => {
      const next = !prev;
      localStorage.setItem(CENTER_CHAT_OPEN_KEY, next ? "1" : "0");
      if (next) setChatFocusTick((n) => n + 1);
      return next;
    });
  }, []);

  const explainInChat = useCallback(
    (quote: string, context: string) => {
      const p = projectRef.current;
      if (!p) return;
      const src = activeSource(p);
      setChatOpen(true);
      localStorage.setItem(CENTER_CHAT_OPEN_KEY, "1");
      setChatExplainReq((prev) => ({ id: (prev?.id ?? 0) + 1, sourceId: src.id, quote, context }));
    },
    [projectRef],
  );

  const consumeExplain = useCallback((id: number) => {
    setChatExplainReq((cur) => (cur?.id === id ? null : cur));
  }, []);

  const startCenterChatDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const mid = midRef.current;
    if (!mid) return;
    e.preventDefault();
    const r = mid.getBoundingClientRect();
    if (!(r.height > 0)) return;
    const startY = e.clientY;
    let moved = false;
    let ratio = clampCenterChatRatio(r.bottom - startY, r.height);
    setDraggingChat(true);
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientY - startY) < 2) return;
      moved = true;
      ratio = clampCenterChatRatio(r.bottom - ev.clientY, r.height);
      setChatCustomRatio(ratio);
    };
    const up = () => {
      setDraggingChat(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (moved) localStorage.setItem(CENTER_CHAT_H_KEY, String(ratio));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }, []);

  const resetCenterChatHeight = useCallback(() => {
    setChatCustomRatio(null);
    localStorage.removeItem(CENTER_CHAT_H_KEY);
  }, []);

  const centerChatPx = resolveCenterChatHeight({
    containerHeight: midMetrics.containerHeight,
    playerHeight: midMetrics.playerHeight,
    customRatio: chatCustomRatio,
  });
  const centerChatHeightStyle =
    centerChatPx != null
      ? `${centerChatPx}px`
      : `${Math.round((chatCustomRatio ?? CENTER_CHAT_FALLBACK_RATIO) * 100)}%`;

  const onPlayMark = useCallback(
    (targetSourceId: string, from: number, to?: number) => {
      const p = projectRef.current;
      if (!p) return;
      const target = p.sources.find((s) => s.id === targetSourceId);
      const vid = target ? videoIdOf(target.url) : null;
      if (!target || !vid) {
        toast("Bu cümleye bağlı oynatılabilir video bulunamadı", "error");
        return;
      }
      const cur = activeSource(p);
      if (isMixedSource(cur)) setMixVideoId(target.id);
      try {
        playVideoAt(vid, from, to);
      } catch (err: any) {
        toast(`Video oynatılamadı: ${err?.message ?? err}`, "error");
      }
    },
    [projectRef, toast],
  );

  const onInsights = useCallback(
    (sourceId: string, insights: Insight[]) => mutate((p) => patchSource(p, sourceId, (s) => ({ ...s, insights }))),
    [mutate],
  );
  const onChat = useCallback(
    (sourceId: string, chat: ChatMessage[]) => mutate((p) => patchSource(p, sourceId, (s) => ({ ...s, chat }))),
    [mutate],
  );
  // Sol paneldeki tüm kaynaklarda büyük/küçük harf duyarsız bul-değiştir (özel isim renkleri korunur).
  const onReplaceLeft = useCallback(
    (find: string, replacement: string) => {
      let segmentCount = 0;
      let totalCount = 0;
      mutate((p) => {
        const res = applyLeftReplace(p, find, replacement);
        segmentCount = res.segmentCount;
        totalCount = res.totalCount;
        return res.totalCount > 0 ? res.project : p;
      });
      if (totalCount === 0) {
        toast(`"${find}" için eşleşme bulunamadı`, "error");
        return;
      }
      const shown = segmentCount || totalCount;
      toast(`"${find}" → "${replacement}" (${shown} değişiklik)`);
    },
    [mutate, toast],
  );
  const onSelectSource = useCallback((id: string) => mutate((p) => (p.activeSourceId === id ? p : { ...p, activeSourceId: id })), [mutate]);
  const onDoc = useCallback((doc: any) => mutate((p) => ({ ...p, editorDoc: doc }), false), [mutate]);
  const onTimed = useCallback((doc: TimedDoc) => mutate((p) => ({ ...p, timed: doc })), [mutate]);
  // Arka planda gelen sonuçlar (AI önerileri) en güncel zamanlı metne uygulanır.
  const patchTimed = useCallback(
    (fn: (d: TimedDoc) => TimedDoc) => mutate((p) => (p.timed ? { ...p, timed: fn(p.timed) } : p)),
    [mutate],
  );
  const patchTakes = useCallback(
    (fn: (t: VoiceTake[]) => VoiceTake[]) => mutate((p) => ({ ...p, takes: fn(p.takes ?? []) })),
    [mutate],
  );
  const patchPronunciations = useCallback(
    (fn: (cur: { map: Record<string, string>; ignored: string[] }) => { map: Record<string, string>; ignored: string[] }) =>
      mutate((p) => {
        const next = fn({ map: p.pronunciations ?? {}, ignored: p.pronunciationsIgnored ?? [] });
        return { ...p, pronunciations: next.map, pronunciationsIgnored: next.ignored };
      }),
    [mutate],
  );
  const onMeta = useCallback(
    (path: string, meta: ImageMeta | null) =>
      mutate((p) => {
        const m = { ...p.imageMeta };
        if (meta) m[path] = meta;
        else delete m[path];
        return { ...p, imageMeta: m };
      }),
    [mutate],
  );
  const registerGetDoc = useCallback((fn: () => any) => {
    getDocRef.current = fn;
  }, []);

  const statusText = {
    idle: "",
    pending: "Değişiklikler bekliyor…",
    saving: "Kaydediliyor…",
    saved: "Kaydedildi ✓",
    error: `Kayıt hatası: ${status.err ?? ""}`,
  }[status.s];

  if (!ready) return <div className="boot">Yükleniyor…</div>;

  const showProject = view === "project" && !!project && !!source;
  const dialogMeta = dialog?.kind === "rename" || dialog?.kind === "delete" ? projects.find((m) => m.id === dialog.id) : undefined;

  const removing =
    dialog?.kind === "removeSource" && project ? project.sources.findIndex((s) => s.id === dialog.id) : -1;

  return (
    <div className="app">
      <TopBar
        projects={projects}
        currentId={project?.id ?? null}
        view={showProject ? "project" : "home"}
        stages={settings.stages}
        onHome={goHome}
        onEdit={edit}
        openSignal={openSignal}
        onSelect={openFromHome}
        onNewProject={openNewProject}
        creatingProject={creatingProject}
        onRename={() => project && setDialog({ kind: "rename", id: project.id })}
        onDelete={() => project && setDialog({ kind: "delete", id: project.id })}
        onClearAll={() => setDialog({ kind: "clear" })}
        onSettings={() => setShowSettings(true)}
        onBeforeUpdate={async () => {
          await Promise.all([saver.flush(), settingsSaver.flush()]);
        }}
        onError={(msg) => toast(msg, "error")}
      />

      {showProject && project && source ? (
        <main
          className={"split" + (wideOn ? " video-wide" : "")}
          ref={splitRef}
          style={
            wideOn
              ? ({
                  "--mid-left": `calc(${L * 100}% + 1px)`,
                  "--wide-top": `${wideMetrics.top}px`,
                  "--mid-pad": `${Math.max(0, wideMetrics.top - wideMetrics.midHead)}px`,
                  "--right-pad": `${Math.max(0, wideMetrics.top - wideMetrics.rightHead)}px`,
                } as React.CSSProperties)
              : undefined
          }
        >
          <div
            className="split-left"
            ref={leftWrapRef}
            onFocusCapture={() => { lastPaneRef.current = "left"; }}
            onPointerDownCapture={() => { lastPaneRef.current = "left"; }}
            style={{ width: `${(hasCenterPane ? L : settings.splitRatio) * 100}%` }}
          >
            <LeftPane
              project={project}
              settings={settings}
              models={modelChoices(settings, models)}
              proc={pipe.proc}
              queued={pipe.queue.some((j) => j.sourceId === source.id)}
              onDequeue={() => pipe.dequeue(source.id)}
              onInsights={onInsights}
              chatOpen={chatOpen}
              onToggleChat={toggleCenterChat}
              onExplainInChat={explainInChat}
              onReprocess={pipe.reprocess}
              onCustomRun={pipe.customRun}
              onCustomPrompt={pipe.runCustomPrompt}
              onSavedPrompts={(savedPrompts) => patchSettings({ savedPrompts })}
              onClarify={pipe.clarify}
              onEditText={pipe.editText}
              onCancel={pipe.cancel}
              onResume={pipe.resume}
              onFetchUrls={pipe.fetchUrlsActive}
              onSelectSource={onSelectSource}
              onAddUrls={pipe.addSourcesFromUrls}
              onSynthesize={() => void pipe.synthesizeProject()}
              onMergeSources={pipe.mergeSources}
              activeVideoSourceId={videoSource?.id ?? null}
              onSelectMixVideo={setMixVideoId}
              onPlayMark={onPlayMark}
              onFetchText={pipe.textActive}
              onAddTextSource={pipe.addSourceFromText}
              onRemoveSource={(id) => setDialog({ kind: "removeSource", id })}
              onPickSubtitle={pipe.pickSubtitle}
              onRestore={pipe.restoreVersion}
              onToast={toast}
              onReplaceLeft={onReplaceLeft}
              searchRequest={leftSearchReq}
            />
          </div>
          <div className="divider" onPointerDown={startDrag("left")} />
          {hasCenterPane && (
            <>
              <div
                className={"split-mid" + (draggingChat ? " dragging-chat" : "")}
                ref={midRef}
                style={{ width: `${M * 100}%` }}
              >
                {hasVideoPane && videoSource && (
                  <div className="center-video-wrap">
                    <VideoPanel
                      key={videoKey}
                      url={videoSource.url}
                      title={videoSource.title.trim() || project.title}
                      marks={videoMarks}
                      transcriptRaw={videoSource.transcriptRaw}
                      origLang={subtitleLang(videoSource)}
                      segments={videoSegments}
                      videoSourceId={videoSourceFilterId}
                      chaptersTr={videoSource.chaptersTr}
                      onChaptersTr={(v) => mutate((p) => patchSource(p, videoSource.id, (x) => ({ ...x, chaptersTr: v })))}
                      settings={settings}
                      onToast={toast}
                      switcher={videoSwitcher}
                      wide={wideOn}
                      onToggleWide={toggleVideoWide}
                    />
                  </div>
                )}
                {showCenterChat && (
                  <>
                    {hasVideoPane && (
                      <div
                        className="chat-divider"
                        role="separator"
                        aria-orientation="horizontal"
                        aria-label="Sohbet paneli yüksekliğini ayarla"
                        onPointerDown={startCenterChatDrag}
                        onDoubleClick={resetCenterChatHeight}
                        title="Sürükleyerek boyutlandır (çift tıkla varsayılana dön)"
                      />
                    )}
                    <div
                      className={"chat-wrap" + (hasVideoPane ? " center-chat-dock" : " center-chat-full")}
                      style={hasVideoPane ? { height: centerChatHeightStyle } : undefined}
                    >
                      <ChatPanel
                        key={source.id}
                        sourceId={source.id}
                        title={chatTitle}
                        segments={effectiveSegments}
                        messages={source.chat ?? []}
                        settings={settings}
                        models={modelChoices(settings, models)}
                        sourceLegend={chatSourceLegend}
                        rawSources={chatRawSources}
                        rawTranscript={!effectiveSegments.length ? source.transcriptRaw : undefined}
                        explainRequest={chatExplainReq}
                        onConsumeExplain={consumeExplain}
                        focusTick={chatFocusTick}
                        onChange={(msgs) => onChat(source.id, msgs)}
                        onClose={closeCenterChat}
                        onToast={toast}
                      />
                    </div>
                  </>
                )}
              </div>
              <div className="divider" onPointerDown={startDrag("right")} />
            </>
          )}
          <div
            className="split-right"
            ref={rightWrapRef}
            onFocusCapture={() => { lastPaneRef.current = "right"; }}
            onPointerDownCapture={() => { lastPaneRef.current = "right"; }}
          >
            <RightPane
              key={project.id}
              project={project}
              tab={tab}
              onTab={setTab}
              settings={settings}
              sttOk={sttOk}
              onOpenSettings={() => setShowSettings(true)}
              onSelectSource={onSelectSource}
              onDoc={onDoc}
              onTimed={onTimed}
              onPatchTimed={patchTimed}
              onPatchTakes={patchTakes}
              onPatchPronunciations={patchPronunciations}
              onMeta={onMeta}
              onToast={toast}
              registerGetDoc={registerGetDoc}
              onCopy={copy}
              onCount={setWordCount}
              searchRequest={rightSearchReq}
            />
          </div>
        </main>
      ) : (
        <HomePage
          projects={projects}
          settings={settings}
          runningId={pipe.proc.running ? pipe.proc.projectId : null}
          queuedIds={pipe.queue.map((j) => j.projectId)}
          videoStats={videoStats}
          onOpen={openFromHome}
          onNewProject={openNewProject}
          creatingProject={creatingProject}
          onEdit={edit}
          onRename={(id) => setDialog({ kind: "rename", id })}
          onDelete={(id) => setDialog({ kind: "delete", id })}
          onSettings={patchSettings}
          focusSignal={openSignal}
          cleanupCount={oldProjects.length}
          cleaning={cleaning}
          onCleanup={(confirm) => void cleanupProjects(confirm)}
        />
      )}

      <footer className="statusbar">
        <span className="muted">
          {aiSummary(settings)} · Ctrl+F ara · Ctrl+K proje · Ctrl+H ana sayfa · Ctrl+Shift+C kopyala
        </span>
        <span className="spacer" />
        {showProject && (
          <span className={"status-save " + (status.s === "error" ? "err" : status.s === "saved" || status.s === "idle" ? "ok" : "muted")}>
            {statusText || "Kaydedildi ✓"}
          </span>
        )}
        {showProject && wordCount && <span className="status-count muted tnum">{wordCount}</span>}
      </footer>

      {showSettings && (
        <SettingsDialog
          key={settingsSection}
          initialSection={settingsSection}
          settings={settings}
          models={models}
          hasKey={hasKey}
          hasGroqKey={hasGroqKey}
          hasYoutubeKey={hasYoutubeKey}
          onChange={patchSettings}
          onModels={setModels}
          onKeyChanged={setHasKey}
          onGroqKeyChanged={setHasGroqKey}
          onYoutubeKeyChanged={setHasYoutubeKey}
          onClose={() => { setShowSettings(false); setSettingsSection("ai"); }}
        />
      )}
      {pipe.subPick && (
        <SubtitlePicker
          title={pipe.subPick.list.title}
          options={pipe.subPick.list.options}
          onConfirm={pipe.downloadSubtitle}
          onCancel={() => pipe.setSubPick(null)}
        />
      )}
      {pipe.mergeReview && project?.id === pipe.mergeReview.projectId && (
        <MergeReviewDialog
          oldText={pipe.mergeReview.oldText}
          newText={pipe.mergeReview.newText}
          instruction={pipe.mergeReview.instruction}
          sourceLabels={pipe.mergeReview.sourceIds.map((id) => {
            const i = project.sources.findIndex((x) => x.id === id);
            return i >= 0 ? sourceLabel(project.sources[i], i) : "kaynak";
          })}
          onAccept={() => void pipe.acceptMerge()}
          onReject={pipe.rejectMerge}
          onRetry={pipe.retryMerge}
        />
      )}
      {dialog?.kind === "newProject" && (
        <NewProjectDialog stages={settings.stages} onBlank={newBlank} onLinks={newFromLinks} onCancel={() => setDialog(null)} />
      )}
      {dialog?.kind === "rename" && dialogMeta && (
        <TextDialog title="Projeyi yeniden adlandır" initial={dialogMeta.title} confirmLabel="Kaydet" onSubmit={renameProject} onCancel={() => setDialog(null)} />
      )}
      {dialog?.kind === "duplicate" && (
        <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && setDialog(null)}>
          <div className="modal small-modal">
            <div className="modal-head">
              <span className="modal-title">
                {dialog.urls.length > 1 ? "Bazı videolar zaten bir projede" : "Bu video zaten bir projede"}
              </span>
            </div>
            <div className="modal-body">
              <p>
                {dialog.urls.length > 1
                  ? `Seçilen videolardan ${dialog.matchCount} tanesi “${dialog.existingTitle}” projesinde var. Yine de yeni bir çoklu video projesi oluşturulsun mu?`
                  : `Bu video “${dialog.existingTitle}” projesinde var. Yine de yeni bir proje oluşturulsun mu?`}
              </p>
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => setDialog(null)}>Vazgeç</button>
              <button className="btn" onClick={() => (setDialog(null), openFromHome(dialog.existingId))}>O projeyi aç</button>
              <button className="btn primary" onClick={() => void startFromLinks(dialog.urls, dialog.customTitle, dialog.ai)} autoFocus>Yine de oluştur</button>
            </div>
          </div>
        </div>
      )}
      {dialog?.kind === "delete" && dialogMeta && (
        <ConfirmDialog title="Projeyi sil" message={`“${dialogMeta.title}”, resimleri ve ses kayıtları kalıcı olarak silinecek.`} confirmLabel="Sil" danger onConfirm={deleteProject} onCancel={() => setDialog(null)} />
      )}
      {dialog?.kind === "clear" && (
        <ConfirmDialog title="Tümünü temizle" message="Tüm projeler, scriptler ve kaydedilmiş resimler kalıcı olarak silinecek. Bu işlem geri alınamaz." confirmLabel="Hepsini sil" danger onConfirm={clearEverything} onCancel={() => setDialog(null)} />
      )}
      {removing >= 0 && project && (
        <ConfirmDialog
          title="Kaynağı sil"
          message={`“${sourceLabel(project.sources[removing], removing)}” kaynağının altyazısı, bölümleri ve açıklamaları silinecek. Senaryonuz etkilenmez.`}
          confirmLabel="Sil"
          danger
          onConfirm={confirmRemoveSource}
          onCancel={() => setDialog(null)}
        />
      )}

      {youtubeIssue && (
        <ConfirmDialog
          title="YouTube erişim uyarısı"
          message="YouTube isteği reddetti veya geçici olarak sınırladı. Firefox’ta YouTube hesabına giriş yap, Ayarlar → YouTube → Çerez kaynağı altında Firefox’u seç ve işlemi yeniden dene. İstek sınırı sürüyorsa birkaç dakika bekle."
          confirmLabel="YouTube ayarlarını aç"
          onConfirm={() => {
            setYoutubeIssue(false);
            setSettingsSection("youtube");
            setShowSettings(true);
          }}
          onCancel={() => setYoutubeIssue(false)}
        />
      )}
      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={"toast " + t.kind}>{t.msg}</div>
        ))}
      </div>
    </div>
  );
}
