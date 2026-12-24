import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensurePageState } from "./pw-session.js";
import { runWithActionOutcome, withActionOutcomeViaPlaywright } from "./pw-tools-core.outcome.js";
import { redactUrl } from "./url-redact.js";

type FakeRequest = {
  method(): string;
  url(): string;
  resourceType(): string;
  failure(): { errorText: string } | null;
};

function fakeRequest(method: string, url: string, type: string, failure?: string): FakeRequest {
  return {
    method: () => method,
    url: () => url,
    resourceType: () => type,
    failure: () => (failure ? { errorText: failure } : null),
  };
}

function fakePage(startUrl: string) {
  const page = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const context = new EventEmitter();
  const mainFrame = { name: "main" };
  let url = startUrl;
  Object.assign(page, {
    url: () => url,
    setUrl: (next: string) => {
      url = next;
    },
    title: async () => "Checkout",
    isClosed: () => false,
    context: () => context,
    mainFrame: () => mainFrame,
    evaluate: async () => undefined,
    waitForLoadState: vi.fn(async () => undefined),
  });
  return { page, context, mainFrame };
}

function respond(page: EventEmitter, req: FakeRequest, status: number) {
  page.emit("response", { request: () => req, status: () => status, ok: () => status < 400 });
}

describe("redactUrl", () => {
  it("keeps origin and path but drops query strings and fragments", () => {
    expect(redactUrl("https://shop.example/pay?token=abc#x")).toBe("https://shop.example/pay?…");
    expect(redactUrl("https://shop.example/basket")).toBe("https://shop.example/basket");
    expect(redactUrl("data:text/html,hello")).toBe("data:…");
    expect(redactUrl("about:blank")).toBe("about:blank");
    expect(redactUrl("chrome-error://chromewebdata/")).toBe("chrome-error://chromewebdata/");
  });
});

describe("runWithActionOutcome", () => {
  afterEach(() => {
    delete process.env.AILLIUM_BROWSER_ACTION_OUTCOME;
  });

  it("reports navigation, failed API calls and new page errors from the action only", async () => {
    const { page, mainFrame } = fakePage("https://shop.example/basket");
    const typed = page as unknown as Page;
    ensurePageState(typed);
    // Traffic from before the action must not be reported.
    const old = fakeRequest("GET", "https://shop.example/api/old", "fetch");
    page.emit("request", old);
    respond(page, old, 500);
    page.emit("pageerror", new Error("old error"));
    await new Promise((r) => setTimeout(r, 5));

    const { result, outcome } = await runWithActionOutcome(typed, async () => {
      const post = fakeRequest("POST", "https://shop.example/api/order?session=secret", "xhr");
      page.emit("request", post);
      respond(page, post, 422);
      const image = fakeRequest("GET", "https://cdn.example/a.png", "image");
      page.emit("request", image);
      respond(page, image, 404);
      page.emit("console", {
        type: () => "error",
        text: () => "Card declined",
        location: () => ({}),
      });
      (page as unknown as { setUrl(u: string): void }).setUrl(
        "https://shop.example/checkout?step=2",
      );
      page.emit("framenavigated", mainFrame);
      return "clicked";
    });

    expect(result).toBe("clicked");
    expect(outcome.navigated).toBe(true);
    expect(outcome.url).toBe("https://shop.example/checkout?…");
    expect(outcome.title).toBe("Checkout");
    expect(outcome.failedRequests).toEqual([
      { method: "POST", url: "https://shop.example/api/order?…", status: 422 },
    ]);
    expect(outcome.errors).toEqual(["Card declined"]);
  });

  it("ignores requests aborted by a navigation and reports dialogs and new tabs", async () => {
    const { page, context, mainFrame } = fakePage("https://a.example/");
    const typed = page as unknown as Page;
    const { outcome } = await runWithActionOutcome(typed, async () => {
      const aborted = fakeRequest("GET", "https://a.example/api/poll", "fetch", "net::ERR_ABORTED");
      page.emit("request", aborted);
      page.emit("requestfailed", aborted);
      page.emit("framenavigated", mainFrame);
      context.emit("page", { url: () => "https://b.example/login?next=1" });
      page.emit("dialog", { type: () => "confirm", message: () => "Leave this page?" });
    });
    expect(outcome.failedRequests).toBeUndefined();
    expect(outcome.newTabs).toEqual(["https://b.example/login?…"]);
    expect(outcome.dialog).toEqual({ type: "confirm", message: "Leave this page?" });
    expect(outcome.title).toBeUndefined();
  });

  it("passes action errors through unchanged", async () => {
    const { page } = fakePage("https://a.example/");
    await expect(
      runWithActionOutcome(page as unknown as Page, async () => {
        throw new Error("Element is not visible");
      }),
    ).rejects.toThrow("Element is not visible");
    expect(page.listenerCount("framenavigated")).toBe(0);
    expect(page.listenerCount("dialog")).toBe(0);
  });

  it("can be switched off", async () => {
    process.env.AILLIUM_BROWSER_ACTION_OUTCOME = "off";
    const out = await withActionOutcomeViaPlaywright(
      { cdpUrl: "http://127.0.0.1:1" },
      async () => 7,
    );
    expect(out).toEqual({ result: 7 });
  });
});
