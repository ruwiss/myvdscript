import { describe, expect, it } from "vitest";
import {
  EXTRACT_CHUNK_CHARS,
  extractChunks,
  groupDrafts,
  MultiPipelineError,
  PipelineError,
  processMerge,
  processMultiVideo,
  processTranscript,
  RETRY_DELAYS,
  SCRIPT_MIN_TEMPERATURE,
  stripHeadings,
  type MultiProgress,
  type MultiVideoInput,
  type PipelineDeps,
} from "./pipeline";
import { CLARIFY_SYSTEM_PROMPT, DEFAULT_SYSTEM_PROMPT, EXTRACT_SYSTEM_PROMPT, MERGE_SYSTEM_PROMPT, MULTI_OUTLINE_SYSTEM_PROMPT, MULTI_SYNTHESIS_SYSTEM_PROMPT } from "./prompts";
import { chunkByHeadings, chunkText } from "./segmentParser";
import type { Settings } from "./types";

const settings = { baseUrl: "u", model: "m", temperature: 0, systemPrompt: DEFAULT_SYSTEM_PROMPT, chunkChars: 20 } as Settings;
// Her satır ayrı bir parça olur (cümle sonu noktalı, parça sınırı 20 karakter).
const transcript = Array.from({ length: 4 }, (_, i) => `[00:0${i}] Cumle ${i} bitti.`).join("\n");

type Handle = { done: Promise<string>; cancel: () => void };
const ok = (text: string): Handle => ({ done: Promise.resolve(text), cancel: () => {} });
const fail = (msg: string): Handle => {
  const done = Promise.reject(new Error(msg));
  done.catch(() => {});
  return { done, cancel: () => {} };
};

/** Sırayla verilen yanıtları döndüren sahte sohbet; çağrılan kullanıcı mesajlarını ve beklemeleri kaydeder. */
function fake(script: Array<() => Handle>) {
  const sleeps: number[] = [];
  const calls: string[] = [];
  let n = 0;
  const deps: Partial<PipelineDeps> = {
    chat: ((o: { user: string }) => {
      calls.push(o.user);
      return script[Math.min(n++, script.length - 1)]();
    }) as PipelineDeps["chat"],
    sleep: async (ms) => void sleeps.push(ms),
  };
  return { deps, sleeps, calls };
}

const body = (i: number) => `### [KONU: K${i}]\n[00:0${i}] Metin ${i}.`;
const noop = () => {};

describe("işleme hattı: iki aşamalı akış", () => {
  const draft = (i: number) => `## Ana fikirler\n- Taslak ${i}`;
  // EXTRACT_CHUNK_CHARS'ı aşan, iki bilgi çıkarımı parçasına bölünen uzun altyazı.
  const long = Array.from({ length: Math.ceil((EXTRACT_CHUNK_CHARS * 1.6) / 20) }, (_, i) => `[00:${String(i % 60).padStart(2, "0")}] Cumle ${i} bitti.`).join("\n");

  it("parçalama: zaman damgaları temizlenip en az EXTRACT_CHUNK_CHARS'lık parçalara bölünür", () => {
    expect(chunkText(transcript, 20)).toHaveLength(4);
    expect(extractChunks(transcript, 20)).toEqual(["Cumle 0 bitti. Cumle 1 bitti. Cumle 2 bitti. Cumle 3 bitti."]);
    expect(extractChunks(long, 20)).toHaveLength(2);
  });

  it("önce temiz transkriptten taslak çıkarır, sonra yalnızca taslaktan senaryo yazar", async () => {
    const reqs: { system: string; user: string; temperature?: number }[] = [];
    const labels: string[] = [];
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { system: string; user: string; temperature?: number }) => {
        reqs.push(o);
        return ok(reqs.length === 1 ? draft(0) : body(0));
      }) as PipelineDeps["chat"],
    };
    const segs = await processTranscript(transcript, settings, noop, (p) => labels.push(p.label ?? ""), { deps }).promise;
    expect(reqs.map((r) => r.system)).toEqual([EXTRACT_SYSTEM_PROMPT, DEFAULT_SYSTEM_PROMPT]);
    expect(reqs[0].user).toContain("Cumle 0 bitti. Cumle 1 bitti.");
    expect(reqs[0].user).not.toContain("[00:0");
    expect(reqs[1].user).toContain("Taslak 0");
    expect(reqs[1].user).not.toContain("Cumle");
    expect(labels).toContain("Bilgi çıkarılıyor…");
    expect(labels).toContain("Senaryo yazılıyor…");
    expect(reqs[1].user).toContain("UZUNLUK: Kaynak videonun bu kısmı yaklaşık");
    expect(reqs.map((r) => r.temperature)).toEqual([0, SCRIPT_MIN_TEMPERATURE]);
    // Senaryo başlıksız düz anlatımdır: model başlık yazsa da ayıklanır.
    expect(segs).toHaveLength(1);
    expect(segs[0].title).toBe("Metin");
    expect(segs[0].text).not.toContain("KONU");
  });

  it("taslakları sırayı bozmadan senaryo yazım parçalarına gruplar", () => {
    expect(groupDrafts(["a".repeat(8), "b".repeat(8), "c".repeat(3)], 12)).toEqual([["a".repeat(8)], ["b".repeat(8), "c".repeat(3)]]);
    expect(groupDrafts(["x"])).toEqual([["x"]]);
  });
});

