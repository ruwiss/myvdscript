import { useEffect, useMemo, useState } from "react";
import { diffTexts, type DiffBlock } from "../lib/textDiff";
import type { Source } from "../lib/types";

function useEsc(onCancel: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
}

/** Menüden: projedeki (henüz birleştirilmemiş) kaynakları seçip mevcut metne talimatla ekleme. */
export function MergeSourcesDialog({
  candidates,
  labelOf,
  targetLabel,
  onConfirm,
  onCancel,
}: {
  candidates: Source[];
  labelOf: (s: Source) => string;
  targetLabel: string;
  onConfirm: (sourceIds: string[], instruction: string) => void;
  onCancel: () => void;
}) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(candidates.map((s) => s.id)));
  const [instruction, setInstruction] = useState("");
  useEsc(onCancel);
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const go = () => picked.size && onConfirm([...picked], instruction.trim());
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal merge-modal" role="dialog" aria-modal="true" aria-labelledby="merge-src-title">
        <div className="modal-head">
          <span className="modal-title" id="merge-src-title">Kaynakları mevcut metne ekle</span>
        </div>
        <div className="modal-body">
          <p className="muted merge-lead">
            Seçilen kaynakların bilgileri <b>{targetLabel}</b> metnine yedirilir. Mevcut metin korunur; sonuç, değişiklikleri görüp onaylamanız için gösterilir.
          </p>
          <ul className="merge-src-list">
            {candidates.map((s) => (
              <li key={s.id}>
                <label className={picked.has(s.id) ? "on" : ""}>
                  <input type="checkbox" checked={picked.has(s.id)} onChange={() => toggle(s.id)} />
                  <span className="merge-src-icon" aria-hidden="true">{s.url.trim() ? "▶" : "¶"}</span>
                  <span className="ellipsis">{labelOf(s)}</span>
                  {!s.transcriptRaw.trim() && !s.segments.length && s.url.trim() && <span className="muted merge-src-note">altyazı çekilecek</span>}
                </label>
              </li>
            ))}
          </ul>
          <label className="new-project-field">
            <span>
              Birleştirme talimatı <span className="muted">(isteğe bağlı)</span>
            </span>
            <textarea
              className="input"
              rows={3}
              autoFocus
              spellCheck={false}
              placeholder="Ör. “Yalnızca 4:30–9:00 arasındaki benchmark kısmını al”, “Sadece örnekleri ekle”, “Yeni bilgiyi girişten sonra koy”"
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && go()}
            />
          </label>
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={onCancel}>Vazgeç</button>
          <button className="btn primary" disabled={!picked.size} onClick={go}>
            ✦ {picked.size > 1 ? `${picked.size} kaynağı birleştir` : "Birleştir"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Uzun değişmeyen bölümleri katlayarak gösterir (git diff bağlamı gibi). */
const CONTEXT = 1;

type Row = { type: "block"; block: DiffBlock; key: number } | { type: "fold"; count: number; key: number; from: number };

function rowsOf(blocks: DiffBlock[], expanded: Set<number>): Row[] {
  const rows: Row[] = [];
  let i = 0;
  while (i < blocks.length) {
    if (blocks[i].kind !== "same") {
      rows.push({ type: "block", block: blocks[i], key: i });
      i++;
      continue;
    }
    let j = i;
    while (j < blocks.length && blocks[j].kind === "same") j++;
    const run = j - i;
    const head = i === 0 ? 0 : CONTEXT;
    const tail = j === blocks.length ? 0 : CONTEXT;
    if (run > head + tail + 1 && !expanded.has(i)) {
      for (let k = i; k < i + head; k++) rows.push({ type: "block", block: blocks[k], key: k });
      rows.push({ type: "fold", count: run - head - tail, key: -1 - i, from: i });
      for (let k = j - tail; k < j; k++) rows.push({ type: "block", block: blocks[k], key: k });
    } else {
      for (let k = i; k < j; k++) rows.push({ type: "block", block: blocks[k], key: k });
    }
    i = j;
  }
  return rows;
}

/** Birleştirme sonucunu mevcut metinle karşılaştırmalı (paragraf + kelime farkı) gösterir; onay/ret/yeniden üret. */
export function MergeReviewDialog({
  oldText,
  newText,
  sourceLabels,
  instruction,
  onAccept,
  onReject,
  onRetry,
}: {
  oldText: string;
  newText: string;
  sourceLabels: string[];
  instruction: string;
  onAccept: () => void;
  onReject: () => void;
  onRetry: (instruction: string) => void;
}) {
  const diff = useMemo(() => diffTexts(oldText, newText), [oldText, newText]);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [instr, setInstr] = useState(instruction);
  const [showRetry, setShowRetry] = useState(false);
  useEsc(onReject);
  const rows = useMemo(() => rowsOf(diff.blocks, expanded), [diff.blocks, expanded]);
  const changed = diff.blocks.filter((b) => b.kind !== "same").length;

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onReject()}>
      <div className="modal merge-review" role="dialog" aria-modal="true" aria-labelledby="merge-review-title">
        <div className="modal-head merge-review-head">
          <span className="modal-title" id="merge-review-title">Birleştirmeyi onayla</span>
          <span className="merge-stats">
            <span className="add">+{diff.addedWords.toLocaleString("tr-TR")}</span>
            <span className="del">−{diff.removedWords.toLocaleString("tr-TR")}</span>
            <span className="muted">kelime · {changed} değişiklik</span>
          </span>
        </div>
        <div className="merge-review-meta muted">
          Eklenen: {sourceLabels.join(", ")}
          {instruction && <> · Talimat: “{instruction}”</>}
        </div>
        <div className="merge-diff" role="region" aria-label="Değişiklikler">
          {!changed && <div className="merge-empty muted">AI mevcut metinde değişiklik yapmadı.</div>}
          {rows.map((r) =>
            r.type === "fold" ? (
              <button key={r.key} className="diff-fold" onClick={() => setExpanded((prev) => new Set(prev).add(r.from))}>
                ⋯ {r.count} değişmeyen paragraf (göster)
              </button>
            ) : r.block.kind === "change" ? (
              <p key={r.key} className="diff-p change">
                {r.block.parts.map((p, i) =>
                  p.t === "same" ? <span key={i}>{p.text}</span> : p.t === "add" ? <ins key={i}>{p.text}</ins> : <del key={i}>{p.text}</del>,
                )}
              </p>
            ) : (
              <p key={r.key} className={"diff-p " + r.block.kind}>
                <span className="diff-sign" aria-hidden="true">{r.block.kind === "add" ? "+" : r.block.kind === "del" ? "−" : ""}</span>
                {r.block.text}
              </p>
            ),
          )}
        </div>
        {showRetry && (
          <div className="merge-retry">
            <textarea
              className="input"
              rows={2}
              autoFocus
              spellCheck={false}
              placeholder="Yeni talimat — ör. “Daha kısa ekle”, “Sadece rakamları ekle”, “Girişe dokunma”"
              value={instr}
              onChange={(e) => setInstr(e.target.value)}
            />
          </div>
        )}
        <div className="modal-foot">
          <button className="btn" onClick={onReject}>Reddet</button>
          {showRetry ? (
            <button className="btn" onClick={() => onRetry(instr.trim())}>Bu talimatla yeniden üret</button>
          ) : (
            <button className="btn" onClick={() => setShowRetry(true)}>Talimatı değiştir…</button>
          )}
          <button className="btn primary" disabled={!changed} onClick={onAccept} autoFocus>
            Onayla ve uygula
          </button>
        </div>
      </div>
    </div>
  );
}
