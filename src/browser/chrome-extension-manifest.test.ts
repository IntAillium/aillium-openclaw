import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type ExtensionManifest = {
  name?: string;
  version?: string;
  background?: { service_worker?: string; type?: string };
  permissions?: string[];
  host_permissions?: string[];
  content_scripts?: Array<{ matches?: string[]; js?: string[] }>;
};

function readManifest(): ExtensionManifest {
  const path = resolve(process.cwd(), "assets/chrome-extension/manifest.json");
  return JSON.parse(readFileSync(path, "utf8")) as ExtensionManifest;
}

describe("chrome extension manifest", () => {
  it("names the extension Aillium Bridge and registers the portal bridge", () => {
    const manifest = readManifest();
    expect(manifest.name).toBe("Aillium Bridge");
    expect(manifest.version).toBe("0.5.0");
    const scripts = manifest.content_scripts ?? [];
    expect(scripts.some((entry) => entry.js?.includes("portal-bridge.js"))).toBe(true);
    expect(manifest.host_permissions).toContain("https://*.aillium.cloud/*");
    expect(manifest.host_permissions).not.toContain("<all_urls>");
  });

  it("keeps background worker configured as module", () => {
    const manifest = readManifest();
    expect(manifest.background?.service_worker).toBe("background.js");
    expect(manifest.background?.type).toBe("module");
  });

  it("includes resilience permissions", () => {
    const permissions = readManifest().permissions ?? [];
    expect(permissions).toContain("alarms");
    expect(permissions).toContain("webNavigation");
    expect(permissions).toContain("storage");
    expect(permissions).toContain("debugger");
  });

  it("can group Aillium's tabs and offer Stop on the toolbar icon", () => {
    const permissions = readManifest().permissions ?? [];
    expect(permissions).toContain("tabGroups");
    expect(permissions).toContain("contextMenus");
  });
});
