import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState } from "@tiptap/pm/state";
import { PronunciationMenu, resolvePronMainAction } from "../components/PronunciationMenu";
import { ScriptNote } from "../components/scriptNote";
import {
  getPronunciationState,
  PronunciationHints,
  setPronunciations,
  setPronunciationsVisible,
} from "../components/pronunciationExt";
import { SearchHighlight, setSearchHighlight } from "../components/searchHighlightExt";
import { withSchema } from "../hooks/useProjectStore";
import { exportDoc } from "./copyExport";
import {
  analyzePronunciations,
  buildPronunciationMessage,
  chunkParagraphs,
  collectDocumentWords,
  extractSpokenParagraphs,
  findPendingParagraphs,
  findPronunciationDecorationSpecs,
  findPronunciationRangesInText,
  isForeignCandidate,
  mergePronunciations,
  parsePronunciations,
  stripTurkishSuffix,
  tokenizeWords,
  type PronunciationMap,
} from "./pronunciation";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import { makeSource } from "./sources";
import type { Project } from "./types";

const streamChatMock = vi.fn();
vi.mock("./api", () => ({
  streamChat: (...args: any[]) => streamChatMock(...args),
}));

const schema = getSchema([StarterKit, ScriptNote]);

function fakeEditor(content: any[], initialMap: PronunciationMap = {}, initialVisible = true) {
  const plugins = (PronunciationHints.config.addProseMirrorPlugins as any).call({
    options: { initialMap, initialVisible },
  });
  const doc = schema.nodeFromJSON({ type: "doc", content });
  const ed: any = { state: EditorState.create({ doc, plugins }) };
  ed.view = { dispatch: (tr: any) => (ed.state = ed.state.apply(tr)) };
  return ed;
}

describe("stripTurkishSuffix", () => {
  it("kesme işaretli Türkçe ekleri kökten ayırır", () => {
    expect(stripTurkishSuffix("Nvidia'nın")).toBe("Nvidia");
    expect(stripTurkishSuffix("Nvidia’nın")).toBe("Nvidia");
    expect(stripTurkishSuffix("Claude'u")).toBe("Claude");
    expect(stripTurkishSuffix("Kubernetes'te")).toBe("Kubernetes");
    expect(stripTurkishSuffix("C++'ta")).toBe("C++");
    expect(stripTurkishSuffix("API'ler")).toBe("API");
    expect(stripTurkishSuffix("NVIDIA'NIN")).toBe("NVIDIA");
  });

  it("O'Reilly gibi iç kesmeli özel adları bozmaz", () => {
    expect(stripTurkishSuffix("O'Reilly")).toBe("O'Reilly");
    expect(stripTurkishSuffix("O'Reilly'nin")).toBe("O'Reilly");
  });
});

describe("parsePronunciations", () => {
  it("düz JSON nesnesini ayrıştırır", () => {
    const raw = '{"Claude": "Klod", "Kubernetes": "Kubernetis", "benchmark": "bençmark"}';
    expect(parsePronunciations(raw)).toEqual({
      Claude: "Klod",
      Kubernetes: "Kubernetis",
      benchmark: "bençmark",
    });
  });

  it("kod bloğu ve ön/son açıklama içeren yanıtı ayrıştırır", () => {
    const raw =
      'Metindeki yabancı kelimeler (ör. {Claude}) için okunuşlar:\n```json\n{"Claude": "(Klod)", "Nvidia\'nın": "Envidya"}\n```\nİyi çekimler!';
    expect(parsePronunciations(raw)).toEqual({
      Claude: "Klod",
      Nvidia: "Envidya",
    });
  });

  it("sarmalanmış nesne ve dizi biçimlerini de kabul eder", () => {
    expect(parsePronunciations('{"okunuslar":{"GitHub":"Githab"}}')).toEqual({ GitHub: "Githab" });
    expect(parsePronunciations('[{"word":"Anthropic","reading":"Antropik"}]')).toEqual({ Anthropic: "Antropik" });
  });

  it("kendisiyle aynı okunuşları, çok kısa anahtarları ve bozuk JSON'u eler", () => {
    const raw = JSON.stringify({
      Docker: "docker",
      a: "ey",
      Valid: "Velid",
      TooLong: "bu bir telaffuz değil çok uzun gereksiz bir açıklama cümlesi olarak yazıldı",
    });
    expect(parsePronunciations(raw)).toEqual({ Valid: "Velid" });
    expect(parsePronunciations("tamamen geçersiz yanıt")).toEqual({});
  });
});