describe("başlık ayıklama", () => {
  it("başlık satırlarını atar, anlatımı korur", () => {
    expect(stripHeadings("### [KONU: A]\n\nMetin bir.\n\n[KONU: B]\n**Ara Başlık**\n\nMetin **vurgulu** iki.")).toBe("Metin bir.\n\nMetin **vurgulu** iki.");
  });
});

describe("işleme hattı: yeniden deneme", () => {
  it("geçici hatada 2 sn ve 5 sn bekleyip aynı isteği tekrar dener", async () => {
    const f = fake([() => fail("ağ"), () => fail("ağ"), () => ok("- taslak"), () => ok(body(0))]);
    const segs = await processTranscript("[00:00] Tek parca.", settings, noop, noop, { deps: f.deps }).promise;
    expect(f.sleeps).toEqual(RETRY_DELAYS);
    expect(f.calls).toHaveLength(4);
    expect(segs[0].text).toContain("Metin 0.");
  });

  it("iki yeniden denemeden sonra da başarısızsa PipelineError ile devam durumu (taslaklar dahil) döner", async () => {
    const f = fake([() => ok("- taslak"), () => fail("sunucu")]);
    const err = (await processTranscript(transcript, settings, noop, noop, { deps: f.deps }).promise.catch((e) => e)) as PipelineError;
    expect(err).toBeInstanceOf(PipelineError);
    expect(err.message).toBe("sunucu");
    expect(err.cancelled).toBe(false);
    expect(err.resume.drafts).toEqual(["- taslak"]);
    expect(err.resume.next).toBe(0);
    expect(f.calls).toHaveLength(1 + 3); // 1 taslak + ilk deneme + 2 yeniden deneme
  });
});

