import { readFile, unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { grantBrowserApproval } from "../agents/tools/browser-tool.aillium-guard.js";
import { describeBrowserRuntime, warmBrowserProfile } from "../browser/aillium-browser-activity.js";
import {
  createBrowserControlContext,
  getBrowserControlState,
  startBrowserControlServiceFromConfig,
} from "../browser/control-service.js";
import {
  operatorControlSchema,
  OperatorControlError,
  runOperatorControl,
} from "../browser/operator-control.js";
import { createBrowserRouteDispatcher } from "../browser/routes/dispatcher.js";
import {
  AILLIUM_BROWSER_STREAM_PATH,
  handleAilliumBrowserStream,
} from "./aillium-browser-stream.js";
import { AILLIUM_CHROME_STATUS_PATH, sendAilliumChromeStatus } from "./aillium-chrome-bridge.js";
import { readJsonBodyOrError, sendMethodNotAllowed } from "./http-common.js";
import { getBearerToken } from "./http-utils.js";

const AILLIUM_BROWSER_CAPTURE_PATH = "/api/aillium/browser/capture";
const AILLIUM_BROWSER_APPROVAL_GRANT_PATH = "/api/aillium/browser/approval-grant";
const AILLIUM_BROWSER_OVERLAY_PATH = "/api/aillium/browser/overlay";
const AILLIUM_BROWSER_RUNTIME_PATH = "/api/aillium/browser/runtime";
const AILLIUM_BROWSER_WARM_PATH = "/api/aillium/browser/warm";
const BODY_LIMIT_BYTES = 16 * 1024;

// Aillium Core calls this after the owner approves a final browser step, so the
// agent's next attempt at that step goes through once.
const approvalGrantBodySchema = z.object({
  sessionKey: z.string().min(1).max(512),
  category: z.enum(["payment", "delete", "send", "submit", "any"]).optional(),
  ttlMs: z
    .number()
    .int()
    .min(1_000)
    .max(2 * 60 * 60_000)
    .optional(),
});

const captureBodySchema = z.object({
  profile: z.string().min(1).max(128).optional(),
  targetId: z.string().min(1).max(256).optional(),
});

// Aillium Core calls this when the owner takes over or resets a task, so the
// page shows that Aillium has let go.
const overlayBodySchema = z.object({
  state: z.enum(["control", "decision", "released", "off"]),
  message: z.string().max(500).optional(),
  profile: z.string().min(1).max(128).optional(),
  onlyIfActive: z.boolean().optional(),
});

function isCaptureNoLaunchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.AILLIUM_BROWSER_CAPTURE_NO_LAUNCH;
  return value === "1" || value === "true";
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function isAuthorized(req: IncomingMessage): boolean {
  const configuredTokens = [
    process.env.AILLIUM_RUNTIME_TOKEN,
    process.env.AILLIUM_MCP_RUNTIME_TOKEN,
    process.env.OPENCLAW_GATEWAY_TOKEN,
    process.env.MASTER_AGENT_RUNTIME_SYNC_TOKEN,
  ]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  if (configuredTokens.length === 0) {
    return false;
  }

  const runtimeToken =
    typeof req.headers["x-aillium-runtime-token"] === "string"
      ? req.headers["x-aillium-runtime-token"].trim()
      : "";
  const presented = runtimeToken || getBearerToken(req) || "";
  return configuredTokens.includes(presented);
}

async function handleApprovalGrant(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, "POST");
    return true;
  }
  if (!isAuthorized(req)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return true;
  }
  const rawBody = await readJsonBodyOrError(req, res, BODY_LIMIT_BYTES);
  if (rawBody === undefined) {
    return true;
  }
  const parsed = approvalGrantBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    sendJson(res, 400, { error: "sessionKey is required; category must be a known kind" });
    return true;
  }
  grantBrowserApproval({
    sessionKey: parsed.data.sessionKey,
    category: parsed.data.category ?? "any",
    ttlMs: parsed.data.ttlMs,
  });
  sendJson(res, 200, { ok: true });
  return true;
}

async function handleOverlay(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, "POST");
    return true;
  }
  if (!isAuthorized(req)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return true;
  }
  const rawBody = await readJsonBodyOrError(req, res, BODY_LIMIT_BYTES);
  if (rawBody === undefined) {
    return true;
  }
  const parsed = overlayBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    sendJson(res, 400, { error: "state must be control, decision, released or off" });
    return true;
  }
  try {
    const browser = await startBrowserControlServiceFromConfig();
    if (!browser) {
      sendJson(res, 200, { ok: true, applied: false, reason: "Browser control is disabled" });
      return true;
    }
    const { profile, ...body } = parsed.data;
    const dispatcher = createBrowserRouteDispatcher(createBrowserControlContext());
    const result = await dispatcher.dispatch({
      method: "POST",
      path: "/aillium/overlay",
      query: profile ? { profile } : undefined,
      body,
      signal: AbortSignal.timeout(10_000),
    });
    sendJson(res, result.status, result.body);
  } catch (error) {
    sendJson(res, 503, {
      ok: false,
      applied: false,
      error: error instanceof Error ? error.message : "Browser overlay failed",
    });
  }
  return true;
}

