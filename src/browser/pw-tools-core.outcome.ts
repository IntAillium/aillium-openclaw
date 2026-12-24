import type { Frame, Page } from "playwright-core";
import { ensurePageState, getPageForTargetId } from "./pw-session.js";
import { redactUrl } from "./url-redact.js";

export { redactUrl };

/**
 * Aillium: what an action did to the page, reported back with the action.
 *
 * Modeled on how Chrome DevTools for agents (chrome-devtools-mcp) handles
 * clicks: after an input action it waits briefly for a navigation to start,
 * waits for the page to settle, and tells the agent what changed. Before this,
 * a click answered with the URL from *before* the click, so the agent had to
 * take a fresh snapshot or screenshot just to learn whether anything happened,
 * and it never saw a form that failed with a 4xx/5xx response.
 *
 * Only metadata is reported: URLs lose their query string and fragment (they
 * can carry tokens), request and response bodies are never read, and error
 * text is short and capped.
 */
export type BrowserActionOutcome = {
  /** Page URL after the action settled (query string and fragment removed). */
  url: string;
  title?: string;
  /** The main frame loaded a new document because of the action. */
  navigated: boolean;
  /** Tabs or popups the action opened. */
  newTabs?: string[];
  /** A JavaScript dialog (alert/confirm/prompt) opened; use action=dialog. */
  dialog?: { type: string; message: string };
  /** Page and API requests from the action that failed or got a 4xx/5xx. */
  failedRequests?: Array<{ method: string; url: string; status?: number; failure?: string }>;
  /** Uncaught page errors and console errors logged after the action. */
  errors?: string[];
  /** How long the wait for the page to settle took. */
  settledMs: number;
};

const EXPECT_NAVIGATION_MS = 150;
const NAVIGATION_TIMEOUT_MS = 3_000;
const STABLE_DOM_QUIET_MS = 150;
const STABLE_DOM_TIMEOUT_MS = 2_000;
const PENDING_REQUESTS_MS = 3_000;
const MAX_LISTED = 5;
const MAX_TEXT = 200;
const RELEVANT_REQUEST_TYPES = new Set(["document", "xhr", "fetch"]);

