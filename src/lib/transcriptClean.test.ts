import { describe, expect, it } from "vitest";
import { cleanTranscript } from "./transcriptClean";

describe("transkript temizleme", () => {
  it("zaman damgalarını, kaynak etiketlerini ve VTT satırlarını atar", () => {
    const raw = "WEBVTT\nKind: captions\n\n1\n00:00:01.000 --> 00:00:03.000\n[00:01] Merhaba dünya.\n[V2 01:05] İkinci video.\n[1:02:03] Uzun video.";
    expect(cleanTranscript(raw)).toBe("Merhaba dünya. İkinci video. Uzun video.");
  });

  it("satır içi zaman etiketlerini ve ses notlarını atar", () => {
    expect(cleanTranscript("<00:00:01.500><c>hello</c> there [Music] ♪ ♪\n[Müzik] (applause) ok")).toBe("hello there ok");
  });

  it("aynı satırın tekrarını ve kayan oto-altyazı satırlarını ayıklar", () => {
    const raw = [
      "[00:01] so today we are going",
      "[00:02] so today we are going",
      "[00:03] so today we are going to talk about",
      "[00:04] going to talk about Rust and",
      "[00:05] Rust and memory safety.",
    ].join("\n");
    expect(cleanTranscript(raw)).toBe("so today we are going to talk about Rust and memory safety.");
  });

  it("yakın geçmişte geçen satırı tekrar eklemez ama farklı satırları korur", () => {
    expect(cleanTranscript("[00:01] Bir.\n[00:02] İki üç dört.\n[00:03] Bir.\n[00:04] Beş.")).toBe("Bir. İki üç dört. Beş.");
  });

  it("art arda takılan kelimeyi teke indirir", () => {
    expect(cleanTranscript("[00:01] bu bu çok önemli")).toBe("bu çok önemli");
  });

  it("uzun metni cümle sonlarından paragraflara böler", () => {
    const raw = Array.from({ length: 120 }, (_, i) => `[00:${String(i % 60).padStart(2, "0")}] Cümle numarası ${i} burada bitiyor.`).join("\n");
    const paras = cleanTranscript(raw).split("\n\n");
    expect(paras.length).toBeGreaterThan(1);
    expect(paras.every((p) => /[.]$/.test(p))).toBe(true);
    expect(paras.join(" ")).not.toContain("[");
  });
});

describe("transkript temizleme: paragraf zamanları", () => {
  it("keepTimes ile yalnızca paragraf başına ilk satırın zamanını yazar", () => {
    const raw = Array.from({ length: 80 }, (_, i) => `[${String(Math.floor(i / 6)).padStart(2, "0")}:${String((i * 10) % 60).padStart(2, "0")}] Cümle numarası ${i} burada bitiyor.`).join("\n");
    const paras = cleanTranscript(raw, { keepTimes: true }).split("\n\n");
    expect(paras[0].startsWith("[00:00] Cümle numarası 0")).toBe(true);
    expect(paras.length).toBeGreaterThan(1);
    expect(paras.every((p) => /^\[\d{2}:\d{2}\] /.test(p))).toBe(true);
    expect(paras[1].slice(8)).not.toContain("[");
  });
});
