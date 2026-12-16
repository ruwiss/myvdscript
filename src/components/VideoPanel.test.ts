import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../lib/settingsDefaults";

vi.mock("./FrameViewer", () => ({ FrameViewer: () => null }));

import { VideoPanel, VolumeControl } from "./VideoPanel";

describe("VideoPanel player controls", () => {
  it("renders VolumeControl closed by default without an inline slider", () => {
    const html = renderToStaticMarkup(createElement(VolumeControl, { volume: 80, muted: false }));
    expect(html).toContain('class="vp-vol"');
    expect(html).toContain('aria-label="Ses ayarları"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('title="Ses (80%)"');
    expect(html).not.toContain("vp-vol-pop");
    expect(html).not.toContain("vp-vol-range");
  });

  it("reflects muted and disabled states on the VolumeControl trigger", () => {
    const mutedHtml = renderToStaticMarkup(createElement(VolumeControl, { volume: 60, muted: true }));
    expect(mutedHtml).toContain('title="Ses kapalı (0%)"');
    expect(mutedHtml).not.toContain("vp-vol-pop");

    const disabledHtml = renderToStaticMarkup(createElement(VolumeControl, { volume: 60, muted: false, disabled: true }));
    expect(disabledHtml).toContain('class="vp-vol off"');
    expect(disabledHtml).toContain("disabled");
  });

  it("places the fullscreen button as the rightmost control in .vp-controls", () => {
    const prevWindow = globalThis.window;
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "window", {
      value: { location: { origin: "http://localhost" } },
      configurable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      value: { getItem: () => null, setItem: () => {} },
      configurable: true,
    });
    try {
      const html = renderToStaticMarkup(
        createElement(VideoPanel, {
          url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          title: "Test Video",
          marks: [],
          transcriptRaw: "",
          origLang: "en",
          segments: [],
          onChaptersTr: () => {},
          settings: DEFAULT_SETTINGS,
          onToast: () => {},
        }),
      );
      const controlsStart = html.indexOf('<div class="vp-controls">');
      const cueStart = html.indexOf('<div class="vp-cue');
      expect(controlsStart).toBeGreaterThan(-1);
      expect(cueStart).toBeGreaterThan(controlsStart);

      const controlsHtml = html.slice(controlsStart, cueStart);
      const buttons = [...controlsHtml.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);
      expect(buttons.length).toBeGreaterThanOrEqual(8);
      expect(buttons[buttons.length - 1]).toContain('aria-label="Tam ekran"');

      // Ensure volume popover is not rendered until clicked
      expect(controlsHtml).not.toContain("vp-vol-pop");
      expect(controlsHtml).not.toContain("vp-vol-range");

      // Player top wrapper sits before video-info so center chat defaults to covering the description area below it
      const playerTopStart = html.indexOf('<div class="video-player-top">');
      const infoStart = html.indexOf('<div class="video-info">');
      expect(playerTopStart).toBeGreaterThan(-1);
      expect(controlsStart).toBeGreaterThan(playerTopStart);
      expect(infoStart).toBeGreaterThan(cueStart);
    } finally {
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, "localStorage", { value: prevStorage, configurable: true });
    }
  });
});
