import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState } from "@tiptap/pm/state";
import { ScriptNote } from "../components/scriptNote";
import { getPronunciationState, PronunciationHints } from "../components/pronunciationExt";
import { DEFAULT_SETTINGS } from "../lib/settingsDefaults";
import { makeSource } from "../lib/sources";
import type { Project, Settings } from "../lib/types";
import type { PronunciationMap } from "../lib/pronunciation";

// Node ortamında jsdom olmadan usePronunciations hook'unun efekt/durum yaşam döngüsünü çalıştıran küçük sarmalayıcı.
type EffectRecord = { deps?: readonly unknown[]; cleanup?: (() => void) | void };
const hookState = {
  cursor: 0,
  states: [] as unknown[],
  refs: [] as { current: unknown }[],
  effects: [] as EffectRecord[],
  pendingEffects: [] as (() => void)[],
  reset() {
    this.cursor = 0;
    this.states = [];
    this.refs = [];
    this.effects = [];
    this.pendingEffects = [];
  },
  unmount() {
    for (const ef of this.effects) ef?.cleanup?.();
    this.reset();
  },
};

vi.mock("react", () => ({
  useState: <T,>(init: T | (() => T)) => {
    const idx = hookState.cursor++;
    if (!(idx in hookState.states)) {
      hookState.states[idx] = typeof init === "function" ? (init as () => T)() : init;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      const cur = hookState.states[idx] as T;
      hookState.states[idx] = typeof next === "function" ? (next as (p: T) => T)(cur) : next;
    };
    return [hookState.states[idx] as T, setState] as const;
  },
  useRef: <T,>(init: T) => {
    const idx = hookState.cursor++;
    if (!(idx in hookState.refs)) hookState.refs[idx] = { current: init };
    return hookState.refs[idx] as { current: T };
  },
  useEffect: (fn: () => (() => void) | void, deps?: readonly unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.effects[idx];
    const changed =
      !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      hookState.pendingEffects.push(() => {
        prev?.cleanup?.();
        const cleanup = fn();
        hookState.effects[idx] = { deps, cleanup };
      });
    }
  },
}));

const analyzeMock = vi.fn();
vi.mock("../lib/pronunciation", async () => {
  const actual = await vi.importActual<typeof import("../lib/pronunciation")>("../lib/pronunciation");
  return {
    ...actual,
    analyzePronunciations: (...args: unknown[]) => analyzeMock(...args),
  };
});

import { usePronunciations } from "./usePronunciations";

const schema = getSchema([StarterKit, ScriptNote]);

function makeFakeEditor(text: string, initialMap: PronunciationMap = {}, initialVisible = true) {
  const plugins = (PronunciationHints.config.addProseMirrorPlugins as any).call({
    options: { initialMap, initialVisible },
  });
  const doc = schema.nodeFromJSON({
    type: "doc",
    content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }],
  });
  const ed: any = { state: EditorState.create({ doc, plugins }) };
  ed.view = { dispatch: (tr: any) => (ed.state = ed.state.apply(tr)) };
  return ed;
}

function makeProject(pronunciations?: PronunciationMap, pronunciationsIgnored?: string[]): Project {
  return {
    id: "p1",
    title: "Test",
    url: "",
    createdAt: 1,
    updatedAt: 1,
    sources: [makeSource("", "Kaynak", 1, "s1")],
    activeSourceId: "s1",
    editorDoc: null,
    pronunciations,
    pronunciationsIgnored,
    imageMeta: {},
  };
}

const readySettings: Settings = {
  ...DEFAULT_SETTINGS,
  aiProvider: "api",
  model: "openai/gpt-4o-mini",
};

