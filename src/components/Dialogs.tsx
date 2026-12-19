import { useEffect, useMemo, useRef, useState } from "react";
import type { StageDef } from "../lib/types";
import { extractVideoLinks, type ParsedVideoLink } from "../lib/youtube";

function useEsc(onCancel: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
}

function shortLinkLabel(item: ParsedVideoLink): string {
  if (item.videoId) return `youtube.com/watch?v=${item.videoId}`;
  return item.url.replace(/^https?:\/\/(www\.)?/, "");
}

/** "AI ile işle" onay kutusu (video eklerken; varsayılan işaretli). */
export function AiCheck({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className={"ai-check" + (checked ? " on" : "")} title={hint}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="ai-check-label">✦ {label}</span>
      {hint && <span className="ai-check-hint muted">{hint}</span>}
    </label>
  );
}

export function NewProjectDialog({ stages, onBlank, onLinks, onCancel }: {
  stages: StageDef[];
  onBlank: (title: string, stage: string, note: string) => void;
  onLinks: (urls: string[], customTitle?: string, ai?: boolean) => void;
  onCancel: () => void;
}) {
  const [fromLink, setFromLink] = useState(true);
  const [ai, setAi] = useState(true);
  const [draft, setDraft] = useState("");
  const [items, setItems] = useState<ParsedVideoLink[]>([]);
  const [dupCount, setDupCount] = useState(0);
  const [multiTitle, setMultiTitle] = useState("");
  const [title, setTitle] = useState("");
  const [stage, setStage] = useState(stages[0]?.id ?? "idea");
  const [note, setNote] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const parsedDraft = useMemo(() => extractVideoLinks(draft, items), [draft, items]);
  const effectiveLinks = useMemo(() => [...items, ...parsedDraft.links], [items, parsedDraft.links]);
  const totalDupCount = dupCount + parsedDraft.duplicateCount;
  const isMulti = effectiveLinks.length > 1;
  const canSubmit = fromLink ? effectiveLinks.length > 0 : Boolean(title.trim());
  useEsc(onCancel);

  const commitDraft = () => {
    if (!parsedDraft.links.length) return;
    setItems((prev) => [...prev, ...parsedDraft.links]);
    if (parsedDraft.duplicateCount) setDupCount((n) => n + parsedDraft.duplicateCount);
    setDraft("");
    inputRef.current?.focus();
  };

  const removeItem = (url: string) => {
    setItems((prev) => {
      const next = prev.filter((x) => x.url !== url);
      if (!next.length) setDupCount(0);
      return next;
    });
    inputRef.current?.focus();
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text");
    if (!pasted) return;
    const combined = draft.trim() ? `${draft}\n${pasted}` : pasted;
    const res = extractVideoLinks(combined, items);
    // Birden fazla link yapıştırıldıysa ya da listede zaten link varsa otomatik haplara ekle.
    if (res.links.length > 1 || (items.length > 0 && res.links.length > 0)) {
      e.preventDefault();
      setItems((prev) => [...prev, ...res.links]);
      if (res.duplicateCount) setDupCount((n) => n + res.duplicateCount);
      setDraft("");
    }
  };

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <form
        className={"modal " + (fromLink && isMulti ? "multi-link-modal" : "small-modal")}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-project-title"
        onSubmit={(e) => {
          e.preventDefault();
          if (!canSubmit) return;
          if (fromLink) {
            onLinks(
              effectiveLinks.map((x) => x.url),
              isMulti ? multiTitle.trim() || undefined : undefined,
              ai,
            );
          } else {
            onBlank(title.trim(), stage, note.trim());
          }
        }}
      >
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
            <div className="new-project-field" key="url">
              <span>YouTube video bağlantısı <span className="muted">(tek ya da birden fazla link)</span></span>
              <div className="multi-link-input-row">
                <input
                  ref={inputRef}
                  className="input"
                  autoFocus
                  spellCheck={false}
                  placeholder={items.length ? "Başka bir YouTube linki daha ekle…" : "https://www.youtube.com/watch?v=… (çoklu yapıştırılabilir)"}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onPaste={handlePaste}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && e.shiftKey && parsedDraft.links.length > 0) {
                      e.preventDefault();
                      commitDraft();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn small"
                  disabled={!parsedDraft.links.length}
                  onClick={commitDraft}
                  title="Linki listeye ekle ve yeni link yapıştır (Shift+Enter)"
                >
                  ＋ Ekle
                </button>
              </div>
              {effectiveLinks.length > 0 && (
                <div className="multi-link-summary">
                  <span className="multi-link-count">
                    {isMulti
                      ? `${effectiveLinks.length} video algılandı · Tek akıcı script olarak birleştirilecek`
                      : "1 video algılandı · Başka link ekleyerek çoklu script oluşturabilirsin"}
                  </span>
                  {totalDupCount > 0 && <span className="muted">{totalDupCount} tekrar atlandı</span>}
                </div>
              )}
              {draft.trim() && !parsedDraft.links.length && parsedDraft.duplicateCount > 0 && (
                <div className="multi-link-hint muted">Bu video zaten listede.</div>
              )}
              {draft.trim() && !parsedDraft.links.length && parsedDraft.invalidEntries.length > 0 && (
                <div className="multi-link-hint err">Geçerli bir video bağlantısı girin (https://youtube.com/… veya youtu.be/…).</div>
              )}
              {items.length > 0 && (
                <ul className="multi-link-list" aria-label="Seçilen videolar">
                  {items.map((item, i) => (
                    <li key={item.url} className="multi-link-pill">
                      <span className="multi-link-tag">V{i + 1}</span>
                      {item.videoId && (
                        <img
                          className="multi-link-thumb"
                          src={`https://i.ytimg.com/vi/${item.videoId}/default.jpg`}
                          alt=""
                          draggable={false}
                        />
                      )}
                      <span className="multi-link-url ellipsis" title={item.url}>{shortLinkLabel(item)}</span>
                      <button
                        type="button"
                        className="multi-link-rm"
                        onClick={() => removeItem(item.url)}
                        title="Listeden çıkar"
                        aria-label={`V${i + 1} bağlantısını çıkar`}
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <AiCheck
                checked={ai}
                onChange={setAi}
                label={isMulti ? "AI ile tek senaryoda birleştir" : "AI ile senaryoya dönüştür"}
                hint={ai ? "Altyazı çekilince AI hemen çalışır." : "Yalnızca video(lar) ve altyazıları eklenir; AI'ı sonra “Yeniden işle” menüsünden çalıştırırsınız."}
              />
              {isMulti && (
                <label className="new-project-field multi-title-field">
                  <span>Proje başlığı <span className="muted">(isteğe bağlı{ai ? " — boşsa AI önerir" : ""})</span></span>
                  <input
                    className="input"
                    placeholder="Örn: Yapay Zekâ Çip Savaşı"
                    value={multiTitle}
                    onChange={(e) => setMultiTitle(e.target.value)}
                  />
                </label>
              )}
            </div>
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
          <button type="submit" className="btn primary" disabled={!canSubmit}>
            {!fromLink ? "Oluştur" : !ai ? (isMulti ? `${effectiveLinks.length} videoyu ekle` : "Videoyu ekle") : isMulti ? `${effectiveLinks.length} videoyu birleştir` : "Başlat"}
          </button>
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
