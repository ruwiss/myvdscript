import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState } from "@tiptap/pm/state";
import { acceptSuggestions, ClarifySuggestions, getSuggestions, rejectSuggestions, setSuggestions } from "../components/clarifySuggestions";
import { collectBlocks, toSuggestions } from "./clarityReview";

const schema = getSchema([StarterKit]);

/** Görünümsüz sahte editör: dispatch durumu günceller. */
function fakeEditor(paras: string[]) {
  const plugins = (ClarifySuggestions.config.addProseMirrorPlugins as any).call({ options: {} });
  const doc = schema.nodeFromJSON({ type: "doc", content: paras.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })) });
  const ed: any = { state: EditorState.create({ doc, plugins }) };
  ed.view = { dispatch: (tr: any) => (ed.state = ed.state.apply(tr)) };
  return ed;
}

const reply = JSON.stringify({
  oneriler: [
    { id: 1, bul: "malum sebeplerden ötürü", yerine: "bu yüzden" },
    { id: 2, bul: "ikinci cümle", yerine: "daha net ikinci cümle" },
  ],
});

describe("senaryo öneri eklentisi", () => {
  it("tek öneriyi kabul eder, diğerinin konumu kayar ve geçerli kalır", () => {
    const ed = fakeEditor(["Bu, malum sebeplerden ötürü önemli.", "Bu ikinci cümle."]);
    setSuggestions(ed, toSuggestions(collectBlocks(ed.state.doc), reply));
    const [first, second] = getSuggestions(ed.state);
    acceptSuggestions(ed, [first.id]);
    expect(ed.state.doc.textContent).toBe("Bu, bu yüzden önemli.Bu ikinci cümle.");
    const left = getSuggestions(ed.state);
    expect(left).toHaveLength(1);
    expect(left[0].id).toBe(second.id);
    expect(ed.state.doc.textBetween(left[0].from, left[0].to)).toBe("ikinci cümle");
  });

  it("hepsini kabul eder / hepsini reddeder", () => {
    const ed = fakeEditor(["Bu, malum sebeplerden ötürü önemli.", "Bu ikinci cümle."]);
    setSuggestions(ed, toSuggestions(collectBlocks(ed.state.doc), reply));
    acceptSuggestions(ed);
    expect(ed.state.doc.textContent).toBe("Bu, bu yüzden önemli.Bu daha net ikinci cümle.");
    expect(getSuggestions(ed.state)).toHaveLength(0);

    const ed2 = fakeEditor(["Bu, malum sebeplerden ötürü önemli.", "Bu ikinci cümle."]);
    setSuggestions(ed2, toSuggestions(collectBlocks(ed2.state.doc), reply));
    rejectSuggestions(ed2);
    expect(ed2.state.doc.textContent).toBe("Bu, malum sebeplerden ötürü önemli.Bu ikinci cümle.");
    expect(getSuggestions(ed2.state)).toHaveLength(0);
  });

  it("önerinin içi elle değişirse öneri düşer", () => {
    const ed = fakeEditor(["Bu, malum sebeplerden ötürü önemli."]);
    setSuggestions(ed, toSuggestions(collectBlocks(ed.state.doc), reply));
    const s = getSuggestions(ed.state)[0];
    ed.view.dispatch(ed.state.tr.insertText("X", s.from + 2));
    expect(getSuggestions(ed.state)).toHaveLength(0);
  });
});
