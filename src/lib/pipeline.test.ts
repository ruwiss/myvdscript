import { describe, expect, it } from "vitest";
import {
  MultiPipelineError,
  PipelineError,
  processMultiVideo,
  processTranscript,
  RETRY_DELAYS,
  type MultiProgress,
  type MultiVideoInput,
  type PipelineDeps,
} from "./pipeline";
import { CLARIFY_SYSTEM_PROMPT, DEFAULT_SYSTEM_PROMPT, MULTI_OUTLINE_SYSTEM_PROMPT, MULTI_SYNTHESIS_SYSTEM_PROMPT } from "./prompts";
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

describe("işleme hattı: yeniden deneme", () => {
  it("parçalama beklendiği gibi", () => {
    expect(chunkText(transcript, 20)).toHaveLength(4);
  });

  it("geçici hatada 2 sn ve 5 sn bekleyip aynı parçayı tekrar dener", async () => {
    const f = fake([() => fail("ağ"), () => fail("ağ"), () => ok(body(0))]);
    const segs = await processTranscript("[00:00] Tek parca.", settings, noop, noop, { deps: f.deps }).promise;
    expect(f.sleeps).toEqual(RETRY_DELAYS);
    expect(f.calls).toHaveLength(3);
    expect(segs[0].title).toBe("K0");
  });

  it("iki yeniden denemeden sonra da başarısızsa PipelineError ile devam durumu döner", async () => {
    const f = fake([() => ok(body(0)), () => fail("sunucu")]);
    const err = (await processTranscript(transcript, settings, noop, noop, { deps: f.deps }).promise.catch((e) => e)) as PipelineError;
    expect(err).toBeInstanceOf(PipelineError);
    expect(err.message).toBe("sunucu");
    expect(err.cancelled).toBe(false);
    expect(err.resume.next).toBe(1);
    expect(err.resume.acc).toContain("K0");
    expect(err.partial[0].title).toBe("K0");
    expect(f.calls).toHaveLength(1 + 3); // 1 başarılı + ilk deneme + 2 yeniden deneme
  });
});

