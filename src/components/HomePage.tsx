import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { useVideoStats } from "../hooks/useVideoStats";
import { api, type ProjectPatch } from "../lib/api";
import {
  filterSort,
  formatCount,
  formatDelta,
  formatDuration,
  projectStats,
  resolveStage,
  timeAgo,
  type ProjectStats,
} from "../lib/home";
import type { HomeSort, ProjectMeta, Settings } from "../lib/types";
import { StagePanel } from "./StagePanel";

interface Props {
  projects: ProjectMeta[];
  settings: Settings;
  /** Arka planda işlenen projenin kimliği (kartta "İşleniyor…" gösterilir). */
  runningId: string | null;
  /** Sırada bekleyen projeler (sıra düzeninde). */
  queuedIds: string[];
  videoStats: ReturnType<typeof useVideoStats>;
  onOpen: (id: string) => void;
  onNewProject: () => void;
  creatingProject: boolean;
  onEdit: (id: string, patch: ProjectPatch) => void;
  onRename: (id: string) => void;
  onDelete: (id: string) => void;
  onSettings: (patch: Partial<Settings>) => void;
  /** Ctrl+K: ana sayfada arama kutusuna odaklanır. */
  focusSignal: number;
  cleanupCount: number;
  cleaning: boolean;
  onCleanup: (confirm: boolean) => void;
}

const SORTS: { v: HomeSort; label: string }[] = [
  { v: "updated", label: "Son düzenlenen" },
  { v: "views", label: "En çok izlenen" },
  { v: "created", label: "Eklenme" },
];

/** Arşiv sütununun sürükle-bırak kimliği. */
const ARCHIVE = "__archive";

/** Her 30 sn yeniden çizdirir ("2 dk önce" metinleri güncellensin). */
function useTick(ms: number) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/** Eski sürümlerde bozuk kaydedilmiş (� içeren) başlık yerine videonun güncel başlığı gösterilir. */
export function displayTitle(meta: ProjectMeta, ps: ProjectStats): string {
  if (!meta.title.includes("�")) return meta.title;
  return ps.videos.find((v) => v.stat?.title)?.stat?.title ?? meta.title;
}

function Thumb({ id, title }: { id: string | null; title: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [id]);
  if (!id || failed) {
    return (
      <div className="kthumb-img ph" aria-hidden="true">
        <span>{(title.trim()[0] ?? "▶").toLocaleUpperCase("tr")}</span>
      </div>
    );
  }
  return <img className="kthumb-img" src={`https://i.ytimg.com/vi/${id}/mqdefault.jpg`} alt="" loading="lazy" draggable={false} onError={() => setFailed(true)} />;
}

