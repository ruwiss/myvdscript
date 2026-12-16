import { describe, expect, it } from "vitest";
import { withSchema } from "../hooks/useProjectStore";
import {
  LEFT_ENTITY_COLOR_COUNT,
  entityKey,
  extractLeftEntities,
  findEntityRangesInText,
  mergeLeftEntities,
  normalizeEntityTerm,
  parseLeftEntities,
  resolveLeftEntities,
} from "./leftEntities";
import { LEFT_ENTITIES_PROMPT } from "./prompts";
import { makeSource } from "./sources";
import type { LeftEntity, Project, Settings } from "./types";

describe("leftEntities: normalizasyon ve JSON ayrıştırma", () => {
  it("tırnakları, fazla boşlukları ve Türkçe kesme eklerini temizler", () => {
    expect(normalizeEntityTerm("  \"Steve   Vai'nin\"  ")).toBe("Steve Vai");
    expect(normalizeEntityTerm("Nvidia’nın")).toBe("Nvidia");
    expect(normalizeEntityTerm("O'Reilly")).toBe("O'Reilly");
    expect(normalizeEntityTerm("a")).toBeNull();
    expect(normalizeEntityTerm("12345")).toBeNull();
    expect(normalizeEntityTerm("satır\nsonu")).toBeNull();
  });

  it("düz dizi, kod bloğu, sarılı nesne ve nesne haritası biçimlerini ayrıştırır", () => {
    expect(parseLeftEntities('["Steve Vai", "Nvidia", "benchmark"]')).toEqual([
      "Steve Vai",
      "Nvidia",
      "benchmark",
    ]);

    expect(
      parseLeftEntities('Bulunan terimler:\n```json\n["Steve Vai\'nin", "steve vai", "İstanbul", "istanbul", "TypeScript"]\n```'),
    ).toEqual(["Steve Vai", "İstanbul", "TypeScript"]);

    expect(
      parseLeftEntities('{"entities": [{"term": "Claude Code"}, {"name": "OpenAI"}]}'),
    ).toEqual(["Claude Code", "OpenAI"]);

    expect(parseLeftEntities('{"Kubernetes": "Kubernetis", "Next.js": "Nekst"}')).toEqual([
      "Kubernetes",
      "Next.js",
    ]);

    expect(parseLeftEntities("geçersiz yanıt")).toEqual([]);
  });
});

describe("leftEntities: renk atama ve birleştirme", () => {
  it("ilk 12 farklı terime 12 ayrı renk verir ve mevcut renkleri asla değiştirmez", () => {
    const terms = Array.from({ length: LEFT_ENTITY_COLOR_COUNT + 3 }, (_, i) => `Term${i + 1}`);
    const merged = mergeLeftEntities([], terms);
    expect(merged).toHaveLength(LEFT_ENTITY_COLOR_COUNT + 3);
    const first12Colors = new Set(merged.slice(0, LEFT_ENTITY_COLOR_COUNT).map((e) => e.colorIdx));
    expect(first12Colors.size).toBe(LEFT_ENTITY_COLOR_COUNT);

    // Yeni terimler eklendiğinde mevcut terimlerin renk indeksleri birebir korunur.
    const next = mergeLeftEntities(merged, ["term1", "İSTANBUL", "YeniMarka"]);
    expect(next.slice(0, merged.length)).toEqual(merged);
    expect(next.map((e) => e.term)).toContain("İSTANBUL");
    expect(next.map((e) => e.term)).toContain("YeniMarka");

    // Yeni benzersiz terim yoksa aynı referansı döndürür.
    expect(mergeLeftEntities(next, ["istanbul", "YENİMARKA"])).toBe(next);
  });

  it("sağ paneldeki pronunciations terimlerini mevcut renkleri bozmadan sol listeye ekler", () => {
    const existing: LeftEntity[] = [
      { term: "Steve Vai", colorIdx: 5 },
      { term: "Nvidia", colorIdx: 2 },
    ];
    const resolved = resolveLeftEntities(existing, {
      Nvidia: "Envidya",
      Kubernetes: "Kubernetis",
      "Claude Code": "Klod Kod",
    });
    expect(resolved[0]).toEqual({ term: "Steve Vai", colorIdx: 5 });
    expect(resolved[1]).toEqual({ term: "Nvidia", colorIdx: 2 });
    const k8s = resolved.find((e) => entityKey(e.term) === entityKey("Kubernetes"));
    const cc = resolved.find((e) => entityKey(e.term) === entityKey("Claude Code"));
    expect(k8s).toBeDefined();
    expect(cc).toBeDefined();
    expect(new Set([5, 2, k8s!.colorIdx, cc!.colorIdx]).size).toBe(4);
  });
});