describe("işleme hattı: devam etme", () => {
  const long = Array.from({ length: Math.ceil((EXTRACT_CHUNK_CHARS * 1.6) / 20) }, (_, i) => `[00:${String(i % 60).padStart(2, "0")}] Cumle ${i} bitti.`).join("\n");

  it("tamamlanan taslak parçalarını tekrar istemeden kaldığı yerden devam eder", async () => {
    const first = fake([() => ok("- D1"), () => fail("x")]);
    const err = (await processTranscript(long, settings, noop, noop, { deps: first.deps }).promise.catch((e) => e)) as PipelineError;
    expect(err.resume.drafts).toEqual(["- D1"]);

    const progress: number[] = [];
    const second = fake([() => ok("- D2"), () => ok(body(1))]);
    const segs = await processTranscript("(yoksayılır)", { ...settings, model: "başka" }, noop, (p) => progress.push(p.done), {
      resume: err.resume,
      deps: second.deps,
    }).promise;
    expect(second.calls).toHaveLength(2); // yalnız 2. taslak parçası + senaryo
    expect(second.calls[0]).toContain("2/2");
    expect(second.calls[1]).toContain("- D1");
    expect(second.calls[1]).toContain("- D2");
    expect(segs.map((s) => s.text)).toEqual(["Metin 1."]);
    expect(progress[progress.length - 1]).toBe(3);
  });

  it("iptal edilince tekrar denemez; beklerken iptal anında sonuçlanır ve devam durumu verir", async () => {
    let wokenBySleep = false;
    const sleepy: Partial<PipelineDeps> = {
      chat: (() => fail("ağ")) as PipelineDeps["chat"],
      sleep: () => new Promise<void>(() => void (wokenBySleep = true)), // hiç bitmez
    };
    const run = processTranscript("[00:00] Tek parca.", settings, noop, noop, { deps: sleepy });
    await new Promise((r) => setTimeout(r, 5));
    expect(wokenBySleep).toBe(true);
    run.cancel();
    const err = (await run.promise.catch((e) => e)) as PipelineError;
    expect(err.cancelled).toBe(true);
    expect(err.message).toBe("İptal edildi");
    expect(err.resume.next).toBe(0);
    expect(err.resume.drafts).toEqual([]);
  });
});

describe("işleme hattı: daha anlaşılır hale getirme", () => {
  const md = "### [KONU: A]\n\n[00:01] Birinci bölüm metni.\n\n### [KONU: B]\n\n[00:05] İkinci bölüm metni.";

  it("bölümleri bölmeden başlık sınırlarından parçalar", () => {
    expect(chunkByHeadings(md, 1000)).toEqual([md]);
    expect(chunkByHeadings(md, 40)).toEqual(["### [KONU: A]\n\n[00:01] Birinci bölüm metni.", "### [KONU: B]\n\n[00:05] İkinci bölüm metni."]);
  });

  it("anlaşılırlık istemiyle ve başlıklı parçalarla çalışır, sonuç bölümleri korur", async () => {
    const systems: string[] = [];
    const users: string[] = [];
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { system: string; user: string }) => {
        systems.push(o.system);
        users.push(o.user);
        return ok(o.user.slice(o.user.indexOf("###")));
      }) as PipelineDeps["chat"],
    };
    const segs = await processTranscript(md, { ...settings, chunkChars: 40 }, noop, noop, { deps, kind: "clarify" }).promise;
    expect(systems).toEqual([CLARIFY_SYSTEM_PROMPT, CLARIFY_SYSTEM_PROMPT]);
    expect(users[0]).toContain("1/2");
    expect(segs.map((s) => s.title)).toEqual(["A", "B"]);
    expect(segs[1].marks?.[0].t).toBe(5);
  });

  it("çoklu video anlaşılırlık işlemesinde sourceMap ile kaynak kimliklerini korur", async () => {
    const users: string[] = [];
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { user: string }) => {
        users.push(o.user);
        return ok("### [KONU: Sentez]\n\n[V1 00:04] Sadeleştirildi. [V2 00:12] İkinci kaynak.");
      }) as PipelineDeps["chat"],
    };
    const segs = await processTranscript("### [KONU: Sentez]\n\n[V1 00:04] Ham. [V2 00:12] İki.", { ...settings, chunkChars: 500 }, noop, noop, {
      deps,
      kind: "clarify",
      multi: true,
      sourceMap: { V1: "id-1", V2: "id-2" },
    }).promise;
    expect(users[0]).toContain("[V1 dk:sn]");
    expect(segs[0].marks).toEqual([
      { para: 0, start: 0, t: 4, sourceTag: "V1", sourceId: "id-1" },
      { para: 0, start: 16, t: 12, sourceTag: "V2", sourceId: "id-2" },
    ]);
  });
});

