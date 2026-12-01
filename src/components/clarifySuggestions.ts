import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Suggestion } from "../lib/clarityReview";

/**
 * Senaryoda AI anlaşılırlık önerileri: değişecek kısım üstü çizili, önerilen metin hemen yanında
 * ✓ (kabul) ve ✕ (reddet) düğmeleriyle gösterilir. Öneriler belgeye yazılmaz; yalnızca görünümdür ve
 * düzenlemelerle birlikte konumları güncellenir. Kullanıcı önerilen aralığın içini elle değiştirirse öneri düşer.
 */
export const clarifyKey = new PluginKey<Suggestion[]>("clarifySuggestions");

type Meta = { set: Suggestion[] } | { drop: string[] };

export const getSuggestions = (state: EditorState): Suggestion[] => clarifyKey.getState(state) ?? [];

/** Önerileri belgeye uygular (sondan başa, konumlar kaymasın) ve listeden çıkarır. */
function acceptTr(state: EditorState, ids: string[]): Transaction {
  const list = getSuggestions(state).filter((s) => ids.includes(s.id)).sort((a, b) => b.from - a.from);
  const tr = state.tr;
  for (const s of list) {
    // Önerinin başındaki biçim (kalın, italik…) yeni metne de geçer.
    const marks = state.doc.resolve(s.from + 1).marks();
    tr.replaceWith(s.from, s.to, state.schema.text(s.replacement, marks));
  }
  return tr.setMeta(clarifyKey, { drop: ids } satisfies Meta);
}

export function setSuggestions(editor: Editor, list: Suggestion[]) {
  editor.view.dispatch(editor.state.tr.setMeta(clarifyKey, { set: list } satisfies Meta));
}

export function acceptSuggestions(editor: Editor, ids?: string[]) {
  const all = ids ?? getSuggestions(editor.state).map((s) => s.id);
  if (all.length) editor.view.dispatch(acceptTr(editor.state, all));
}

export function rejectSuggestions(editor: Editor, ids?: string[]) {
  const all = ids ?? getSuggestions(editor.state).map((s) => s.id);
  if (all.length) editor.view.dispatch(editor.state.tr.setMeta(clarifyKey, { drop: all } satisfies Meta).setMeta("addToHistory", false));
}

function widget(s: Suggestion) {
  return (view: import("@tiptap/pm/view").EditorView) => {
    const wrap = document.createElement("span");
    wrap.className = "sugg-ins";
    wrap.contentEditable = "false";
    if (s.reason) wrap.title = s.reason;
    const text = document.createElement("span");
    text.className = "sugg-text";
    text.textContent = s.replacement;
    const btn = (cls: string, label: string, title: string, fn: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = cls;
      b.textContent = label;
      b.title = title;
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        fn();
      });
      return b;
    };
    wrap.append(
      text,
      btn("sugg-ok", "✓", "Kabul et: üstü çizili kısım bu metinle değişsin", () => view.dispatch(acceptTr(view.state, [s.id]))),
      btn("sugg-no", "✕", "Reddet: metnin olduğu gibi kalsın", () =>
        view.dispatch(view.state.tr.setMeta(clarifyKey, { drop: [s.id] } satisfies Meta).setMeta("addToHistory", false)),
      ),
    );
    return wrap;
  };
}

export const ClarifySuggestions = Extension.create<{ onChange?: (list: Suggestion[]) => void }>({
  name: "clarifySuggestions",

  addOptions() {
    return { onChange: undefined };
  },

  addProseMirrorPlugins() {
    const onChange = () => this.options.onChange;
    return [
      new Plugin<Suggestion[]>({
        key: clarifyKey,
        state: {
          init: () => [],
          apply(tr, prev, _old, next) {
            const meta = tr.getMeta(clarifyKey) as Meta | undefined;
            let list = prev;
            if (meta && "set" in meta) list = meta.set;
            else if (meta && "drop" in meta) list = prev.filter((s) => !meta.drop.includes(s.id));
            if (tr.docChanged && list.length) {
              list = list.flatMap((s) => {
                const from = tr.mapping.map(s.from, 1);
                const to = tr.mapping.map(s.to, -1);
                // Aralık silindiyse ya da içi değiştiyse öneri geçersizdir.
                if (to <= from || next.doc.textBetween(from, to, "\n", "\n") !== s.original) return [];
                return [{ ...s, from, to }];
              });
            }
            if (list !== prev) queueMicrotask(() => onChange()?.(list));
            return list;
          },
        },
        props: {
          decorations(state) {
            const list = clarifyKey.getState(state) ?? [];
            if (!list.length) return DecorationSet.empty;
            return DecorationSet.create(
              state.doc,
              list.flatMap((s) => [
                Decoration.inline(s.from, s.to, { class: "sugg-del", title: s.reason ? `Öneri: ${s.reason}` : "AI önerisi" }),
                Decoration.widget(s.to, widget(s), { side: 1, key: `sugg-${s.id}`, ignoreSelection: true, stopEvent: () => true }),
              ]),
            );
          },
        },
      }),
    ];
  },
});
