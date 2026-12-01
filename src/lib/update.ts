import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** GitHub'daki son yayının bilgisi (Rust: commands/update.rs). */
export interface UpdateInfo {
  current: string;
  latest: string;
  available: boolean;
  notes: string;
  page: string;
  url: string;
  size: number;
  digest: string;
}

export const updateApi = {
  check: () => invoke<UpdateInfo>("update_check"),
  download: (u: UpdateInfo) => invoke<void>("update_download", { url: u.url, size: u.size, digest: u.digest }),
  /** Yeni sürümü yerine koyar, uygulamayı kapatır ve yenisini açar. */
  apply: () => invoke<void>("update_apply"),
  onProgress: (fn: (received: number, total: number) => void) =>
    listen<{ received: number; total: number }>("update://progress", (e) => fn(e.payload.received, e.payload.total)),
};
