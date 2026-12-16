import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { Editor } from "@tiptap/core";
import { aiNotReadyMsg, aiReady } from "../lib/ai";
import {
  analyzePronunciations,
  collectDocumentWords,
  extractSpokenParagraphs,
  findPendingParagraphs,
  mergePronunciations,
  stripTurkishSuffix,
  type PronunciationMap,
  type PronunciationRun,
} from "../lib/pronunciation";
import type { Project, Settings } from "../lib/types";
import { setPronunciations } from "../components/pronunciationExt";

const PRON_VIS_KEY = "sa.showPronunciations";
const PRON_DEBOUNCE_MS = 2200;
const PRON_FAIL_COOLDOWN_MS = 60_000;
const EMPTY_PRON: PronunciationMap = {};
const EMPTY_IGNORED: string[] = [];

export type PronPatchFn = (
  fn: (cur: { map: PronunciationMap; ignored: string[] }) => { map: PronunciationMap; ignored: string[] },
) => void;

interface Opts {
  project: Project;
  editor: Editor | null;
  editorRef: MutableRefObject<Editor | null>;
  settings: Settings;
  onPatchPronunciations: PronPatchFn;
  onToast: (msg: string, kind?: "error" | "info") => void;
  onOpenSettings: () => void;
}

/**
 * Sağ panel senaryosu için AI destekli otomatik Türkçe okunuş yönetimi:
 * - Artımlı önbellekle yalnızca yeni yabancı kelimeler içeren paragrafları analiz eder.
 * - Eksik API anahtarı veya ağ hatalarında yazımı bölmeden sessizce geri çekilir.
 * - Görünürlük, elle yenileme ve kullanıcı ekleme/düzenleme/kaldırma işlemlerini yönetir.
 */
