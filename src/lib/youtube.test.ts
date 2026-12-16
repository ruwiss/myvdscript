import { describe, expect, it } from "vitest";
import { extractVideoLinks, normalizeVideoUrl, videoIdOf } from "./youtube";

describe("video bağlantısı ayrıştırma", () => {
  it("farklı YouTube URL biçimlerinden video kimliği çıkarır", () => {
    expect(videoIdOf("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s")).toBe("dQw4w9WgXcQ");
    expect(videoIdOf("https://youtu.be/dQw4w9WgXcQ?si=xyz")).toBe("dQw4w9WgXcQ");
    expect(videoIdOf("https://youtube.com/shorts/abcdefghijk")).toBe("abcdefghijk");
    expect(videoIdOf("https://m.youtube.com/live/1234567890a")).toBe("1234567890a");
    expect(videoIdOf("https://example.com/video")).toBeNull();
  });

  it("şemasız YouTube bağlantılarını normalize eder ve sondaki noktalamayı temizler", () => {
    expect(normalizeVideoUrl("youtu.be/dQw4w9WgXcQ,")).toBe("https://youtu.be/dQw4w9WgXcQ");
    expect(normalizeVideoUrl("(www.youtube.com/watch?v=dQw4w9WgXcQ).")).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  });

  it("satır, boşluk veya virgülle ayrılmış çoklu linkleri çıkarır ve video kimliğine göre tekilleştirir", () => {
    const input = `
      1) https://www.youtube.com/watch?v=aaaaaaaaaaa
      2) https://youtu.be/aaaaaaaaaaa?t=10
      3) youtu.be/bbbbbbbbbbb, https://youtube.com/shorts/ccccccccccc
    `;
    const res = extractVideoLinks(input);
    expect(res.links).toEqual([
      { url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", videoId: "aaaaaaaaaaa" },
      { url: "https://youtu.be/bbbbbbbbbbb", videoId: "bbbbbbbbbbb" },
      { url: "https://youtube.com/shorts/ccccccccccc", videoId: "ccccccccccc" },
    ]);
    expect(res.duplicateCount).toBe(1);
    expect(res.invalidEntries).toEqual([]);
  });

  it("mevcut listedeki videolarla tekrar eden linkleri atlar", () => {
    const existing = [{ url: "https://youtu.be/aaaaaaaaaaa", videoId: "aaaaaaaaaaa" }];
    const res = extractVideoLinks("https://www.youtube.com/watch?v=aaaaaaaaaaa https://youtu.be/bbbbbbbbbbb", existing);
    expect(res.links).toEqual([{ url: "https://youtu.be/bbbbbbbbbbb", videoId: "bbbbbbbbbbb" }]);
    expect(res.duplicateCount).toBe(1);
  });

  it("URL içermeyen geçersiz metni raporlar", () => {
    const res = extractVideoLinks("sadece metin");
    expect(res.links).toEqual([]);
    expect(res.invalidEntries).toEqual(["sadece metin"]);
  });
});
