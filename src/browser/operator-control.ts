import { randomUUID } from "node:crypto";
import { z } from "zod";
import { withCdpSocket } from "./cdp.helpers.js";
import { normalizeCdpWsUrl } from "./cdp.js";
import type { BrowserRouteContext } from "./server-context.js";

const identity = { owner: z.string().min(1).max(512), profile: z.string().min(1).max(128) };
const lease = { ...identity, leaseId: z.string().uuid() };
export const operatorControlSchema = z.discriminatedUnion("action", [
  z
    .object({ ...identity, action: z.literal("acquire"), targetId: z.string().min(1).max(256) })
    .strict(),
  z.object({ ...lease, action: z.literal("frame") }).strict(),
  z.object({ ...lease, action: z.literal("release") }).strict(),
  z
    .object({
      ...lease,
      action: z.literal("input"),
      frameId: z.string().uuid(),
      input: z.discriminatedUnion("type", [
        z
          .object({
            type: z.literal("click"),
            x: z.number().min(0).max(1),
            y: z.number().min(0).max(1),
          })
          .strict(),
        z
          .object({
            type: z.literal("scroll"),
            deltaX: z.number().min(-2000).max(2000),
            deltaY: z.number().min(-2000).max(2000),
          })
          .strict(),
        z.object({ type: z.literal("text"), text: z.string().min(1).max(4096) }).strict(),
        z
          .object({
            type: z.literal("key"),
            key: z.enum([
              "Enter",
              "Tab",
              "Backspace",
              "Delete",
              "Escape",
              "ArrowLeft",
              "ArrowRight",
              "ArrowUp",
              "ArrowDown",
              "Home",
              "End",
            ]),
            shift: z.boolean().optional(),
          })
          .strict(),
      ]),
    })
    .strict(),
]);
type ControlRequest = z.infer<typeof operatorControlSchema>;
type Lease = {
  id: string;
  owner: string;
  targetId: string;
  expiresAt: number;
  frameId?: string;
  width?: number;
  height?: number;
};
const leases = new Map<string, Lease>();
const queues = new Map<string, Promise<unknown>>();
const TTL = 45_000;
export class OperatorControlError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export function activeOperatorLease(profile: string): Lease | undefined {
  const current = leases.get(profile);
  if (current && current.expiresAt <= Date.now()) {
    leases.delete(profile);
    endSensitiveWindow(profile, current.expiresAt);
    return undefined;
  }
  return current;
}

// Aillium: takeover privacy. While a person controls the browser (for example
// typing a password or MFA code) the agent must not observe the page, and
// anything recorded meanwhile (console lines, request URLs) is withheld from it
// afterwards. Each takeover also bumps a generation so the agent's element refs
// from before the takeover are treated as stale and it must re-snapshot.
type Window = { start: number; end?: number };
const sensitiveWindows = new Map<string, Window[]>();
const generations = new Map<string, number>();
const agentSnapshotGeneration = new Map<string, number>();
const MAX_WINDOWS = 20;

function bumpGeneration(profile: string) {
  generations.set(profile, (generations.get(profile) ?? 0) + 1);
}

function startSensitiveWindow(profile: string, at = Date.now()) {
  const windows = sensitiveWindows.get(profile) ?? [];
  windows.push({ start: at });
  while (windows.length > MAX_WINDOWS) {
    windows.shift();
  }
  sensitiveWindows.set(profile, windows);
  bumpGeneration(profile);
}

function endSensitiveWindow(profile: string, at = Date.now()) {
  const open = sensitiveWindows.get(profile)?.findLast((window) => window.end === undefined);
  if (open) {
    open.end = at;
  }
  bumpGeneration(profile);
}

/** True when this timestamp falls inside a person's takeover of the profile. */
export function duringOperatorTakeover(profile: string, timestamp: string | number | undefined) {
  const at = typeof timestamp === "number" ? timestamp : Date.parse(String(timestamp ?? ""));
  if (!Number.isFinite(at)) {
    return false;
  }
  return (sensitiveWindows.get(profile) ?? []).some(
    (window) => at >= window.start && at <= (window.end ?? Number.POSITIVE_INFINITY),
  );
}

/** Drops entries recorded while a person had control. */
export function withholdTakeoverEntries<T extends { timestamp?: string }>(profile: string, entries: T[]) {
  return entries.filter((entry) => !duringOperatorTakeover(profile, entry.timestamp));
}

export function takeoverGeneration(profile: string) {
  return generations.get(profile) ?? 0;
}

/** Called when the agent takes a snapshot: its refs are current from here. */
export function noteAgentSnapshot(profile: string) {
  agentSnapshotGeneration.set(profile, takeoverGeneration(profile));
}

/** The person changed the page since the agent last looked; its refs are stale. */
export function agentRefsStale(profile: string) {
  const seen = agentSnapshotGeneration.get(profile);
  return seen !== undefined && seen !== takeoverGeneration(profile);
}

export function resetTakeoverStateForTests() {
  leases.clear();
  sensitiveWindows.clear();
  generations.clear();
  agentSnapshotGeneration.clear();
}
// One queue also drains an agent action already running when takeover is requested.
export async function withBrowserProfileLock<T>(profile: string, fn: () => Promise<T>): Promise<T> {
  const previous = queues.get(profile) ?? Promise.resolve();
  const pending = previous.catch(() => undefined).then(fn);
  queues.set(profile, pending);
  try {
    return await pending;
  } finally {
    if (queues.get(profile) === pending) {
      queues.delete(profile);
    }
  }
}

