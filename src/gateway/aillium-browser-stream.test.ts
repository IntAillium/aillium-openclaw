import { describe, expect, it } from "vitest";
import {
  isBrowserStreamEnabled,
  pickStreamTab,
  resolveStreamFps,
} from "./aillium-browser-stream.js";

const tab = (targetId: string, url: string, extra: Record<string, unknown> = {}) => ({
  targetId,
  url,
  title: targetId,
  type: "page",
  wsUrl: `ws://127.0.0.1:18800/devtools/page/${targetId}`,
  ...extra,
});

describe("pickStreamTab", () => {
  const tabs = [
    tab("blank", "about:blank"),
    tab("worker", "https://example.com/sw.js", { type: "service_worker" }),
    tab("site", "https://www.gov.uk/"),
    tab("other", "https://example.com/"),
  ];

  it("never swaps in another tab when one was requested", () => {
    expect(pickStreamTab(tabs, "other", "site")?.targetId).toBe("other");
    expect(pickStreamTab(tabs, "gone", "site")).toBeUndefined();
  });

  it("follows the agent's current tab", () => {
    expect(pickStreamTab(tabs, undefined, "other")?.targetId).toBe("other");
  });

  it("prefers a real page over about:blank and skips non-page targets", () => {
    expect(pickStreamTab(tabs, undefined, null)?.targetId).toBe("site");
    expect(pickStreamTab([tabs[1]], undefined, null)).toBeUndefined();
  });
});

describe("stream settings", () => {
  it("is off by default", () => {
    expect(isBrowserStreamEnabled({})).toBe(false);
    expect(isBrowserStreamEnabled({ AILLIUM_BROWSER_STREAM: "1" })).toBe(true);
  });

  it("caps the frame rate", () => {
    expect(resolveStreamFps(null, {})).toBe(8);
    expect(resolveStreamFps("60", {})).toBe(15);
    expect(resolveStreamFps("0", {})).toBe(8);
    expect(resolveStreamFps(undefined, { AILLIUM_BROWSER_STREAM_FPS: "4" })).toBe(4);
  });
});