describe("findPronunciationRangesInText", () => {
  const map: PronunciationMap = {
    Claude: "Klod",
    "Claude Code": "Klod Kod",
    Nvidia: "Envidya",
    Kubernetes: "Kubernetis",
    benchmark: "bençmark",
    "Next.js": "Nekst Ci-Es",
    "C++": "Si Plas Plas",
    AI: "Ey-Ay",
    IT: "Ay-Ti",
    Go: "Gov",
  };

  it("Türkçe kesme işaretli ekleri eşleşmeye dahil eder", () => {
    const matches = findPronunciationRangesInText("Bugün Nvidia'nın ve Claude’un Kubernetes'teki performansına bakalım.", map);
    expect(matches.map((m) => [m.matched, m.key, m.reading])).toEqual([
      ["Nvidia'nın", "Nvidia", "Envidya"],
      ["Claude’un", "Claude", "Klod"],
      ["Kubernetes'teki", "Kubernetes", "Kubernetis"],
    ]);
  });

  it("kelime sınırlarını korur ve kısaltmalarda büyük/küçük harf duyarlılığı uygular", () => {
    const text = "Aile içinde şair it gibi koşarken IT ve AI'ın önemi, Google yerine Go'da ve C++'ta Next.js. ile görülür.";
    const matches = findPronunciationRangesInText(text, map);
    expect(matches.map((m) => [m.matched, m.key])).toEqual([
      ["IT", "IT"],
      ["AI'ın", "AI"],
      ["Go'da", "Go"],
      ["C++'ta", "C++"],
      ["Next.js", "Next.js"],
    ]);
  });

  it("en uzun anahtarı önce eşler ve normal kelimelerde büyük/küçük harfi yok sayar", () => {
    const matches = findPronunciationRangesInText("Benchmark için Claude Code ve Claude kullandık.", map);
    expect(matches.map((m) => [m.matched, m.key, m.reading])).toEqual([
      ["Benchmark", "benchmark", "bençmark"],
      ["Claude Code", "Claude Code", "Klod Kod"],
      ["Claude", "Claude", "Klod"],
    ]);
  });

  it("metinde zaten aynı okunuş parantez içinde yazılmışsa tekrar dekorasyon eklemez", () => {
    const matches = findPronunciationRangesInText("Claude (Klod) harika ama Claude (yeni sürüm) farklı.", map);
    expect(matches.map((m) => m.start)).toEqual([25]);
  });

  it("tek tırnak içine alınmış kelimeyi tırnakları yemeden eşler", () => {
    const matches = findPronunciationRangesInText("Burada 'Claude' geçiyor.", map);
    expect(matches.map((m) => m.matched)).toEqual(["Claude"]);
  });
});