export function usePronunciations({
  project,
  editor,
  editorRef,
  settings,
  onPatchPronunciations,
  onToast,
  onOpenSettings,
}: Opts) {
  const pronunciations = project.pronunciations ?? EMPTY_PRON;
  const ignored = project.pronunciationsIgnored ?? EMPTY_IGNORED;
  const [visible, setVisible] = useState<boolean>(() => localStorage.getItem(PRON_VIS_KEY) !== "0");
  const [busy, setBusy] = useState(false);

  const aliveRef = useRef(true);
  const runRef = useRef<PronunciationRun | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyRef = useRef(false);
  const failUntilRef = useRef(0);
  const checkedRef = useRef<Set<string>>(new Set());
  const checkedInitRef = useRef(false);

  const stateRef = useRef({ map: pronunciations, ignored, analyzed: project.pronunciations !== undefined });
  stateRef.current = { map: pronunciations, ignored, analyzed: project.pronunciations !== undefined };
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const patchRef = useRef(onPatchPronunciations);
  patchRef.current = onPatchPronunciations;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      runRef.current?.cancel();
    };
  }, []);

  const runAuto = async () => {
    if (!aliveRef.current || !visibleRef.current) return;
    if (runRef.current) {
      dirtyRef.current = true;
      return;
    }
    if (Date.now() < failUntilRef.current) return;
    const s = settingsRef.current;
    if (!aiReady(s)) return;
    const ed = editorRef.current;
    if (!ed) return;
    const paragraphs = extractSpokenParagraphs(ed.state.doc);
    if (!paragraphs.length) return;

    const { map, ignored: ign, analyzed } = stateRef.current;
    const knownLower = new Set<string>(checkedRef.current);
    for (const k of Object.keys(map)) knownLower.add(k.toLowerCase());
    for (const k of ign) knownLower.add(k.toLowerCase());

    const { paragraphs: pending, wordsInPending } = findPendingParagraphs(paragraphs, knownLower);
    if (!pending.length) return;

    dirtyRef.current = false;
    const skipWords = [...Object.keys(map), ...ign];
    const run = analyzePronunciations(pending, s, { skipWords });
    runRef.current = run;
    setBusy(true);
    try {
      const found = await run.promise;
      if (!aliveRef.current) return;
      for (const w of wordsInPending) checkedRef.current.add(w);
      if (Object.keys(found).length || !analyzed) {
        patchRef.current(({ map: curMap, ignored: curIgn }) => ({
          map: mergePronunciations(curMap, found, curIgn),
          ignored: curIgn,
        }));
      }
    } catch (e: any) {
      if (e?.message !== "İptal edildi") failUntilRef.current = Date.now() + PRON_FAIL_COOLDOWN_MS;
    } finally {
      if (runRef.current === run) {
        runRef.current = null;
        if (aliveRef.current) {
          setBusy(false);
          if (dirtyRef.current && visibleRef.current && Date.now() >= failUntilRef.current) {
            dirtyRef.current = false;
            scheduleAutoRef.current(PRON_DEBOUNCE_MS);
          }
        }
      }
    }
  };

  const scheduleAuto = (delayMs = PRON_DEBOUNCE_MS) => {
    if (runRef.current) dirtyRef.current = true;
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!visibleRef.current || !aiReady(settingsRef.current)) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void runAuto();
    }, delayMs);
  };
  const scheduleAutoRef = useRef(scheduleAuto);
  scheduleAutoRef.current = scheduleAuto;

  const refresh = async () => {
    const ed = editorRef.current;
    if (!ed) return;
    if (!aiReady(settings)) {
      onToast(`Okunuş analizi için: ${aiNotReadyMsg(settings).toLocaleLowerCase("tr")}`, "error");
      onOpenSettings();
      return;
    }
    const paragraphs = extractSpokenParagraphs(ed.state.doc);
    if (!paragraphs.length) {
      onToast("Senaryo boş", "error");
      return;
    }
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    dirtyRef.current = false;
    runRef.current?.cancel();
    failUntilRef.current = 0;
    if (!visible) {
      setVisible(true);
      localStorage.setItem(PRON_VIS_KEY, "1");
    }
    const skipWords = [...Object.keys(stateRef.current.map), ...stateRef.current.ignored];
    const run = analyzePronunciations(paragraphs, settings, { skipWords });
    runRef.current = run;
    setBusy(true);
    try {
      const found = await run.promise;
      if (!aliveRef.current) return;
      for (const w of collectDocumentWords(paragraphs)) checkedRef.current.add(w);
      let added = 0;
      let total = 0;
      patchRef.current(({ map: curMap, ignored: curIgn }) => {
        const nextMap = mergePronunciations(curMap, found, curIgn);
        added = Object.keys(nextMap).length - Object.keys(curMap).length;
        total = Object.keys(nextMap).length;
        return { map: nextMap, ignored: curIgn };
      });
      onToast(
        added
          ? `${added} yabancı kelime için Türkçe okunuş eklendi`
          : total
            ? "Tüm yabancı kelimelerin okunuşları güncel"
            : "AI ek okunuş gerektiren yabancı kelime bulmadı",
      );
    } catch (e: any) {
      if (aliveRef.current && e?.message !== "İptal edildi") onToast(`Okunuş analizi başarısız: ${e?.message ?? e}`, "error");
    } finally {
      if (runRef.current === run) {
        runRef.current = null;
        if (aliveRef.current) setBusy(false);
      }
    }
  };

  const toggleVisible = () => {
    const next = !visible;
    setVisible(next);
    localStorage.setItem(PRON_VIS_KEY, next ? "1" : "0");
  };

  const saveEntry = (rawKey: string, rawReading: string) => {
    const key = stripTurkishSuffix(rawKey.trim().replace(/\s+/g, " "));
    const reading = rawReading.trim().replace(/\s+/g, " ");
    if (!key || !reading) return;
    if (!visible) {
      setVisible(true);
      localStorage.setItem(PRON_VIS_KEY, "1");
    }
    const low = key.toLowerCase();
    patchRef.current(({ map: curMap, ignored: curIgn }) => {
      const nextMap: PronunciationMap = {};
      for (const [k, v] of Object.entries(curMap)) {
        if (k.toLowerCase() !== low) nextMap[k] = v;
      }
      nextMap[key] = reading;
      return { map: nextMap, ignored: curIgn.filter((x) => x.toLowerCase() !== low) };
    });
  };

  const removeEntry = (key: string) => {
    const low = key.toLowerCase();
    patchRef.current(({ map: curMap, ignored: curIgn }) => {
      const nextMap: PronunciationMap = {};
      for (const [k, v] of Object.entries(curMap)) {
        if (k.toLowerCase() !== low) nextMap[k] = v;
      }
      const nextIgn = curIgn.some((x) => x.toLowerCase() === low) ? curIgn : [...curIgn, key];
      return { map: nextMap, ignored: nextIgn };
    });
  };

  const clearIgnored = () => {
    for (const w of stateRef.current.ignored) checkedRef.current.delete(w.toLowerCase());
    patchRef.current(({ map: curMap }) => ({ map: curMap, ignored: [] }));
  };

  const cancel = () => runRef.current?.cancel();

  // Proje okunuş haritası veya görünürlük değiştikçe dekorasyonları güncelle.
  useEffect(() => {
    if (!editor) return;
    setPronunciations(editor, pronunciations, visible);
  }, [editor, pronunciations, visible]);

  // Açılışta ve AI hazır/görünür olunca taranmamış yabancı kelimeleri arka planda analiz et.
  const aiOk = aiReady(settings);
  useEffect(() => {
    if (!editor) return;
    if (!checkedInitRef.current) {
      checkedInitRef.current = true;
      if (project.pronunciations !== undefined) {
        for (const w of collectDocumentWords(extractSpokenParagraphs(editor.state.doc))) {
          checkedRef.current.add(w);
        }
      }
    }
    if (visible && aiOk) scheduleAutoRef.current(800);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, visible, aiOk]);

  return {
    map: pronunciations,
    visible,
    busy,
    ignoredCount: ignored.length,
    scheduleAuto: (delayMs?: number) => scheduleAutoRef.current(delayMs),
    refresh,
    cancel,
    toggleVisible,
    saveEntry,
    removeEntry,
    clearIgnored,
  };
}
