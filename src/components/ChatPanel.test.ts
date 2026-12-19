import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EXPLAIN_USER_LABEL } from "../lib/chat";
import { DEFAULT_SETTINGS } from "../lib/settingsDefaults";
import { makeSource } from "../lib/sources";
import type { Project } from "../lib/types";
import { ChatPanel } from "./ChatPanel";
import { LeftPane } from "./LeftPane";

function withMockStorage<T>(fn: () => T): T {
  const prevStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    configurable: true,
  });
  try {
    return fn();
  } finally {
    Object.defineProperty(globalThis, "localStorage", { value: prevStorage, configurable: true });
  }
}

describe("ChatPanel (orta sohbet ve birleşik Açıkla)", () => {
  it("boş durumda Açıkla akışını anlatır ve alıntı önizleme çubuğu göstermez", () => {
    const html = withMockStorage(() =>
      renderToStaticMarkup(
        createElement(ChatPanel, {
          sourceId: "s1",
          title: "Test Video",
          segments: [{ id: "g1", title: "Giriş", text: "Örnek metin." }],
          messages: [],
          settings: DEFAULT_SETTINGS,
          models: ["gpt-4o-mini"],
          onChange: () => {},
          onClose: () => {},
          onToast: () => {},
        }),
      ),
    );
    expect(html).toContain("AI&#x27;a sor");
    expect(html).toContain("<b>Açıkla</b>");
    expect(html).not.toContain("<b>Sor</b>");
    expect(html).not.toContain("chat-pending");
  });

  it("Açıkla mesajını alıntı ve yanıtla birlikte sohbet akışında gösterir", () => {
    const html = withMockStorage(() =>
      renderToStaticMarkup(
        createElement(ChatPanel, {
          sourceId: "s1",
          title: "Test Video",
          segments: [{ id: "g1", title: "Giriş", text: "Steve Vai gitar çalar." }],
          messages: [
            { id: "m1", role: "user", text: EXPLAIN_USER_LABEL, quote: "Steve Vai", createdAt: 1 },
            { id: "m2", role: "assistant", text: "Amerikalı virtüöz rock gitaristi.", model: "gpt-4o-mini", createdAt: 2 },
          ],
          settings: DEFAULT_SETTINGS,
          models: ["gpt-4o-mini"],
          onChange: () => {},
          onClose: () => {},
          onToast: () => {},
        }),
      ),
    );
    expect(html).toContain("chat-quote");
    expect(html).toContain("Steve Vai");
    expect(html).toContain(EXPLAIN_USER_LABEL);
    expect(html).toContain("Amerikalı virtüöz rock gitaristi.");
  });

  it("LeftPane sohbet panelini kendi içinde açmaz, Sor tetikleyicisini ve eski insight vurgularını korur", () => {
    const src = {
      ...makeSource("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "Test Video", 1, "s1"),
      segments: [{ id: "g1", title: "Giriş", text: "Steve Vai gitar çalar." }],
      insights: [
        {
          id: "ins1",
          segmentId: "g1",
          para: 0,
          start: 0,
          end: 9,
          quote: "Steve Vai",
          results: [{ id: "r1", model: "m", text: "Gitarist.", createdAt: 1 }],
        },
      ],
      chat: [
        { id: "c1", role: "user" as const, text: "Kim?", createdAt: 1 },
        { id: "c2", role: "assistant" as const, text: "Steve Vai.", model: "m", createdAt: 2 },
      ],
    };
    const project: Project = {
      id: "p1",
      title: "Test Proje",
      url: src.url,
      createdAt: 1,
      updatedAt: 1,
      sources: [src],
      activeSourceId: "s1",
      editorDoc: null,
      imageMeta: {},
    };
    const html = withMockStorage(() =>
      renderToStaticMarkup(
        createElement(LeftPane, {
          project,
          settings: DEFAULT_SETTINGS,
          models: ["gpt-4o-mini"],
          proc: { running: false, phase: null, progress: null, error: null, live: null, sourceId: null, projectId: null, resumable: false },
          queued: false,
          onDequeue: () => {},
          onInsights: () => {},
          chatOpen: true,
          onToggleChat: () => {},
          onExplainInChat: () => {},
          onReprocess: () => {},
          onEditText: () => {},
          onCustomRun: () => {},
          onCustomPrompt: () => {},
          onSavedPrompts: () => {},
          onClarify: () => {},
          onCancel: () => {},
          onResume: () => {},
          onFetchUrls: () => {},
          onSelectSource: () => {},
          onAddUrls: () => {},
          onSynthesize: () => {},
          onMergeSources: () => {},
          activeVideoSourceId: "s1",
          onSelectMixVideo: () => {},
          onPlayMark: () => {},
          onFetchText: () => {},
          onAddTextSource: () => {},
          onRemoveSource: () => {},
          onPickSubtitle: () => {},
          onRestore: () => {},
          onToast: () => {},
          onReplaceLeft: () => {},
        }),
      ),
    );
    expect(html).toContain("✦ Sor (1)");
    expect(html).toContain('class="btn small chat-toggle on"');
    expect(html).not.toContain("chat-panel");
    expect(html).not.toContain("chat-divider");
    expect(html).toContain('data-insight="ins1"');
  });
});
