import { useEffect, useState } from "react";
import { updateApi, type UpdateInfo } from "../lib/update";

type Phase = { kind: "idle" } | { kind: "download"; pct: number | null } | { kind: "restart" };

interface Props {
  /** Kapanmadan önce bekleyen kayıtları yazar. */
  beforeApply: () => Promise<void>;
  onError: (msg: string) => void;
}

/**
 * Açılışta GitHub'daki son sürümü bir kez kontrol eder; daha yenisi varsa sağ üstte "Yeni sürüm" düğmesi çıkar.
 * Tıklanınca yeni exe indirilir, doğrulanır, yerine konur ve uygulama yeniden açılır.
 */
export function UpdateButton({ beforeApply, onError }: Props) {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });

  useEffect(() => {
    let alive = true;
    // Açılışı yavaşlatmasın diye biraz sonra; hata sessizce yok sayılır (çevrimdışı vb.).
    const t = setTimeout(() => {
      updateApi
        .check()
        .then((i) => alive && i.available && setInfo(i))
        .catch(() => {});
    }, 2500);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, []);

  if (!info) return null;

  const install = async () => {
    if (phase.kind !== "idle") return;
    setPhase({ kind: "download", pct: null });
    const un = await updateApi.onProgress((r, t) => setPhase({ kind: "download", pct: t ? Math.round((r / t) * 100) : null }));
    try {
      await updateApi.download(info);
      setPhase({ kind: "restart" });
      await beforeApply().catch(() => {});
      await updateApi.apply();
    } catch (e: any) {
      setPhase({ kind: "idle" });
      onError(`Güncelleme kurulamadı: ${e?.message ?? e}`);
    } finally {
      un();
    }
  };

  const label =
    phase.kind === "download"
      ? `İndiriliyor${phase.pct != null ? ` %${phase.pct}` : "…"}`
      : phase.kind === "restart"
        ? "Yeniden başlatılıyor…"
        : `Yeni sürüm v${info.latest}`;
  const notes = info.notes.trim();
  return (
    <button
      className="update-btn"
      onClick={install}
      disabled={phase.kind !== "idle"}
      title={`v${info.current} → v${info.latest}\nTıklayınca indirilir, kurulur ve uygulama yeniden açılır.${notes ? `\n\n${notes.slice(0, 600)}` : ""}`}
    >
      <span className="dot" />
      {label}
    </button>
  );
}
