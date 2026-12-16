import { describe, expect, it } from "vitest";
import { findEntityRangesInText, resolveLeftEntities } from "./leftEntities";
import { applyLeftReplace, countLeftMatches, replaceTextTr, updateEntitiesOnReplace } from "./leftReplace";
import { makeMixedSource, makeSource } from "./sources";
import type { LeftEntity, Project, Source } from "./types";

function makeTestProject(sources: Source[], extra: Partial<Project> = {}): Project {
  return {
    id: "p1",
    title: "Test Proje",
    url: sources[0]?.url ?? "",
    createdAt: 1,
    updatedAt: 1,
    sources,
    activeSourceId: sources[0]?.id ?? "s1",
    editorDoc: null,
    imageMeta: {},
    ...extra,
  };
}

describe("leftReplace: Türkçe büyük/küçük harf duyarsız metin değiştirme", () => {
  it("İ/i ve I/ı kurallarıyla çoklu geçişleri değiştirir", () => {
    const r1 = replaceTextTr("İstanbul'da istanbul akşamı ve İSTANBUL turu.", "istanbul", "Ankara");
    expect(r1.count).toBe(3);
    expect(r1.text).toBe("Ankara'da Ankara akşamı ve Ankara turu.");

    const r2 = replaceTextTr("Işık hızı, ışık yılı ve IŞIK kaynağı.", "Işık", "Lazer");
    expect(r2.count).toBe(3);
    expect(r2.text).toBe("Lazer hızı, Lazer yılı ve Lazer kaynağı.");
  });

  it("çok kelimeli ifadeleri büyük/küçük harf duyarsız değiştirir", () => {
    const r = replaceTextTr("Steve Vai, steve vai ve STEVE VAİ aynı kişi.", "Steve Vai", "Steve Way");
    expect(r.count).toBe(3);
    expect(r.text).toBe("Steve Way, Steve Way ve Steve Way aynı kişi.");
  });
});

