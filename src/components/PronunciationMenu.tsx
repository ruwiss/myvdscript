import { useEffect, useRef, useState } from "react";
import type { PronunciationMap } from "../lib/pronunciation";
import { SpeakIcon } from "./SpeakIcon";

interface Props {
  map: PronunciationMap;
  visible: boolean;
  busy: boolean;
  ignoredCount: number;
  onToggleVisible: () => void;
  onRefresh: () => void;
  onCancel: () => void;
  onSaveEntry: (key: string, reading: string) => void;
  onRemoveEntry: (key: string) => void;
  onClearIgnored: () => void;
  onSpeak: (word: string) => void;
}

const PronIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 19h5l2-14h2l2 14h5" />
    <path d="M9.5 13h5" />
  </svg>
);

function PronRow({
  word,
  reading,
  onSave,
  onRemove,
  onSpeak,
}: {
  word: string;
  reading: string;
  onSave: (reading: string) => void;
  onRemove: () => void;
  onSpeak: () => void;
}) {
  const [val, setVal] = useState(reading);
  useEffect(() => setVal(reading), [reading]);

  const commit = () => {
    const trimmed = val.trim();
    if (!trimmed) {
      setVal(reading);
      return;
    }
    if (trimmed !== reading) onSave(trimmed);
  };

  return (
    <div className="pron-row">
      <span className="pron-key" title={word}>{word}</span>
      <input
        className="input pron-input"
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
            (e.target as HTMLInputElement).blur();
          } else if (e.key === "Escape") {
            setVal(reading);
            (e.target as HTMLInputElement).blur();
          }
        }}
        aria-label={`${word} okunuşu`}
      />
      <button type="button" className="icon-btn pron-act" onClick={onSpeak} title="Dinle" aria-label={`${word} dinle`}>
        <SpeakIcon />
      </button>
      <button type="button" className="icon-btn pron-act pron-del" onClick={onRemove} title="Kaldır (otomatik yeniden eklenmez)" aria-label={`${word} okunuşunu kaldır`}>
        ×
      </button>
    </div>
  );
}

/** Sağ panel araç çubuğu: yabancı kelime okunuşlarını aç/kapat, AI ile yenile, düzenle veya ekle. */
export function PronunciationMenu({
  map,
  visible,
  busy,
  ignoredCount,
  onToggleVisible,
  onRefresh,
  onCancel,
  onSaveEntry,
  onRemoveEntry,
  onClearIgnored,
  onSpeak,
}: Props) {
  const [open, setOpen] = useState(false);
  const [newWord, setNewWord] = useState("");
  const [newReading, setNewReading] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const entries = Object.entries(map).sort(([a], [b]) => a.localeCompare(b, "tr"));
  const count = entries.length;

  const submitNew = (e: React.FormEvent) => {
    e.preventDefault();
    const k = newWord.trim();
    const r = newReading.trim();
    if (!k || !r) return;
    onSaveEntry(k, r);
    setNewWord("");
    setNewReading("");
  };

  return (
    <div className={"pron-btn" + (visible ? " on" : "") + (busy ? " busy" : "")} ref={ref}>
      <button
        type="button"
        className="pron-main"
        onClick={onToggleVisible}
        aria-pressed={visible}
        title={
          visible
            ? "Yabancı kelimelerin Türkçe okunuşlarını gizle (kopyalanan metne zaten dahil edilmez)"
            : "Yabancı kelimelerin Türkçe okunuşlarını göster (kopyalanan metne dahil edilmez)"
        }
      >
        {busy ? <span className="pron-dot" aria-hidden="true" /> : <PronIcon />}
        <span>Okunuş</span>
        {count > 0 && <span className="pron-count">{count}</span>}
      </button>
      <button
        type="button"
        className="pron-arrow"
        onClick={() => setOpen((v) => !v)}
        aria-label="Okunuş listesi ve yenileme"
        aria-expanded={open}
        title="Okunuşları yönet ve AI ile yenile"
      >
        ▾
      </button>
      {open && (
        <div className="menu right pron-menu" role="dialog" aria-label="Türkçe okunuşlar">
          <div className="pron-head">
            <div className="pron-head-text">
              <b>Türkçe okunuşlar</b>
              <span className="muted">Yalnızca görünür · kopyalamaya dahil edilmez</span>
            </div>
            {busy ? (
              <button type="button" className="btn small" onClick={onCancel}>
                Durdur
              </button>
            ) : (
              <button
                type="button"
                className="btn small"
                onClick={onRefresh}
                title="Senaryodaki tüm yabancı kelimeleri AI ile tara"
              >
                ✦ Yenile
              </button>
            )}
          </div>
          <div className="pron-list">
            {entries.length ? (
              entries.map(([word, reading]) => (
                <PronRow
                  key={word}
                  word={word}
                  reading={reading}
                  onSave={(next) => onSaveEntry(word, next)}
                  onRemove={() => onRemoveEntry(word)}
                  onSpeak={() => onSpeak(word)}
                />
              ))
            ) : (
              <div className="pron-empty muted">
                {busy
                  ? "AI yabancı kelimeleri tarıyor…"
                  : "Henüz okunuş yok. Yabancı kelime yazdığında otomatik bulunur veya Yenile'ye basabilirsin."}
              </div>
            )}
          </div>
          <form className="pron-add" onSubmit={submitNew}>
            <input
              className="input pron-input"
              placeholder="Kelime (ör. Claude)"
              value={newWord}
              onChange={(e) => setNewWord(e.target.value)}
            />
            <input
              className="input pron-input"
              placeholder="Okunuşu (ör. Klod)"
              value={newReading}
              onChange={(e) => setNewReading(e.target.value)}
            />
            <button type="submit" className="btn small" disabled={!newWord.trim() || !newReading.trim()} title="Okunuş ekle">
              +
            </button>
          </form>
          {ignoredCount > 0 && (
            <div className="pron-foot">
              <button type="button" className="btn ghost small" onClick={onClearIgnored}>
                Yoksayılanları sıfırla ({ignoredCount})
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
