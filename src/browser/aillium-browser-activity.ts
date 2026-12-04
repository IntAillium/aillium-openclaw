import { BrowserError } from "./errors.js";
import { readdir, readFile } from "node:fs/promises";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { logBrowserTiming } from "./aillium-browser-timing.js";
import { activeOperatorLease, withBrowserProfileLock } from "./operator-control.js";
import type { BrowserRouteContext, BrowserServerState } from "./server-context.types.js";

// Aillium: per-profile activity tracking, live-stream viewer counts and the
// optional idle shutdown of managed Chrome. Everything here is opt-in through
// environment flags so the default OpenClaw behavior is unchanged.

const log = createSubsystemLogger("browser").child("aillium-activity");

const lastActivity = new Map<string, number>();
const streamViewers = new Map<string, number>();

const IDLE_CHECK_INTERVAL_MS = 30_000;
const MIN_IDLE_STOP_MS = 60_000;

/** Record that an agent or operator used this profile's browser. */
export function noteBrowserActivity(profile: string, now = Date.now()): void {
  lastActivity.set(profile, now);
}

export function lastBrowserActivity(profile: string): number | undefined {
  return lastActivity.get(profile);
}

/** Track live-view subscribers; returns a release function. */
export function addBrowserStreamViewer(profile: string): () => void {
  streamViewers.set(profile, (streamViewers.get(profile) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const next = (streamViewers.get(profile) ?? 1) - 1;
    if (next <= 0) {
      streamViewers.delete(profile);
    } else {
      streamViewers.set(profile, next);
    }
  };
}

export function browserStreamViewerCount(profile: string): number {
  return streamViewers.get(profile) ?? 0;
}

/** AILLIUM_BROWSER_IDLE_STOP_MS; unset or 0 disables idle shutdown. */
export function resolveIdleStopMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.AILLIUM_BROWSER_IDLE_STOP_MS ?? "");
  if (!Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.max(MIN_IDLE_STOP_MS, Math.floor(raw));
}

/**
 * Which managed profiles have been idle long enough to stop. A profile is never
 * stopped while an operator holds control or someone is watching the live view.
 */
export function selectIdleProfiles(params: {
  state: Pick<BrowserServerState, "profiles">;
  idleStopMs: number;
  now?: number;
}): string[] {
  const now = params.now ?? Date.now();
  const idle: string[] = [];
  for (const [name, runtime] of params.state.profiles) {
    const running = runtime.running;
    if (!running) {
      continue;
    }
    if (activeOperatorLease(name) || browserStreamViewerCount(name) > 0) {
      continue;
    }
    // A browser nobody has touched since launch counts from its start time.
    const last = Math.max(lastActivity.get(name) ?? 0, running.startedAt ?? 0);
    if (now - last >= params.idleStopMs) {
      idle.push(name);
    }
  }
  return idle;
}

type ReaperSource = {
  getState: () => BrowserServerState | null;
  createContext: () => BrowserRouteContext;
};

let reaper: ReturnType<typeof setInterval> | null = null;
const reaperSources: ReaperSource[] = [];

function reapIdleProfiles(source: ReaperSource, idleStopMs: number): void {
  const state = source.getState();
  if (!state) {
    return;
  }
  for (const name of selectIdleProfiles({ state, idleStopMs })) {
    // Take the profile lock so an agent action in flight finishes first, then
    // re-check inside the lock in case activity arrived while waiting.
    void withBrowserProfileLock(name, async () => {
      const again = source.getState();
      if (!again || !selectIdleProfiles({ state: again, idleStopMs }).includes(name)) {
        return;
      }
      const started = Date.now();
      const result = await source.createContext().forProfile(name).stopRunningBrowser();
      if (result.stopped) {
        log.info(`stopped idle browser profile "${name}"`);
        logBrowserTiming("idle_stop", { profile: name, ms: Date.now() - started });
      }
    }).catch((err) => {
      log.warn(`idle stop failed for "${name}": ${String(err)}`);
    });
  }
}

/**
 * Register a browser runtime with the idle reaper. A no-op unless
 * AILLIUM_BROWSER_IDLE_STOP_MS is set. Both the in-process control service and
 * the loopback control server register, since each owns its own state.
 */
