// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// Teams, Meet and Zoom adapters in the Aillium Bridge extension, checked against small page
// fixtures shaped like each platform's markup. Live platform pages change; these fixtures pin the
// selectors the adapters rely on so a change here is deliberate.

type Caption = { speaker: string | null; text: string };
type Snapshot = {
  platform: string;
  inCall: boolean;
  ended: boolean;
  title: string | null;
  participants: string[];
  captions: Caption[];
};
type Adapters = {
  snapshot: (platform: string, doc: Document) => Snapshot | null;
  platformForHost: (host: string, path: string) => string | null;
  lifecycle: (prev: { inCall: boolean } | null, next: { inCall: boolean } | null) => string | null;
  cleanName: (n: string) => string;
};
type Seg = { id: string; startMs: number; endMs: number; speaker: string; channel: string; text: string };

let A: Adapters;
const attribution = (await import("../../assets/chrome-extension/meetings/attribution.js")) as {
  overlap: (a: string, b: string) => number;
  mergeCaptionEvent: (
    list: Array<Record<string, unknown>>,
    ev: { id: string; speaker: string | null; text: string; at: number },
    max?: number,
  ) => Array<{ id: string; text: string; speaker: string | null; firstAt: number; lastAt: number }>;
  attributeSpeakers: (
    segs: Seg[],
    caps: Array<{ speaker: string | null; text: string; firstAt: number; lastAt: number }>,
    startedAt: number,
  ) => Seg[];
  participantsForCore: (names: string[]) => Array<{ displayName: string; role: string }>;
};
const panel = (await import("../../assets/chrome-extension/meetings/sidepanel-view.js")) as {
  view: (
    s: Record<string, unknown> | null,
    now?: number,
  ) => {
    platform: string;
    call: string;
    canRecord: boolean;
    recording: { paused: boolean; elapsed: string } | null;
    elsewhere: boolean;
    people: string[];
    captions: unknown[];
  };
  clock: (ms: number) => string;
};

beforeAll(() => {
  // platforms.js is a classic content script that sets globalThis.AilliumMeetingAdapters.
  const src = readFileSync(
    resolve(process.cwd(), "assets/chrome-extension/meetings/adapters/platforms.js"),
    "utf8",
  );
  new Function(src)();
  A = (globalThis as unknown as { AilliumMeetingAdapters: Adapters }).AilliumMeetingAdapters;
});

const page = (html: string) => new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");

describe("meeting platform adapters", () => {
  it("recognises the web clients by address", () => {
    expect(A.platformForHost("teams.microsoft.com", "/v2/")).toBe("TEAMS_WEB");
    expect(A.platformForHost("meet.google.com", "/abc-defg-hij")).toBe("GOOGLE_MEET");
    expect(A.platformForHost("app.zoom.us", "/wc/123/join")).toBe("ZOOM_WEB");
    expect(A.platformForHost("zoom.us", "/j/123")).toBeNull();
    expect(A.platformForHost("example.com", "/")).toBeNull();
  });

  it("reads a Google Meet call: in call, people and captions with speakers", () => {
    const doc = page(`
      <button aria-label="Leave call"></button>
      <div role="list">
        <div role="listitem" data-participant-id="1"><span jsname="YEtHCd">Antz Osei</span></div>
        <div role="listitem" data-participant-id="2"><span jsname="YEtHCd">Jo Bloggs (Presenter)</span></div>
        <div role="listitem" data-participant-id="3"><span jsname="YEtHCd">Antz Osei</span></div>
      </div>
      <div role="region" aria-label="Captions">
        <div class="nMcdL"><div class="NWpY1d">Jo Bloggs</div><div class="bh44bd">Can we move the launch to Friday?</div></div>
        <div class="nMcdL"><div class="NWpY1d">You</div><div class="bh44bd">Yes, Friday works.</div></div>
      </div>`);
    const s = A.snapshot("GOOGLE_MEET", doc)!;
    expect(s.inCall).toBe(true);
    expect(s.participants).toEqual(["Antz Osei", "Jo Bloggs"]);
    expect(s.captions.map((c) => [c.speaker, c.text])).toEqual([
      ["Jo Bloggs", "Can we move the launch to Friday?"],
      ["You", "Yes, Friday works."],
    ]);
  });

  it("reads a Teams call and its closed captions", () => {
    const doc = page(`
      <button id="hangup-button">Leave</button>
      <div data-tid="call-title">RehabSync weekly</div>
      <div data-tid="participantsInCall-1"><span data-tid="roster-item-name">Sam Patel (Guest)</span></div>
      <div data-tid="participantsInCall-2"><span data-tid="roster-item-name">Antz Osei</span></div>
      <div data-tid="closed-caption-message"><span data-tid="author">Sam Patel</span><span data-tid="closed-caption-text">The clinic wants twenty licences.</span></div>`);
    const s = A.snapshot("TEAMS_WEB", doc)!;
    expect(s.inCall).toBe(true);
    expect(s.title).toBe("RehabSync weekly");
    expect(s.participants).toEqual(["Sam Patel", "Antz Osei"]);
    expect(s.captions).toEqual([expect.objectContaining({ speaker: "Sam Patel", text: "The clinic wants twenty licences." })]);
  });

  it("reads a Zoom web call and notices it has ended", () => {
    const live = page(`
      <button class="footer__leave-btn">Leave</button>
      <span class="participants-item__display-name">Lee Chan</span>
      <div class="live-transcription-subtitle__item"><span class="live-transcription-subtitle__name">Lee Chan</span><span class="live-transcription-subtitle__text">Send me the proposal.</span></div>`);
    const s = A.snapshot("ZOOM_WEB", live)!;
    expect(s.inCall).toBe(true);
    expect(s.participants).toEqual(["Lee Chan"]);
    expect(s.captions[0]).toMatchObject({ speaker: "Lee Chan", text: "Send me the proposal." });
    const ended = A.snapshot("ZOOM_WEB", page(`<div class="meeting-ended">This meeting has been ended by host</div>`))!;
    expect(ended).toMatchObject({ inCall: false, ended: true, participants: [], captions: [] });
  });

  it("reports nothing it cannot see, and only reads while in a call", () => {
    const s = A.snapshot("TEAMS_WEB", page(`<div data-tid="participantsInCall-1"><span data-tid="roster-item-name">Pre-join</span></div>`))!;
    expect(s).toMatchObject({ inCall: false, participants: [], captions: [] });
    expect(A.snapshot("UNKNOWN", page(""))).toBeNull();
  });

  it("turns two readings into join and leave events", () => {
    expect(A.lifecycle(null, { inCall: true })).toBe("joined");
    expect(A.lifecycle({ inCall: true }, { inCall: true })).toBeNull();
    expect(A.lifecycle({ inCall: true }, { inCall: false })).toBe("left");
    expect(A.lifecycle({ inCall: false }, { inCall: false })).toBeNull();
  });

  it("strips platform decorations from names", () => {
    expect(A.cleanName("  Jo   Bloggs (Guest) ")).toBe("Jo Bloggs");
    expect(A.cleanName("Sam (Host) is presenting")).toBe("Sam");
  });
});