describe("ProseMirror dekorasyonları ve kopyalamadan dışlama", () => {
  const map: PronunciationMap = { Claude: "Klod", Nvidia: "Envidya", Kubernetes: "Kubernetis" };

  it("kod bloklarını ve AI notlarını (scriptNote) atlar", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Bugün Claude anlatacağız " },
            { type: "text", text: "Nvidia logosunu göster", marks: [{ type: "scriptNote" }] },
          ],
        },
        {
          type: "codeBlock",
          content: [{ type: "text", text: "const x = 'Kubernetes';" }],
        },
      ],
    });
    const specs = findPronunciationDecorationSpecs(doc, map);
    expect(specs).toHaveLength(1);
    expect(specs[0].key).toBe("Claude");
    expect(doc.textBetween(specs[0].from, specs[0].to)).toBe("Claude");
  });

  it("biçim sınırından bölünen kelimede ::after yalnızca son parçada gösterilir", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Nvidia", marks: [{ type: "bold" }] },
            { type: "text", text: "'nın yeni kartı" },
          ],
        },
      ],
    });
    const specs = findPronunciationDecorationSpecs(doc, map);
    expect(specs).toHaveLength(2);
    expect(specs[0]).toMatchObject({ key: "Nvidia", isLastPart: false });
    expect(specs[1]).toMatchObject({ key: "Nvidia", reading: "Envidya", isLastPart: true });
    expect(doc.textBetween(specs[0].from, specs[0].to)).toBe("Nvidia");
    expect(doc.textBetween(specs[1].from, specs[1].to)).toBe("'nın");
  });

  it("okunuşlar dekorasyon olarak görünür ama belgeye, seçime ve kopyalanan metne ASLA sızmaz", () => {
    const ed = fakeEditor(
      [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Bugün Nvidia'nın ve Claude'un Kubernetes performansına bakalım." }],
        },
      ],
      map,
      true,
    );
    const st = getPronunciationState(ed.state)!;
    expect(st.decorations.find()).toHaveLength(3);

    // Görünürlük kapatılınca dekorasyonlar kalkar, açılınca geri gelir.
    setPronunciationsVisible(ed, false);
    expect(getPronunciationState(ed.state)!.decorations.find()).toHaveLength(0);
    setPronunciationsVisible(ed, true);
    expect(getPronunciationState(ed.state)!.decorations.find()).toHaveLength(3);

    // Kopyalanabilir belge / seçim / exportDoc çıktısında okunuş metinleri KESİNLİKLE yoktur.
    const docJson = ed.state.doc.toJSON();
    const md = exportDoc(docJson, {}, "markdown");
    const plain = exportDoc(docJson, {}, "text");
    const fullText = ed.state.doc.textBetween(0, ed.state.doc.content.size, "\n");
    const sliceText = ed.state.doc.slice(0, ed.state.doc.content.size).content.textBetween(0, ed.state.doc.content.size, "\n");

    for (const out of [md, plain, fullText, sliceText, JSON.stringify(docJson)]) {
      expect(out).not.toContain("Envidya");
      expect(out).not.toContain("Klod");
      expect(out).not.toContain("Kubernetis");
    }
    expect(plain).toBe("Bugün Nvidia'nın ve Claude'un Kubernetes performansına bakalım.\n");

    // Yeni bir harita verildiğinde dekorasyonlar güncellenir.
    setPronunciations(ed, { Claude: "Klaud" });
    const decos = getPronunciationState(ed.state)!.decorations.find();
    expect(decos).toHaveLength(1);
    expect((decos[0] as any).type.attrs["data-pron"]).toBe("Klaud");

    // Dekorasyonlu kelime düzenlenip bozulduğunda dekorasyon otomatik düşer.
    const from = decos[0].from;
    ed.view.dispatch(ed.state.tr.insertText("X", from + 2));
    expect(getPronunciationState(ed.state)!.decorations.find()).toHaveLength(0);
  });

  it("Ctrl+F arama vurgusu kelime içine düştüğünde ::after yalnızca son parçada kalır (tekrarlanmaz)", () => {
    const searchPlugins = (SearchHighlight.config.addProseMirrorPlugins as any).call({ options: {} });
    const pronPlugins = (PronunciationHints.config.addProseMirrorPlugins as any).call({
      options: { initialMap: { Kubernetes: "Kubernetis" }, initialVisible: true },
    });
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Bugün Kubernetes anlatıyoruz." }] }],
    });
    const ed: any = { state: EditorState.create({ doc, plugins: [...searchPlugins, ...pronPlugins] }) };
    ed.view = { dispatch: (tr: any) => (ed.state = ed.state.apply(tr)) };
    const pronDecos = () => (pronPlugins[0].props.decorations!(ed.state) as any).find();

    // Arama kapalıyken tek pron-word dekorasyonu vardır.
    expect(pronDecos()).toHaveLength(1);
    expect(pronDecos()[0].type.attrs.class).toBe("pron-word");

    // Kelimenin ortasını eşleyen arama ("ber") gelince ::after yalnız son parça ("netes") üzerinde kalır.
    setSearchHighlight(ed, "ber", 0);
    const split = pronDecos();
    expect(split).toHaveLength(2);
    expect(split[0].type.attrs.class).toBe("pron-word-part");
    expect(split[0].type.attrs["data-pron"]).toBeUndefined();
    expect(doc.textBetween(split[0].from, split[0].to)).toBe("Kuber");
    expect(split[1].type.attrs.class).toBe("pron-word");
    expect(split[1].type.attrs["data-pron"]).toBe("Kubernetis");
    expect(doc.textBetween(split[1].from, split[1].to)).toBe("netes");

    // Kelimenin tamamı arandığında bölünmeye gerek yoktur; tek pron-word dekorasyonu korunur.
    setSearchHighlight(ed, "Kubernetes", 0);
    const whole = pronDecos();
    expect(whole).toHaveLength(1);
    expect(whole[0].type.attrs.class).toBe("pron-word");
    expect(doc.textBetween(whole[0].from, whole[0].to)).toBe("Kubernetes");
  });
});

