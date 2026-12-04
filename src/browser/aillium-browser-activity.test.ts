import { afterEach, describe, expect, it } from "vitest";
import {
  assertBrowserLaunchAdmitted,
  describeBrowserRuntime,
  BrowserAdmissionError,
  readAvailableMemoryMiB,
  addBrowserStreamViewer,
  browserStreamViewerCount,
  noteBrowserActivity,
  resetBrowserActivityForTests,
  resolveIdleStopMs,
  selectIdleProfiles,
  warmBrowserProfile,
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

describe("cloud browser launch admission", () => {
  const state = (running: string[]) => ({
    profiles: new Map(
      ["openclaw", "other", "third"].map((name) => [
        name,
        { running: running.includes(name) ? { startedAt: 1 } : null },
      ]),
    ),
  });

  it("is off unless configured", async () => {
    await expect(
      assertBrowserLaunchAdmitted({ state: state(["other", "third"]) as never, profile: "openclaw", env: {} }),
    ).resolves.toBeUndefined();
  });

  it("refuses a second Chrome when one is the limit, without touching the running one", async () => {
    await expect(
      assertBrowserLaunchAdmitted({
        state: state(["other"]) as never,
        profile: "openclaw",
        env: { AILLIUM_BROWSER_MAX_RUNNING: "1" },
      }),
    ).rejects.toBeInstanceOf(BrowserAdmissionError);
    await expect(
      assertBrowserLaunchAdmitted({
        state: state(["openclaw"]) as never,
        profile: "openclaw",
        env: { AILLIUM_BROWSER_MAX_RUNNING: "1" },
      }),
    ).resolves.toBeUndefined();
  });

  it("refuses to launch when free memory is under the floor", async () => {
    const env = { AILLIUM_BROWSER_MIN_AVAILABLE_MIB: "900" };
    await expect(
      assertBrowserLaunchAdmitted({ state: state([]) as never, profile: "openclaw", env, availableMiB: async () => 600 }),
    ).rejects.toThrow(/short of memory/);
    await expect(
      assertBrowserLaunchAdmitted({ state: state([]) as never, profile: "openclaw", env, availableMiB: async () => 2400 }),
    ).resolves.toBeUndefined();
    // Unknown memory never blocks the browser.
    await expect(
      assertBrowserLaunchAdmitted({ state: state([]) as never, profile: "openclaw", env, availableMiB: async () => null }),
    ).resolves.toBeUndefined();
  });

  it("reads MemAvailable in MiB", async () => {
    expect(await readAvailableMemoryMiB(async () => "MemTotal: 8000000 kB\nMemAvailable:    2097152 kB\n")).toBe(2048);
    expect(await readAvailableMemoryMiB(async () => { throw new Error("no proc"); })).toBeNull();
  });
});

describe("cloud browser runtime status", () => {
  it("describes profiles without starting Chrome", async () => {
    const status = await describeBrowserRuntime(
      {
        profiles: new Map([
          ["openclaw", { running: { pid: -1, startedAt: Date.now() - 5_000, exe: { kind: "chromium", path: "/x/chromium_headless_shell-1208/chrome-headless-shell" } } }],
          ["aillium-chrome", { running: null }],
        ]) as never,
      },
      { AILLIUM_BROWSER_MAX_RUNNING: "1", AILLIUM_BROWSER_IDLE_STOP_MS: "300000", AILLIUM_BROWSER_STREAM: "1" },
    );
    expect(status.running).toBe(1);
    expect(status.limits).toEqual({ maxRunning: 1, minAvailableMiB: 0, idleStopMs: 300000 });
    expect(status.streaming).toBe(true);
    expect(status.profiles[0]).toMatchObject({ name: "openclaw", engine: "chrome-headless-shell", viewers: 0, operatorControl: false });
    expect(status.profiles[1]).toMatchObject({ running: false, engine: null, idleMs: null });
  });
});

describe("browser pre-warm", () => {
  const on = { AILLIUM_BROWSER_PREWARM: "1" } as NodeJS.ProcessEnv;
  const makeProfile = (opts: { running?: boolean; launch?: () => Promise<void> } = {}) => {
    const launches: number[] = [];
    const profile = {
      profile: { name: "openclaw" },
      isHttpReachable: async () => Boolean(opts.running),
      ensureBrowserAvailable: async () => {
        launches.push(Date.now());
        await opts.launch?.();
      },
    };
    return { launches, context: () => ({ forProfile: () => profile }) };
  };
  const start = async () => true;

  it("does nothing unless switched on", async () => {
    const { launches, context } = makeProfile();
    const result = await warmBrowserProfile({ start, context, env: {} });
    expect(result.body.state).toBe("disabled");
    expect(launches).toHaveLength(0);
  });

  it("starts a stopped browser and leaves a running one alone", async () => {
    const stopped = makeProfile();
    expect((await warmBrowserProfile({ start, context: stopped.context, env: on })).body.state).toBe(
      "started",
    );
    expect(stopped.launches).toHaveLength(1);
    const running = makeProfile({ running: true });
    expect((await warmBrowserProfile({ start, context: running.context, env: on })).body.state).toBe(
      "running",
    );
    expect(running.launches).toHaveLength(0);
  });

  it("reports a launch refused by the limits instead of failing", async () => {
    const { context } = makeProfile({
      launch: async () => {
        throw new BrowserAdmissionError("busy");
      },
    });
    const result = await warmBrowserProfile({ start, context, env: on });
    expect(result).toEqual({ status: 200, body: { state: "deferred", profile: "openclaw", reason: "busy" } });
  });
});
