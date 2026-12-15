import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState } from "@tiptap/pm/state";
import { history, undo } from "@tiptap/pm/history";
import {
  clampMatchIndex,
  closePaneSearch,
  createDualSearchState,
  findMatchesInText,
  findTokenMatches,
  formatMatchCounter,
  isFindShortcut,
  navigatePaneSearch,
  openPaneSearch,
  resolveTargetPane,
  setLastPane,
  setPaneQuery,
  sliceTextWithHits,
  stepMatchIndex,
  togglePaneSearch,
} from "./paneSearch";
import { exportDoc } from "./copyExport";
import { ImageChip } from "../components/imageChip";
import { ScriptNote } from "../components/scriptNote";
import {
  findDocMatches,
  getSearchHighlightState,
  SearchHighlight,
  setSearchHighlight,
} from "../components/searchHighlightExt";

describe("Türkçe duyarlı arama eşleştirme", () => {
  it("İ/i ve I/ı harflerini Türkçe kurallarına göre doğru eşler, birbirine karıştırmaz", () => {
    const text = "İstanbul'da ışık ve Işık ile izmir bir arada.";
    const iMatches = findMatchesInText(text, "istanbul");
    expect(iMatches).toEqual([{ start: 0, end: 8 }]);
    expect(text.slice(iMatches[0].start, iMatches[0].end)).toBe("İstanbul");

    const upperDotted = findMatchesInText(text, "İZMİR");
    expect(upperDotted).toEqual([{ start: 29, end: 34 }]);
    expect(text.slice(upperDotted[0].start, upperDotted[0].end)).toBe("izmir");

    const dotless = findMatchesInText(text, "IŞIK");
    expect(dotless).toHaveLength(2);
    expect(dotless.map((m) => text.slice(m.start, m.end))).toEqual(["ışık", "Işık"]);

    // I (noktasız) ile i/İ eşleşmemeli; İ (noktalı) ile ı/I eşleşmemeli
    expect(findMatchesInText("İstanbul izmir", "ı")).toEqual([]);
    expect(findMatchesInText("İstanbul izmir", "I")).toEqual([]);
    expect(findMatchesInText("Işık ılık", "i")).toEqual([]);
    expect(findMatchesInText("Işık ılık", "İ")).toEqual([]);
  });

  it("diğer Türkçe harfleri (ŞĞÜÖÇ) ve ayrışmış I\\u0307 biçimini doğru ofsetlerle eşler", () => {
    const text = "Şehirdeki Ğüzel Örnek Çıktı ve I\u0307stanbul";
    expect(findMatchesInText(text, "şehİrdeki").map((m) => text.slice(m.start, m.end))).toEqual(["Şehirdeki"]);
    expect(findMatchesInText(text, "çıktı").map((m) => text.slice(m.start, m.end))).toEqual(["Çıktı"]);

    const decomp = findMatchesInText(text, "istanbul");
    expect(decomp).toHaveLength(1);
    expect(text.slice(decomp[0].start, decomp[0].end)).toBe("I\u0307stanbul");
  });

  it("örtüşmeyen eşleşmeleri, boş sorguyu ve emoji sonrası UTF-16 ofsetlerini doğru işler", () => {
    expect(findMatchesInText("aaaa", "aa")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
    expect(findMatchesInText("merhaba", "")).toEqual([]);
    expect(findMatchesInText("", "merhaba")).toEqual([]);

    const emojiText = "🎬 İstanbul 🔥 İZMİR";
    const m = findMatchesInText(emojiText, "izmir");
    expect(m).toHaveLength(1);
    expect(emojiText.slice(m[0].start, m[0].end)).toBe("İZMİR");
  });

  it("çoklu parçalı (kelime/not) aramada çok kelimeli öbekleri parçalar arası doğru eşler", () => {
    const tokens = [
      { key: "w1", text: "Merhaba", sepAfter: " " },
      { key: "w2", text: "İstanbul", sepAfter: " " },
      { key: "w3", text: "sabahı", sepAfter: "\n" },
      { key: "w4", text: "Işık", sepAfter: " " },
      { key: "w5", text: "güzel" },
    ];
    const res = findTokenMatches(tokens, "merhaba istanbul");
    expect(res.total).toBe(1);
    expect(res.byKey.get("w1")).toEqual([{ start: 0, end: 7, index: 0, isStart: true }]);
    expect(res.byKey.get("w2")).toEqual([{ start: 0, end: 8, index: 0, isStart: false }]);

    // Satır sonu üzerinden yanlış eşleşme yapmamalı
    expect(findTokenMatches(tokens, "sabahı ışık").total).toBe(0);

    const slices = sliceTextWithHits("İstanbul", [{ start: 0, end: 5, index: 2, isStart: true }]);
    expect(slices).toEqual([
      { text: "İstan", hit: { index: 2, isStart: true } },
      { text: "bul" },
    ]);
  });
});

describe("döngüsel gezinme ve sayaç biçimlendirme", () => {
  it("ileri ve geri yönde başa/sona sarar", () => {
    expect(stepMatchIndex(0, 3, 1)).toBe(1);
    expect(stepMatchIndex(2, 3, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, -1)).toBe(2);
    expect(stepMatchIndex(1, 3, -1)).toBe(0);
    expect(stepMatchIndex(0, 1, 1)).toBe(0);
    expect(stepMatchIndex(0, 1, -1)).toBe(0);
    expect(stepMatchIndex(0, 0, 1)).toBe(0);
    expect(stepMatchIndex(5, 3, 1)).toBe(0);
    expect(stepMatchIndex(5, 3, -1)).toBe(1);
  });

  it("indeks sıkıştırma ve i/N sayacı doğru üretir", () => {
    expect(clampMatchIndex(-2, 4)).toBe(0);
    expect(clampMatchIndex(9, 4)).toBe(3);
    expect(clampMatchIndex(2, 0)).toBe(0);

    expect(formatMatchCounter("", 0, 0)).toBe("");
    expect(formatMatchCounter("yok", 0, 0)).toBe("0/0");
    expect(formatMatchCounter("var", 0, 5)).toBe("1/5");
    expect(formatMatchCounter("var", 4, 5)).toBe("5/5");
    expect(formatMatchCounter("var", 9, 5)).toBe("5/5");
  });
});

describe("sol ve sağ panel durum yalıtımı", () => {
  it("her iki panel aynı anda bağımsız açık/kapalı, sorgu ve aktif eşleşme durumu taşır", () => {
    let s = createDualSearchState("right");
    const initRight = s.right;

    // Sol açılıp arandığında sağ dokunulmadan kalır
    s = openPaneSearch(s, "left");
    s = setPaneQuery(s, "left", "İstanbul");
    s = navigatePaneSearch(s, "left", 1, 4);
    expect(s.left.open).toBe(true);
    expect(s.left.query).toBe("İstanbul");
    expect(s.left.activeIndex).toBe(1);
    expect(s.right).toBe(initRight);

    // Sağ ayrı sorgu ile açılıp gezildiğinde sol dokunulmadan kalır
    const leftSnap = s.left;
    s = openPaneSearch(s, "right", "senaryo");
    s = navigatePaneSearch(s, "right", -1, 3);
    expect(s.right.open).toBe(true);
    expect(s.right.query).toBe("senaryo");
    expect(s.right.activeIndex).toBe(2);
    expect(s.left).toBe(leftSnap);

    // Sol kapatılınca sağ açık ve aynı eşleşmede kalır
    const rightSnap = s.right;
    s = closePaneSearch(s, "left");
    expect(s.left.open).toBe(false);
    expect(s.right).toBe(rightSnap);

    // Sol tekrar açılınca önceki sorgusunu korur ve focusTick artar
    const prevTick = s.left.focusTick;
    s = togglePaneSearch(s, "left");
    expect(s.left.open).toBe(true);
    expect(s.left.query).toBe("İstanbul");
    expect(s.left.focusTick).toBe(prevTick + 1);
  });

  it("Ctrl+F / Cmd+F kısayolunu ve hedef paneli odağa göre doğru belirler", () => {
    expect(isFindShortcut({ key: "f", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(isFindShortcut({ key: "F", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false })).toBe(true);
    expect(isFindShortcut({ key: "f", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true })).toBe(false);
    expect(isFindShortcut({ key: "f", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })).toBe(false);

    const leftChild = {} as Node;
    const rightChild = {} as Node;
    const outside = {} as Node;
    const leftRoot = { contains: (n: Node | null) => n === leftChild };
    const rightRoot = { contains: (n: Node | null) => n === rightChild };

    expect(resolveTargetPane(leftChild, leftRoot, rightRoot, "right")).toBe("left");
    expect(resolveTargetPane(rightChild, leftRoot, rightRoot, "left")).toBe("right");
    expect(resolveTargetPane(outside, leftRoot, rightRoot, "left")).toBe("left");
    expect(resolveTargetPane(null, leftRoot, rightRoot, "right")).toBe("right");

    const updated = setLastPane(createDualSearchState("right"), "left");
    expect(updated.lastPane).toBe("left");
  });
});

describe("TipTap SearchHighlight eklentisi (tahribatsız Decoration)", () => {
  const schema = getSchema([StarterKit, ImageChip, ScriptNote]);

  function makeFakeEditor(content: any[]) {
    let lastCount = -1;
    const searchPlugins = (SearchHighlight.config.addProseMirrorPlugins as any).call({
      options: { onMatchesChange: (n: number) => (lastCount = n) },
    });
    const doc = schema.nodeFromJSON({ type: "doc", content });
    const ed: any = { state: EditorState.create({ doc, plugins: [history(), ...searchPlugins] }) };
    ed.view = { dispatch: (tr: any) => (ed.state = ed.state.apply(tr)) };
    return { ed, getLastCount: () => lastCount };
  }

  it("kalın/italik sınırları boyunca Türkçe eşleşme bulur, belgeyi/kopyalamayı/geri alma geçmişini bozmaz", async () => {
    const content = [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "İstanbul " },
          { type: "text", text: "sabahı", marks: [{ type: "bold" }] },
          { type: "text", text: " ve " },
          { type: "text", text: "Işık", marks: [{ type: "scriptNote" }] },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Önce " },
          { type: "imageChip", attrs: { path: "img/1.png", name: "resim1" } },
          { type: "text", text: " sonra istanbul ışık" },
        ],
      },
    ];
    const { ed, getLastCount } = makeFakeEditor(content);
    const beforeJson = ed.state.doc.toJSON();
    const beforePlain = exportDoc(beforeJson, {}, "text");
    const beforeMd = exportDoc(beforeJson, {}, "markdown");

    // Arama uygula (kalın sınırını aşan sorgu + Türkçe İ/i)
    setSearchHighlight(ed, "istanbul sabahı", 0);
    const st1 = getSearchHighlightState(ed.state);
    expect(st1.matches).toHaveLength(1);
    expect(ed.state.doc.textBetween(st1.matches[0].from, st1.matches[0].to)).toBe("İstanbul sabahı");

    // Resim çipi üzerinden yanlış birleştirme yapmamalı
    expect(findDocMatches(ed.state.doc, "Önce  sonra")).toHaveLength(0);

    // Birden çok eşleşme ve aktif dekorasyon sınıfı
    setSearchHighlight(ed, "istanbul", 1);
    const st2 = getSearchHighlightState(ed.state);
    expect(st2.matches).toHaveLength(2);
    expect(st2.activeIndex).toBe(1);
    const decos = st2.decorations.find();
    expect(decos).toHaveLength(2);
    expect((decos[0] as any).type.attrs.class).toBe("search-hit");
    expect((decos[1] as any).type.attrs.class).toBe("search-hit search-hit-active");

    // Belge içeriği ve kopyalama çıktısı birebir aynı kalmalı
    const afterJson = ed.state.doc.toJSON();
    expect(afterJson).toEqual(beforeJson);
    expect(exportDoc(afterJson, {}, "text")).toBe(beforePlain);
    expect(exportDoc(afterJson, {}, "markdown")).toBe(beforeMd);

    // Arama işlemleri geri alma (undo) geçmişine girmemeli
    expect(undo(ed.state)).toBe(false);

    // Kullanıcı metni düzenleyince eşleşmeler otomatik güncellenmeli
    ed.view.dispatch(ed.state.tr.insertText(" İstanbul", ed.state.doc.content.size - 1));
    const st3 = getSearchHighlightState(ed.state);
    expect(st3.matches).toHaveLength(3);
    await Promise.resolve();
    expect(getLastCount()).toBe(3);

    // Geri alma yalnızca kullanıcının gerçek metin düzenlemesini geri almalı
    expect(undo(ed.state, ed.view.dispatch)).toBe(true);
    expect(ed.state.doc.toJSON()).toEqual(beforeJson);
    expect(getSearchHighlightState(ed.state).matches).toHaveLength(2);
  });
});