describe("işleme hattı: devam etme", () => {
  it("kaldığı parçadan devam eder; önceki çıktıyı korur, kayıtlı ayarları kullanır", async () => {
    const first = fake([() => ok(body(0)), () => ok(body(1)), () => fail("x")]);
    const err = (await processTranscript(transcript, settings, noop, noop, { deps: first.deps }).promise.catch((e) => e)) as PipelineError;
    expect(err.resume.next).toBe(2);

    const progress: number[] = [];
    const second = fake([() => ok(body(2)), () => ok(body(3))]);
    const segs = await processTranscript("(yoksayılır)", { ...settings, model: "başka" }, noop, (p) => progress.push(p.done), {
      resume: err.resume,
      deps: second.deps,
    }).promise;
    expect(second.calls).toHaveLength(2); // yalnız kalan 2 parça
    expect(second.calls[0]).toContain("Cumle 2");
    expect(segs.map((s) => s.title)).toEqual(["K0", "K1", "K2", "K3"]);
    expect(progress).toEqual([2, 3, 4]);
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

  const draft = `### [KONU: Çarpıcı Açılış]

[V1 00:05] Birinci bilgi merakı açıyor. [V2 00:10] Tam burada karşı örnek geliyor.

### [KONU: Derin Bakış]

[V2 00:35] Büyük sonuç her şeyi bağlıyor.`;

  it("önce plan çıkarır, sonra tek akıcı script yazar ve [V1/V2] işaretlerini kaynak kimliklerine bağlar", async () => {
    const systems: string[] = [];
    const phases: MultiProgress["phase"][] = [];
    let call = 0;
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { system: string }) => {
        systems.push(o.system);
        return ok(call++ === 0 ? plan : draft);
      }) as PipelineDeps["chat"],
    };

    const res = await processMultiVideo(inputs, settings, noop, (p) => phases.push(p.phase), { deps }).promise;
    expect(systems[0]).toBe(MULTI_OUTLINE_SYSTEM_PROMPT);
    expect(systems[1]).toBe(MULTI_SYNTHESIS_SYSTEM_PROMPT);
    expect(phases).toEqual(["plan", "ai", "ai"]);
    expect(res.suggestedTitle).toBe("İki Videonun Büyük Sentezi");
    expect(res.segments.map((s) => s.title)).toEqual(["Çarpıcı Açılış", "Derin Bakış"]);
    expect(res.segments[0].marks).toEqual([
      { para: 0, start: 0, t: 5, sourceTag: "V1", sourceId: "s1" },
      { para: 0, start: 29, t: 10, sourceTag: "V2", sourceId: "s2" },
    ]);
    expect(res.segments[1].marks).toEqual([{ para: 0, start: 0, t: 35, sourceTag: "V2", sourceId: "s2" }]);
  });

  it("çok uzun çoklu kaynakları tematik perdeler halinde yazar ve aşama 2 hatasında planı tekrarlamadan devam eder", async () => {
    const bigPlan = `BAŞLIK: Uzun Sentez
KANCA: Kanca.
BÖLÜMLER:
1. Kanca | Kaynaklar: V1, V2 | Odak: Giriş
2. Zıtlık | Kaynaklar: V2 | Odak: Çatışma
3. Kanıt | Kaynaklar: V1 | Odak: Veriler
4. Final | Kaynaklar: V1, V2 | Odak: Ödül`;

    const firstCalls: string[] = [];
    let n = 0;
    const firstDeps: Partial<PipelineDeps> = {
      chat: ((o: { user: string }) => {
        firstCalls.push(o.user);
        if (n === 0) { n++; return ok(bigPlan); }
        if (n === 1) { n++; return ok("### [KONU: Kanca]\n[V1 00:05] İlk perde.\n\n### [KONU: Zıtlık]\n[V2 00:10] Çatışma."); }
        n++;
        return fail("geçici kesinti");
      }) as PipelineDeps["chat"],
      sleep: async () => {},
    };

    const err = (await processMultiVideo(inputs, settings, noop, noop, {
      deps: firstDeps,
      directMaxChars: 30, // 2 tematik perdeye zorla
    }).promise.catch((e) => e)) as MultiPipelineError;

    expect(err).toBeInstanceOf(MultiPipelineError);
    expect(err.resume.outline).toContain("Uzun Sentez");
    expect(err.resume.nextAct).toBe(1);
    expect(err.partial.map((s) => s.title)).toEqual(["Kanca", "Zıtlık"]);
    expect(firstCalls).toHaveLength(1 + 1 + 3); // plan + perde 1 + perde 2 (1 + 2 retry)

    // Devam et: plan aşaması atlanır, yalnız 2. perde çalışır ve önceki kısmın sonu verilir.
    const resumeCalls: string[] = [];
    const secondDeps: Partial<PipelineDeps> = {
      chat: ((o: { user: string }) => {
        resumeCalls.push(o.user);
        return ok("### [KONU: Kanıt]\n[V1 00:20] Veri.\n\n### [KONU: Final]\n[V2 00:35] Kapanış.");
      }) as PipelineDeps["chat"],
    };
    const resumed = await processMultiVideo(inputs, settings, noop, noop, {
      resume: err.resume,
      deps: secondDeps,
      directMaxChars: 30,
    }).promise;
    expect(resumeCalls).toHaveLength(1);
    expect(resumeCalls[0]).toContain("ÖNCEKİ KISMIN SONU");
    expect(resumeCalls[0]).toContain("2/2");
    expect(resumed.segments.map((s) => s.title)).toEqual(["Kanca", "Zıtlık", "Kanıt", "Final"]);
  });

  it("kişisel yazım stili etkinse çoklu sentez üslup kuralını uygular", async () => {
    const systems: string[] = [];
    let c = 0;
    const styled: Settings = {
      ...settings,
      styleEnabled: true,
      styleReferences: [{ id: "r1", name: "ornek.txt", content: "Selam millet, bugün ilginç bir şey konuşacağız.", enabled: true }],
    };
    const deps: Partial<PipelineDeps> = {
      chat: ((o: { system: string }) => {
        systems.push(o.system);
        return ok(c++ === 0 ? plan : draft);
      }) as PipelineDeps["chat"],
    };
    await processMultiVideo(inputs, styled, noop, noop, { deps }).promise;
    expect(systems[1]).toContain("ÇOKLU VİDEO SENTEZİNDE ÜSLUP");
    expect(systems[1]).not.toContain("AYNI ANLATIM VE UZUNLUK");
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
