import { Extension, type Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  findPronunciationDecorationSpecs,
  type DocDecorationSpec,
  type PronunciationMap,
} from "../lib/pronunciation";
import { searchHighlightKey, type SearchMatch } from "./searchHighlightExt";

/**
 * Senaryodaki yabancı kelimelerin yanında Türkçe okunuşlarını yalnızca görsel dekorasyon olarak
 * gösterir (`Decoration.inline` + CSS `::after`). Belgeye yazılmaz; Ctrl+C, seçim kopyalama,
 * Markdown/metin dışa aktarma, kelime sayımı ve seslendirme bunları otomatik olarak dışlar.
 */
export interface PronunciationPluginState {
  map: PronunciationMap;
  visible: boolean;
  specs: DocDecorationSpec[];
  decorations: DecorationSet;
}

export const pronunciationKey = new PluginKey<PronunciationPluginState>("pronunciationHints");

type Meta = { map?: PronunciationMap; visible?: boolean };

function buildDecorationsFromSpecs(
  doc: PMNode,
  specs: DocDecorationSpec[],
  searchMatches?: readonly SearchMatch[],
): DecorationSet {
  if (!specs.length) return DecorationSet.empty;
  const decos: Decoration[] = [];
  for (const s of specs) {
    if (s.isLastPart && searchMatches?.length) {
      // Arama vurgusu aynı kelimenin içine düşerse ProseMirror span'ı böler ve ::after tekrar eder.
      // En son iç kesim noktasından bölerek ::after'ı yalnızca kelimenin son parçasında tutarız.
      let cut = -1;
      for (const m of searchMatches) {
        if (m.from > s.from && m.from < s.to && m.from > cut) cut = m.from;
        if (m.to > s.from && m.to < s.to && m.to > cut) cut = m.to;
      }
      if (cut > s.from) {
        decos.push(Decoration.inline(s.from, cut, { class: "pron-word-part", "data-pron-key": s.key }));
        decos.push(
          Decoration.inline(cut, s.to, { class: "pron-word", "data-pron": s.reading, "data-pron-key": s.key }),
        );
        continue;
      }
    }
    decos.push(
      Decoration.inline(
        s.from,
        s.to,
        s.isLastPart
          ? { class: "pron-word", "data-pron": s.reading, "data-pron-key": s.key }
          : { class: "pron-word-part", "data-pron-key": s.key },
      ),
    );
  }
  return DecorationSet.create(doc, decos);
}

function buildState(doc: PMNode, map: PronunciationMap, visible: boolean): PronunciationPluginState {
  const specs = visible ? findPronunciationDecorationSpecs(doc, map) : [];
  return { map, visible, specs, decorations: buildDecorationsFromSpecs(doc, specs) };
}

export const getPronunciationState = (state: EditorState): PronunciationPluginState | undefined =>
  pronunciationKey.getState(state);

export function setPronunciations(editor: Editor, map: PronunciationMap, visible?: boolean) {
  const meta: Meta = visible === undefined ? { map } : { map, visible };
  editor.view.dispatch(editor.state.tr.setMeta(pronunciationKey, meta).setMeta("addToHistory", false));
}

export function setPronunciationsVisible(editor: Editor, visible: boolean) {
  editor.view.dispatch(editor.state.tr.setMeta(pronunciationKey, { visible } satisfies Meta).setMeta("addToHistory", false));
}

export const PronunciationHints = Extension.create<{ initialMap?: PronunciationMap; initialVisible?: boolean }>({
  name: "pronunciationHints",

  addOptions() {
    return { initialMap: {}, initialVisible: true };
  },

  addProseMirrorPlugins() {
    const initialMap = this.options.initialMap ?? {};
    const initialVisible = this.options.initialVisible ?? true;
    let cachedSpecs: DocDecorationSpec[] | null = null;
    let cachedMatches: readonly SearchMatch[] | null = null;
    let cachedDecos: DecorationSet = DecorationSet.empty;

    return [
      new Plugin<PronunciationPluginState>({
        key: pronunciationKey,
        state: {
          init(_cfg, state) {
            return buildState(state.doc, initialMap, initialVisible);
          },
          apply(tr, prev, _old, next) {
            const meta = tr.getMeta(pronunciationKey) as Meta | undefined;
            const map = meta?.map ?? prev.map;
            const visible = meta?.visible ?? prev.visible;
            if (!tr.docChanged && map === prev.map && visible === prev.visible) return prev;
            return buildState(next.doc, map, visible);
          },
        },
        props: {
          decorations(state) {
            const st = pronunciationKey.getState(state);
            if (!st || !st.specs.length) return DecorationSet.empty;
            const matches = searchHighlightKey.getState(state)?.matches;
            if (!matches?.length) return st.decorations;
            if (cachedSpecs === st.specs && cachedMatches === matches) return cachedDecos;
            cachedSpecs = st.specs;
            cachedMatches = matches;
            cachedDecos = buildDecorationsFromSpecs(state.doc, st.specs, matches);
            return cachedDecos;
          },
        },
      }),
    ];
  },
});