export async function handleAilliumBrowserRequest(
  req: IncomingMessage,
  res: ServerResponse,
  requestPath: string,
): Promise<boolean> {
  if (requestPath === AILLIUM_BROWSER_APPROVAL_GRANT_PATH) {
    return await handleApprovalGrant(req, res);
  }
  if (requestPath === AILLIUM_BROWSER_OVERLAY_PATH) {
    return await handleOverlay(req, res);
  }
  if (requestPath === AILLIUM_BROWSER_STREAM_PATH) {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, "GET");
      return true;
    }
    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return true;
    }
    await handleAilliumBrowserStream(req, res, new URL(req.url ?? "/", "http://localhost"));
    return true;
  }
  if (requestPath === AILLIUM_BROWSER_RUNTIME_PATH) {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, "GET");
      return true;
    }
    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return true;
    }
    // Status only: reads the existing state and never starts Chrome.
    sendJson(res, 200, await describeBrowserRuntime(getBrowserControlState()));
    return true;
  }
  if (requestPath === AILLIUM_BROWSER_WARM_PATH) {
    if (req.method !== "POST") {
      sendMethodNotAllowed(res, "POST");
      return true;
    }
    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return true;
    }
    // Core calls this when someone opens the live view of a running task, so
    // Chrome starts while the agent is still planning. Off unless
    // AILLIUM_BROWSER_PREWARM=1; launch limits and takeover still apply.
    const url = new URL(req.url ?? "/", "http://localhost");
    const result = await warmBrowserProfile({
      profile: url.searchParams.get("profile") ?? undefined,
      start: startBrowserControlServiceFromConfig,
      context: createBrowserControlContext,
    });
    sendJson(res, result.status, result.body);
    return true;
  }
  if (requestPath === AILLIUM_CHROME_STATUS_PATH) {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, "GET");
      return true;
    }
    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return true;
    }
    sendAilliumChromeStatus(res);
    return true;
  }
  if (
    requestPath !== AILLIUM_BROWSER_CAPTURE_PATH &&
    requestPath !== "/api/aillium/browser/control"
  ) {
    return false;
  }
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, "POST");
    return true;
  }
  if (!isAuthorized(req)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return true;
  }

  try {
    const rawBody = await readJsonBodyOrError(req, res, BODY_LIMIT_BYTES);
    if (rawBody === undefined) {
      return true;
    }
    if (requestPath === "/api/aillium/browser/control") {
      const parsed = operatorControlSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, { available: false, error: "Invalid browser control request" });
        return true;
      }
      if (!(await startBrowserControlServiceFromConfig())) {
        sendJson(res, 503, { available: false, error: "Browser control is disabled" });
        return true;
      }
      sendJson(res, 200, await runOperatorControl(createBrowserControlContext(), parsed.data));
      return true;
    }
    const body = captureBodySchema.parse(rawBody);
    const browser = await startBrowserControlServiceFromConfig();
    if (!browser) {
      sendJson(res, 503, {
        available: false,
        error: "Browser control is disabled",
      });
      return true;
    }

    const controlContext = createBrowserControlContext();
    // Aillium: with AILLIUM_BROWSER_CAPTURE_NO_LAUNCH=1 the live view never
    // starts Chrome; it reports "not running" until the agent opens a page.
    if (isCaptureNoLaunchEnabled()) {
      const reachable = await controlContext
        .forProfile(body.profile)
        .isHttpReachable(300)
        .catch(() => false);
      if (!reachable) {
        sendJson(res, 200, { available: false, running: false, error: "Browser is not running" });
        return true;
      }
    }
    const dispatcher = createBrowserRouteDispatcher(controlContext);
    const capture = await dispatcher.dispatch({
      method: "POST",
      path: "/screenshot",
      // aillium_observer: live-view captures don't count as browser use.
      query: { ...(body.profile ? { profile: body.profile } : {}), aillium_observer: "1" },
      body: {
        type: "jpeg",
        fullPage: false,
        ...(body.targetId ? { targetId: body.targetId } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (capture.status >= 400) {
      const error =
        capture.body &&
        typeof capture.body === "object" &&
        "error" in capture.body &&
        typeof capture.body.error === "string"
          ? capture.body.error
          : `Browser capture failed (${capture.status})`;
      sendJson(res, capture.status, { available: false, error });
      return true;
    }

    const result = capture.body as {
      path?: unknown;
      targetId?: unknown;
      url?: unknown;
    };
    if (typeof result.path !== "string" || !result.path) {
      sendJson(res, 502, {
        available: false,
        error: "Browser capture did not return an image",
      });
      return true;
    }
    let image: Buffer;
    try {
      image = await readFile(result.path);
    } finally {
      // The normal browser screenshot route persists media for later serving.
      // Observer frames are ephemeral and poll frequently, so remove each file
      // after reading it to prevent an unbounded media-directory backlog.
      await unlink(result.path).catch(() => undefined);
    }
    sendJson(res, 200, {
      available: true,
      dataUrl: `data:image/jpeg;base64,${image.toString("base64")}`,
      targetId: typeof result.targetId === "string" ? result.targetId : null,
      url: typeof result.url === "string" ? result.url : null,
      capturedAt: new Date().toISOString(),
    });
    return true;
  } catch (error) {
    sendJson(res, error instanceof OperatorControlError ? error.status : 503, {
      available: false,
      error:
        error instanceof OperatorControlError ? error.message : "Browser connection unavailable",
    });
    return true;
  }
}
