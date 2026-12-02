import { createSubsystemLogger } from "../logging/subsystem.js";

// Aillium: opt-in latency logging for the browser path (AILLIUM_BROWSER_TIMING=1).
// Kept dependency-free so low-level modules like chrome.ts can import it.

const log = createSubsystemLogger("browser").child("aillium-timing");

export function isBrowserTimingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AILLIUM_BROWSER_TIMING === "1" || env.AILLIUM_BROWSER_TIMING === "true";
}

export function logBrowserTiming(event: string, fields: Record<string, unknown>): void {
  if (!isBrowserTimingEnabled()) {
    return;
  }
  log.info(`timing ${event} ${JSON.stringify(fields)}`);
}
