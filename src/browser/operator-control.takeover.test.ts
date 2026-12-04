import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./cdp.helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cdp.helpers.js")>()),
  withCdpSocket: async (
    _url: string,
    fn: (send: (method: string) => Promise<unknown>) => Promise<unknown>,
  ) =>
    fn(async (method: string) => {
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
      }
      if (method === "Page.captureScreenshot") {
        return { data: "ZnJhbWU=" };
      }
      return {};
    }),
}));

import {
  activeOperatorLease,
  agentRefsStale,
  duringOperatorTakeover,
  noteAgentSnapshot,
  resetTakeoverStateForTests,
  runOperatorControl,
  withholdTakeoverEntries,
} from "./operator-control.js";

const ctx = {
  forProfile: () => ({
    profile: { driver: "openclaw", cdpUrl: "http://127.0.0.1:18800" },
    listTabs: async () => [
      { targetId: "t1", type: "page", wsUrl: "ws://127.0.0.1:18800/devtools/page/t1", url: "https://login.example/" },
    ],
  }),
} as never;

const owner = JSON.stringify(["tenant-a", "session-1", "user-1"]);

describe("operator takeover privacy", () => {
  afterEach(() => {
    resetTakeoverStateForTests();
    vi.useRealTimers();
  });

  it("gives one person exclusive control and rejects other owners and stale leases", async () => {
    const first = (await runOperatorControl(ctx, {
      action: "acquire",
      owner,
      profile: "openclaw",
      targetId: "t1",
    })) as { leaseId: string; frameId: string };
    expect(activeOperatorLease("openclaw")).toBeTruthy();
    await expect(
      runOperatorControl(ctx, {
        action: "acquire",
        owner: JSON.stringify(["tenant-b", "session-9", "user-9"]),
        profile: "openclaw",
        targetId: "t1",
      }),
    ).rejects.toThrow(/already controlled/);
    await expect(
      runOperatorControl(ctx, {
        action: "frame",
        owner: JSON.stringify(["tenant-b", "session-9", "user-9"]),
        profile: "openclaw",
        leaseId: first.leaseId,
      }),
    ).rejects.toThrow(/another operator/);
    await runOperatorControl(ctx, { action: "release", owner, profile: "openclaw", leaseId: first.leaseId });
    expect(activeOperatorLease("openclaw")).toBeUndefined();
    // A revoked lease cannot be reused.
    await expect(
      runOperatorControl(ctx, { action: "frame", owner, profile: "openclaw", leaseId: first.leaseId }),
    ).rejects.toThrow(/expired/);
  });

  it("withholds anything recorded during the takeover from the agent", async () => {
    const before = new Date(Date.now() - 1000).toISOString();
    const { leaseId } = (await runOperatorControl(ctx, {
      action: "acquire",
      owner,
      profile: "openclaw",
      targetId: "t1",
    })) as { leaseId: string };
    const during = new Date().toISOString();
    expect(duringOperatorTakeover("openclaw", during)).toBe(true);
    await runOperatorControl(ctx, { action: "release", owner, profile: "openclaw", leaseId });
    const after = new Date(Date.now() + 1000).toISOString();
    const entries = [
      { timestamp: before, url: "https://login.example/" },
      { timestamp: during, url: "https://login.example/verify?code=123456" },
      { timestamp: after, url: "https://app.example/home" },
    ];
    expect(withholdTakeoverEntries("openclaw", entries).map((entry) => entry.url)).toEqual([
      "https://login.example/",
      "https://app.example/home",
    ]);
    // Another profile is unaffected.
    expect(withholdTakeoverEntries("other", entries)).toHaveLength(3);
  });

  it("marks the agent's element refs stale after a takeover until it re-snapshots", async () => {
    noteAgentSnapshot("openclaw");
    expect(agentRefsStale("openclaw")).toBe(false);
    const { leaseId } = (await runOperatorControl(ctx, {
      action: "acquire",
      owner,
      profile: "openclaw",
      targetId: "t1",
    })) as { leaseId: string };
    await runOperatorControl(ctx, {
      action: "input",
      owner,
      profile: "openclaw",
      leaseId,
      frameId: (activeOperatorLease("openclaw") as { frameId: string }).frameId,
      input: { type: "text", text: "synthetic-password-1" },
    });
    await runOperatorControl(ctx, { action: "release", owner, profile: "openclaw", leaseId });
    expect(agentRefsStale("openclaw")).toBe(true);
    noteAgentSnapshot("openclaw");
    expect(agentRefsStale("openclaw")).toBe(false);
  });

  it("closes the privacy window when a lease simply expires", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-04T10:00:00Z") });
    await runOperatorControl(ctx, { action: "acquire", owner, profile: "openclaw", targetId: "t1" });
    vi.setSystemTime(new Date("2026-12-04T10:05:00Z"));
    expect(activeOperatorLease("openclaw")).toBeUndefined();
    expect(duringOperatorTakeover("openclaw", "2026-12-04T10:00:20Z")).toBe(true);
    expect(duringOperatorTakeover("openclaw", "2026-12-04T10:04:00Z")).toBe(false);
  });
});
