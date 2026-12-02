import { describe, expect, it } from "vitest";

// Pure parts of Aillium Meetings in the Chrome extension. The ONNX speech engine is checked
// against the sherpa-onnx reference separately (it needs model files; see meetings/README.md).

type Segment = {
  id: string;
  startMs: number;
  endMs: number;
  speaker: string;
  channel: string;
  text: string;
  flags?: string[];
};
type Entry = {
  id: string;
  role: string;
  profile?: string;
  languages: string;
  minMemoryMb: number;
  files: Array<{ bytes: number }>;
  benchmark: { rtf: number | null } | null;
};
type Device = {
  memoryMb: number;
  cores: number;
  storageMb: number;
  batteryPercent: number | null;
  charging: boolean | null;
  thermal: string | null;
  measuredRtf: number | null;
  language: string | null;
};

const asr = (await import("../../assets/chrome-extension/meetings/local-asr.js")) as {
  speechRegions: (
    p: { probs: Float32Array; windowMs: number },
    o?: Record<string, number>,
  ) => Array<[number, number]>;
  energyProbabilities: (s: Float32Array) => { probs: Float32Array; windowMs: number };
  onnxMetadata: (b: Uint8Array) => Record<string, string>;
  melFilters: (n: number) => Float32Array;
  logMel: (s: Float32Array, n: number) => Float32Array;
  applyVocabularyTerms: (text: string, terms: string[]) => string;
};
const transcript = (await import("../../assets/chrome-extension/meetings/transcript.js")) as {
  mergeChannels: (s: Segment[]) => Segment[];
  speakerFor: (c: string) => string;
};
const models = (await import("../../assets/chrome-extension/meetings/models.js")) as {
  chooseModel: (
    e: Entry[],
    d: Device,
    r?: string,
    max?: string,
  ) => { live: Entry | null; deferred: Entry | null; reason: string | null };
  runsInChrome: (e: { id: string; role: string }) => boolean;
  resolveModelDownloadTargets: (
    entry: { id: string; source: { baseUrl: string } },
    file: { name: string; path: string },
    conn?: { paired?: boolean; pairingCode?: string; api?: string },
  ) => Array<{ url: string; headers: Record<string, string>; proxied: boolean }>;
};
const api = (await import("../../assets/chrome-extension/meetings/api.js")) as {
  platformFor: (url: string) => string;
  validApi: (v: string) => string;
};

describe("meeting speech regions", () => {
  it("splits on silence and never returns a region longer than one Whisper window", () => {
    const windowMs = 32;
    const probs = new Float32Array(3000); // 96 s
    probs.fill(1, 0, 300); // 9.6 s speech
    probs.fill(1, 400, 2900); // 80 s of continuous speech
    const regions = asr.speechRegions({ probs, windowMs }, { padMs: 0 });
    expect(regions[0][0]).toBe(0);
    expect(regions[0][1]).toBeCloseTo(9600, -2);
    for (const [s, e] of regions) expect(e - s).toBeLessThanOrEqual(28000);
    expect(regions.length).toBeGreaterThanOrEqual(4);
  });

  it("finds speech by energy when no VAD model is installed", () => {
    const s = new Float32Array(16000 * 4);
    for (let i = 16000; i < 32000; i++) s[i] = Math.sin(i / 5) * 0.3;
    const regions = asr.speechRegions(asr.energyProbabilities(s), { padMs: 0 });
    expect(regions).toHaveLength(1);
    expect(regions[0][0]).toBeGreaterThan(900);
    expect(regions[0][1]).toBeLessThan(2100);
  });
});

describe("whisper features", () => {
  it("builds slaney mel filters that cover the spectrum", () => {
    const f = asr.melFilters(80);
    expect(f.length).toBe(80 * 201);
    expect(Math.max(...f)).toBeGreaterThan(0);
  });

  it("produces 3000 normalised frames for any input up to 30 s", () => {
    const mel = asr.logMel(new Float32Array(16000), 80);
    expect(mel.length).toBe(80 * 3000);
    for (const v of mel.subarray(0, 100)) expect(Number.isFinite(v)).toBe(true);
  });

  it("reads ONNX metadata_props without a protobuf library", () => {
    // ModelProto { metadata_props (14): { key (1): "sot", value (2): "50258" } }
    const enc = new TextEncoder();
    const kv = [0x0a, 3, ...enc.encode("sot"), 0x12, 5, ...enc.encode("50258")];
    const bytes = new Uint8Array([0x08, 7, 0x72, kv.length, ...kv]);
    expect(asr.onnxMetadata(bytes)).toEqual({ sot: "50258" });
  });
});