export function startBrowserIdleReaper(source: ReaperSource): void {
  const idleStopMs = resolveIdleStopMs();
  if (!idleStopMs) {
    return;
  }
  reaperSources.push(source);
  if (reaper) {
    return;
  }
  log.info(`idle shutdown on: Chrome stops after ${Math.round(idleStopMs / 1000)} s unused`);
  reaper = setInterval(() => {
    for (const item of reaperSources) {
      reapIdleProfiles(item, idleStopMs);
    }
  }, IDLE_CHECK_INTERVAL_MS);
  reaper.unref?.();
}

export function stopBrowserIdleReaper(): void {
  if (reaper) {
    clearInterval(reaper);
    reaper = null;
  }
  reaperSources.length = 0;
}

/** Test hook. */
export function resetBrowserActivityForTests(): void {
  lastActivity.clear();
  streamViewers.clear();
  stopBrowserIdleReaper();
}

// Aillium: launch admission for the cloud browser on a small VPS. Two limits,
// both opt-in so default OpenClaw behavior is unchanged:
//   AILLIUM_BROWSER_MAX_RUNNING      how many managed Chromes may run at once
//   AILLIUM_BROWSER_MIN_AVAILABLE_MIB refuse a new launch below this much free RAM
// A running browser is never killed to make room; the new launch waits instead.

/** 503: the request is fine, the server just can't take it right now. */
export class BrowserAdmissionError extends BrowserError {
  constructor(message: string) {
    super(message, 503);
    this.name = "BrowserAdmissionError";
  }
}

export function resolveBrowserAdmission(env: NodeJS.ProcessEnv = process.env) {
  const int = (raw: string | undefined) => {
    const value = Number(raw ?? "");
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  };
  return {
    maxRunning: int(env.AILLIUM_BROWSER_MAX_RUNNING),
    minAvailableMiB: int(env.AILLIUM_BROWSER_MIN_AVAILABLE_MIB),
  };
}

/** MemAvailable from /proc/meminfo in MiB, or null where it can't be read. */
export async function readAvailableMemoryMiB(
  read: (file: string) => Promise<string> = (file) => readFile(file, "utf8"),
): Promise<number | null> {
  try {
    const kib = Number((await read("/proc/meminfo")).match(/^MemAvailable:\s+(\d+)/m)?.[1]);
    return Number.isFinite(kib) ? Math.floor(kib / 1024) : null;
  } catch {
    return null;
  }
}

export async function assertBrowserLaunchAdmitted(params: {
  state: Pick<BrowserServerState, "profiles">;
  profile: string;
  env?: NodeJS.ProcessEnv;
  availableMiB?: () => Promise<number | null>;
}): Promise<void> {
  const policy = resolveBrowserAdmission(params.env);
  if (policy.maxRunning) {
    const running = [...params.state.profiles]
      .filter(([name, runtime]) => name !== params.profile && runtime.running)
      .map(([name]) => name);
    if (running.length >= policy.maxRunning) {
      logBrowserTiming("launch_refused", { profile: params.profile, reason: "max_running" });
      throw new BrowserAdmissionError(
        `The cloud browser is busy with another task (${running.length} of ${policy.maxRunning} running). Try again when it finishes.`,
      );
    }
  }
  if (policy.minAvailableMiB) {
    const available = await (params.availableMiB ?? readAvailableMemoryMiB)();
    if (available !== null && available < policy.minAvailableMiB) {
      logBrowserTiming("launch_refused", { profile: params.profile, reason: "memory", available });
      throw new BrowserAdmissionError(
        `The server is short of memory (${available} MiB free), so the cloud browser can't start right now. Try again shortly.`,
      );
    }
  }
}

// Aillium: runtime status for the portal's infrastructure view. Reads only;
// never starts Chrome.

/** Proportional memory (PSS) of a process and all its descendants, in MiB. */
export async function processTreeMemoryMiB(rootPid: number): Promise<number | null> {
  try {
    const parents = new Map<number, number>();
    for (const entry of await readdir("/proc")) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }
      const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "");
      // Field 4 (ppid) follows the ")" that closes the command name.
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (Number.isFinite(ppid)) {
        parents.set(Number(entry), ppid);
      }
    }
    const tree = new Set([rootPid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [pid, ppid] of parents) {
        if (!tree.has(pid) && tree.has(ppid)) {
          tree.add(pid);
          grew = true;
        }
      }
    }
    let kib = 0;
    for (const pid of tree) {
      const rollup = await readFile(`/proc/${pid}/smaps_rollup`, "utf8").catch(() => "");
      kib += Number(rollup.match(/^Pss:\s+(\d+)/m)?.[1] ?? 0);
    }
    return kib ? Math.round(kib / 1024) : null;
  } catch {
    return null;
  }
}

