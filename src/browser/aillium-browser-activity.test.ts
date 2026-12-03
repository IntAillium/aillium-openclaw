import { afterEach, describe, expect, it } from "vitest";
import {
  addBrowserStreamViewer,
  browserStreamViewerCount,
  noteBrowserActivity,
  resetBrowserActivityForTests,
  resolveIdleStopMs,
  selectIdleProfiles,
} from "./aillium-browser-activity.js";
import { shouldSkipProfileBootstrap } from "./chrome.js";
import type { BrowserServerState, ProfileRuntimeState } from "./server-context.types.js";

function stateWith(entries: Array<[string, { startedAt: number } | null]>) {
  const profiles = new Map<string, ProfileRuntimeState>();
  for (const [name, running] of entries) {
    profiles.set(name, {
      profile: { name } as ProfileRuntimeState["profile"],
      running: running as ProfileRuntimeState["running"],
    });
  }
  return { profiles } satisfies Pick<BrowserServerState, "profiles">;
}

afterEach(() => {
  resetBrowserActivityForTests();
});

describe("resolveIdleStopMs", () => {
  it("is off unless configured", () => {
    expect(resolveIdleStopMs({})).toBe(0);
    expect(resolveIdleStopMs({ AILLIUM_BROWSER_IDLE_STOP_MS: "0" })).toBe(0);
    expect(resolveIdleStopMs({ AILLIUM_BROWSER_IDLE_STOP_MS: "nope" })).toBe(0);
  });

  it("enforces a one-minute floor", () => {
    expect(resolveIdleStopMs({ AILLIUM_BROWSER_IDLE_STOP_MS: "5000" })).toBe(60_000);
    expect(resolveIdleStopMs({ AILLIUM_BROWSER_IDLE_STOP_MS: "300000" })).toBe(300_000);
  });
});

describe("selectIdleProfiles", () => {
  it("stops only running browsers idle past the limit", () => {
    const state = stateWith([
      ["busy", { startedAt: 0 }],
      ["idle", { startedAt: 0 }],
      ["stopped", null],
    ]);
    noteBrowserActivity("busy", 9_000);
    noteBrowserActivity("idle", 1_000);
    expect(selectIdleProfiles({ state, idleStopMs: 5_000, now: 10_000 })).toEqual(["idle"]);
  });

  it("counts an untouched browser from its launch time", () => {
    const state = stateWith([["fresh", { startedAt: 8_000 }]]);
    expect(selectIdleProfiles({ state, idleStopMs: 5_000, now: 10_000 })).toEqual([]);
    expect(selectIdleProfiles({ state, idleStopMs: 5_000, now: 13_000 })).toEqual(["fresh"]);
  });

  it("keeps a browser running while someone watches the live view", () => {
    const state = stateWith([["watched", { startedAt: 0 }]]);
    const release = addBrowserStreamViewer("watched");
    expect(browserStreamViewerCount("watched")).toBe(1);
    expect(selectIdleProfiles({ state, idleStopMs: 5_000, now: 60_000 })).toEqual([]);
    release();
    release();
    expect(browserStreamViewerCount("watched")).toBe(0);
    expect(selectIdleProfiles({ state, idleStopMs: 5_000, now: 60_000 })).toEqual(["watched"]);
  });
});

describe("shouldSkipProfileBootstrap", () => {
  it("skips the Preferences wait for Chrome Headless Shell", () => {
    expect(
      shouldSkipProfileBootstrap(
        "/home/node/.cache/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell",
        {},
      ),
    ).toBe(true);
  });

  it("keeps the bootstrap for full Chrome unless forced", () => {
    const full = "/home/node/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome";
    expect(shouldSkipProfileBootstrap(full, {})).toBe(false);
    expect(shouldSkipProfileBootstrap(full, { AILLIUM_BROWSER_SKIP_BOOTSTRAP: "1" })).toBe(true);
  });
});
