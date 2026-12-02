import type { IncomingMessage, ServerResponse } from "node:http";
import type WebSocket from "ws";
import { addBrowserStreamViewer } from "../browser/aillium-browser-activity.js";
import { logBrowserTiming } from "../browser/aillium-browser-timing.js";
import { openCdpWebSocket } from "../browser/cdp.helpers.js";
import { normalizeCdpWsUrl } from "../browser/cdp.js";
import type { BrowserTab } from "../browser/client.js";
import {
  createBrowserControlContext,
  getBrowserControlState,
  startBrowserControlServiceFromConfig,
} from "../browser/control-service.js";
import { rawDataToString } from "../infra/ws.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

// Aillium live view: a Server-Sent Events stream of CDP screencast frames.
// It replaces screenshot polling for the portal's browser window. It never
// launches Chrome: while the browser is stopped it reports "idle" and attaches
// as soon as the agent starts one, so the window can open before Chrome does.
// Off unless AILLIUM_BROWSER_STREAM=1.

export const AILLIUM_BROWSER_STREAM_PATH = "/api/aillium/browser/stream";

const log = createSubsystemLogger("gateway").child("aillium-browser-stream");

const DEFAULT_FPS = 8;
const MAX_FPS = 15;
const HEARTBEAT_MS = 15_000;
const TAB_RECHECK_MS = 1_500;
const MAX_STREAM_MS = 10 * 60_000;
const SCREENCAST_QUALITY = 60;
const SCREENCAST_MAX_WIDTH = 1280;
const SCREENCAST_MAX_HEIGHT = 800;

export function isBrowserStreamEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AILLIUM_BROWSER_STREAM === "1" || env.AILLIUM_BROWSER_STREAM === "true";
}

export function resolveStreamFps(raw: string | null | undefined, env = process.env): number {
  const requested = Number(raw ?? env.AILLIUM_BROWSER_STREAM_FPS ?? DEFAULT_FPS);
  if (!Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_FPS;
  }
  return Math.min(MAX_FPS, Math.max(1, Math.floor(requested)));
}

/**
 * Pick the tab to show: the requested one, else the agent's sticky tab, else
 * the first page. Never falls back to a different tab when one was requested.
 */
export function pickStreamTab(
  tabs: BrowserTab[],
  requestedTargetId: string | undefined,
  lastTargetId: string | null | undefined,
): BrowserTab | undefined {
  const pages = tabs.filter((tab) => (tab.type ?? "page") === "page" && tab.wsUrl);
  if (requestedTargetId) {
    return pages.find((tab) => tab.targetId === requestedTargetId);
  }
  if (lastTargetId) {
    const sticky = pages.find((tab) => tab.targetId === lastTargetId);
    if (sticky) {
      return sticky;
    }
  }
  return pages.find((tab) => tab.url !== "about:blank") ?? pages[0];
}

type ScreencastFrame = {
  data: string;
  sessionId: number;
  metadata?: { deviceWidth?: number; deviceHeight?: number };
};

export class ScreencastAttachment {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private closed = false;
  private lastSentAt = 0;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    public tab: BrowserTab,
    private readonly wsUrl: string,
    private readonly minFrameIntervalMs: number,
    private readonly onFrame: (frame: ScreencastFrame) => void,
    private readonly onClose: () => void,
  ) {}

  async start(): Promise<void> {
    const ws = openCdpWebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => this.handleMessage(rawDataToString(raw)));
    ws.on("close", () => this.close());
    ws.on("error", () => this.close());
    // Send the current page at once so a static page is not blank until it changes.
    this.send("Page.captureScreenshot", { format: "jpeg", quality: SCREENCAST_QUALITY });
    this.send("Page.startScreencast", {
      format: "jpeg",
      quality: SCREENCAST_QUALITY,
      maxWidth: SCREENCAST_MAX_WIDTH,
      maxHeight: SCREENCAST_MAX_HEIGHT,
      everyNthFrame: 1,
    });
  }

  private send(method: string, params?: Record<string, unknown>): number {
    const id = this.nextId++;
    try {
      this.ws?.send(JSON.stringify({ id, method, params }));
    } catch {
      this.close();
    }
    return id;
  }

  private handleMessage(text: string): void {
    let message: { id?: number; method?: string; params?: unknown; result?: unknown };
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id === 1) {
      const data = (message.result as { data?: string } | undefined)?.data;
      if (data) {
        this.lastSentAt = Date.now();
        this.onFrame({ data, sessionId: -1 });
      }
      return;
    }
    if (message.method !== "Page.screencastFrame") {
      return;
    }
    const frame = message.params as ScreencastFrame;
    // Chrome sends the next frame only after an ack, so delaying the ack caps
    // the frame rate and the CPU Chrome spends encoding.
    const wait = Math.max(0, this.lastSentAt + this.minFrameIntervalMs - Date.now());
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
    }
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      if (this.closed) {
        return;
      }
      this.lastSentAt = Date.now();
      this.onFrame(frame);
      this.send("Page.screencastFrameAck", { sessionId: frame.sessionId });
    }, wait);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
    }
    try {
      this.ws?.send(JSON.stringify({ id: this.nextId++, method: "Page.stopScreencast" }));
    } catch {
      // ignore
    }
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.onClose();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

