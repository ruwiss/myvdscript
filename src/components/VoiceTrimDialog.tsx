import { useEffect, useRef, useState, type PointerEvent } from "react";
import { audioCtx, loadTake, monoOf, VoicePlayer } from "../lib/voiceAudio";
import { encodeWav } from "../lib/voice";
import { claimKeys } from "../lib/keyScope";
import { VoiceWave } from "./VoiceWave";

const MIN_SECONDS = 0.05;

function TrimRange({ label, value, duration, saving, onChange }: {
  label: string;
  value: number;
  duration: number;
  saving: boolean;
  onChange: (time: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="voice-trim-range">
      <div>
        {label}
        <label>
          <input
            className="input tnum"
            type="number"
            step="0.01"
            min={0}
            max={duration}
            aria-label={`${label} zamanı (saniye)`}
            value={draft ?? value.toFixed(2)}
            disabled={saving}
            onChange={(e) => {
              setDraft(e.target.value);
              if (Number.isFinite(e.target.valueAsNumber)) onChange(e.target.valueAsNumber);
            }}
            onBlur={() => setDraft(null)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
          <span className="muted">sn</span>
        </label>
      </div>
      <input type="range" aria-label={label} min={0} max={duration} step="any" disabled={saving} value={value} onChange={(e) => onChange(e.target.valueAsNumber)} />
    </div>
  );
}

interface Props {
  projectId: string;
  file: string;
  title: string;
  onApply: (bytes: Uint8Array, buffer: AudioBuffer, start: number, end: number) => Promise<void>;
  onClose: () => void;
}

export function VoiceTrimDialog({ projectId, file, title, onApply, onClose }: Props) {
  const [buffer, setBuffer] = useState<AudioBuffer | null>(null);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [cursor, setCursor] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [player] = useState(() => new VoicePlayer());
  const wave = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const duration = buffer?.duration ?? 0;
  const min = Math.min(MIN_SECONDS, duration);
  const changed = start > 0 || end < duration;

  useEffect(() => claimKeys(() => "exclusive"), []);

  useEffect(() => {
    let active = true;
    loadTake(projectId, file).then((b) => {
      if (!active) return;
      setBuffer(b);
      setEnd(b.duration);
    }).catch((e) => {
      if (active) setError(`Kayıt okunamadı: ${e}`);
    });
    return () => {
      active = false;
      player.stop();
    };
  }, [projectId, file, player]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const pos = player.position();
      if (pos !== null) setCursor(pos);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, player]);

  const stop = () => {
    player.stop();
    setPlaying(false);
    setCursor(null);
  };

  const update = (edge: "start" | "end", time: number) => {
    stop();
    if (edge === "start") setStart(Math.max(0, Math.min(end - min, time)));
    else setEnd(Math.min(duration, Math.max(start + min, time)));
  };

  const drag = (edge: "start" | "end", e: PointerEvent<HTMLElement>) => {
    const rect = wave.current?.getBoundingClientRect();
    if (rect?.width) update(edge, ((e.clientX - rect.left) / rect.width) * duration);
  };

  const preview = () => {
    if (playing) return stop();
    setError("");
    setCursor(start);
    setPlaying(true);
    void player.play(projectId, [{ file, start: 0 }], start, stop, end).catch((e) => {
      stop();
      setError(`Önizleme çalınamadı: ${e}`);
    });
  };

  const apply = async () => {
    if (!buffer || !changed || saving) return;
    stop();
    setSaving(true);
    setError("");
    try {
      const rate = buffer.sampleRate;
      const from = Math.min(buffer.length - 1, Math.round(start * rate));
      const to = Math.min(buffer.length, Math.max(from + 1, Math.round(end * rate)));
      const samples = monoOf(buffer).subarray(from, to);
      const clipped = audioCtx().createBuffer(1, samples.length, rate);
      clipped.getChannelData(0).set(samples);
      await onApply(encodeWav(samples, rate), clipped, from / rate, to / rate);
    } catch (e) {
      setError(`Kırpma kaydedilemedi: ${e}`);
      setSaving(false);
      closeButton.current?.focus();
    }
  };

  const pct = (time: number) => `${duration ? (time / duration) * 100 : 0}%`;
  return (
    <div className="modal-back" data-keycapture onMouseDown={(e) => e.target === e.currentTarget && !saving && onClose()}>
      <div className="modal voice-trim" role="dialog" aria-modal="true" aria-labelledby="voice-trim-title" onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        if (!saving) onClose();
      }}>
        <div className="modal-head"><span className="modal-title" id="voice-trim-title">Kaydı kırp</span><span className="muted ellipsis">{title}</span></div>
        <div className="modal-body">
          <div className="voice-trim-wave" ref={wave}>
            <VoiceWave projectId={projectId} file={file} progress={cursor === null ? null : cursor / duration} />
            {buffer && (
              <>
                <span className="voice-trim-shade" style={{ left: 0, width: pct(start) }} />
                <span className="voice-trim-shade" style={{ right: 0, width: pct(duration - end) }} />
                {(["start", "end"] as const).map((edge) => (
                  <span
                    key={edge}
                    className={`voice-trim-handle ${edge}`}
                    aria-hidden="true"
                    style={{ left: pct(edge === "start" ? start : end) }}
                    onPointerDown={(e) => {
                      if (saving || e.button !== 0) return;
                      e.preventDefault();
                      e.currentTarget.setPointerCapture(e.pointerId);
                    }}
                    onPointerMove={(e) => {
                      if (!saving && e.currentTarget.hasPointerCapture(e.pointerId)) drag(edge, e);
                    }}
                  />
                ))}
              </>
            )}
          </div>
          {buffer ? (
            <>
              <div className="voice-trim-ranges">
                <TrimRange label="Başlangıç" value={start} duration={duration} saving={saving} onChange={(time) => update("start", time)} />
                <TrimRange label="Bitiş" value={end} duration={duration} saving={saving} onChange={(time) => update("end", time)} />
              </div>
              <div className="voice-trim-preview">
                <button className="btn small" disabled={saving} onClick={preview}>{playing ? "Durdur" : "Seçili kısmı dinle"}</button>
                <span className="muted tnum">{(end - start).toFixed(2)} sn seçili</span>
              </div>
            </>
          ) : !error && <p className="muted" role="status">Kayıt yükleniyor…</p>}
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="modal-foot">
          <button className="btn" autoFocus ref={closeButton} disabled={saving} onClick={onClose}>Vazgeç</button>
          <button className="btn primary" disabled={!buffer || !changed || saving} onClick={() => void apply()}>{saving ? "Kaydediliyor…" : "Kırpmayı kaydet"}</button>
        </div>
      </div>
    </div>
  );
}
