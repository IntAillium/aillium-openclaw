import { describe, expect, it } from "vitest";

// Meeting voice modes Bridge reports to the portal: only what is installed on this machine.
const voice = (await import("../../assets/chrome-extension/meetings/voice-modes.js")) as {
  summariseVoiceModes: (input: { hear: boolean; talk: boolean }) => { light: boolean };
};

describe("Bridge meeting voice modes", () => {
  it("offers Light only with both Whisper and Kokoro installed", () => {
    expect(voice.summariseVoiceModes({ hear: true, talk: true }).light).toBe(true);
    expect(voice.summariseVoiceModes({ hear: true, talk: false }).light).toBe(false);
    expect(voice.summariseVoiceModes({ hear: false, talk: true }).light).toBe(false);
  });
});
