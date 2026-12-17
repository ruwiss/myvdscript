import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { Editor } from "@tiptap/core";
import { aiNotReadyMsg, aiReady } from "../lib/ai";
import {
  analyzePronunciations,
  extractSpokenParagraphs,
  mergePronunciations,
  stripTurkishSuffix,
  type PronunciationMap,
  type PronunciationRun,
} from "../lib/pronunciation";
import type { Project, Settings } from "../lib/types";
import { setPronunciations } from "../components/pronunciationExt";

const PRON_VIS_KEY = "sa.showPronunciations";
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
 * Sağ panel senaryosu için isteğe bağlı (elle tetiklenen) AI destekli Türkçe okunuş yönetimi:
 * - Arka planda otomatik AI çağrısı yapmaz; analiz yalnızca kullanıcı açıkça tıkladığında (`refresh`) çalışır.
 * - Kaydedilmiş okunuşların görünürlüğünü ve kullanıcı ekleme/düzenleme/kaldırma işlemlerini yönetir.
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

  const stateRef = useRef({ map: pronunciations, ignored });
  stateRef.current = { map: pronunciations, ignored };
  const patchRef = useRef(onPatchPronunciations);
  patchRef.current = onPatchPronunciations;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      runRef.current?.cancel();
    };
  }, []);

  const refresh = async () => {
    if (runRef.current) return;
    const ed = editorRef.current;
    if (!ed) return;
    if (!aiReady(settings, "pronunciation")) {
      onToast(`Okunuş analizi için: ${aiNotReadyMsg(settings).toLocaleLowerCase("tr")}`, "error");
      onOpenSettings();
      return;
    }
    const paragraphs = extractSpokenParagraphs(ed.state.doc);
    if (!paragraphs.length) {
      onToast("Senaryo boş", "error");
      return;
    }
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
    patchRef.current(({ map: curMap }) => ({ map: curMap, ignored: [] }));
  };

  const cancel = () => runRef.current?.cancel();

  // Proje okunuş haritası veya görünürlük değiştikçe dekorasyonları güncelle.
  useEffect(() => {
    if (!editor) return;
    setPronunciations(editor, pronunciations, visible);
  }, [editor, pronunciations, visible]);

  return {
    map: pronunciations,
    visible,
    busy,
    ignoredCount: ignored.length,
    refresh,
    cancel,
    toggleVisible,
    saveEntry,
    removeEntry,
    clearIgnored,
  };
}
