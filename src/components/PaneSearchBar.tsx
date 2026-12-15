import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  clampMatchIndex,
  createPaneSearchState,
  formatMatchCounter,
  sliceTextWithHits,
  stepMatchIndex,
  type IndexedMatch,
  type PaneSearchRequest,
  type PaneSearchState,
} from "../lib/paneSearch";

export function SearchIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8" />
    </svg>
  );
}

/** Düz metni arama eşleşmeleriyle birlikte `<mark className="search-hit">` olarak işler. */
export function renderHighlightedText(text: string, hits: IndexedMatch[] | undefined, activeIndex: number): ReactNode {
  if (!hits?.length) return text;
  return sliceTextWithHits(text, hits).map((part, i) =>
    part.hit ? (
      <mark
        key={i}
        className={"search-hit" + (part.hit.index === activeIndex ? " search-hit-active" : "")}
        data-search-hit={part.hit.isStart ? part.hit.index : undefined}
      >
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  );
}

interface UsePaneSearchOptions {
  /** Üst bileşenden (Ctrl+F) gelen aç/odakla isteği. */
  request?: PaneSearchRequest | null;
  /** Arama kapanınca odağın döneceği panel kökü (önceki odağı saklamak için). */
  paneRef: React.RefObject<HTMLElement | null>;
  /** Önceki odak geri yüklenemezse çağrılacak yedek odaklama işlevi. */
  restoreFocus: () => void;
}

/** Tek bir panelin bağımsız arama durumunu yönetir. */
export function usePaneSearch({ request, paneRef, restoreFocus }: UsePaneSearchOptions) {
  const [state, setState] = useState<PaneSearchState>(createPaneSearchState);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const lastTickRef = useRef(request?.tick ?? 0);
  const restoreRef = useRef(restoreFocus);
  restoreRef.current = restoreFocus;

  const rememberFocus = useCallback(() => {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      paneRef.current?.contains(active) &&
      !active.closest(".pane-search") &&
      !active.closest(".pane-search-btn")
    ) {
      prevFocusRef.current = active;
    }
  }, [paneRef]);

  const open = useCallback(
    (seed?: string) => {
      setState((prev) => {
        if (!prev.open) rememberFocus();
        const hasSeed = !!seed && seed.length > 0;
        return {
          open: true,
          query: hasSeed ? seed : prev.query,
          activeIndex: hasSeed && seed !== prev.query ? 0 : prev.activeIndex,
          focusTick: prev.focusTick + 1,
          navTick: prev.navTick,
        };
      });
    },
    [rememberFocus],
  );

  const close = useCallback(
    (shouldRestore = true) => {
      setState((prev) => (prev.open ? { ...prev, open: false } : prev));
      if (!shouldRestore) return;
      queueMicrotask(() => {
        const saved = prevFocusRef.current;
        prevFocusRef.current = null;
        if (
          saved &&
          saved.isConnected &&
          saved.getClientRects().length > 0 &&
          paneRef.current?.contains(saved) &&
          !saved.closest(".pane-search")
        ) {
          saved.focus({ preventScroll: true });
        } else {
          restoreRef.current();
        }
      });
    },
    [paneRef],
  );

  const toggle = useCallback(() => {
    if (state.open) close(true);
    else open();
  }, [state.open, close, open]);

  const setQuery = useCallback((query: string) => {
    setState((prev) => ({ ...prev, query, activeIndex: 0 }));
  }, []);

  const step = useCallback((delta: 1 | -1, total: number) => {
    setState((prev) => ({
      ...prev,
      activeIndex: stepMatchIndex(prev.activeIndex, total, delta),
      navTick: prev.navTick + 1,
    }));
  }, []);

  const reset = useCallback(() => {
    prevFocusRef.current = null;
    setState(createPaneSearchState());
  }, []);

  useEffect(() => {
    if (!request || request.tick === lastTickRef.current) return;
    lastTickRef.current = request.tick;
    open(request.seed);
  }, [request, open]);

  return { state, open, close, toggle, setQuery, step, reset };
}

interface PaneSearchBarProps {
  open: boolean;
  query: string;
  activeIndex: number;
  total: number;
  focusTick: number;
  placeholder: string;
  ariaLabel: string;
  onQueryChange: (query: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

export function PaneSearchBar({
  open,
  query,
  activeIndex,
  total,
  focusTick,
  placeholder,
  ariaLabel,
  onQueryChange,
  onNext,
  onPrev,
  onClose,
}: PaneSearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.select();
  }, [open, focusTick]);

  if (!open) return null;

  const counter = formatMatchCounter(query, clampMatchIndex(activeIndex, total), total);
  const noResults = query.length > 0 && total === 0;

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "Enter" || e.key === "F3") {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) onPrev();
      else onNext();
    }
  };

  return (
    <div className="pane-search" role="search" aria-label={ariaLabel}>
      <span className="pane-search-ico">
        <SearchIcon size={13} />
      </span>
      <input
        ref={inputRef}
        type="text"
        className="pane-search-input"
        value={query}
        placeholder={placeholder}
        aria-label={ariaLabel}
        spellCheck={false}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={onKeyDown}
      />
      {counter && (
        <span className={"pane-search-count" + (noResults ? " empty" : "")} aria-live="polite">
          {counter}
        </span>
      )}
      <div className="pane-search-actions">
        <button
          type="button"
          className="icon-btn pane-search-nav"
          disabled={total === 0}
          onClick={onPrev}
          title="Önceki eşleşme (Shift+Enter)"
          aria-label="Önceki eşleşme"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m18 15-6-6-6 6" />
          </svg>
        </button>
        <button
          type="button"
          className="icon-btn pane-search-nav"
          disabled={total === 0}
          onClick={onNext}
          title="Sonraki eşleşme (Enter)"
          aria-label="Sonraki eşleşme"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        <button
          type="button"
          className="icon-btn pane-search-nav"
          onClick={onClose}
          title="Aramayı kapat (Esc)"
          aria-label="Aramayı kapat"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>
    </div>
  );
}
