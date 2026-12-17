import { useEffect, useState } from "react";
import type { SavedPrompt, SavedPromptTarget } from "../lib/types";

interface Props {
  savedPrompts: SavedPrompt[];
  canUseRaw: boolean;
  canUseProcessed: boolean;
  isMulti: boolean;
  onSavePrompts: (list: SavedPrompt[]) => void;
  onRun: (opts: { name?: string; prompt: string; target: SavedPromptTarget; savedPromptId?: string }) => void;
  onCancel: () => void;
}

const RAW_PLACEHOLDER =
  "Örn: Sen bir belgesel anlatıcısısın. Verilen ham altyazıyı dramatik, merak uyandıran kısa bölümler halinde Türkçe anlatım metnine dönüştür…";
const PROCESSED_PLACEHOLDER =
  "Örn: Bu işlenmiş metni 5 vurucu ana madde ve kısa bir giriş-kapanış şeklinde yeniden düzenle; tüm rakamları koru.";

export function CustomPromptDialog({
  savedPrompts,
  canUseRaw,
  canUseProcessed,
  isMulti,
  onSavePrompts,
  onRun,
  onCancel,
}: Props) {
  const defaultTarget: SavedPromptTarget = canUseRaw ? "raw" : "processed";
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [target, setTarget] = useState<SavedPromptTarget>(defaultTarget);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const selected = selectedId ? savedPrompts.find((p) => p.id === selectedId) ?? null : null;

  const selectSaved = (item: SavedPrompt) => {
    setSelectedId(item.id);
    setName(item.name);
    setPrompt(item.prompt);
    setTarget(item.target);
    setSavedNotice(null);
  };

  const startNew = () => {
    setSelectedId(null);
    setName("");
    setPrompt("");
    setTarget(defaultTarget);
    setSavedNotice(null);
  };

  const targetAllowed = target === "raw" ? canUseRaw : canUseProcessed;
  const trimmedPrompt = prompt.trim();
  const trimmedName = name.trim();

  const dirty = selected
    ? selected.name !== trimmedName || selected.prompt !== trimmedPrompt || selected.target !== target
    : !!trimmedPrompt;

  const persistCurrent = (): SavedPrompt | null => {
    if (!trimmedPrompt) return null;
    const finalName = trimmedName || trimmedPrompt.split(/\r?\n/)[0].slice(0, 32).trim() || "Özel istem";
    if (selected) {
      const updated: SavedPrompt = { ...selected, name: finalName, prompt: trimmedPrompt, target };
      onSavePrompts(savedPrompts.map((p) => (p.id === selected.id ? updated : p)));
      setName(finalName);
      setSavedNotice("İstem güncellendi");
      return updated;
    }
    const created: SavedPrompt = {
      id: crypto.randomUUID(),
      name: finalName,
      prompt: trimmedPrompt,
      target,
      createdAt: Date.now(),
    };
    onSavePrompts([created, ...savedPrompts]);
    setSelectedId(created.id);
    setName(finalName);
    setSavedNotice("İstem kaydedildi");
    return created;
  };

  const removeItem = (id: string) => {
    onSavePrompts(savedPrompts.filter((p) => p.id !== id));
    if (selectedId === id) startNew();
  };

  const runNow = (saveFirst: boolean) => {
    if (!trimmedPrompt || !targetAllowed) return;
    if (saveFirst) {
      const saved = persistCurrent();
      if (!saved) return;
      onRun({ name: saved.name, prompt: saved.prompt, target: saved.target, savedPromptId: saved.id });
      return;
    }
    onRun({
      name: trimmedName || undefined,
      prompt: trimmedPrompt,
      target,
      savedPromptId: selected && !dirty ? selected.id : undefined,
    });
  };

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal custom-prompt-modal" role="dialog" aria-modal="true" aria-label="Özel istemle işle">
        <div className="modal-head">
          <span className="modal-title">Özel istemle işle</span>
          <span className="muted cp-head-sub">Sonuç her zaman ayrı bir sekmede açılır</span>
        </div>
        <div className="cp-layout">
          <aside className="cp-side">
            <div className="cp-side-head">
              <span>Kayıtlı istemler</span>
              <button type="button" className="btn small" onClick={startNew}>
                ＋ Yeni
              </button>
            </div>
            {savedPrompts.length === 0 ? (
              <div className="cp-empty muted">
                Henüz kayıtlı istem yok. Sağdan bir istem yazıp <b>Kaydet</b> diyerek sonradan tek tıkla kullanabilirsin.
              </div>
            ) : (
              <div className="cp-list">
                {savedPrompts.map((item) => {
                  const active = item.id === selectedId;
                  return (
                    <div key={item.id} className={"cp-item" + (active ? " on" : "")}>
                      <button type="button" className="cp-item-main" onClick={() => selectSaved(item)}>
                        <span className="cp-item-name ellipsis">{item.name}</span>
                        <span className={"cp-badge " + item.target}>{item.target === "raw" ? "Ham" : "İşlenmiş"}</span>
                      </button>
                      <button
                        type="button"
                        className="cp-item-rm"
                        onClick={() => removeItem(item.id)}
                        title="İstemi sil"
                        aria-label={`${item.name} istemini sil`}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </aside>
          <div className="cp-editor">
            <label className="cp-field">
              <span>
                İstem adı <span className="muted">(kaydetmek ve sekme başlığı için)</span>
              </span>
              <input
                className="input"
                placeholder="Örn: Kısa Özet, Belgesel Dili, Madde Madde…"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setSavedNotice(null);
                }}
              />
            </label>

            <div className="cp-field">
              <span>Çalışma modu</span>
              <div className="cp-targets" role="radiogroup" aria-label="İstem çalışma modu">
                <label className={"cp-target" + (target === "raw" ? " on" : "") + (!canUseRaw ? " disabled" : "")}>
                  <input
                    type="radio"
                    name="cp-target"
                    checked={target === "raw"}
                    disabled={!canUseRaw}
                    onChange={() => {
                      setTarget("raw");
                      setSavedNotice(null);
                    }}
                  />
                  <span className="cp-target-body">
                    <strong>Ham transkript üzerine</strong>
                    <small>
                      Varsayılan sistem istemi yerine bu istem kullanılır; orijinal sekme korunur, yeni sonuç ayrı sekmede açılır.
                      {isMulti ? " (Tüm kaynak videoların ham altyazıları birlikte kullanılır.)" : ""}
                    </small>
                    {!canUseRaw && <small className="err">Bu kaynakta ham transkript yok.</small>}
                  </span>
                </label>
                <label className={"cp-target" + (target === "processed" ? " on" : "") + (!canUseProcessed ? " disabled" : "")}>
                  <input
                    type="radio"
                    name="cp-target"
                    checked={target === "processed"}
                    disabled={!canUseProcessed}
                    onChange={() => {
                      setTarget("processed");
                      setSavedNotice(null);
                    }}
                  />
                  <span className="cp-target-body">
                    <strong>Mevcut işlenmiş metin üzerine</strong>
                    <small>
                      Aktif sekmedeki işlenmiş metin bu istemle yeniden işlenir; sonuç ayrı sekmede açılır.
                    </small>
                    {!canUseProcessed && <small className="err">Bu sekmede henüz işlenmiş metin yok.</small>}
                  </span>
                </label>
              </div>
            </div>

            <label className="cp-field">
              <span>İstem metni</span>
              <textarea
                className="input mono"
                rows={7}
                autoFocus
                placeholder={target === "raw" ? RAW_PLACEHOLDER : PROCESSED_PLACEHOLDER}
                value={prompt}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  setSavedNotice(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    runNow(false);
                  }
                }}
              />
            </label>
            {savedNotice && <div className="s-status ok">{savedNotice}</div>}
          </div>
        </div>
        <div className="modal-foot cp-foot">
          <button type="button" className="btn" disabled={!trimmedPrompt || (!!selected && !dirty)} onClick={() => void persistCurrent()}>
            {selected ? "Değişiklikleri kaydet" : "İstemi kaydet"}
          </button>
          <span className="spacer" />
          <button type="button" className="btn" onClick={onCancel}>
            Vazgeç
          </button>
          {dirty && (
            <button type="button" className="btn" disabled={!trimmedPrompt || !targetAllowed} onClick={() => runNow(false)}>
              Kaydetmeden çalıştır
            </button>
          )}
          <button
            type="button"
            className="btn primary"
            disabled={!trimmedPrompt || !targetAllowed}
            onClick={() => runNow(dirty)}
          >
            {dirty ? (selected ? "Kaydet ve çalıştır" : "Kaydet ve çalıştır") : "Çalıştır"}
          </button>
        </div>
      </div>
    </div>
  );
}