describe("leftReplace: tüm sol kaynaklarda toplu değiştirme", () => {
  it("orijinal video, anlaşılır sekme, birleşik script, başlıklar, ham altyazı, zaman işaretleri ve açıklamaları günceller", () => {
    const origPara0 = "Bugün Steve Vai sahneye çıktı. Ardından steve vai solo attı.";
    const ardindanIdx = origPara0.indexOf("Ardından");
    const v1: Source = {
      ...makeSource("https://youtu.be/aaa", "Video 1", 1, "v1"),
      transcriptRaw: "[00:01] Today steve vai played well.",
      segments: [
        {
          id: "s0",
          title: "Steve Vai ile Giriş",
          text: `${origPara0}\n\nİkinci paragrafta Steve Vai'nin gitarı var.`,
          marks: [
            { para: 0, start: 0, t: 1 },
            { para: 0, start: ardindanIdx, t: 8 },
            { para: 1, start: 0, t: 15 },
          ],
        },
      ],
      insights: [
        {
          id: "i1",
          segmentId: "s0",
          para: 0,
          start: 6,
          end: 15,
          quote: "Steve Vai",
          results: [],
        },
        {
          id: "i2",
          segmentId: "s0",
          para: 0,
          start: ardindanIdx,
          end: ardindanIdx + "Ardından".length,
          quote: "Ardından",
          results: [],
        },
      ],
    };

    const clarified: Source = {
      ...makeSource("https://youtu.be/aaa", "Anlaşılır · Video 1", 2, "v1-cl"),
      clarifiedFrom: "v1",
      transcriptRaw: "",
      segments: [{ id: "s0", title: "Özet", text: "Basitçe Steve Vai çok hızlı çaldı." }],
    };

    const mix: Source = {
      ...makeMixedSource([{ sourceId: "v1", tag: "V1" }], "Birleşik Script", 3, "mix"),
      segments: [{ id: "s0", title: "Sentez", text: "Tüm videolarda steve vai konuşuluyor." }],
    };

    const untouched: Source = {
      ...makeSource("https://youtu.be/bbb", "Video 2", 4, "v2"),
      segments: [{ id: "s0", title: "Başka konu", text: "Burada o isim geçmiyor." }],
    };

    const project = makeTestProject([mix, v1, clarified, untouched]);
    const counts = countLeftMatches(project, "Steve Vai");
    expect(counts.segmentCount).toBe(6); // 1 başlık + 3 para (v1) + 1 clarified + 1 mix
    expect(counts.rawCount).toBe(1);
    expect(counts.total).toBe(7);
    expect(counts.segmentSourceCount).toBe(3);

    // Uzunluğu farklı yeni metinle test et ("Steve Vai" 9 -> "Steve Wayland" 13, +4 fark)
    const res = applyLeftReplace(project, "Steve Vai", "Steve Wayland");
    expect(res.segmentCount).toBe(6);
    expect(res.rawCount).toBe(1);
    expect(res.totalCount).toBe(7);

    const nextV1 = res.project.sources.find((s) => s.id === "v1")!;
    expect(nextV1.segments[0].title).toBe("Steve Wayland ile Giriş");
    expect(nextV1.segments[0].text).toBe(
      "Bugün Steve Wayland sahneye çıktı. Ardından Steve Wayland solo attı.\n\nİkinci paragrafta Steve Wayland'nin gitarı var.",
    );
    expect(nextV1.transcriptRaw).toBe("[00:01] Today Steve Wayland played well.");

    // Zaman işareti konumu (+4 kayma) doğru güncellendi: "Ardından" artık 36. indekste.
    const para0 = nextV1.segments[0].text.split("\n\n")[0];
    expect(para0.slice(nextV1.segments[0].marks![1].start, nextV1.segments[0].marks![1].start + 8)).toBe("Ardından");

    // Açıklama alıntısı ve konumları doğru güncellendi.
    expect(nextV1.insights[0].quote).toBe("Steve Wayland");
    expect(para0.slice(nextV1.insights[0].start, nextV1.insights[0].end)).toBe("Steve Wayland");
    expect(nextV1.insights[1].quote).toBe("Ardından");
    expect(para0.slice(nextV1.insights[1].start, nextV1.insights[1].end)).toBe("Ardından");

    // Anlaşılır ve Birleşik Script de güncellendi; etkilenmeyen kaynak değişmedi.
    expect(res.project.sources.find((s) => s.id === "v1-cl")!.segments[0].text).toContain("Steve Wayland");
    expect(res.project.sources.find((s) => s.id === "mix")!.segments[0].text).toContain("Steve Wayland");
    expect(res.project.sources.find((s) => s.id === "v2")).toBe(untouched);
  });
});

