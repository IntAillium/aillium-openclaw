import { noteBrowserActivity } from "../aillium-browser-activity.js";
import {
  activeOperatorLease,
  agentRefsStale,
  noteAgentSnapshot,
  withBrowserProfileLock,
} from "../operator-control.js";
import type { BrowserRouteContext } from "../server-context.js";
import { registerBrowserAgentRoutes } from "./agent.js";
import { registerBrowserAilliumRoutes } from "./aillium.js";
import { registerBrowserBasicRoutes } from "./basic.js";
import { registerBrowserTabRoutes } from "./tabs.js";
import type { BrowserRouteRegistrar } from "./types.js";

const TAKEOVER_MESSAGE =
  "A person has taken control of this browser (for example to sign in). Do not retry now; wait until they hand control back, then take a fresh snapshot.";

const OBSERVATION_READS = new Set([
  "/snapshot",
  "/console",
  "/errors",
  "/requests",
  "/cookies",
  "/storage/:kind",
]);

export function registerBrowserRoutes(app: BrowserRouteRegistrar, ctx: BrowserRouteContext) {
  const guarded: BrowserRouteRegistrar = {
    // Reads that let the agent see page content or browser state are paused
    // while a person has control (passwords, MFA codes). Status reads stay open.
    get: (path, handler) =>
      OBSERVATION_READS.has(path)
        ? app.get(path, async (req, res) => {
            let profile: string;
            try {
              profile = ctx.forProfile(
                typeof req.query.profile === "string" ? req.query.profile : undefined,
              ).profile.name;
            } catch {
              await handler(req, res);
              return;
            }
            if (activeOperatorLease(profile)) {
              res.status(409).json({ error: TAKEOVER_MESSAGE });
              return;
            }
            if (path === "/snapshot") {
              noteAgentSnapshot(profile);
            }
            await handler(req, res);
          })
        : app.get(path, handler),
    post: (path, handler) =>
      app.post(path, async (req, res) => {
        let profile: string;
        try {
          profile = ctx.forProfile(
            typeof req.query.profile === "string" ? req.query.profile : undefined,
          ).profile.name;
        } catch {
          await handler(req, res);
          return;
        }
        // Live-view captures don't count as use, so watching an idle browser
        // doesn't keep it running forever.
        if (req.query.aillium_observer !== "1") {
          noteBrowserActivity(profile);
        }
        await withBrowserProfileLock(profile, async () => {
          const observer = req.query.aillium_observer === "1";
          // Only the person's own live view may capture frames during takeover.
          if (activeOperatorLease(profile) && !(observer && path === "/screenshot")) {
            res.status(409).json({ error: TAKEOVER_MESSAGE });
            return;
          }
          // Refs from before a takeover may point at the wrong element now.
          if (!observer && path === "/act" && agentRefsStale(profile)) {
            res.status(409).json({
              error:
                "The person who had control changed this page. Take a fresh snapshot before acting.",
            });
            return;
          }
          await handler(req, res);
        });
      }),
    delete: (path, handler) =>
      app.delete(path, async (req, res) => {
        const profile =
          req.params.name ||
          ctx.forProfile(typeof req.query.profile === "string" ? req.query.profile : undefined)
            .profile.name;
        noteBrowserActivity(profile);
        await withBrowserProfileLock(profile, async () => {
          if (activeOperatorLease(profile)) {
            res.status(409).json({ error: "Browser is under operator control." });
            return;
          }
          await handler(req, res);
        });
      }),
  };
  registerBrowserBasicRoutes(guarded, ctx);
  registerBrowserTabRoutes(guarded, ctx);
  registerBrowserAgentRoutes(guarded, ctx);
  registerBrowserAilliumRoutes(guarded, ctx);
}
