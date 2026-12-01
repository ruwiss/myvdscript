import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { loadTake, peaksOf } from "../lib/voiceAudio";

type WaveProps = { projectId: string; file: string; progress: number | null };
export const VoiceWave = memo(WaveView);

function WaveView({ projectId, file, progress }: WaveProps) {
  const box = useRef<HTMLDivElement>(null);
  const [bars, setBars] = useState(0);
  const [buf, setBuf] = useState<AudioBuffer | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    let alive = true;
    setErr(false);
    setBuf(null);
    loadTake(projectId, file)
      .then((b) => alive && setBuf(b))
      .catch(() => alive && setErr(true));
    return () => {
      alive = false;
    };
  }, [projectId, file]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setBars(Math.max(8, Math.round(el.clientWidth / 3.5)));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const peaks = useMemo(() => (buf && bars ? peaksOf(buf, bars) : null), [buf, bars]);
  const n = peaks?.length ?? 0;
  return (
    <div className="vc-wave" ref={box}>
      {err ? (
        <span className="vc-err" title="Kayıt dosyası okunamadı">⚠</span>
      ) : (
        peaks && (
          <svg viewBox={`0 0 ${n} 100`} preserveAspectRatio="none" aria-hidden="true">
            {Array.from(peaks, (p, i) => {
              const h = Math.max(8, p * 92);
              return <rect key={i} x={i + 0.2} y={50 - h / 2} width={0.6} height={h} className={progress !== null && i / n < progress ? "on" : ""} />;
            })}
          </svg>
        )
      )}
      {progress !== null && <span className="vc-head" style={{ left: `${progress * 100}%` }} />}
    </div>
  );
}