describe("işleme hattı: çoklu video sentezi", () => {
  const inputs: MultiVideoInput[] = [
    { sourceId: "s1", tag: "V1", title: "Birinci Video", transcript: "[00:05] Birinci bilgi.\n[00:20] İkinci ayrıntı." },
    { sourceId: "s2", tag: "V2", title: "İkinci Video", transcript: "[00:10] Karşı örnek.\n[00:35] Büyük sonuç." },
  ];

  const plan = `BAŞLIK: İki Videonun Büyük Sentezi
KANCA: Şaşırtıcı bir çelişkiyle açılış.
BÖLÜMLER:
1. Çarpıcı Açılış | Kaynaklar: V1, V2 | Odak: Kanca ve zıtlık
2. Derin Bakış | Kaynaklar: V1, V2 | Odak: Kanıtların harmanı`;

  const script = `### [KONU: Çarpıcı Açılış]

Birinci bilgi merakı açıyor. Tam burada karşı örnek geliyor.

### [KONU: Derin Bakış]

Büyük sonuç her şeyi bağlıyor.`;

  /** Önce her video için taslak, sonra plan, sonra senaryo döndüren sahte sohbet. */
  const scripted = (rest: Array<() => Handle>) => {
    const reqs: { system: string; user: string }[] = [];
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { system: string; user: string }) => {
        reqs.push(o);
        const i = reqs.length - 1;
        if (i < inputs.length) return ok(`- ${inputs[i].tag} taslak bilgisi`);
        return rest[Math.min(i - inputs.length, rest.length - 1)]();
      }) as PipelineDeps["chat"],
      sleep: async () => {},
    };
    return { reqs, deps };
  };

  it("her videodan taslak çıkarır, planı ve senaryoyu yalnızca taslaklardan üretir", async () => {
    const phases: MultiProgress["phase"][] = [];
    const f = scripted([() => ok(plan), () => ok(script)]);
    const res = await processMultiVideo(inputs, settings, noop, (p) => phases.push(p.phase), { deps: f.deps }).promise;
    expect(f.reqs.map((r) => r.system)).toEqual([EXTRACT_SYSTEM_PROMPT, EXTRACT_SYSTEM_PROMPT, MULTI_OUTLINE_SYSTEM_PROMPT, MULTI_SYNTHESIS_SYSTEM_PROMPT]);
    expect(f.reqs[0].user).toContain("Video başlığı: Birinci Video");
    expect(f.reqs[0].user).toContain("Birinci bilgi. İkinci ayrıntı.");
    expect(f.reqs[0].user).not.toContain("[00:05]");
    for (const r of f.reqs.slice(2)) {
      expect(r.user).toContain("V1 taslak bilgisi");
      expect(r.user).toContain("V2 taslak bilgisi");
      expect(r.user).not.toContain("Birinci bilgi");
    }
    expect(phases).toEqual(["plan", "plan", "plan", "ai", "ai"]);
    expect(res.suggestedTitle).toBe("İki Videonun Büyük Sentezi");
    expect(res.segments).toHaveLength(1);
    expect(res.segments[0].text).toBe("Birinci bilgi merakı açıyor. Tam burada karşı örnek geliyor.\n\nBüyük sonuç her şeyi bağlıyor.");
  });

  it("çok uzun taslakları tematik perdeler halinde yazar ve hata sonrası taslak/plan tekrarlamadan devam eder", async () => {
    const bigPlan = `BAŞLIK: Uzun Sentez
KANCA: Kanca.
BÖLÜMLER:
1. Kanca | Kaynaklar: V1, V2 | Odak: Giriş
2. Zıtlık | Kaynaklar: V2 | Odak: Çatışma
3. Kanıt | Kaynaklar: V1 | Odak: Veriler
4. Final | Kaynaklar: V1, V2 | Odak: Ödül`;
    const f = scripted([() => ok(bigPlan), () => ok("### [KONU: Kanca]\nİlk perde.\n\n### [KONU: Zıtlık]\nÇatışma."), () => fail("geçici kesinti")]);
    const err = (await processMultiVideo(inputs, settings, noop, noop, {
      deps: f.deps,
      directMaxChars: 30, // 2 tematik perdeye zorla
    }).promise.catch((e) => e)) as MultiPipelineError;

    expect(err).toBeInstanceOf(MultiPipelineError);
    expect(err.resume.outline).toContain("Uzun Sentez");
    expect(err.resume.drafts).toEqual({ V1: ["- V1 taslak bilgisi"], V2: ["- V2 taslak bilgisi"] });
    expect(err.resume.nextAct).toBe(1);
    expect(err.partial.map((s) => s.text)).toEqual(["İlk perde.\n\nÇatışma."]);
    expect(f.reqs).toHaveLength(2 + 1 + 1 + 3); // 2 taslak + plan + perde 1 + perde 2 (1 + 2 retry)

    const resumeCalls: string[] = [];
    const secondDeps: Partial<PipelineDeps> = {
      chat: ((o: { user: string }) => {
        resumeCalls.push(o.user);
        return ok("### [KONU: Kanıt]\nVeri.\n\n### [KONU: Final]\nKapanış.");
      }) as PipelineDeps["chat"],
    };
    const resumed = await processMultiVideo(inputs, settings, noop, noop, { resume: err.resume, deps: secondDeps, directMaxChars: 30 }).promise;
    expect(resumeCalls).toHaveLength(1);
    expect(resumeCalls[0]).toContain("ÖNCEKİ KISMIN SONU");
    expect(resumeCalls[0]).toContain("2/2");
    expect(resumed.segments.map((s) => s.text)).toEqual(["İlk perde.\n\nÇatışma.\n\nVeri.\n\nKapanış."]);
  });

  it("kişisel yazım stili yalnızca senaryo yazımında uygulanır", async () => {
    const styled: Settings = {
      ...settings,
      styleEnabled: true,
      styleReferences: [{ id: "r1", name: "ornek.txt", content: "Selam millet, bugün ilginç bir şey konuşacağız.", enabled: true }],
    };
    const f = scripted([() => ok(plan), () => ok(script)]);
    await processMultiVideo(inputs, styled, noop, noop, { deps: f.deps }).promise;
    expect(f.reqs[0].system).not.toContain("Selam millet");
    expect(f.reqs[3].system).toContain("ÇOKLU VİDEO SENTEZİNDE ÜSLUP");
    expect(f.reqs[3].system).not.toContain("ÜSLUP ÖRNEKLERİ NASIL KULLANILIR");
  });

  it("çoklu video sentezi iptal edildiğinde MultiPipelineError(cancelled=true) fırlatır", async () => {
    let woken = false;
    const deps: Partial<PipelineDeps> = {
      chat: (() => fail("ağ")) as PipelineDeps["chat"],
      sleep: () => new Promise<void>(() => void (woken = true)),
    };
    const run = processMultiVideo(inputs, settings, noop, noop, { deps });
    await new Promise((r) => setTimeout(r, 5));
    expect(woken).toBe(true);
    run.cancel();
    const err = (await run.promise.catch((e) => e)) as MultiPipelineError;
    expect(err).toBeInstanceOf(MultiPipelineError);
    expect(err.cancelled).toBe(true);
    expect(err.resume.outline).toBe("");
    expect(err.resume.drafts).toEqual({ V1: [] });
  });
});