describe("usePronunciations (yalnızca elle tetikleme)", () => {
  const store = new Map<string, string>();
  const prevStorage = globalThis.localStorage;

  beforeEach(() => {
    vi.useFakeTimers();
    hookState.reset();
    analyzeMock.mockReset();
    store.clear();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
      configurable: true,
    });
  });

  afterEach(() => {
    hookState.unmount();
    vi.useRealTimers();
    Object.defineProperty(globalThis, "localStorage", { value: prevStorage, configurable: true });
  });

  function renderHook(opts: {
    project: Project;
    editor: any;
    settings?: Settings;
    onToast?: (msg: string, kind?: "error" | "info") => void;
    onOpenSettings?: () => void;
  }) {
    let project = opts.project;
    let settings = opts.settings ?? readySettings;
    const editorRef = { current: opts.editor };
    const onToast = vi.fn<(msg: string, kind?: "error" | "info") => void>(opts.onToast);
    const onOpenSettings = vi.fn<() => void>(opts.onOpenSettings);
    const onPatchPronunciations = vi.fn(
      (fn: (cur: { map: PronunciationMap; ignored: string[] }) => { map: PronunciationMap; ignored: string[] }) => {
        const next = fn({ map: project.pronunciations ?? {}, ignored: project.pronunciationsIgnored ?? [] });
        project = { ...project, pronunciations: next.map, pronunciationsIgnored: next.ignored };
      },
    );

    const run = () => {
      hookState.cursor = 0;
      hookState.pendingEffects = [];
      const res = usePronunciations({
        project,
        editor: opts.editor,
        editorRef,
        settings,
        onPatchPronunciations,
        onToast,
        onOpenSettings,
      });
      const effects = hookState.pendingEffects.splice(0);
      for (const ef of effects) ef();
      return res;
    };

    return {
      render: run,
      setProject: (p: Project) => {
        project = p;
      },
      getProject: () => project,
      setSettings: (s: Settings) => {
        settings = s;
      },
      onToast,
      onOpenSettings,
      onPatchPronunciations,
    };
  }

  it("açılışta, metin değişince, görünürlük veya ayarlar değişince ASLA otomatik AI çağrısı yapmaz", () => {
    const ed = makeFakeEditor("Bugün Claude, Nvidia ve Kubernetes üzerine konuşacağız.");
    const h = renderHook({ project: makeProject(), editor: ed });

    const r1 = h.render();
    expect("scheduleAuto" in r1).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(analyzeMock).not.toHaveBeenCalled();

    // Belgeyi düzenle ve yeniden render et
    ed.view.dispatch(ed.state.tr.insertText(" Ayrıca Next.js ve Docker var.", ed.state.doc.content.size - 1));
    h.render();
    vi.advanceTimersByTime(60_000);
    expect(analyzeMock).not.toHaveBeenCalled();

    // Görünürlüğü kapat/aç
    h.render().toggleVisible();
    h.render();
    h.render().toggleVisible();
    h.render();
    vi.advanceTimersByTime(60_000);
    expect(analyzeMock).not.toHaveBeenCalled();

    // Ayarlar değişsin
    h.setSettings({ ...readySettings, model: "anthropic/claude-3.5-sonnet" });
    h.render();
    vi.advanceTimersByTime(60_000);
    expect(analyzeMock).not.toHaveBeenCalled();
  });

  it("kaydedilmiş project.pronunciations değerlerini normal şekilde gösterir, gizler, düzenler ve kaldırır", () => {
    const saved: PronunciationMap = { Claude: "Klod", Nvidia: "Envidya" };
    const ed = makeFakeEditor("Bugün Claude ve Nvidia konuşuyoruz.", saved, true);
    const h = renderHook({ project: makeProject(saved), editor: ed });

    let api = h.render();
    expect(api.visible).toBe(true);
    expect(getPronunciationState(ed.state)!.decorations.find()).toHaveLength(2);
    expect(analyzeMock).not.toHaveBeenCalled();

    // Görünürlüğü kapat
    api.toggleVisible();
    api = h.render();
    expect(api.visible).toBe(false);
    expect(getPronunciationState(ed.state)!.decorations.find()).toHaveLength(0);

    // Tekrar aç
    api.toggleVisible();
    api = h.render();
    expect(api.visible).toBe(true);
    expect(getPronunciationState(ed.state)!.decorations.find()).toHaveLength(2);

    // Düzenle
    api.saveEntry("Claude", "Klaud");
    api = h.render();
    expect(h.getProject().pronunciations).toEqual({ Nvidia: "Envidya", Claude: "Klaud" });
    expect(analyzeMock).not.toHaveBeenCalled();

    // Kaldır (ignored listesine eklenir)
    api.removeEntry("Nvidia");
    api = h.render();
    expect(h.getProject().pronunciations).toEqual({ Claude: "Klaud" });
    expect(h.getProject().pronunciationsIgnored).toEqual(["Nvidia"]);
    expect(api.ignoredCount).toBe(1);
    expect(getPronunciationState(ed.state)!.decorations.find()).toHaveLength(1);

    // Yoksayılanları sıfırla
    api.clearIgnored();
    api = h.render();
    expect(api.ignoredCount).toBe(0);
    expect(analyzeMock).not.toHaveBeenCalled();
  });

  it("AI analizi yalnızca kullanıcı açıkça refresh çağırdığında çalışır ve çift tıklamada tekrar etmez", async () => {
    store.set("sa.showPronunciations", "0");
    let resolveRun!: (v: PronunciationMap) => void;
    const cancelSpy = vi.fn();
    analyzeMock.mockReturnValueOnce({
      promise: new Promise<PronunciationMap>((res) => {
        resolveRun = res;
      }),
      cancel: cancelSpy,
    });

    const ed = makeFakeEditor("Bugün Claude ve Kubernetes anlatacağız.");
    const h = renderHook({ project: makeProject(undefined, ["Docker"]), editor: ed });

    let api = h.render();
    expect(api.visible).toBe(false);
    expect(analyzeMock).not.toHaveBeenCalled();

    // Kullanıcı açıkça tetikler
    const p1 = api.refresh();
    // Aynı tarama sürerken ikinci kez tıklanırsa çift çağrı yapılmaz
    const p2 = api.refresh();
    expect(analyzeMock).toHaveBeenCalledTimes(1);
    expect(analyzeMock.mock.calls[0][0]).toEqual(["Bugün Claude ve Kubernetes anlatacağız."]);
    expect(analyzeMock.mock.calls[0][2]).toEqual({ skipWords: ["Docker"] });

    // Görünürlük otomatik açılır ve busy=true olur
    api = h.render();
    expect(api.visible).toBe(true);
    expect(api.busy).toBe(true);

    resolveRun({ Claude: "Klod", Kubernetes: "Kubernetis" });
    await Promise.all([p1, p2]);

    api = h.render();
    expect(api.busy).toBe(false);
    expect(h.getProject().pronunciations).toEqual({ Claude: "Klod", Kubernetes: "Kubernetis" });
    expect(getPronunciationState(ed.state)!.decorations.find()).toHaveLength(2);
    expect(h.onToast).toHaveBeenCalledWith("2 yabancı kelime için Türkçe okunuş eklendi");
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it("iptal edildiğinde hata bildirimi göstermez ve busy durumunu temizler", async () => {
    let rejectRun!: (e: Error) => void;
    const cancelSpy = vi.fn(() => rejectRun(new Error("İptal edildi")));
    analyzeMock.mockReturnValueOnce({
      promise: new Promise<PronunciationMap>((_res, rej) => {
        rejectRun = rej;
      }),
      cancel: cancelSpy,
    });

    const ed = makeFakeEditor("Claude anlatıyoruz.");
    const h = renderHook({ project: makeProject(), editor: ed });
    const api = h.render();

    const pending = api.refresh();
    expect(h.render().busy).toBe(true);
    api.cancel();
    await pending;

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(h.render().busy).toBe(false);
    expect(h.onToast).not.toHaveBeenCalled();
  });
});
