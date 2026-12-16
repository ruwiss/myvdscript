import type { ChatMessage, Segment } from "./types";

/** Bağlam olarak gönderilecek kaynak metnin üst sınırı (karakter); uzun videolarda baştan/sondan kırpılır. */
export const CHAT_CONTEXT_MAX = 60000;
/** Modele gönderilen önceki mesaj sayısı (en yeniler). */
export const CHAT_HISTORY_MAX = 20;

export const CHAT_SYSTEM_PROMPT = `Sen bilgili ve yardımsever bir araştırma asistanısın. Kullanıcı bir YouTube videosunun Türkçe'ye düzenlenmiş metni üzerinde çalışıyor ve bu metinle ilgili sorular soracak.

Kurallar:
- Türkçe yanıt ver. Net ve öz ol; soru gerektirmedikçe uzun yazma.
- Önce aşağıdaki kaynak metne dayan. Metinde olmayan bir bilgiyi kendi bilginden ekliyorsan bunu açıkça belirt ("Metinde geçmiyor ama…").
- Metindeki iddiaların doğruluğu sorulursa kendi bilginle değerlendir; emin değilsen bunu söyle, tahmini kesinmiş gibi sunma.
- Web araması yapamazsın.
- Gerektiğinde Markdown (kalın, liste, kod) kullanabilirsin.`;

/** Bölümleri başlıklarıyla düz metne çevirir; sınırı aşarsa ortasından kırpar. */
export function sourceContext(segments: Segment[], max = CHAT_CONTEXT_MAX): string {
  const full = segments
    .map((s) => (s.title ? `## ${s.title}\n\n${s.text.trim()}` : s.text.trim()))
    .filter(Boolean)
    .join("\n\n");
  if (full.length <= max) return full;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${full.slice(0, head)}\n\n[… metnin ortası uzunluk nedeniyle çıkarıldı …]\n\n${full.slice(full.length - tail)}`;
}

export function buildChatSystem(
  title: string,
  segments: Segment[],
  sourceLegend?: { tag: string; title: string }[],
): string {
  const ctx = sourceContext(segments);
  const head = title.trim() ? `Video başlığı: ${title.trim()}\n\n` : "";
  const multi =
    sourceLegend && sourceLegend.length > 1
      ? `Bu metin ${sourceLegend.length} farklı videodan harmanlanmış tek bir birleşik senaryodur:\n` +
        sourceLegend.map((s) => `- ${s.tag}: ${s.title || s.tag}`).join("\n") +
        "\n\n"
      : "";
  return `${CHAT_SYSTEM_PROMPT}\n\n${head}${multi}KAYNAK METİN:\n\n${ctx || "(henüz metin yok)"}`;
}

/** "Açıkla" düğmesiyle sohbete gönderilen kullanıcı mesajının görünen etiketi. */
export const EXPLAIN_USER_LABEL = "Bunu kısaca açıkla";

/** Orta paneldeki sohbet bölmesinin boyutlandırma sabitleri. */
export const CENTER_CHAT_DIVIDER_PX = 7;
export const CENTER_CHAT_MIN_PX = 160;
export const CENTER_VIDEO_MIN_PX = 44;
export const CENTER_CHAT_FALLBACK_RATIO = 0.52;

/**
 * Seçili metni orta sohbet panelinde açıklatmak için modele gönderilecek kullanıcı istemini kurar.
 * Çevresindeki bağlamı ve varsa kullanıcının özelleştirdiği açıklama yönergesini ekler.
 */
export function buildExplainChatPrompt(quote: string, context?: string, customGuidance?: string): string {
  const q = quote.replace(/\s+/g, " ").trim();
  const ctx = context?.trim();
  const extra = customGuidance?.trim();
  const parts = [`Seçilen ifade:\n> ${q}`];
  if (ctx) parts.push(`Çevresindeki metin (bağlam):\n${ctx}`);
  if (extra) parts.push(`Açıklama yönergesi:\n${extra}`);
  parts.push(
    "Yalnızca seçilen ifadenin ne olduğunu (kişi, kurum, ürün, kavram, olay, kaynak vb.) ve bu bağlamda ne anlama geldiğini Türkçe olarak kısaca (en fazla 2-4 cümle) açıkla. Seçilen ifade bir iddia ya da bilgi içeriyorsa doğruluğunu tek cümleyle değerlendir.",
  );
  return parts.join("\n\n");
}

function centerChatBounds(containerHeight: number, dividerPx = CENTER_CHAT_DIVIDER_PX) {
  const maxChat = Math.max(80, containerHeight - CENTER_VIDEO_MIN_PX - dividerPx);
  const minChat = Math.min(CENTER_CHAT_MIN_PX, maxChat);
  return { minChat, maxChat };
}

/**
 * Orta paneldeki sohbet kutusunun piksel yüksekliğini hesaplar.
 * Kullanıcı sürükleyip özel bir oran belirlemediyse (`customRatio == null`),
 * video oynatıcı alanının (`playerHeight`) altındaki açıklama bölümünü kaplar.
 */
export function resolveCenterChatHeight(opts: {
  containerHeight: number;
  playerHeight: number;
  customRatio: number | null;
  dividerPx?: number;
}): number | null {
  const { containerHeight, playerHeight, customRatio, dividerPx = CENTER_CHAT_DIVIDER_PX } = opts;
  if (!(containerHeight > 0)) return null;
  const { minChat, maxChat } = centerChatBounds(containerHeight, dividerPx);
  const desired =
    customRatio != null
      ? customRatio * containerHeight
      : playerHeight > 0
        ? containerHeight - playerHeight - dividerPx
        : containerHeight * CENTER_CHAT_FALLBACK_RATIO;
  return Math.round(Math.min(maxChat, Math.max(minChat, desired)));
}

/** Sürükleme sırasındaki ham sohbet yüksekliğini geçerli orta panel oranına (0..1) sınırlar. */
export function clampCenterChatRatio(rawHeightPx: number, containerHeight: number, dividerPx = CENTER_CHAT_DIVIDER_PX): number {
  if (!(containerHeight > 0)) return CENTER_CHAT_FALLBACK_RATIO;
  const { minChat, maxChat } = centerChatBounds(containerHeight, dividerPx);
  const clamped = Math.min(maxChat, Math.max(minChat, rawHeightPx));
  return clamped / containerHeight;
}

/** Kullanıcı mesajını (varsa seçili alıntıyla) modele gidecek metne çevirir. */
export function chatUserText(m: Pick<ChatMessage, "text" | "quote">): string {
  const q = m.quote?.trim();
  return q ? `Metinden alıntı:\n> ${q.replace(/\n+/g, " ")}\n\n${m.text}` : m.text;
}

/** Önceki mesajları modele gidecek geçmişe çevirir (boş/yarım yanıtlar atlanır). */
export function chatHistory(msgs: ChatMessage[], max = CHAT_HISTORY_MAX) {
  return msgs
    .filter((m) => m.text.trim())
    .slice(-max)
    .map((m) => ({ role: m.role, content: m.role === "user" ? chatUserText(m) : m.text }));
}