describe("AI analizi (analyzePronunciations)", () => {
  it("parçaları insightModel ile analiz eder, bilinen kelimeleri sonraki parçaya iletir ve birleştirir", async () => {
    streamChatMock.mockReset();
    streamChatMock
      .mockReturnValueOnce({ done: Promise.resolve('{"Claude":"Klod"}'), cancel: vi.fn() })
      .mockReturnValueOnce({ done: Promise.resolve('{"Kubernetes":"Kubernetis"}'), cancel: vi.fn() });

    const p1 = "Claude " + "a".repeat(1600);
    const p2 = "Kubernetes " + "b".repeat(1600);
    expect(chunkParagraphs([p1, p2], 1500)).toHaveLength(2);
    expect(buildPronunciationMessage(["Claude"], ["Docker"])).toContain("Docker");

    const progress: [number, number][] = [];
    const run = analyzePronunciations([p1, p2], { ...DEFAULT_SETTINGS, model: "main-m", insightModel: "fast-m", chunkChars: 1500 }, {
      skipWords: ["Docker"],
      onProgress: (d, t) => progress.push([d, t]),
    });
    const res = await run.promise;
    expect(res).toEqual({ Claude: "Klod", Kubernetes: "Kubernetis" });
    expect(progress).toEqual([[0, 2], [1, 2], [2, 2]]);
    expect(streamChatMock).toHaveBeenCalledTimes(2);
    expect(streamChatMock.mock.calls[0][0].model).toBe("fast-m");
    expect(streamChatMock.mock.calls[1][0].user).toContain("Claude");
    expect(streamChatMock.mock.calls[1][0].user).toContain("Docker");
  });

  it("boş metinde AI çağrısı yapmaz ve iptali destekler", async () => {
    streamChatMock.mockReset();
    expect(await analyzePronunciations(["   "], DEFAULT_SETTINGS).promise).toEqual({});
    expect(streamChatMock).not.toHaveBeenCalled();

    const cancelSpy = vi.fn();
    let rejectDone!: (e: Error) => void;
    streamChatMock.mockReturnValueOnce({
      done: new Promise<string>((_res, rej) => {
        rejectDone = rej;
      }),
      cancel: () => {
        cancelSpy();
        rejectDone(new Error("İptal edildi"));
      },
    });
    const run = analyzePronunciations(["Claude kullanıyoruz."], { ...DEFAULT_SETTINGS, model: "m" });
    run.cancel();
    await expect(run.promise).rejects.toThrow("İptal edildi");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});

describe("yabancı kelime tespiti, artımlı önbellek ve birleştirme", () => {
  it("sıradan Türkçe cümlede gereksiz AI çağrısı tetiklemez", () => {
    const paras = ["Merhaba arkadaşlar, bugün yeni bir video ile karşınızdayım. Bu sistem oldukça basit ve hızlı çalışıyor."];
    const res = findPendingParagraphs(paras, new Set());
    expect(res.paragraphs).toHaveLength(0);
    expect(res.candidates).toHaveLength(0);
  });

  it("yabancı kelimeleri yakalar ve önbellekteki kelimeleri tekrar göndermez", () => {
    const paras = [
      "Merhaba arkadaşlar, bugün yeni bir konu konuşacağız.",
      "Özellikle Claude Code, Nvidia'nın yeni GPU mimarisi ve Next.js benchmark sonuçları çok ilginç.",
      "Ayrıca TypeScript ile middleware yazacağız.",
    ];
    const first = findPendingParagraphs(paras, new Set());
    expect(first.paragraphs).toHaveLength(2);
    expect(first.candidates).toEqual(expect.arrayContaining(["Claude", "Code", "Nvidia", "GPU", "Next.js", "benchmark", "TypeScript", "middleware"]));

    // İlk tarama sonrası tüm kelimeler önbelleğe alındığında tekrar API çağrısı gerekmez.
    const cache = new Set(collectDocumentWords(paras));
    const second = findPendingParagraphs(paras, cache);
    expect(second.paragraphs).toHaveLength(0);

    // Yeni bir yabancı kelime eklendiğinde yalnızca yeni paragraf gönderilir.
    const updated = [...paras, "Son olarak Kubernetes üzerinde Qwen çalıştırıyoruz."];
    const third = findPendingParagraphs(updated, cache);
    expect(third.paragraphs).toEqual(["Son olarak Kubernetes üzerinde Qwen çalıştırıyoruz."]);
    expect(third.candidates).toEqual(expect.arrayContaining(["Kubernetes", "Qwen"]));
  });

  it("isForeignCandidate temel sınır durumlarını doğru ayırır", () => {
    const first = (s: string) => tokenizeWords(s)[0];
    expect(isForeignCandidate(first("benchmark"))).toBe(true);
    expect(isForeignCandidate(first("Next.js"))).toBe(true);
    expect(isForeignCandidate(first("TypeScript"))).toBe(true);
    expect(isForeignCandidate(first("GPU"))).toBe(true);
    expect(isForeignCandidate(first("Nvidia'nın"))).toBe(true);
    expect(isForeignCandidate(first("çalıştırıyoruz"))).toBe(false);
    expect(isForeignCandidate(first("video"))).toBe(false);
    expect(isForeignCandidate(first("2026"))).toBe(false);
  });

  it("extractSpokenParagraphs kod bloğu ve AI notunu hariç tutar", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Selam " },
            { type: "text", text: "bunu okuma", marks: [{ type: "scriptNote" }] },
            { type: "text", text: " Claude." },
          ],
        },
        { type: "codeBlock", content: [{ type: "text", text: "console.log('Kubernetes')" }] },
      ],
    });
    expect(extractSpokenParagraphs(doc)).toEqual(["Selam Claude."]);
  });

  it("mergePronunciations mevcut kullanıcı düzenlemelerini ve yoksayılanları korur", () => {
    const existing = { Claude: "Klaud" };
    const incoming = { Claude: "Klod", Nvidia: "Envidya", Docker: "Dakır" };
    const merged = mergePronunciations(existing, incoming, ["docker"]);
    expect(merged).toEqual({ Claude: "Klaud", Nvidia: "Envidya" });
  });
});