export function isActionOutcomeEnabled(): boolean {
  const flag = process.env.AILLIUM_BROWSER_ACTION_OUTCOME?.trim().toLowerCase();
  return !(flag === "0" || flag === "off" || flag === "false");
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT)}…` : flat;
}

function requestNumber(id: string): number {
  const n = Number.parseInt(id.replace(/^r/, ""), 10);
  return Number.isFinite(n) ? n : 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Runs in the page. Kept as a string so bundler helpers (such as esbuild's
// __name) never get injected into code that executes in the browser.
const STABLE_DOM_SCRIPT = `new Promise((resolve) => {
  const root = document.body || document.documentElement;
  if (!root) { resolve(); return; }
  let timer;
  const done = () => { observer.disconnect(); clearTimeout(cap); clearTimeout(timer); resolve(); };
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, ${STABLE_DOM_QUIET_MS}); });
  const cap = setTimeout(done, ${STABLE_DOM_TIMEOUT_MS});
  observer.observe(root, { childList: true, subtree: true, attributes: true });
  timer = setTimeout(done, ${STABLE_DOM_QUIET_MS});
})`;

/** Resolves once the DOM has had no mutations for a short while, or after the cap. */
async function waitForStableDom(page: Page): Promise<void> {
  const settle = page.evaluate(STABLE_DOM_SCRIPT).catch(() => undefined);
  // A dialog pauses the renderer, so never wait on the page longer than the cap.
  await Promise.race([settle, sleep(STABLE_DOM_TIMEOUT_MS + 250)]);
}

/**
 * Waits (until `deadline`) for page/API requests started by the action to
 * finish. Returns true when there were any to wait for.
 */
async function waitForPendingRequests(
  state: ReturnType<typeof ensurePageState>,
  firstRequest: number,
  deadline: number,
): Promise<boolean> {
  const pending = () =>
    state.requests.filter(
      (r) =>
        requestNumber(r.id) >= firstRequest &&
        (!r.resourceType || RELEVANT_REQUEST_TYPES.has(r.resourceType)) &&
        r.status === undefined &&
        !r.failureText,
    ).length;
  if (pending() === 0) {
    return false;
  }
  while (pending() > 0 && Date.now() < deadline) {
    await sleep(50);
  }
  return true;
}

/**
 * Run an input action and report what it did. The action's own result and
 * errors pass through unchanged; the outcome is best-effort and never throws.
 */
export async function runWithActionOutcome<T>(
  page: Page,
  action: () => Promise<T>,
): Promise<{ result: T; outcome: BrowserActionOutcome }> {
  const state = ensurePageState(page);
  const startedAt = new Date().toISOString();
  const firstRequest = state.nextRequestId + 1;
  let navigated = false;
  let dialog: BrowserActionOutcome["dialog"];
  const newTabs: Page[] = [];

  const onNavigated = (frame: Frame) => {
    if (frame === page.mainFrame()) {
      navigated = true;
    }
  };
  // Listen without handling: an armed dialog hook (action=dialog) still decides.
  const onDialog = (d: { type(): string; message(): string }) => {
    dialog = { type: d.type(), message: clip(d.message()) };
  };
  const onPage = (p: Page) => {
    newTabs.push(p);
  };
  const context = page.context();
  page.on("framenavigated", onNavigated);
  page.on("dialog", onDialog);
  context.on("page", onPage);

  const settleStart = { at: 0 };
  try {
    const result = await action();
    settleStart.at = Date.now();
    try {
      await sleep(EXPECT_NAVIGATION_MS);
      if (navigated && !dialog) {
        await page
          .waitForLoadState("domcontentloaded", { timeout: NAVIGATION_TIMEOUT_MS })
          .catch(() => undefined);
      }
      if (!dialog && !page.isClosed()) {
        await waitForStableDom(page);
        // A form that posts and then updates the page: wait for the API call
        // the action started, then let the page apply its response.
        if (
          await waitForPendingRequests(state, firstRequest, settleStart.at + PENDING_REQUESTS_MS)
        ) {
          await waitForStableDom(page);
        }
      }
    } catch {
      // Settling is best-effort; the action itself already succeeded.
    }
    const outcome = await collectOutcome({
      page,
      state,
      startedAt,
      firstRequest,
      navigated,
      dialog,
      newTabs,
      settledMs: Date.now() - settleStart.at,
    });
    return { result, outcome };
  } finally {
    page.off("framenavigated", onNavigated);
    page.off("dialog", onDialog);
    context.off("page", onPage);
  }
}

async function collectOutcome(params: {
  page: Page;
  state: ReturnType<typeof ensurePageState>;
  startedAt: string;
  firstRequest: number;
  navigated: boolean;
  dialog: BrowserActionOutcome["dialog"];
  newTabs: Page[];
  settledMs: number;
}): Promise<BrowserActionOutcome> {
  const { page, state, startedAt, firstRequest, navigated, dialog } = params;
  const outcome: BrowserActionOutcome = {
    url: page.isClosed() ? "" : redactUrl(page.url()),
    navigated,
    settledMs: params.settledMs,
  };
  if (!page.isClosed() && !dialog) {
    const title = await Promise.race([page.title().catch(() => ""), sleep(500).then(() => "")]);
    if (title) {
      outcome.title = clip(title);
    }
  }
  if (dialog) {
    outcome.dialog = dialog;
  }
  if (params.newTabs.length > 0) {
    outcome.newTabs = params.newTabs.slice(0, MAX_LISTED).map((p) => redactUrl(p.url()));
  }

  const failed = state.requests
    .filter((r) => requestNumber(r.id) >= firstRequest)
    .filter((r) => !r.resourceType || RELEVANT_REQUEST_TYPES.has(r.resourceType))
    .filter((r) => {
      if (typeof r.status === "number" && r.status >= 400) {
        return true;
      }
      // A navigation cancels in-flight requests; those aborts are expected noise.
      return Boolean(r.failureText) && !(navigated && /ERR_ABORTED/i.test(r.failureText ?? ""));
    })
    .slice(-MAX_LISTED)
    .map((r) => ({
      method: r.method,
      url: redactUrl(r.url),
      ...(typeof r.status === "number" ? { status: r.status } : {}),
      ...(r.failureText ? { failure: clip(r.failureText) } : {}),
    }));
  if (failed.length > 0) {
    outcome.failedRequests = failed;
  }

  const errors = [
    ...state.errors.filter((e) => e.timestamp >= startedAt).map((e) => e.message),
    ...state.console
      .filter((m) => m.type === "error" && m.timestamp >= startedAt)
      .map((m) => m.text),
  ]
    .map(clip)
    .filter(Boolean);
  if (errors.length > 0) {
    outcome.errors = [...new Set(errors)].slice(0, MAX_LISTED);
  }
  return outcome;
}

/** Route helper: run `action` against the tab and report what it did. */
export async function withActionOutcomeViaPlaywright<T>(
  opts: { cdpUrl: string; targetId?: string },
  action: () => Promise<T>,
): Promise<{ result: T; outcome?: BrowserActionOutcome }> {
  if (!isActionOutcomeEnabled()) {
    return { result: await action() };
  }
  let page: Page;
  try {
    page = await getPageForTargetId(opts);
  } catch {
    return { result: await action() };
  }
  return await runWithActionOutcome(page, action);
}
