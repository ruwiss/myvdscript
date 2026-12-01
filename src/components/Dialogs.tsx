import { useEffect, useRef, useState } from "react";
import type { StageDef } from "../lib/types";

function useEsc(onCancel: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
}

export function NewProjectDialog({ stages, onBlank, onLink, onCancel }: {
  stages: StageDef[];
  onBlank: (title: string, stage: string, note: string) => void;
  onLink: (url: string) => void;
  onCancel: () => void;
}) {
  const [fromLink, setFromLink] = useState(true);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [stage, setStage] = useState(stages[0]?.id ?? "idea");
  const [note, setNote] = useState("");
  const canSubmit = Boolean((fromLink ? url : title).trim());
  useEsc(onCancel);

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <form className="modal small-modal" role="dialog" aria-modal="true" aria-labelledby="new-project-title" onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit) return;
        if (fromLink) onLink(url.trim());
        else onBlank(title.trim(), stage, note.trim());
      }}>
        <div className="modal-head"><span className="modal-title" id="new-project-title">Yeni proje</span></div>
        <div className="modal-body">
          <div className="new-project-modes" role="group" aria-label="Başlangıç yöntemi">
            <label>
              <input type="radio" name="project-mode" checked={fromLink} onChange={() => setFromLink(true)} />
              Linkten başlat
            </label>
            <label>
              <input type="radio" name="project-mode" checked={!fromLink} onChange={() => setFromLink(false)} />
              Boş şablon
            </label>
          </div>
          {fromLink ? (
            <label className="new-project-field" key="url">
              <span>YouTube video bağlantısı</span>
              <input className="input" autoFocus spellCheck={false} placeholder="https://www.youtube.com/watch?v=…" value={url} onChange={(e) => setUrl(e.target.value)} />
            </label>
          ) : (
            <>
              <label className="new-project-field" key="title">
                <span>Proje başlığı</span>
                <input className="input" placeholder="Senaryo başlığı" value={title} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <label className="new-project-field">
                <span>Kanban aşaması</span>
                <select className="input" value={stage} onChange={(e) => setStage(e.target.value)}>
                  {stages.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                </select>
              </label>
              <label className="new-project-field">
                <span>Proje notu <span className="muted">(isteğe bağlı)</span></span>
                <textarea className="input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
            </>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onCancel}>Vazgeç</button>
          <button type="submit" className="btn primary" disabled={!canSubmit}>{fromLink ? "Başlat" : "Oluştur"}</button>
        </div>
      </form>
    </div>
  );
}

export function ConfirmDialog(p: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useEsc(p.onCancel);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && p.onCancel()}>
      <div className="modal small-modal">
        <div className="modal-head"><span className="modal-title">{p.title}</span></div>
        <div className="modal-body"><p>{p.message}</p></div>
        <div className="modal-foot">
          <button className="btn" onClick={p.onCancel}>Vazgeç</button>
          <button className={"btn " + (p.danger ? "danger-fill" : "primary")} onClick={p.onConfirm} autoFocus>
            {p.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function TextDialog(p: {
  title: string;
  label?: string;
  initial?: string;
  placeholder?: string;
  confirmLabel: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  const [v, setV] = useState(p.initial ?? "");
  const ref = useRef<HTMLInputElement>(null);
  useEsc(p.onCancel);
  useEffect(() => ref.current?.select(), []);
  const submit = () => v.trim() && p.onSubmit(v.trim());
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && p.onCancel()}>
      <div className="modal small-modal">
        <div className="modal-head"><span className="modal-title">{p.title}</span></div>
        <div className="modal-body">
          {p.label && <label className="muted">{p.label}</label>}
          <input
            ref={ref}
            className="input"
            autoFocus
            placeholder={p.placeholder}
            value={v}
            onChange={(e) => setV(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={p.onCancel}>Vazgeç</button>
          <button className="btn primary" disabled={!v.trim()} onClick={submit}>{p.confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}

export function PromptDialog(p: {
  title: string;
  hint?: string;
  placeholder?: string;
  confirmLabel: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  const [v, setV] = useState("");
  useEsc(p.onCancel);
  const submit = () => v.trim() && p.onSubmit(v.trim());
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && p.onCancel()}>
      <div className="modal prompt-modal">
        <div className="modal-head"><span className="modal-title">{p.title}</span></div>
        <div className="modal-body">
          {p.hint && <p className="muted">{p.hint}</p>}
          <textarea
            className="input mono"
            rows={8}
            autoFocus
            placeholder={p.placeholder}
            value={v}
            onChange={(e) => setV(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit();
            }}
          />
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={p.onCancel}>Vazgeç</button>
          <button className="btn primary" disabled={!v.trim()} onClick={submit}>
            {p.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
