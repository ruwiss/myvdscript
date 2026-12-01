import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { ScriptNote } from "../components/scriptNote";
import { blockPrompt, chunkBlocks, collectBlocks, locate, parseReview, toSuggestions } from "./clarityReview";

const schema = getSchema([StarterKit, ScriptNote]);
const doc = (json: any) => schema.nodeFromJSON({ type: "doc", content: json });
const p = (...content: any[]) => ({ type: "paragraph", content });
const t = (text: string, marks?: any[]) => ({ type: "text", text, ...(marks ? { marks } : {}) });

describe("senaryo anlaşılırlık incelemesi", () => {
  const d = doc([
    { type: "heading", attrs: { level: 2 }, content: [t("Giriş")] },
    p(t("Bu şey, malum sebeplerden ötürü "), t("çok", [{ type: "bold" }]), t(" önemli.")),
    p(t("Not kısmı", [{ type: "scriptNote" }])),
    p(t("İkinci “paragraf” burada.")),
  ]);

  it("metin bloklarını çıkarır, yalnız not olan bloğu atlar", () => {
    const b = collectBlocks(d);
    expect(b.map((x) => x.text)).toEqual(["Giriş", "Bu şey, malum sebeplerden ötürü çok önemli.", "İkinci “paragraf” burada."]);
    expect(b.map((x) => x.id)).toEqual([1, 2, 3]);
    // Her karakterin konumu belgedekiyle aynı
    const b2 = b[1];
    expect(d.textBetween(b2.pos[0], b2.pos[b2.text.length - 1] + 1)).toBe(b2.text);
  });

  it("notları AI'a [NOT: …] olarak gösterir ve notla çakışan eşleşmeyi reddeder", () => {
    const d2 = doc([p(t("Önce "), t("gizli not", [{ type: "scriptNote" }]), t(" sonra metin."))]);
    const [b] = collectBlocks(d2);
    expect(blockPrompt(b)).toBe("Önce [NOT: gizli not] sonra metin.");
    expect(locate(b, "Önce gizli")).toBeNull();
    expect(locate(b, "sonra metin.")).toEqual([15, 27]);
  });

  it("boşluk ve tırnak farklarını tolere ederek bulur", () => {
    const [, , b] = collectBlocks(d);
    expect(locate(b, 'İkinci "paragraf"')).toEqual([0, 17]);
    expect(locate(b, "yok böyle")).toBeNull();
  });

  it("yanıtı belge aralıklarına çevirir, çakışanları atar", () => {
    const blocks = collectBlocks(d);
    const reply = `işte: {"oneriler":[
      {"id":2,"bul":"malum sebeplerden ötürü çok","yerine":"bu yüzden çok","neden":"kitabi"},
      {"id":2,"bul":"ötürü","yerine":"dolayı"},
      {"id":9,"bul":"x","yerine":"y"},
      {"id":3,"bul":"burada.","yerine":"burada."}
    ]}`;
    expect(parseReview(reply)).toHaveLength(3);
    const s = toSuggestions(blocks, reply);
    expect(s).toHaveLength(1);
    expect(d.textBetween(s[0].from, s[0].to)).toBe("malum sebeplerden ötürü çok");
    expect(s[0]).toMatchObject({ original: "malum sebeplerden ötürü çok", replacement: "bu yüzden çok", reason: "kitabi" });
  });

  it("blokları bölmeden gruplar", () => {
    const blocks = collectBlocks(d);
    expect(chunkBlocks(blocks, 30).map((c) => c.map((b) => b.id))).toEqual([[1], [2], [3]]);
    expect(chunkBlocks(blocks, 1000)).toHaveLength(1);
  });
});