export async function describeBrowserRuntime(
  state: Pick<BrowserServerState, "profiles"> | null,
  env: NodeJS.ProcessEnv = process.env,
) {
  const now = Date.now();
  const profiles = [] as Array<{
    name: string;
    running: boolean;
    engine: string | null;
    startedAt: number | null;
    idleMs: number | null;
    viewers: number;
    operatorControl: boolean;
    memoryMiB: number | null;
  }>;
  for (const [name, runtime] of state?.profiles ?? []) {
    const running = runtime.running;
    const last = Math.max(lastActivity.get(name) ?? 0, running?.startedAt ?? 0);
    profiles.push({
      name,
      running: Boolean(running),
      engine: running
        ? /headless[-_]shell/i.test(running.exe.path)
          ? "chrome-headless-shell"
          : running.exe.kind
        : null,
      startedAt: running?.startedAt ?? null,
      idleMs: running && last ? now - last : null,
      viewers: browserStreamViewerCount(name),
      operatorControl: Boolean(activeOperatorLease(name)),
      memoryMiB: running && running.pid > 0 ? await processTreeMemoryMiB(running.pid) : null,
    });
  }
  return {
    profiles,
    running: profiles.filter((profile) => profile.running).length,
    limits: { ...resolveBrowserAdmission(env), idleStopMs: resolveIdleStopMs(env) },
    streaming: env.AILLIUM_BROWSER_STREAM === "1" || env.AILLIUM_BROWSER_STREAM === "true",
    availableMemoryMiB: await readAvailableMemoryMiB(),
  };
}

// Aillium: pre-warm. When someone opens the live view of a running task, Core
// asks for Chrome to start while the agent is still planning, so the agent's
// first browser step does not also pay the launch. Off unless
// AILLIUM_BROWSER_PREWARM=1. Launch limits still apply (a refusal is reported,
// not retried), a takeover in progress is left alone, and an unused browser is
// stopped by the idle reaper as usual.

export function isBrowserPrewarmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.AILLIUM_BROWSER_PREWARM?.trim().toLowerCase();
  return value === "1" || value === "true";
}

type WarmProfileContext = {
  profile: { name: string };
  isHttpReachable: (timeoutMs?: number) => Promise<boolean>;
  ensureBrowserAvailable: () => Promise<void>;
};

export async function warmBrowserProfile(params: {
  profile?: string;
  start: () => Promise<unknown>;
  context: () => { forProfile: (name?: string) => WarmProfileContext };
  env?: NodeJS.ProcessEnv;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!isBrowserPrewarmEnabled(params.env)) {
    return { status: 200, body: { state: "disabled" } };
  }
  if (!(await params.start())) {
    return { status: 503, body: { state: "unavailable", error: "Browser control is disabled" } };
  }
  let profile: WarmProfileContext;
  try {
    profile = params.context().forProfile(params.profile);
  } catch {
    return { status: 404, body: { state: "unknown_profile" } };
  }
  const name = profile.profile.name;
  if (activeOperatorLease(name)) {
    return { status: 200, body: { state: "operator_control", profile: name } };
  }
  if (await profile.isHttpReachable(300).catch(() => false)) {
    return { status: 200, body: { state: "running", profile: name } };
  }
  const started = Date.now();
  try {
    await profile.ensureBrowserAvailable();
  } catch (err) {
    if (err instanceof BrowserAdmissionError) {
      return { status: 200, body: { state: "deferred", profile: name, reason: err.message } };
    }
    log.warn(`browser pre-warm failed for ${name}: ${String(err)}`);
    return { status: 502, body: { state: "failed", profile: name } };
  }
  const ms = Date.now() - started;
  logBrowserTiming("prewarm", { profile: name, ms });
  noteBrowserActivity(name);
  return { status: 200, body: { state: "started", profile: name, ms } };
}