const Icon = ({ d, size = 13, fill = "none" }: { d: string; size?: number; fill?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={fill} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
const I = {
  pin: "M12 17v5M8 3h8l-1 6 3 4H6l3-4z",
  check: "M9 11l3 3 8-8M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9",
  note: "M4 4h16v12H8l-4 4z",
  eye: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6z",
  up: "M7 17L17 7M9 7h8v8",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  refresh: "M20 11a8 8 0 0 0-14.9-3M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4",
  plus: "M12 5v14M5 12h14",
  search: "M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM21 21l-4.3-4.3",
  archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
  restore: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5",
  close: "M18 6L6 18M6 6l12 12",
};

/**
 * Açılır pencere: önce tıklanan noktaya yerleşir, sonra gerçek boyutu ölçülüp pencere içine sığdırılır
 * (sağ/alt kenara yakınsa sola/yukarı kayar).
 */
function PopBox({ x, y, width, className, children }: { x: number; y: number; width: number; className: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y, ready: false });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const M = 8;
    let left = x;
    let top = y;
    if (left + r.width > window.innerWidth - M) left = Math.max(M, window.innerWidth - r.width - M);
    if (top + r.height > window.innerHeight - M) top = Math.max(M, window.innerHeight - r.height - M);
    setPos({ left, top, ready: true });
  }, [x, y, className]);
  return (
    <div
      ref={ref}
      className={className}
      style={{ left: pos.left, top: pos.top, width, visibility: pos.ready ? "visible" : "hidden" }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}

interface CardProps {
  meta: ProjectMeta;
  ps: ProjectStats;
  loading: boolean;
  running: boolean;
  /** Sıradaki konumu (1'den başlar); sırada değilse 0. */
  queuePos: number;
  last: boolean;
  dragging: boolean;
  onOpen: () => void;
  onMenu: (x: number, y: number) => void;
  onPanel: (x: number, y: number) => void;
  onPin: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  /** Arşiv çekmecesinde: kartı arşivden çıkarır. */
  onRestore?: () => void;
}

function KanbanCard({ meta, ps, loading, running, queuePos, last, dragging, onOpen, onMenu, onPanel, onPin, onDragStart, onDragEnd, onRestore }: CardProps) {
  const first = ps.videos.find((v) => v.id) ?? null;
  const multi = ps.videos.length > 1;
  const st = first?.stat;
  const title = displayTitle(meta, ps);
  const allDone = meta.checkTotal > 0 && meta.checkDone === meta.checkTotal;
  const at = (e: React.MouseEvent) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    return [r.left, r.bottom + 6] as const;
  };

  const channel = multi ? `${ps.videos.length} video` : st?.channel;
  const views = ps.totalViews != null ? formatCount(ps.totalViews) : null;
  const uploaded = !multi && st?.uploadedAt ? timeAgo(st.uploadedAt) : null;
  const videoDetails = multi ? ps.videos.map((v) => {
    const name = v.stat?.title || v.title || v.url;
    return v.stat?.views != null ? `${name} · ${formatCount(v.stat.views)} görüntüleme` : name;
  }).join("\n") : undefined;
  const statsLabel = [channel, views && `${views} ${multi ? "toplam " : ""}görüntüleme`, uploaded].filter(Boolean).join(" · ");

  return (
    <article
      className={"kcard" + (running ? " running" : queuePos ? " queued" : "") + (dragging ? " dragging" : "") + (meta.pinned ? " pinned" : "") + (meta.archived ? " archived" : "")}
      draggable
      onDragStart={(e) => {
        // Seçili metin varsa tarayıcı seçimi (birden çok kartı) sürükler; yalnızca bu kart sürüklensin.
        window.getSelection()?.removeAllRanges();
        const r = e.currentTarget.getBoundingClientRect();
        e.dataTransfer.setDragImage(e.currentTarget, e.clientX - r.left, e.clientY - r.top);
        e.dataTransfer.setData("text/plain", meta.id);
        e.dataTransfer.effectAllowed = "move";
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onClick={onOpen}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(e.clientX, e.clientY);
      }}
    >
      <div className={"kthumb" + (multi ? " stacked" : "")} title={videoDetails}>
        <div className="kthumb-inner">
          <Thumb id={first?.id ?? null} title={title} />
          {(st?.duration ?? 0) > 0 && !multi && <span className="kbadge dur">{formatDuration(st!.duration)}</span>}
          {multi && <span className="kbadge dur">{ps.videos.length} video</span>}
        </div>
      </div>

      <div className="kbody">
        <button className="ktitle" title={title}>{title}</button>
        <div className="kmeta">
          {running && <span className="kstatus run">İşleniyor…</span>}
          {!running && queuePos > 0 && <span className="kstatus queued">Sırada · {queuePos}</span>}
          {!running && !queuePos && last && <span className="kstatus last">Son açılan</span>}
          {loading && !st && first ? (
            <span className="shimmer" aria-label="İstatistikler yükleniyor" />
          ) : views ? (
            <span className="kviews tnum" title={statsLabel}><Icon d={I.eye} size={12} />{views}</span>
          ) : (
            <span className="ellipsis" title={statsLabel}>{channel || (ps.videos.length ? "İstatistik yok" : "Senaryo")}</span>
          )}
          {ps.delta != null && (
            <span className="kdelta" title="Son ölçümden beri yeni görüntüleme">
              <Icon d={I.up} size={11} />
              {formatDelta(ps.delta).slice(1)}
            </span>
          )}
        </div>

        <div className="kfoot">
          <button className={"kcheck" + (allDone ? " done" : "") + (meta.checkTotal ? "" : " empty")} title="Kontrol listesi ve not" aria-label={meta.checkTotal ? `Kontrol listesi ve not, ${meta.checkDone}/${meta.checkTotal}` : "Liste ekle"} onClick={(e) => onPanel(...at(e))}>
            <Icon d={I.check} size={12} />
            {meta.checkTotal > 0 && <span className="tnum">{meta.checkDone}/{meta.checkTotal}</span>}
          </button>
          {meta.note.trim() && (
            <button className="kcheck" title={meta.note} aria-label="Proje notu" onClick={(e) => onPanel(...at(e))}>
              <Icon d={I.note} size={12} />
            </button>
          )}
          <div className="ktools">
            {onRestore && (
              <button
                className="ktool restore"
                title="Arşivden çıkar"
                aria-label="Arşivden çıkar"
                onClick={(e) => {
                  e.stopPropagation();
                  onRestore();
                }}
              >
                <Icon d={I.restore} size={13} />
                <span>Geri al</span>
              </button>
            )}
            <button
              className={"ktool" + (meta.pinned ? " on" : "")}
              title={meta.pinned ? "Sabitlemeyi kaldır" : "Sabitle"}
              aria-label="Sabitle"
              aria-pressed={meta.pinned}
              onClick={(e) => {
                e.stopPropagation();
                onPin();
              }}
            >
              <Icon d={I.pin} size={13} fill={meta.pinned ? "currentColor" : "none"} />
            </button>
            <button className="ktool" title="Menü" aria-label="Menü" onClick={(e) => onMenu(...at(e))}>
              <Icon d={I.more} size={14} />
            </button>
          </div>
        </div>
      </div>
    </article>
  );
}

