import { describe, expect, it } from "vitest";
import {
  buildChatSystem,
  buildExplainChatPrompt,
  CENTER_CHAT_DIVIDER_PX,
  CENTER_CHAT_FALLBACK_RATIO,
  CENTER_CHAT_MIN_PX,
  CENTER_VIDEO_MIN_PX,
  chatHistory,
  chatUserText,
  clampCenterChatRatio,
  EXPLAIN_USER_LABEL,
  resolveCenterChatHeight,
  sourceContext,
} from "./chat";
import type { ChatMessage } from "./types";

const seg = (title: string, text: string) => ({ id: title, title, text });

describe("sohbet bağlamı", () => {
  it("bölümleri başlıklarıyla birleştirir", () => {
    const c = sourceContext([seg("Giriş", "Merhaba."), seg("Son", "Bitti.")]);
    expect(c).toBe("## Giriş\n\nMerhaba.\n\n## Son\n\nBitti.");
  });

  it("uzun metni ortadan kırpar", () => {
    const c = sourceContext([seg("", "a".repeat(500) + "b".repeat(500))], 100);
    expect(c.startsWith("a".repeat(60))).toBe(true);
    expect(c.endsWith("b".repeat(40))).toBe(true);
    expect(c).toContain("çıkarıldı");
  });

  it("sistem istemine başlık ve metni ekler", () => {
    const s = buildChatSystem("Video", [seg("A", "metin")]);
    expect(s).toContain("Video başlığı: Video");
    expect(s).toContain("## A\n\nmetin");
  });

  it("çoklu video kaynak listesini sohbet sistem istemine ekler", () => {
    const s = buildChatSystem("Birleşik", [seg("A", "metin")], [
      { tag: "V1", title: "Birinci" },
      { tag: "V2", title: "İkinci" },
    ]);
    expect(s).toContain("2 farklı videodan harmanlanmış");
    expect(s).toContain("- V1: Birinci");
    expect(s).toContain("- V2: İkinci");
  });

  it("alıntılı soruyu ve geçmişi kurar", () => {
    expect(chatUserText({ text: "Bu ne?", quote: "x\ny" })).toBe("Metinden alıntı:\n> x y\n\nBu ne?");
    const msgs: ChatMessage[] = [
      { id: "1", role: "user", text: "s1", createdAt: 0 },
      { id: "2", role: "assistant", text: "", createdAt: 0 },
      { id: "3", role: "assistant", text: "y1", createdAt: 0 },
    ];
    expect(chatHistory(msgs)).toEqual([
      { role: "user", content: "s1" },
      { role: "assistant", content: "y1" },
    ]);
    expect(chatHistory(msgs, 1)).toEqual([{ role: "assistant", content: "y1" }]);
  });

  it("seçili metin için orta sohbet açıklama istemini bağlamla kurar", () => {
    const prompt = buildExplainChatPrompt("  Steve\nVai  ", "Önceki paragraf.\n\nSteve Vai gitaristtir.");
    expect(prompt).toContain("> Steve Vai");
    expect(prompt).toContain("Çevresindeki metin (bağlam):\nÖnceki paragraf.\n\nSteve Vai gitaristtir.");
    expect(prompt).toContain("2-4 cümle");
    expect(prompt).not.toContain("Açıklama yönergesi:");

    const withoutCtx = buildExplainChatPrompt("Kubernetes", "   ", "Sadece 1 cümle yaz.");
    expect(withoutCtx).not.toContain("Çevresindeki metin");
    expect(withoutCtx).toContain("Açıklama yönergesi:\nSadece 1 cümle yaz.");
  });

  it("açıkla mesajı takip sorularında sohbet geçmişine düzgün taşınır", () => {
    const msgs: ChatMessage[] = [
      { id: "1", role: "user", text: EXPLAIN_USER_LABEL, quote: "garbage collector", createdAt: 1 },
      { id: "2", role: "assistant", text: "Kullanılmayan belleği otomatik temizler.", model: "m", createdAt: 2 },
    ];
    expect(chatHistory(msgs)).toEqual([
      { role: "user", content: `Metinden alıntı:\n> garbage collector\n\n${EXPLAIN_USER_LABEL}` },
      { role: "assistant", content: "Kullanılmayan belleği otomatik temizler." },
    ]);
  });
});

describe("orta sohbet paneli boyutlandırması", () => {
  it("varsayılan olarak video oynatıcı altındaki açıklama alanını kaplar", () => {
    const h = resolveCenterChatHeight({ containerHeight: 800, playerHeight: 360, customRatio: null });
    expect(h).toBe(800 - 360 - CENTER_CHAT_DIVIDER_PX);
  });

  it("oynatıcı çok uzunsa sohbet paneli için minimum kullanılabilir yüksekliği korur", () => {
    const h = resolveCenterChatHeight({ containerHeight: 500, playerHeight: 460, customRatio: null });
    expect(h).toBe(CENTER_CHAT_MIN_PX);
  });

  it("kullanıcı sürükleyince sohbet panelini video üstüne uzatabilir ve alta küçültebilir", () => {
    const extended = resolveCenterChatHeight({ containerHeight: 800, playerHeight: 360, customRatio: 0.98 });
    expect(extended).toBe(800 - CENTER_VIDEO_MIN_PX - CENTER_CHAT_DIVIDER_PX);

    const customMid = resolveCenterChatHeight({ containerHeight: 800, playerHeight: 360, customRatio: 0.7 });
    expect(customMid).toBe(560);

    const shrunk = resolveCenterChatHeight({ containerHeight: 800, playerHeight: 360, customRatio: 0.05 });
    expect(shrunk).toBe(CENTER_CHAT_MIN_PX);
  });

  it("ölçüm yoksa null, oynatıcı yüksekliği yoksa varsayılan oranı kullanır", () => {
    expect(resolveCenterChatHeight({ containerHeight: 0, playerHeight: 360, customRatio: null })).toBeNull();
    expect(resolveCenterChatHeight({ containerHeight: 800, playerHeight: 0, customRatio: null })).toBe(
      Math.round(800 * CENTER_CHAT_FALLBACK_RATIO),
    );
  });

  it("sürükleme oranını geçerli alt ve üst sınırlara kırpar", () => {
    expect(clampCenterChatRatio(790, 800)).toBeCloseTo((800 - CENTER_VIDEO_MIN_PX - CENTER_CHAT_DIVIDER_PX) / 800);
    expect(clampCenterChatRatio(40, 800)).toBeCloseTo(CENTER_CHAT_MIN_PX / 800);
    expect(clampCenterChatRatio(400, 800)).toBeCloseTo(0.5);
    expect(clampCenterChatRatio(200, 0)).toBe(CENTER_CHAT_FALLBACK_RATIO);
  });
});