describe("işleme hattı: özel istemler ve göreve özel modeller", () => {
  it("customRaw: varsayılan sistem istemi yerine kullanıcı istemini ve customPrompt modelini kullanır", async () => {
    const calls: { model: string; system: string; user: string }[] = [];
    const customSettings: Settings = {
      ...settings,
      model: "main-model",
      taskModels: { customPrompt: "prompt-model", clarify: "clarify-model" },
      chunkChars: 500,
    };
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { model: string; system: string; user: string }) => {
        calls.push(o);
        return ok("### [KONU: Özet]\n\n[00:02] Özel çıktı.");
      }) as PipelineDeps["chat"],
    };
    const segs = await processTranscript("[00:02] Ham metin.", customSettings, noop, noop, {
      deps,
      kind: "customRaw",
      customPrompt: "Sadece 3 maddede özetle.",
    }).promise;
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe("prompt-model");
    expect(calls[0].system).toContain("Sadece 3 maddede özetle.");
    expect(calls[0].system).not.toContain("KELİMESİ KELİMESİNE ÇEVİRİ YAPMA");
    expect(segs[0].title).toBe("Özet");
    expect(segs[0].marks?.[0].t).toBe(2);
  });

  it("customProcessed: işlenmiş metin üzerinde çalışır ve çoklu video kaynak işaretlerini korur", async () => {
    const calls: { model: string; system: string; user: string }[] = [];
    const customSettings: Settings = {
      ...settings,
      model: "main-model",
      taskModels: { customPrompt: "edit-model" },
      chunkChars: 500,
    };
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { model: string; system: string; user: string }) => {
        calls.push(o);
        return ok("### [KONU: Yeni]\n\n[V1 00:04] Düzenlendi. [V2 00:11] İkinci.");
      }) as PipelineDeps["chat"],
    };
    const segs = await processTranscript("### [KONU: Eski]\n\n[V1 00:04] Bir. [V2 00:11] İki.", customSettings, noop, noop, {
      deps,
      kind: "customProcessed",
      customPrompt: "Daha vurucu hale getir.",
      multi: true,
      sourceMap: { V1: "id-1", V2: "id-2" },
    }).promise;
    expect(calls[0].model).toBe("edit-model");
    expect(calls[0].system).toContain("Daha vurucu hale getir.");
    expect(calls[0].user).toContain("Mevcut işlenmiş metin");
    expect(segs[0].marks).toEqual([
      { para: 0, start: 0, t: 4, sourceTag: "V1", sourceId: "id-1" },
      { para: 0, start: 12, t: 11, sourceTag: "V2", sourceId: "id-2" },
    ]);
  });

  it("clarify görevi taskModels.clarify modelini kullanır", async () => {
    const modelsUsed: string[] = [];
    const customSettings: Settings = {
      ...settings,
      model: "main-model",
      taskModels: { clarify: "clarify-fast" },
      chunkChars: 500,
    };
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { model: string }) => {
        modelsUsed.push(o.model);
        return ok("### [KONU: A]\n\nSade.");
      }) as PipelineDeps["chat"],
    };
    await processTranscript("### [KONU: A]\n\nKarmaşık.", customSettings, noop, noop, { deps, kind: "clarify" }).promise;
    expect(modelsUsed).toEqual(["clarify-fast"]);
  });
});