function writeEvent(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function handleAilliumBrowserStream(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (!isBrowserStreamEnabled()) {
    res.statusCode = 503;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ available: false, error: "Browser live stream is disabled" }));
    return;
  }
  // Creating the control state does not launch Chrome.
  if (!(await startBrowserControlServiceFromConfig())) {
    res.statusCode = 503;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ available: false, error: "Browser control is disabled" }));
    return;
  }

  const ctx = createBrowserControlContext();
  let profileName: string;
  try {
    profileName = ctx.forProfile(url.searchParams.get("profile") ?? undefined).profile.name;
  } catch {
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ available: false, error: "Unknown browser profile" }));
    return;
  }
  const requestedTargetId = url.searchParams.get("targetId") || undefined;
  const fps = resolveStreamFps(url.searchParams.get("fps"));
  const openedAt = Date.now();

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Connection", "keep-alive");
  // Stop reverse proxies (Caddy, nginx) from buffering the stream.
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  writeEvent(res, "hello", { profile: profileName, fps });

  const releaseViewer = addBrowserStreamViewer(profileName);
  let attachment: ScreencastAttachment | null = null;
  let finished = false;
  let firstFrameLogged = false;
  let lastState = "";

  const finish = () => {
    if (finished) {
      return;
    }
    finished = true;
    clearInterval(heartbeat);
    clearInterval(recheck);
    clearTimeout(lifetime);
    attachment?.close();
    releaseViewer();
    try {
      res.end();
    } catch {
      // ignore
    }
  };

  const reportState = (state: string, extra: Record<string, unknown> = {}) => {
    if (state === lastState) {
      return;
    }
    lastState = state;
    writeEvent(res, "state", { state, ...extra });
  };

  const sync = async () => {
    if (finished) {
      return;
    }
    const profile = ctx.forProfile(profileName);
    // Cheap HTTP probe: never launches Chrome.
    if (!(await profile.isHttpReachable(300).catch(() => false))) {
      attachment?.close();
      attachment = null;
      reportState("idle");
      return;
    }
    const tabs = await profile.listTabs().catch(() => [] as BrowserTab[]);
    const runtime = getBrowserControlState()?.profiles.get(profileName);
    const tab = pickStreamTab(tabs, requestedTargetId, runtime?.lastTargetId);
    if (!tab?.wsUrl) {
      attachment?.close();
      attachment = null;
      reportState(requestedTargetId ? "tab_closed" : "idle");
      return;
    }
    if (attachment && !attachment.isClosed && attachment.tab.targetId === tab.targetId) {
      // Same tab: keep the stream, but pick up navigation (url/title).
      if (attachment.tab.url !== tab.url) {
        writeEvent(res, "state", {
          state: "live",
          targetId: tab.targetId,
          url: tab.url,
          title: tab.title,
        });
      }
      attachment.tab = tab;
      return;
    }
    attachment?.close();
    const attachStarted = Date.now();
    const next = new ScreencastAttachment(
      tab,
      normalizeCdpWsUrl(tab.wsUrl, profile.profile.cdpUrl),
      Math.round(1000 / fps),
      (frame) => {
        if (finished) {
          return;
        }
        if (!firstFrameLogged) {
          firstFrameLogged = true;
          logBrowserTiming("stream_first_frame", {
            profile: profileName,
            sinceOpenMs: Date.now() - openedAt,
            sinceAttachMs: Date.now() - attachStarted,
          });
        }
        writeEvent(res, "frame", {
          targetId: next.tab.targetId,
          url: next.tab.url,
          title: next.tab.title,
          mime: "image/jpeg",
          data: frame.data,
          width: frame.metadata?.deviceWidth ?? null,
          height: frame.metadata?.deviceHeight ?? null,
          capturedAt: new Date().toISOString(),
        });
      },
      () => {
        if (attachment === next) {
          attachment = null;
        }
      },
    );
    attachment = next;
    reportState("live", { targetId: tab.targetId, url: tab.url, title: tab.title });
    try {
      await next.start();
    } catch (err) {
      log.warn(`screencast attach failed: ${String(err)}`);
      next.close();
    }
  };

  let syncing = false;
  const tick = () => {
    if (syncing || finished) {
      return;
    }
    syncing = true;
    void sync().finally(() => {
      syncing = false;
    });
  };

  const heartbeat = setInterval(() => res.write(": ping\n\n"), HEARTBEAT_MS);
  const recheck = setInterval(tick, TAB_RECHECK_MS);
  // Clients reconnect; a cap keeps a forgotten tab from holding the stream forever.
  const lifetime = setTimeout(finish, MAX_STREAM_MS);
  req.on("close", finish);
  res.on("error", finish);
  tick();
}
