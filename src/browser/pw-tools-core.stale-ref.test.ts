import { describe, expect, it } from "vitest";
import { liveRefLocator } from "./pw-tools-core.interactions.js";

const pageWith = (counts: number[]) => {
  let calls = 0;
  return {
    locator: () => ({ count: async () => counts[Math.min(calls++, counts.length - 1)] }),
  } as never;
};

describe("stale element refs", () => {
  it("fails within the grace period instead of the 8 s interaction timeout", async () => {
    const started = Date.now();
    await expect(liveRefLocator(pageWith([0]), "aria-ghost-1", 300)).rejects.toThrow(/no longer on the page/);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("waits briefly for an element that is re-rendering", async () => {
    const locator = await liveRefLocator(pageWith([0, 0, 1]), "aria-ghost-2", 1_000);
    expect(await (locator as { count: () => Promise<number> }).count()).toBe(1);
  });
});