describe("taslak önbelleği", () => {
  it("tek videoda önbellek verilirse bilgi çıkarımı atlanır; yeni taslak onDrafts ile bildirilir", async () => {
    const cachedCalls: string[] = [];
    await processTranscript("[00:00] Tek parca.", settings, noop, noop, {
      drafts: ["- önbellek"],
      deps: { chat: ((o: { system: string; user: string }) => (cachedCalls.push(o.system), ok(body(0)))) as PipelineDeps["chat"] },
    }).promise;
    expect(cachedCalls).toEqual([DEFAULT_SYSTEM_PROMPT]);

    const got: string[][] = [];
    const f = fake([() => ok("- yeni"), () => ok(body(0))]);
    await processTranscript("[00:00] Tek parca.", settings, noop, noop, { deps: f.deps, onDrafts: (d) => got.push(d) }).promise;
    expect(got).toEqual([["- yeni"]]);
  });

  it("çoklu videoda önbelleği olan kaynak tekrar çıkarılmaz", async () => {
    const systems: string[] = [];
    const fresh: string[] = [];
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { system: string }) => {
        systems.push(o.system);
        if (o.system === EXTRACT_SYSTEM_PROMPT) return ok("- V2 taze");
        if (o.system === MULTI_OUTLINE_SYSTEM_PROMPT) return ok("BAŞLIK: T\nBÖLÜMLER:\n1. A | Kaynaklar: V1, V2 | Odak: x");
        return ok("Metin.");
      }) as PipelineDeps["chat"],
    };
    await processMultiVideo(
      [
        { sourceId: "s1", tag: "V1", title: "A", transcript: "[00:01] a.", drafts: ["- V1 önbellek"] },
        { sourceId: "s2", tag: "V2", title: "B", transcript: "[00:01] b." },
      ],
      settings,
      noop,
      noop,
      { deps, onDrafts: (sid) => fresh.push(sid) },
    ).promise;
    expect(systems.filter((x) => x === EXTRACT_SYSTEM_PROMPT)).toHaveLength(1);
    expect(fresh).toEqual(["s2"]);
  });
});

