import { describe, expect, it } from "vitest";
import { diffTexts } from "./textDiff";

describe("metin farkı", () => {
  it("değişmeyen, eklenen, silinen ve değişen paragrafları ayırır", () => {
    const oldT = "Birinci paragraf aynı.\n\nİkinci paragraf eski hali.\n\nSilinecek paragraf burada.";
    const newT = "Birinci paragraf aynı.\n\nİkinci paragraf yeni hali.\n\nTamamen yeni bir paragraf eklendi.";
    const r = diffTexts(oldT, newT);
    expect(r.blocks[0]).toEqual({ kind: "same", text: "Birinci paragraf aynı." });
    const change = r.blocks.find((b) => b.kind === "change");
    expect(change && change.kind === "change" && change.parts.filter((p) => p.t !== "same").map((p) => `${p.t}:${p.text}`)).toEqual(["del:eski", "add:yeni"]);
    expect(r.addedWords).toBeGreaterThan(0);
    expect(r.removedWords).toBeGreaterThan(0);
  });

  it("aynı metinde fark yoktur; boşluk farkı yok sayılır", () => {
    const r = diffTexts("A b c.\n\nD e.", "A  b c.\n\n\nD e.");
    expect(r.blocks.every((b) => b.kind === "same")).toBe(true);
    expect(r.addedWords + r.removedWords).toBe(0);
  });

  it("araya eklenen paragrafı tek ekleme olarak gösterir", () => {
    const r = diffTexts("A.\n\nC.", "A.\n\nB yeni.\n\nC.");
    expect(r.blocks.map((b) => b.kind)).toEqual(["same", "add", "same"]);
    expect(r.addedWords).toBe(2);
  });
});