export function HomePage({ projects, settings, runningId, queuedIds, videoStats, onOpen, onNewProject, creatingProject, onEdit, onRename, onDelete, onSettings, focusSignal, cleanupCount, cleaning, onCleanup }: Props) {
  useTick(30000);
  const { stats, progress, lastUpdated, failed, error, refresh, cacheLoaded } = videoStats;
  const [query, setQuery] = useState("");
  const [pop, setPop] = useState<{ id: string; x: number; y: number; kind: "menu" | "panel" } | null>(null);
  const [showArchive, setShowArchive] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropCol, setDropCol] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const stages = settings.stages;
  const sort: HomeSort = settings.homeSort === "stage" ? "updated" : settings.homeSort;

  useEffect(() => {
    if (focusSignal) searchRef.current?.focus();
  }, [focusSignal]);
  useEffect(() => {
    if (!pop && !showArchive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (pop) setPop(null);
      else setShowArchive(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pop, showArchive]);

  const f = { query, stage: null, sort };
  const active = useMemo(() => filterSort(projects.filter((p) => !p.archived), f, stats, stages), [projects, query, sort, stats, stages]); // eslint-disable-line react-hooks/exhaustive-deps
  const archived = useMemo(() => filterSort(projects.filter((p) => p.archived), f, stats, stages), [projects, query, sort, stats, stages]); // eslint-disable-line react-hooks/exhaustive-deps
  const archivedTotal = projects.filter((p) => p.archived).length;
  const pending = progress != null;

  const columns = useMemo(() => {
    const map = new Map<string, ProjectMeta[]>(stages.map((s) => [s.id, []]));
    for (const m of active) map.get(resolveStage(stages, m.stage).id)?.push(m);
    return map;
  }, [active, stages]);

  const drop = (col: string) => {
    const id = dragId;
    setDropCol(null);
    setDragId(null);
    const m = projects.find((p) => p.id === id);
    if (!m || !id) return;
    if (col === ARCHIVE) {
      if (!m.archived) onEdit(id, { archived: true });
    } else if (m.archived || resolveStage(stages, m.stage).id !== col) {
      onEdit(id, m.archived ? { archived: false, stage: col } : { stage: col });
    }
  };

  const colProps = (col: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!dragId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (dropCol !== col) setDropCol(col);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropCol((d) => (d === col ? null : d));
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      drop(col);
    },
  });

  const dragMeta = dragId ? projects.find((p) => p.id === dragId) : null;

  const card = (m: ProjectMeta) => (
    <KanbanCard
      key={m.id}
      meta={m}
      ps={projectStats(m, stats)}
      loading={pending || !cacheLoaded}
      running={runningId === m.id}
      queuePos={queuedIds.indexOf(m.id) + 1}
      last={m.id === settings.lastProjectId}
      dragging={dragId === m.id}
      onOpen={() => onOpen(m.id)}
      onMenu={(x, y) => setPop({ id: m.id, x, y, kind: "menu" })}
      onPanel={(x, y) => setPop({ id: m.id, x, y, kind: "panel" })}
      onPin={() => onEdit(m.id, { pinned: !m.pinned })}
      onDragStart={() => setDragId(m.id)}
      onDragEnd={() => {
        setDragId(null);
        setDropCol(null);
      }}
      onRestore={m.archived ? () => onEdit(m.id, { archived: false }) : undefined}
    />
  );

  const popMeta = pop ? projects.find((p) => p.id === pop.id) : null;
  const closePop = () => setPop(null);
  const item = (label: string, fn: () => void, cls = "") => (
    <button
      className={cls}
      onClick={() => {
        closePop();
        fn();
      }}
    >
      {label}
    </button>
  );

  const renderPop = () => {
    if (!pop || !popMeta) return null;
    const w = pop.kind === "menu" ? 250 : 340;
    const firstUrl = projectStats(popMeta, stats).videos.find((v) => v.id)?.url;
    const cur = resolveStage(stages, popMeta.stage).id;
    return (
      <div className="home-pop-back" onMouseDown={closePop} onContextMenu={(e) => (e.preventDefault(), closePop())}>
        <PopBox key={pop.kind} x={pop.x} y={pop.y} width={w} className={"home-pop " + pop.kind}>
          {pop.kind === "menu" ? (
            <div className="menu-flat">
              {item("Aç", () => onOpen(popMeta.id))}
              {firstUrl && item("YouTube'da aç", () => api.openExternal(firstUrl).catch(() => {}))}
              <div className="menu-sep" />
              <div className="menu-label muted">Taşı</div>
              <div className="menu-stages">
                {stages.map((s) => (
                  <button
                    key={s.id}
                    className={s.id === cur && !popMeta.archived ? "on" : ""}
                    style={{ "--c": s.color } as CSSProperties}
                    title={s.label}
                    onClick={() => {
                      closePop();
                      onEdit(popMeta.id, popMeta.archived ? { stage: s.id, archived: false } : { stage: s.id });
                    }}
                  >
                    <i />
                    <span className="ellipsis">{s.label}</span>
                  </button>
                ))}
              </div>
              <div className="menu-sep" />
              <button onClick={() => setPop({ ...pop, kind: "panel" })}>Kontrol listesi ve not…</button>
              {item(popMeta.pinned ? "Sabitlemeyi kaldır" : "Sabitle", () => onEdit(popMeta.id, { pinned: !popMeta.pinned }))}
              {item(popMeta.archived ? "Arşivden çıkar" : "Arşivle", () => onEdit(popMeta.id, { archived: !popMeta.archived }))}
              {item("Yeniden adlandır", () => onRename(popMeta.id))}
              <div className="menu-sep" />
              {item("Sil", () => onDelete(popMeta.id), "danger")}
            </div>
          ) : (
            <StagePanel stages={stages} stage={popMeta.stage} checklist={popMeta.checklist ?? []} note={popMeta.note} onChange={(patch) => onEdit(popMeta.id, patch)} />
          )}
        </PopBox>
      </div>
    );
  };

  if (projects.length === 0) {
    return (
      <main className="home">
        <div className="home-empty">
          <h1>Script Atölyesi</h1>
          <p className="muted">Bir ya da birden fazla video linkinden başla ya da boş bir şablonla yaz.</p>
          <div className="row center">
            <button className="btn primary home-new" disabled={creatingProject} onClick={onNewProject}><Icon d={I.plus} size={15} /> Yeni proje</button>
          </div>
        </div>
      </main>
    );
  }

  const status = error ? (
    <span className="err" title={error}>Güncellenemedi</span>
  ) : pending ? (
    <span className="tnum">Güncelleniyor {progress!.done}/{progress!.total}</span>
  ) : lastUpdated ? (
    <span>
      {timeAgo(lastUpdated)} güncellendi
      {failed > 0 && <span className="err" title="Bu videoların bilgisi alınamadı (özel/silinmiş ya da bağlantı sorunu)"> · {failed} alınamadı</span>}
    </span>
  ) : null;

  return (
    <main className="home">
      <div className="home-bar">
        <div className="home-search">
          <Icon d={I.search} size={14} />
          <input ref={searchRef} placeholder="Ara… (Ctrl+K)" value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
        </div>
        <div className="s-seg home-sort" role="radiogroup" aria-label="Sırala">
          {SORTS.map((s) => (
            <button key={s.v} role="radio" aria-checked={sort === s.v} className={sort === s.v ? "on" : ""} onClick={() => onSettings({ homeSort: s.v })}>
              {s.label}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <span className="home-status muted">{status}</span>
        <div className="home-refresh-anchor">
          <button className={"icon-btn home-refresh" + (pending ? " spin" : "")} disabled={pending} onClick={() => void refresh()} title="İzlenme sayılarını yenile" aria-label="Yenile">
            <Icon d={I.refresh} size={16} />
          </button>
          {cleanupCount > 0 && (
            <aside className="home-cleanup" role="dialog" aria-labelledby="home-cleanup-title" aria-describedby="home-cleanup-description">
              <strong id="home-cleanup-title">1 aydan eski projeler silinsin mi?</strong>
              <p id="home-cleanup-description" className="muted">{cleanupCount} proje ve ilişkili dosyaları kalıcı olarak silinecek.</p>
              <div className="row">
                <button className="btn small" disabled={cleaning} onClick={() => onCleanup(false)}>Hayır, 1 hafta sonra sor</button>
                <button className="btn small danger-fill" disabled={cleaning} onClick={() => onCleanup(true)}>{cleaning ? "Siliniyor…" : "Evet, sil"}</button>
              </div>
            </aside>
          )}
        </div>
        <button className={"btn home-arch" + (showArchive ? " on" : "")} onClick={() => setShowArchive(!showArchive)} title="Arşivi göster/gizle" aria-expanded={showArchive}>
          <Icon d={I.archive} size={14} /> Arşiv {archivedTotal > 0 && <span className="tnum muted">{archivedTotal}</span>}
        </button>
        <button className="btn primary home-new" disabled={creatingProject} onClick={onNewProject}><Icon d={I.plus} size={15} /> Yeni proje</button>
      </div>

      <div className={"board-wrap" + (dragId ? " is-dragging" : "")} inert={cleaning}>
        <div className="board">
          {stages.map((s) => {
            const col = columns.get(s.id) ?? [];
            return (
              <section
                key={s.id}
                className={"kcol" + (dropCol === s.id ? " drop" : "")}
                style={{ "--c": s.color } as CSSProperties}
                {...colProps(s.id)}
              >
                <header className="kcol-head">
                  <i />
                  <span className="ellipsis">{s.label}</span>
                  <b className="tnum">{col.length}</b>
                </header>
                <div className="kcol-body">
                  {col.map(card)}
                  {col.length === 0 && <div className="kcol-empty">{dragId ? "Buraya bırak" : query ? "Eşleşen yok" : "Boş"}</div>}
                </div>
              </section>
            );
          })}
        </div>

        {dragMeta && !dragMeta.archived && !showArchive && (
          <div className={"archive-drop" + (dropCol === ARCHIVE ? " over" : "")} {...colProps(ARCHIVE)}>
            <Icon d={I.archive} size={15} />
            Arşive bırak
          </div>
        )}

        <aside
          className={"archive-drawer" + (showArchive ? " open" : "") + (dropCol === ARCHIVE ? " drop" : "") + (dragMeta?.archived ? " passing" : "")}
          aria-hidden={!showArchive}
          inert={!showArchive}
          {...colProps(ARCHIVE)}
        >
          <header className="archive-head">
            <Icon d={I.archive} size={14} />
            <span>Arşiv</span>
            <b className="tnum">{archived.length}</b>
            <button className="ktool" title="Kapat (Esc)" aria-label="Arşivi kapat" onClick={() => setShowArchive(false)}>
              <Icon d={I.close} size={14} />
            </button>
          </header>
          <div className="kcol-body">
            {showArchive && archived.map(card)}
            {archived.length === 0 && (
              <div className="kcol-empty">{dragId ? "Arşivlemek için bırak" : query ? "Eşleşen yok" : "Arşiv boş. Kartları buraya sürükleyerek arşivleyebilirsin."}</div>
            )}
          </div>
        </aside>
      </div>
      {renderPop()}
    </main>
  );
}
