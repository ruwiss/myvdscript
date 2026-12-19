import { hashString } from "./hash";
import { EXTRACT_SYSTEM_PROMPT } from "./prompts";
import type { Source } from "./types";

/** Çıkarım istemi değişirse eski taslaklar geçersiz olur. */
const PROMPT_KEY = hashString(EXTRACT_SYSTEM_PROMPT);

/** Kaynak metnin (altyazı) ve çıkarım isteminin özeti: önbellek anahtarı. */
export function draftKey(transcript: string): string {
  return `${PROMPT_KEY}:${hashString(transcript.trim())}`;
}

/** Kaynağın altyazısı değişmediyse önbellekteki taslak parçaları; yoksa undefined. */
export function cachedDraft(s: Pick<Source, "draft" | "transcriptRaw">, transcript = s.transcriptRaw): string[] | undefined {
  if (!s.draft?.parts.length || !transcript.trim()) return undefined;
  return s.draft.key === draftKey(transcript) ? s.draft.parts : undefined;
}

/** Kaynağa taslak önbelleğini yazar. */
export function withDraft<T extends Pick<Source, "draft">>(s: T, transcript: string, parts: string[]): T {
  if (!parts.length || !transcript.trim()) return s;
  return { ...s, draft: { key: draftKey(transcript), parts } };
}