export async function runOperatorControl(ctx: BrowserRouteContext, request: ControlRequest) {
  return withBrowserProfileLock(request.profile, async () => {
    let current = activeOperatorLease(request.profile);
    if (request.action === "acquire") {
      if (current) {
        throw new OperatorControlError(409, "This browser is already controlled by an operator.");
      }
      const profile = ctx.forProfile(request.profile);
      if (profile.profile.driver === "existing-session") {
        throw new OperatorControlError(
          409,
          "Use a managed browser profile for interactive control.",
        );
      }
      const tabs = await profile.listTabs();
      if (!tabs.some((tab) => tab.targetId === request.targetId && tab.type !== "browser")) {
        throw new OperatorControlError(409, "The displayed browser tab is no longer available.");
      }
      current = {
        id: randomUUID(),
        owner: request.owner,
        targetId: request.targetId,
        expiresAt: Date.now() + TTL,
      };
      leases.set(request.profile, current);
      startSensitiveWindow(request.profile);
    } else if (!current || current.id !== request.leaseId || current.owner !== request.owner) {
      throw new OperatorControlError(
        409,
        "Browser control expired or belongs to another operator. Take control again.",
      );
    }
    if (request.action === "release") {
      leases.delete(request.profile);
      endSensitiveWindow(request.profile);
      return { available: true, released: true };
    }
    const held = current;
    try {
      const profile = ctx.forProfile(request.profile);
      // Exact lookup: never fall back to a different tab after the target closes.
      const tab = (await profile.listTabs()).find((item) => item.targetId === held.targetId);
      if (!tab?.wsUrl) {
        throw new OperatorControlError(
          409,
          "The controlled tab closed or does not support direct input.",
        );
      }
      return await withCdpSocket(
        normalizeCdpWsUrl(tab.wsUrl, profile.profile.cdpUrl),
        async (rawSend) => {
          const send = async (method: string, params?: Record<string, unknown>) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                rawSend(method, params),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(
                    () => reject(new OperatorControlError(504, "Browser input timed out.")),
                    10_000,
                  );
                }),
              ]);
            } finally {
              if (timer) {
                clearTimeout(timer);
              }
            }
          };
          // Wake a background renderer before requesting a frame or input.
          await send("Page.bringToFront");
          const metrics = (await send("Page.getLayoutMetrics")) as {
            cssLayoutViewport?: { clientWidth: number; clientHeight: number };
          };
          const width = metrics.cssLayoutViewport?.clientWidth;
          const height = metrics.cssLayoutViewport?.clientHeight;
          if (!width || !height) {
            throw new OperatorControlError(409, "Browser viewport is unavailable.");
          }
          if (request.action === "input") {
            if (
              request.frameId !== held.frameId ||
              held.width !== width ||
              held.height !== height
            ) {
              throw new OperatorControlError(
                409,
                "The browser frame changed. Wait for a fresh frame and try again.",
              );
            }
            const input = request.input;
            if (input.type === "click") {
              const point = {
                x: Math.min(width - 1, input.x * width),
                y: Math.min(height - 1, input.y * height),
                button: "left",
                clickCount: 1,
              };
              await send("Input.dispatchMouseEvent", { ...point, type: "mousePressed" });
              await send("Input.dispatchMouseEvent", { ...point, type: "mouseReleased" });
            } else if (input.type === "scroll") {
              await send("Input.dispatchMouseEvent", {
                type: "mouseWheel",
                x: width / 2,
                y: height / 2,
                deltaX: input.deltaX,
                deltaY: input.deltaY,
              });
            } else if (input.type === "text") {
              await send("Input.insertText", { text: input.text });
            } else {
              const codes: Record<string, number> = {
                Enter: 13,
                Tab: 9,
                Backspace: 8,
                Delete: 46,
                Escape: 27,
                ArrowLeft: 37,
                ArrowUp: 38,
                ArrowRight: 39,
                ArrowDown: 40,
                Home: 36,
                End: 35,
              };
              const key = {
                key: input.key,
                code: input.key,
                windowsVirtualKeyCode: codes[input.key],
                modifiers: input.shift ? 8 : 0,
              };
              await send("Input.dispatchKeyEvent", {
                ...key,
                type: input.key === "Enter" ? "keyDown" : "rawKeyDown",
                ...(input.key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}),
              });
              await send("Input.dispatchKeyEvent", { ...key, type: "keyUp" });
            }
          }
          const shot = (await send("Page.captureScreenshot", {
            format: "jpeg",
            quality: 80,
            fromSurface: true,
            captureBeyondViewport: false,
          })) as { data?: string };
          if (!shot.data) {
            throw new OperatorControlError(502, "Browser did not return a frame.");
          }
          held.frameId = randomUUID();
          held.width = width;
          held.height = height;
          held.expiresAt = Date.now() + TTL;
          return {
            available: true,
            leaseId: held.id,
            frameId: held.frameId,
            targetId: held.targetId,
            width,
            height,
            expiresAt: held.expiresAt,
            dataUrl: `data:image/jpeg;base64,${shot.data}`,
            url: tab.url,
            capturedAt: new Date().toISOString(),
          };
        },
      );
    } catch (error) {
      // A rejected input can be retried with a fresh frame; transport failures
      // release the lease so a disconnected operator cannot strand the agent.
      if (
        !(error instanceof OperatorControlError) ||
        error.status !== 409 ||
        request.action === "acquire"
      ) {
        if (leases.get(request.profile)?.id === held.id) {
          leases.delete(request.profile);
          endSensitiveWindow(request.profile);
        }
      }
      throw error;
    }
  });
}
