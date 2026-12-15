import { Extension, type Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { clampMatchIndex, findMatchesInText } from "../lib/paneSearch";

export interface SearchMatch {
  from: number;
  to: number;
}

export interface SearchPluginState {
  query: string;
  activeIndex: number;
  matches: SearchMatch[];
  decorations: DecorationSet;
}

interface SearchMeta {
  query: string;
  activeIndex: number;
}

export const searchHighlightKey = new PluginKey<SearchPluginState>("searchHighlight");

const ATOM_SENTINEL = "\uFFFC";

/**
 * ProseMirror belgesindeki tüm metin bloklarında (paragraf, başlık, liste, alıntı, kod bloğu)
 * Türkçe büyük/küçük harf duyarsız eşleşmeleri tam belge konumlarıyla (`[from, to)`) bulur.
 * Kalın/italik/not gibi satır içi biçim sınırları boyunca eşleşir; gömülü resim çipleri üzerinden atlamaz.
 */
export function findDocMatches(doc: PmNode, query: string): SearchMatch[] {
  if (!query) return [];
  const out: SearchMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let text = "";
    const posMap: number[] = [];
    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        const base = pos + 1 + offset;
        text += child.text;
        for (let i = 0; i < child.text.length; i++) posMap.push(base + i);
      } else {
        text += ATOM_SENTINEL;
        posMap.push(-1);
      }
    });
    if (text) {
      for (const m of findMatchesInText(text, query)) {
        const from = posMap[m.start];
        const last = posMap[m.end - 1];
        if (from !== undefined && last !== undefined && from >= 0 && last >= 0) {
          out.push({ from, to: last + 1 });
        }
      }
    }
    return false;
  });
  return out;
}

function buildDecorations(doc: PmNode, matches: SearchMatch[], activeIndex: number): DecorationSet {
  if (!matches.length) return DecorationSet.empty;
  return DecorationSet.create(
    doc,
    matches.map((m, i) =>
      Decoration.inline(m.from, m.to, {
        class: i === activeIndex ? "search-hit search-hit-active" : "search-hit",
        "data-search-hit": String(i),
      }),
    ),
  );
}

const EMPTY_STATE: SearchPluginState = {
  query: "",
  activeIndex: 0,
  matches: [],
  decorations: DecorationSet.empty,
};

export function getSearchHighlightState(state: EditorState): SearchPluginState {
  return searchHighlightKey.getState(state) ?? EMPTY_STATE;
}

/** Arama vurgularını belgeye dokunmadan ve geri alma geçmişine eklemeden günceller. */
export function setSearchHighlight(editor: Editor, query: string, activeIndex: number): void {
  const cur = getSearchHighlightState(editor.state);
  const clamped = clampMatchIndex(activeIndex, cur.matches.length);
  if (cur.query === query && (cur.matches.length === 0 ? cur.activeIndex === 0 : cur.activeIndex === clamped)) {
    return;
  }
  editor.view.dispatch(
    editor.state.tr
      .setMeta(searchHighlightKey, { query, activeIndex } satisfies SearchMeta)
      .setMeta("addToHistory", false),
  );
}

/** Etkin arama eşleşmesini editörde görünür alana kaydırır (odağı aramadan çalmaz). */
export function scrollActiveSearchMatch(editor: Editor): void {
  const el = editor.view.dom.querySelector<HTMLElement>(".search-hit-active");
  el?.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
}

/**
 * TipTap için belgeyi değiştirmeyen (Decoration tabanlı) arama vurgulama eklentisi.
 * Belge JSON'una, geri alma geçmişine ve panoya kopyalanan metne hiçbir etkisi yoktur.
 */
export const SearchHighlight = Extension.create<{ onMatchesChange?: (count: number) => void }>({
  name: "searchHighlight",

  addOptions() {
    return { onMatchesChange: undefined };
  },

  addProseMirrorPlugins() {
    const onMatchesChange = () => this.options.onMatchesChange;
    return [
      new Plugin<SearchPluginState>({
        key: searchHighlightKey,
        state: {
          init: () => EMPTY_STATE,
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(searchHighlightKey) as SearchMeta | undefined;
            if (!meta && !tr.docChanged) return prev;

            const query = meta ? meta.query : prev.query;
            const recompute = query !== prev.query || tr.docChanged;
            const matches = !query ? [] : recompute ? findDocMatches(newState.doc, query) : prev.matches;
            const requested = meta ? meta.activeIndex : prev.activeIndex;
            const activeIndex = clampMatchIndex(requested, matches.length);

            if (!recompute && activeIndex === prev.activeIndex) return prev;

            const decorations = buildDecorations(newState.doc, matches, activeIndex);
            if (matches.length !== prev.matches.length || (query !== prev.query && !query)) {
              const count = matches.length;
              queueMicrotask(() => onMatchesChange()?.(count));
            }
            return { query, activeIndex, matches, decorations };
          },
        },
        props: {
          decorations(state) {
            return getSearchHighlightState(state).decorations;
          },
        },
      }),
    ];
  },
});
