import { useEffect, useMemo, useRef, useState } from "react";
import { countLeftMatches, updateEntitiesOnReplace } from "../lib/leftReplace";
import { normalizeColorIdx } from "../lib/leftEntities";
import type { LeftEntity, Project } from "../lib/types";

interface Props {
  project: Pick<Project, "sources">;
  entities: readonly LeftEntity[];
  initialFind: string;
  onApply: (find: string, replacement: string) => void;
  onClose: () => void;
}

/**
 * Sol paneldeki tüm kaynak metinlerde (büyük/küçük harf duyarsız, Türkçe uyumlu)
 * tek ya da çok kelimeli toplu bul-ve-değiştir iletişim kutusu.
 */
export function LeftReplaceDialog({ project, entities, initialFind, onApply, onClose }: Props) {
  const [find, setFind] = useState(initialFind);
  const [replacement, setReplacement] = useState("");
  const replaceInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    replaceInputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const trimmedFind = find.trim();
  const counts = useMemo(() => countLeftMatches(project, trimmedFind), [project, trimmedFind]);

  // Değiştirilecek ifade renkli özel isim(ler)e denk geliyorsa rengin korunacağını göster.
  const affectedEntities = useMemo(() => {
    if (!trimmedFind || !entities.length) return [];
    const previewReplacement = replacement.trim() || trimmedFind;
    const out: { term: string; colorIdx: number }[] = [];
    for (const ent of entities) {
      const res = updateEntitiesOnReplace([ent], trimmedFind, previewReplacement);
      if (res.updatedCount > 0 && res.entities[0]) {
        out.push({ term: res.entities[0].term, colorIdx: normalizeColorIdx(res.entities[0].colorIdx) });
        if (out.length >= 4) break;
      }
    }
    return out;
  }, [entities, trimmedFind, replacement]);

  const visibleOrTotal = counts.segmentCount || counts.total;
  const canApply = Boolean(trimmedFind) && Boolean(replacement.trim()) && counts.total > 0;

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!canApply) return;
    onApply(trimmedFind, replacement);
    onClose();
  };

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="modal small-modal left-replace-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="left-replace-title"
        onSubmit={submit}
      >
        <div className="modal-head">
          <span className="modal-title" id="left-replace-title">Tüm sol metinlerde değiştir</span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Kapat">×</button>
        </div>
        <div className="modal-body">
          <label className="field">
            <span>Bul <span className="muted">(büyük/küçük harf duyarsız)</span></span>
            <input
              className="input"
              spellCheck={false}
              value={find}
              placeholder="Değiştirilecek kelime veya ifade…"
              onChange={(e) => setFind(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Yeni metin</span>
            <input
              ref={replaceInputRef}
              className="input"
              spellCheck={false}
              autoFocus
              value={replacement}
              placeholder="Doğru yazımı girin…"
              onChange={(e) => setReplacement(e.target.value)}
            />
          </label>
          <div className="left-replace-meta" aria-live="polite">
            {!trimmedFind ? (
              <span className="muted">Aranacak metni girin.</span>
            ) : counts.total === 0 ? (
              <span className="err">Soldaki metinlerde eşleşme bulunamadı.</span>
            ) : (
              <span>
                <b>{visibleOrTotal}</b> eşleşme
                {counts.segmentSourceCount > 1 ? ` · ${counts.segmentSourceCount} kaynakta` : ""}
                {counts.rawCount > 0 && counts.segmentCount > 0 ? (
                  <span className="muted"> (+ ham altyazı)</span>
                ) : null}
              </span>
            )}
          </div>
          {affectedEntities.length > 0 && (
            <div className="left-replace-colors">
              <span className="muted">Renk korunacak:</span>
              {affectedEntities.map((ent, idx) => (
                <span key={idx} className={`ent-term ent-c${ent.colorIdx}`}>
                  {ent.term}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>Vazgeç</button>
          <button type="submit" className="btn primary" disabled={!canApply}>
            {counts.total > 0 ? `Tümünü değiştir (${visibleOrTotal})` : "Tümünü değiştir"}
          </button>
        </div>
      </form>
    </div>
  );
}