describe("channel merge", () => {
  it("drops microphone echo of tab audio and flags overlapping speakers", () => {
    const out = transcript.mergeChannels([
      {
        id: "t1",
        startMs: 1000,
        endMs: 4000,
        speaker: "Speaker 2",
        channel: "TAB",
        text: "We have set aside eighteen thousand pounds.",
      },
      {
        id: "m1",
        startMs: 1300,
        endMs: 4100,
        speaker: "Speaker 1",
        channel: "MIC",
        text: "We have set aside eighteen thousand pounds",
      },
      {
        id: "m2",
        startMs: 3500,
        endMs: 6000,
        speaker: "Speaker 1",
        channel: "MIC",
        text: "Is that approved?",
      },
    ]);
    expect(out.map((s) => s.id)).toEqual(["t1", "m2"]);
    expect(out[1].flags).toContain("OVERLAP");
    expect(transcript.speakerFor("TAB")).toBe("Speaker 2");
  });
});

describe("model choice in Chrome", () => {
  const entry = (id: string, profile: string, mb: number, rtf: number): Entry => ({
    id,
    role: "asr",
    profile,
    languages: "multilingual",
    minMemoryMb: mb,
    files: [{ bytes: mb * 1048576 }],
    benchmark: { rtf },
  });
  const cat = [
    entry("whisper-tiny", "BATTERY_SAVER", 300, 0.085),
    entry("whisper-base", "EFFICIENT", 500, 0.15),
    entry("whisper-small", "BALANCED", 1200, 0.46),
    { ...entry("parakeet-tdt-0.6b-v2-en", "HIGH_ACCURACY", 900, 0.11), languages: "en" },
  ];
  const device: Device = {
    memoryMb: 8192,
    cores: 8,
    storageMb: 50000,
    batteryPercent: 80,
    charging: true,
    thermal: null,
    measuredRtf: 0.1,
    language: "en-GB",
  };

  it("only offers models the browser engine can run", () => {
    expect(models.runsInChrome({ id: "parakeet-tdt-0.6b-v2-en", role: "asr" })).toBe(false);
    expect(models.runsInChrome({ id: "silero-vad", role: "vad" })).toBe(true);
  });

  it("uses a live model only when the measured speed leaves head-room", () => {
    const c = models.chooseModel(cat, device);
    expect(c.deferred?.id).toBe("whisper-small");
    expect(c.live?.id).toBe("whisper-base");
    const unmeasured = models.chooseModel(cat, { ...device, measuredRtf: null });
    expect(unmeasured.live).toBeNull();
    expect(unmeasured.reason).toMatch(/Measure/);
  });

  it("backs off on low battery and respects the business maximum", () => {
    expect(
      models.chooseModel(cat, { ...device, batteryPercent: 10, charging: false }).deferred?.id,
    ).toBe("whisper-tiny");
    expect(models.chooseModel(cat, device, "AUTOMATIC", "EFFICIENT").deferred?.id).toBe(
      "whisper-base",
    );
  });
});

describe("meeting platforms and API address", () => {
  it("recognises meeting sites", () => {
    expect(api.platformFor("https://teams.microsoft.com/v2/")).toBe("TEAMS_WEB");
    expect(api.platformFor("https://meet.google.com/abc-defg-hij")).toBe("GOOGLE_MEET");
    expect(api.platformFor("https://us05web.zoom.us/wc/123/join")).toBe("ZOOM_WEB");
    expect(api.platformFor("https://example.com")).toBe("GENERIC_BROWSER");
  });

  it("only accepts https, except on this computer", () => {
    expect(api.validApi("https://api.aillium.cloud/x")).toBe("https://api.aillium.cloud");
    expect(api.validApi("http://127.0.0.1:3999")).toBe("http://127.0.0.1:3999");
    expect(() => api.validApi("http://api.aillium.cloud")).toThrow();
  });

  it("prefers the authenticated Core model proxy when paired and falls back to upstream", () => {
    const targets = models.resolveModelDownloadTargets(
      { id: "silero-vad", source: { baseUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models" } },
      { name: "silero_vad.onnx", path: "silero_vad.onnx" },
      { paired: true, pairingCode: "ach_test12345678", api: "https://api.aillium.cloud" },
    );
    expect(targets).toHaveLength(2);
    expect(targets[0]).toEqual({
      url: "https://api.aillium.cloud/meetings/device/chrome/models/silero-vad/silero_vad.onnx",
      headers: { Authorization: "AilliumChrome ach_test12345678" },
      proxied: true,
    });
    expect(targets[1].proxied).toBe(false);
  });

  it("canonicalises custom business vocabulary terms without touching partial words", () => {
    const out = asr.applyVocabularyTerms(
      "Let us connect intaillium and rehabsync with openclaw for anthony osei today.",
      ["IntAillium", "RehabSync", "OpenClaw", "Anthony Osei", "Int"],
    );
    expect(out).toBe(
      "Let us connect IntAillium and RehabSync with OpenClaw for Anthony Osei today.",
    );
  });
});