describe("leftEntities: metinde eşleştirme", () => {
  it("çok kelimeli adları en uzun eşleşme önceliğiyle ve Türkçe eklerle doğru eşleştirir", () => {
    const entities: LeftEntity[] = [
      { term: "Steve", colorIdx: 0 },
      { term: "Vai", colorIdx: 1 },
      { term: "Steve Vai", colorIdx: 4 },
      { term: "Nvidia", colorIdx: 2 },
    ];
    const text = "Bugün Steve Vai'nin gitarını ve Nvidia’nın yeni kartını inceledik.";
    const ranges = findEntityRangesInText(text, entities);
    expect(ranges.map((r) => ({ slice: text.slice(r.start, r.end), colorIdx: r.colorIdx }))).toEqual([
      { slice: "Steve Vai", colorIdx: 4 },
      { slice: "Nvidia", colorIdx: 2 },
    ]);
  });

  it("Türkçe büyük/küçük harf duyarsız (İ/i, I/ı) çalışır", () => {
    const entities: LeftEntity[] = [
      { term: "İstanbul", colorIdx: 3 },
      { term: "Işık", colorIdx: 7 },
    ];
    const text = "İSTANBUL şehrinde istanbul geceleri ve IŞIK ile ışık hızı.";
    const ranges = findEntityRangesInText(text, entities);
    expect(ranges.map((r) => ({ slice: text.slice(r.start, r.end), colorIdx: r.colorIdx }))).toEqual([
      { slice: "İSTANBUL", colorIdx: 3 },
      { slice: "istanbul", colorIdx: 3 },
      { slice: "IŞIK", colorIdx: 7 },
      { slice: "ışık", colorIdx: 7 },
    ]);
  });

  it("Unicode kelime sınırlarına uyar ve başarısız iç eşleşme yüzünden sonraki geçerli eşleşmeyi atlamaz", () => {
    const entities: LeftEntity[] = [
      { term: "AI", colorIdx: 0 },
      { term: "foo bar", colorIdx: 1 },
      { term: "bar", colorIdx: 2 },
      { term: "O'Reilly", colorIdx: 5 },
      { term: "C++", colorIdx: 6 },
    ];
    const text = "aile içinde AI kullanıyoruz; xfoo bar ve O’Reilly'nin C++'ta kitabı.";
    const ranges = findEntityRangesInText(text, entities);
    expect(ranges.map((r) => ({ slice: text.slice(r.start, r.end), colorIdx: r.colorIdx }))).toEqual([
      { slice: "AI", colorIdx: 0 },
      { slice: "bar", colorIdx: 2 },
      { slice: "O’Reilly", colorIdx: 5 },
      { slice: "C++", colorIdx: 6 },
    ]);
  });
});

describe("leftEntities: AI çıkarımı ve proje kalıcılığı", () => {
  const settings = {
    aiProvider: "api",
    baseUrl: "http://localhost",
    model: "main-model",
    insightModel: "fast-model",
    temperature: 0.3,
  } as Settings;

  it("insightModel ile hafif AI çağrısı yapar, bilinen terimleri atlar ve yeni terimleri döndürür", async () => {
    const calls: { model: string; system: string; user: string }[] = [];
    const run = extractLeftEntities(
      [{ id: "s0", title: "Giriş", text: "Steve Vai ve Nvidia hakkında konuşuyoruz." }],
      settings,
      {
        existingTerms: ["Nvidia"],
        deps: {
          chat: ((req: { model: string; system: string; user: string }) => {
            calls.push(req);
            return {
              done: Promise.resolve('["Steve Vai", "Nvidia", "Fender"]'),
              cancel: () => {},
            };
          }) as any,
        },
      },
    );
    const terms = await run.promise;
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe("fast-model");
    expect(calls[0].system).toBe(LEFT_ENTITIES_PROMPT);
    expect(calls[0].user).toContain("Nvidia");
    expect(terms).toEqual(["Steve Vai", "Fender"]);
  });

  it("leftEntities proje JSON kaydet/aç döngüsünde korunur", () => {
    const project: Project = {
      id: "p1",
      title: "Test",
      url: "https://youtu.be/x",
      createdAt: 1,
      updatedAt: 1,
      sources: [makeSource("https://youtu.be/x", "V1", 1, "s1")],
      activeSourceId: "s1",
      editorDoc: null,
      imageMeta: {},
      leftEntities: [
        { term: "Steve Way", colorIdx: 4 },
        { term: "TypeScript", colorIdx: 1 },
      ],
    };
    const reopened = withSchema(JSON.parse(JSON.stringify(project)));
    expect(reopened.leftEntities).toEqual(project.leftEntities);
  });
});