describe("artımlı birleştirme", () => {
  const input = { sourceId: "n1", tag: "V3", title: "Yeni Video", transcript: "[00:10] Yeni bilgi.\n[05:00] Başka kısım." };

  it("yalnız yeni kaynağın taslağını çıkarır ve mevcut metinle birleştirir", async () => {
    const reqs: { system: string; user: string }[] = [];
    const cached: string[] = [];
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { system: string; user: string }) => {
        reqs.push(o);
        return ok(reqs.length === 1 ? "- yeni bilgi" : "Eski metin.\n\nYeni bilgi eklendi.");
      }) as PipelineDeps["chat"],
    };
    const out = await processMerge("Eski metin.", [input], settings, noop, noop, { deps, onDrafts: (sid) => cached.push(sid) }).promise;
    expect(reqs.map((r) => r.system)).toEqual([EXTRACT_SYSTEM_PROMPT, MERGE_SYSTEM_PROMPT]);
    expect(reqs[0].user).not.toContain("[00:10]");
    expect(reqs[1].user).toContain("MEVCUT ANLATIM METNİ:\n\nEski metin.");
    expect(reqs[1].user).toContain("YENİ KAYNAK V3: Yeni Video");
    expect(reqs[1].user).not.toContain("Başka kısım");
    expect(out).toBe("Eski metin.\n\nYeni bilgi eklendi.");
    expect(cached).toEqual(["n1"]);
  });

  it("önbellek varsa çıkarımı atlar; talimat varsa önbelleği kullanmaz, zamanlı ve odaklı çıkarır", async () => {
    const reqs: { system: string; user: string }[] = [];
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { system: string; user: string }) => (reqs.push(o), ok("çıktı"))) as PipelineDeps["chat"],
    };
    await processMerge("Eski.", [{ ...input, drafts: ["- önbellek"] }], settings, noop, noop, { deps }).promise;
    expect(reqs.map((r) => r.system)).toEqual([MERGE_SYSTEM_PROMPT]);
    expect(reqs[0].user).toContain("- önbellek");

    reqs.length = 0;
    const cached: string[] = [];
    await processMerge("Eski.", [{ ...input, drafts: ["- önbellek"] }], settings, noop, noop, {
      deps,
      instruction: "Sadece 5. dakikadan sonrasını al",
      onDrafts: (sid) => cached.push(sid),
    }).promise;
    expect(reqs[0].system).toBe(EXTRACT_SYSTEM_PROMPT);
    expect(reqs[0].user).toContain("KULLANICI TALİMATI");
    expect(reqs[0].user).toContain("[00:10]");
    expect(reqs[1].user).toContain("KULLANICI TALİMATI (öncelikli):\nSadece 5. dakikadan sonrasını al");
    expect(cached).toEqual([]); // odaklı taslak önbelleğe yazılmaz
  });

  it("iptal edilince 'İptal edildi' ile sonuçlanır", async () => {
    const run = processMerge("Eski.", [input], settings, noop, noop, {
      deps: { chat: (() => fail("ağ")) as PipelineDeps["chat"], sleep: () => new Promise<void>(() => {}) },
    });
    await new Promise((r) => setTimeout(r, 5));
    run.cancel();
    await expect(run.promise).rejects.toThrow("İptal edildi");
  });
});