describe("speaker names from platform captions", () => {
  const start = 1_000_000;
  const seg = (id: string, startMs: number, text: string, channel = "TAB"): Seg => ({
    id,
    startMs,
    endMs: startMs + 3000,
    speaker: channel === "TAB" ? "Speaker 2" : "Speaker 1",
    channel,
    text,
  });

  it("keeps the newest text of each caption line", () => {
    const list: Array<Record<string, unknown>> = [];
    attribution.mergeCaptionEvent(list, { id: "c1", speaker: "Jo", text: "Can we", at: 1 });
    attribution.mergeCaptionEvent(list, { id: "c1", speaker: null, text: "Can we move it?", at: 5 });
    expect(list).toEqual([{ id: "c1", speaker: "Jo", text: "Can we move it?", firstAt: 1, lastAt: 5 }]);
  });

  it("names tab lines that match a nearby caption and leaves the rest alone", () => {
    const caps = [
      { speaker: "Jo Bloggs", text: "Can we move the launch to Friday?", firstAt: start + 1000, lastAt: start + 4000 },
      { speaker: "Sam Patel", text: "The clinic wants twenty licences", firstAt: start + 9000, lastAt: start + 12000 },
      { speaker: "Sam Patel", text: "Can we move the launch to Friday?", firstAt: start + 90_000, lastAt: start + 91_000 },
    ];
    const out = attribution.attributeSpeakers(
      [
        seg("a", 800, "can we move the launch to friday"),
        seg("b", 9000, "the clinic wants 20 licences"),
        seg("c", 30_000, "something nobody captioned"),
        seg("d", 1000, "can we move the launch to friday", "MIC"),
      ],
      caps,
      start,
    );
    expect(out.map((s) => s.speaker)).toEqual(["Jo Bloggs", "Sam Patel", "Speaker 2", "Speaker 1"]);
  });

  it("does nothing without named captions", () => {
    const segs = [seg("a", 0, "hello there")];
    expect(attribution.attributeSpeakers(segs, [], start)).toBe(segs);
    expect(attribution.attributeSpeakers(segs, [{ speaker: null, text: "hello there", firstAt: start, lastAt: start }], start)).toBe(segs);
  });

  it("sends participant names to Core as attendees", () => {
    expect(attribution.participantsForCore(["Jo", " ", "Sam"])).toEqual([
      { displayName: "Jo", role: "ATTENDEE" },
      { displayName: "Sam", role: "ATTENDEE" },
    ]);
  });
});

describe("meeting side panel", () => {
  const now = 10_000_000;
  it("explains a tab that is not a meeting", () => {
    const v = panel.view({ tab: null, recording: null, meeting: null, tabId: 1 }, now);
    expect(v).toMatchObject({ platform: "", canRecord: false, recording: null, people: [] });
    expect(v.call).toMatch(/Not a Teams, Meet or Zoom call/);
  });

  it("offers recording in a call and shows people and captions", () => {
    const tab = { platform: "GOOGLE_MEET", inCall: true, joinedAt: now - 65_000, participants: ["Jo"], captions: [{ speaker: "Jo", text: "hi" }] };
    const v = panel.view({ tab, recording: null, meeting: null, tabId: 1 }, now);
    expect(v).toMatchObject({ platform: "Google Meet", canRecord: true, people: ["Jo"], call: "In the call for 1:05." });
    expect(v.captions).toHaveLength(1);
  });

  it("shows this tab's recording, or that another tab is recording", () => {
    const tab = { platform: "TEAMS_WEB", inCall: true, joinedAt: now, participants: [], captions: [] };
    const recording = { meetingId: "m", paused: false, startedAt: now - 3_725_000 };
    const here = panel.view({ tab, recording, meeting: { id: "m", tabId: 1 }, tabId: 1 }, now);
    expect(here.recording).toEqual({ paused: false, elapsed: "1:02:05" });
    expect(here.canRecord).toBe(false);
    const other = panel.view({ tab, recording, meeting: { id: "m", tabId: 2 }, tabId: 1 }, now);
    expect(other).toMatchObject({ recording: null, elsewhere: true });
  });
});