describe("kalıcılık (withSchema)", () => {
  it("proje kaydedilip yeniden açıldığında okunuşlar ve yoksayılanlar korunur", () => {
    const project: Project = {
      id: "p-pron",
      title: "Proje",
      url: "",
      createdAt: 1,
      updatedAt: 1,
      sources: [makeSource("", "Kaynak", 1, "s1")],
      activeSourceId: "s1",
      editorDoc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Claude" }] }] },
      pronunciations: { Claude: "Klod", Kubernetes: "Kubernetis" },
      pronunciationsIgnored: ["Docker"],
      imageMeta: {},
    };
    const reopened = withSchema(JSON.parse(JSON.stringify(project)));
    expect(reopened.pronunciations).toEqual({ Claude: "Klod", Kubernetes: "Kubernetis" });
    expect(reopened.pronunciationsIgnored).toEqual(["Docker"]);
  });
});

describe("PronunciationMenu elle tetikleme ve görünürlük kontrolleri", () => {
  const baseProps = {
    map: {} as PronunciationMap,
    visible: true,
    busy: false,
    ignoredCount: 0,
    onToggleVisible: () => {},
    onRefresh: () => {},
    onCancel: () => {},
    onSaveEntry: () => {},
    onRemoveEntry: () => {},
    onClearIgnored: () => {},
    onSpeak: () => {},
  };

  it("ana düğme eylemini okunuş sayısı ve meşguliyet durumuna göre doğru belirler", () => {
    expect(resolvePronMainAction(false, 0)).toBe("refresh");
    expect(resolvePronMainAction(false, 3)).toBe("toggle-visible");
    expect(resolvePronMainAction(true, 0)).toBe("toggle-menu");
    expect(resolvePronMainAction(true, 3)).toBe("toggle-menu");
  });

  it("okunuş yokken ana düğmeyi pasif gösterip tıklayınca taramaya yönlendirir; varken görünürlüğü ve sayıyı gösterir", () => {
    const emptyHtml = renderToStaticMarkup(createElement(PronunciationMenu, baseProps));
    expect(emptyHtml).toContain('class="pron-btn"');
    expect(emptyHtml).not.toContain('class="pron-btn on"');
    expect(emptyHtml).toContain("AI ile tara");
    expect(emptyHtml).not.toContain("pron-count");

    const filledHtml = renderToStaticMarkup(
      createElement(PronunciationMenu, { ...baseProps, map: { Claude: "Klod", Nvidia: "Envidya" }, visible: true }),
    );
    expect(filledHtml).toContain('class="pron-btn on"');
    expect(filledHtml).toContain('aria-pressed="true"');
    expect(filledHtml).toContain('<span class="pron-count">2</span>');

    const hiddenHtml = renderToStaticMarkup(
      createElement(PronunciationMenu, { ...baseProps, map: { Claude: "Klod" }, visible: false }),
    );
    expect(hiddenHtml).toContain('class="pron-btn"');
    expect(hiddenHtml).toContain('aria-pressed="false"');
    expect(hiddenHtml).toContain('<span class="pron-count">1</span>');

    const busyHtml = renderToStaticMarkup(createElement(PronunciationMenu, { ...baseProps, busy: true }));
    expect(busyHtml).toContain('class="pron-btn busy"');
    expect(busyHtml).toContain("Taranıyor…");
    expect(busyHtml).toContain("pron-dot");
  });
});
