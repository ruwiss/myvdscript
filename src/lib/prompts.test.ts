import { describe, expect, it } from "vitest";
import { hashString } from "./hash";
import {
  buildClarifyMessage,
  buildEditMessage,
  buildMultiDraftMessage,
  buildMultiOutlineMessage,
  DEFAULT_SYSTEM_PROMPT,
  isLegacySystemPrompt,
  LEGACY_SYSTEM_PROMPT_HASHES,
  MULTI_OUTLINE_SYSTEM_PROMPT,
  MULTI_SYNTHESIS_SYSTEM_PROMPT,
  MULTI_TIME_RULE,
  parseOutlineSections,
  parseOutlineTitle,
  tagSourceTranscript,
} from "./prompts";

describe("AI metin düzenleme", () => {
  it("mevcut metni, altyazıyı ve talimatı ayrı alanlarda gönderir", () => {
    expect(JSON.parse(buildEditMessage("Mevcut metin", "Ham altyazı", "  Düzelt  "))).toEqual({ mevcutMetin: "Mevcut metin", hamAltyazi: "Ham altyazı", duzenlemeTalimati: "Düzelt" });
  });
  it("altyazı yoksa mevcut metni korur", () => {
    expect(JSON.parse(buildEditMessage("Metin", "", "Düzelt")).hamAltyazi).toBeNull();
  });
});

describe("varsayılan sistem istemi", () => {
  it("özetleme yasağı ve doğal anlatım kuralını içerir", () => {
    expect(DEFAULT_SYSTEM_PROMPT).toContain("ÖZETLEME");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("KELİMESİ KELİMESİNE ÇEVİRİ YAPMA");
  });
});

describe("eski sistem istemi tespiti", () => {
  it("özet fonksiyonu kararlıdır", () => {
    expect(hashString("")).toBe(hashString(""));
    expect(hashString("abc")).toBe(hashString("abc"));
    expect(hashString("abc")).not.toBe(hashString("abd"));
    // Değişirse eski istem listesi geçersiz olur; bu yüzden sabit bir değere sabitlenir.
    expect(hashString("Script Atölyesi")).toBe("32hknxl73k");
  });

  it("güncel varsayılan istem eski listede değildir", () => {
    expect(LEGACY_SYSTEM_PROMPT_HASHES.has(hashString(DEFAULT_SYSTEM_PROMPT))).toBe(false);
    expect(isLegacySystemPrompt(DEFAULT_SYSTEM_PROMPT)).toBe(false);
    expect(isLegacySystemPrompt("kendi istemim")).toBe(false);
    expect(LEGACY_SYSTEM_PROMPT_HASHES.size).toBe(4);
  });
});

describe("çoklu video sentez istemleri", () => {
  it("planlama ve yazım sistem istemleri arka arkaya eklemeyi yasaklar ve videoda tutma kurallarını içerir", () => {
    expect(MULTI_OUTLINE_SYSTEM_PROMPT).toContain("ASLA ARKA ARKAYA EKLEME YAPMA");
    expect(MULTI_OUTLINE_SYSTEM_PROMPT).toContain("retention");
    expect(MULTI_SYNTHESIS_SYSTEM_PROMPT).toContain("TEK VİDEO BÜTÜNLÜĞÜ");
    expect(MULTI_SYNTHESIS_SYSTEM_PROMPT).toContain("open loop");
    expect(MULTI_SYNTHESIS_SYSTEM_PROMPT).toContain("ASLA BİLGİ UYDURMA");
    expect(MULTI_SYNTHESIS_SYSTEM_PROMPT).toContain("### [KONU: kısa başlık]");
  });

  it("kaynak altyazıları [V1 dk:sn] biçimine etiketler ve plan başlık/bölümlerini ayrıştırır", () => {
    expect(tagSourceTranscript("[00:12] Merhaba\n[01:05] Dünya", "v1")).toBe("[V1 00:12] Merhaba\n[V1 01:05] Dünya");
    const outline = `
BAŞLIK: "Yapay Zekâ Çip Savaşının Perde Arkası"
KANCA: İki devin gizli hamlesi.
BÖLÜMLER:
1. Gizli Kriz | Kaynaklar: V1, V2 | Odak: İki kaynaktaki çarpıcı veri
2. Dönüm Noktası | Kaynaklar: V2, V3 | Odak: Karşılaştırma ve yükseliş
`;
    expect(parseOutlineTitle(outline)).toBe("Yapay Zekâ Çip Savaşının Perde Arkası");
    expect(parseOutlineSections(outline)).toEqual([
      { index: 1, heading: "Gizli Kriz", tags: ["V1", "V2"], summary: "Kaynaklar: V1, V2 | Odak: İki kaynaktaki çarpıcı veri" },
      { index: 2, heading: "Dönüm Noktası", tags: ["V2", "V3"], summary: "Kaynaklar: V2, V3 | Odak: Karşılaştırma ve yükseliş" },
    ]);
  });

  it("çoklu outline, draft, clarify ve edit mesajlarını doğru bağlamla kurar", () => {
    const sources = [
      { tag: "V1", title: "Birinci", transcript: "[00:01] A" },
      { tag: "V2", title: "İkinci", transcript: "[00:05] B" },
    ];
    const outMsg = buildMultiOutlineMessage(sources);
    expect(outMsg).toContain("Toplam 2 kaynak video var");
    expect(outMsg).toContain("[V1 00:01] A");
    expect(outMsg).toContain("[V2 00:05] B");

    const draftMsg = buildMultiDraftMessage({ outline: "BAŞLIK: X", sources });
    expect(draftMsg).toContain(MULTI_TIME_RULE);
    expect(draftMsg).toContain("TEMATİK KURGU PLANI");

    const untimedDraft = buildMultiDraftMessage({
      outline: "BAŞLIK: X",
      sources: [
        { tag: "V1", title: "A", transcript: "Düz metin 1" },
        { tag: "V2", title: "B", transcript: "Düz metin 2" },
      ],
    });
    expect(untimedDraft).not.toContain(MULTI_TIME_RULE);

    expect(buildClarifyMessage("### [KONU: A]\n[V1 00:01] X", 0, 1, true)).toContain("[V1 dk:sn]");
    const editJson = JSON.parse(buildEditMessage("Mevcut", "", "Kısalt", sources));
    expect(editJson.kaynakVideolar).toHaveLength(2);
    expect(editJson.duzenlemeTalimati).toBe("Kısalt");
  });
});