describe("leftReplace: değiştirme sırasında özel isim renklerinin korunması", () => {
  it("tam eşleşmede (büyük/küçük harf duyarsız) aynı colorIdx korunur ve yeni isim aynı renkle vurgulanır", () => {
    const entities: LeftEntity[] = [
      { term: "Nvidia", colorIdx: 1 },
      { term: "Steve Vai", colorIdx: 4 },
      { term: "TypeScript", colorIdx: 8 },
    ];
    const src: Source = {
      ...makeSource("", "V1", 1, "s1"),
      segments: [{ id: "g0", title: "Giriş", text: "Steve Vai'nin gitarı ve Nvidia." }],
    };
    const project = makeTestProject([src], { leftEntities: entities });

    const res = applyLeftReplace(project, "steve vai", "Steve Way");
    expect(res.updatedEntities).toBe(1);
    expect(res.project.leftEntities).toEqual([
      { term: "Nvidia", colorIdx: 1 },
      { term: "Steve Way", colorIdx: 4 },
      { term: "TypeScript", colorIdx: 8 },
    ]);

    const newText = res.project.sources[0].segments[0].text;
    const matches = findEntityRangesInText(newText, res.project.leftEntities!);
    expect(matches.map((m) => ({ slice: newText.slice(m.start, m.end), colorIdx: m.colorIdx }))).toEqual([
      { slice: "Steve Way", colorIdx: 4 },
      { slice: "Nvidia", colorIdx: 1 },
    ]);
  });

  it("kısmi alt dize değişiminde (Steve Vai içinde Vai → Way) aynı colorIdx korunur", () => {
    const entities: LeftEntity[] = [
      { term: "Steve Vai", colorIdx: 3 },
      { term: "Vai", colorIdx: 6 },
      { term: "Fender", colorIdx: 9 },
    ];
    const updated = updateEntitiesOnReplace(entities, "Vai", "Way");
    expect(updated.updatedCount).toBe(2);
    expect(updated.entities).toEqual([
      { term: "Steve Way", colorIdx: 3 },
      { term: "Way", colorIdx: 6 },
      { term: "Fender", colorIdx: 9 },
    ]);
  });

  it("çok kelimeli değişimde (Steve Vai → Steve Way) tekil kayıtlı değişen sözcüğün rengi korunur", () => {
    const entities: LeftEntity[] = [
      { term: "Steve", colorIdx: 2 },
      { term: "Vai", colorIdx: 5 },
      { term: "Gibson", colorIdx: 10 },
    ];
    const updated = updateEntitiesOnReplace(entities, "Steve Vai", "Steve Way");
    expect(updated.updatedCount).toBe(1);
    expect(updated.entities).toEqual([
      { term: "Steve", colorIdx: 2 },
      { term: "Way", colorIdx: 5 },
      { term: "Gibson", colorIdx: 10 },
    ]);
  });

  it("Türkçe büyük/küçük harfli özel adlarda renk korunur", () => {
    const entities: LeftEntity[] = [
      { term: "İstanbul", colorIdx: 7 },
      { term: "Işık Hızı", colorIdx: 11 },
    ];
    const u1 = updateEntitiesOnReplace(entities, "istanbul", "İzmir");
    expect(u1.entities).toEqual([
      { term: "İzmir", colorIdx: 7 },
      { term: "Işık Hızı", colorIdx: 11 },
    ]);
    const u2 = updateEntitiesOnReplace(u1.entities, "ışık", "Ses");
    expect(u2.entities).toEqual([
      { term: "İzmir", colorIdx: 7 },
      { term: "Ses Hızı", colorIdx: 11 },
    ]);
  });

  it("yalnızca sağ panel pronunciations'tan gelen renkli bir terim değiştirilince rengi bozulmaz", () => {
    const src: Source = {
      ...makeSource("", "V1", 1, "s1"),
      segments: [{ id: "g0", title: "Giriş", text: "Steve Vai ve Nvidia harika." }],
    };
    const project = makeTestProject([src], {
      pronunciations: {
        "Steve Vai": "Stiv Vay",
        Nvidia: "Envidya",
      },
    });
    const beforeResolved = resolveLeftEntities(project.leftEntities, project.pronunciations);
    const vaiColor = beforeResolved.find((e) => e.term === "Steve Vai")!.colorIdx;
    const nvidiaColor = beforeResolved.find((e) => e.term === "Nvidia")!.colorIdx;

    const res = applyLeftReplace(project, "Steve Vai", "Steve Way");
    const afterResolved = resolveLeftEntities(res.project.leftEntities, res.project.pronunciations);
    expect(afterResolved.find((e) => e.term === "Steve Way")?.colorIdx).toBe(vaiColor);
    expect(afterResolved.find((e) => e.term === "Nvidia")?.colorIdx).toBe(nvidiaColor);
  });

  it("renkli olmayan sıradan bir kelime değiştirildiğinde mevcut özel isim renklerine hiç dokunulmaz", () => {
    const entities: LeftEntity[] = [
      { term: "Steve Way", colorIdx: 4 },
      { term: "Nvidia", colorIdx: 2 },
    ];
    const src: Source = {
      ...makeSource("", "V1", 1, "s1"),
      segments: [{ id: "g0", title: "Giriş", text: "Steve Way bugun Nvidia kartını test etti." }],
    };
    const project = makeTestProject([src], { leftEntities: entities });

    const res = applyLeftReplace(project, "bugun", "bugün");
    expect(res.segmentCount).toBe(1);
    expect(res.updatedEntities).toBe(0);
    expect(res.project.leftEntities).toBe(entities);
  });
});
