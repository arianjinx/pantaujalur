import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { Effect, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";

import type { Camera } from "#/domain/types";

import {
  applyTrimToSegments,
  byteLengthOf,
  clampTrimRange,
  clipDownloadName,
  formatByteSize,
  formatClipTime,
  formatPreciseTime,
  MAX_CONCURRENT_RECORDINGS,
  MIN_TRIM_DURATION_S,
  parsePlaylist,
  rawDurationOf,
  type RecordedSegment,
  type RecordingClip,
  selectNewSegments,
  summarizeClip,
} from "./hls-recording";
import {
  deleteClip as deleteStoredClip,
  loadAllClips,
  loadClip,
  saveClip,
} from "./recording-store";
import {
  DeleteRecording,
  DismissRecordingNotice,
  makeRecordingLayer,
  RecordingService,
  StopAllRecordings,
  StopRecording,
  type StreamFetcher,
  ToggleRecording,
  TrimRecording,
} from "./RecordingService";
import { parseSpsDimensions, remuxSegmentsToMp4 } from "./ts-to-mp4";

const TESTDATA = join(import.meta.dir, "../../../../testdata");
const BASE_URL = "http://localhost:1337/api/stream/42.m3u8";

const RECORDED_LIVE_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:28256
#EXTINF:2.000000,
42_0p28256.ts
#EXTINF:2.000000,
42_0p28257.ts
#EXTINF:0.280000,
42_0p28258.ts
`;

async function readFixture(file: string) {
  return new Uint8Array(await Bun.file(join(TESTDATA, file)).arrayBuffer());
}

function makeCamera(index: number): Camera {
  return {
    id: `cam-${index}`,
    name: `Camera ${index}`,
    streamId: String(index),
    address: `Jl. Malang ${index}`,
    district: "KLOJEN",
    position: { lat: -7.9778, lng: 112.6339 },
  };
}

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("parsePlaylist and selectNewSegments", () => {
  test("parses the recorded live playlist format and resolves segment URIs", () => {
    const parsed = parsePlaylist(RECORDED_LIVE_PLAYLIST, BASE_URL);
    expect(parsed.targetDurationS).toBe(2);
    expect(parsed.ended).toBe(false);
    expect(parsed.segments).toEqual([
      { uri: "http://localhost:1337/api/stream/42_0p28256.ts", durationS: 2 },
      { uri: "http://localhost:1337/api/stream/42_0p28257.ts", durationS: 2 },
      {
        uri: "http://localhost:1337/api/stream/42_0p28258.ts",
        durationS: 0.28,
      },
    ]);
  });

  test("detects EXT-X-ENDLIST and skips invalid or non-positive EXTINF entries", () => {
    const text = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:3",
      "#EXTINF:0,",
      "zero.ts",
      "#EXTINF:-1.5,",
      "neg.ts",
      "#EXTINF:not-a-number,",
      "nan.ts",
      "#EXTINF:2.500,",
      "good.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const parsed = parsePlaylist(text, BASE_URL);
    expect(parsed.ended).toBe(true);
    expect(parsed.targetDurationS).toBe(3);
    expect(parsed.segments).toEqual([
      { uri: "http://localhost:1337/api/stream/good.ts", durationS: 2.5 },
    ]);
  });

  test("selectNewSegments returns newest single segment on initial poll and deduplicates incrementally", () => {
    const parsed = parsePlaylist(RECORDED_LIVE_PLAYLIST, BASE_URL);
    const seen = new Set<string>();
    const initial = selectNewSegments(parsed, seen, true);
    expect(initial).toEqual([
      {
        uri: "http://localhost:1337/api/stream/42_0p28258.ts",
        durationS: 0.28,
      },
    ]);

    for (const seg of parsed.segments) seen.add(seg.uri);
    const nextPlaylist = parsePlaylist(
      `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXTINF:2.0,
42_0p28257.ts
#EXTINF:0.28,
42_0p28258.ts
#EXTINF:2.0,
42_0p28259.ts
#EXTINF:2.0,
42_0p28260.ts
`,
      BASE_URL,
    );
    const incremental = selectNewSegments(nextPlaylist, seen, false);
    expect(incremental).toEqual([
      { uri: "http://localhost:1337/api/stream/42_0p28259.ts", durationS: 2 },
      { uri: "http://localhost:1337/api/stream/42_0p28260.ts", durationS: 2 },
    ]);
  });

  test("selectNewSegments handles empty playlists", () => {
    const empty = parsePlaylist("#EXTM3U\n", BASE_URL);
    expect(selectNewSegments(empty, new Set(), true)).toEqual([]);
    expect(selectNewSegments(empty, new Set(), false)).toEqual([]);
  });
});

describe("clip formatting and summaries", () => {
  test("formats clip times, byte sizes, summaries, and safe download filenames", async () => {
    const bytes = await readFixture("segment-baseline-head.bin");
    expect(formatClipTime(0)).toBe("0:00");
    expect(formatClipTime(4.9)).toBe("0:04");
    expect(formatClipTime(83)).toBe("1:23");
    expect(formatClipTime(-5)).toBe("0:00");

    expect(formatPreciseTime(4.2)).toBe("0:04.2");
    expect(formatPreciseTime(59.96)).toBe("1:00.0");
    expect(formatPreciseTime(Number.NaN)).toBe("0:00.0");

    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(420 * 1024)).toBe("420 KB");
    expect(formatByteSize(Math.round(2.4 * 1024 * 1024))).toBe("2.4 MB");

    const startedAt = new Date(2026, 11, 23, 10, 15, 30).getTime();
    expect(
      clipDownloadName({ cameraName: "Alun-Alun Malang!", startedAt }),
    ).toBe("pantaujalur-alun-alun-malang-20261223-101530.mp4");

    const clip: RecordingClip = {
      id: "clip-1",
      cameraId: "cam-1",
      cameraName: "Alun-Alun",
      cameraDistrict: "KLOJEN",
      streamId: "42",
      startedAt,
      endedAt: startedAt + 4_000,
      segments: [
        { uri: "a.ts", durationS: 2, bytes },
        { uri: "b.ts", durationS: 2, bytes },
      ],
      trimStartS: 0.5,
      trimEndS: 3.5,
    };
    const summary = summarizeClip(clip, null);
    expect(summary.durationS).toBe(3);
    expect(summary.rawDurationS).toBe(4);
    expect(summary.segmentCount).toBe(2);
    expect(summary.byteLength).toBe(bytes.byteLength * 2);
    expect(summary.posterUrl).toBeNull();
  });
});

describe("clampTrimRange and applyTrimToSegments properties", () => {
  test("clampTrimRange handles NaN, Infinity, inverted, and short inputs safely", () => {
    expect(clampTrimRange(0, 0, 5)).toEqual({ startS: 0, endS: 0 });
    expect(clampTrimRange(-2, 0, 5)).toEqual({ startS: 0, endS: 0 });
    expect(clampTrimRange(10, Number.NaN, Number.NaN)).toEqual({
      startS: 0,
      endS: 10,
    });
    expect(
      clampTrimRange(10, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY),
    ).toEqual({ startS: 0, endS: 10 });
    expect(clampTrimRange(10, 8, 3)).toEqual({ startS: 3, endS: 8 });
    expect(clampTrimRange(10, 9.6, 10)).toEqual({ startS: 9, endS: 10 });
    expect(clampTrimRange(0.4, 0.2, 0.3)).toEqual({ startS: 0, endS: 0.4 });
  });

  test("200 seeded randomized cases preserve trim invariants and byte integrity", () => {
    const nextRand = createRng(20261223);

    for (let trial = 0; trial < 200; trial++) {
      const count = 1 + Math.floor(nextRand() * 12);
      const segments: RecordedSegment[] = Array.from(
        { length: count },
        (_, index) => {
          const durationS = 0.2 + Math.round(nextRand() * 38) / 10;
          const payload = new Uint8Array([
            trial & 0xff,
            index & 0xff,
            Math.floor(nextRand() * 256),
            Math.floor(nextRand() * 256),
          ]);
          return nextRand() < 0.25
            ? {
                uri: `seg-${trial}-${index}.ts`,
                durationS,
                bytes: payload,
                discontinuity: true,
              }
            : {
                uri: `seg-${trial}-${index}.ts`,
                durationS,
                bytes: payload,
              };
        },
      );

      const totalS = rawDurationOf(segments);
      const startInput = (nextRand() - 0.15) * totalS * 1.3;
      const endInput = (nextRand() - 0.15) * totalS * 1.3;
      const clamped = clampTrimRange(totalS, startInput, endInput);
      const expectedMin = Math.min(MIN_TRIM_DURATION_S, totalS);

      expect(clamped.startS).toBeGreaterThanOrEqual(0);
      expect(clamped.endS).toBeLessThanOrEqual(totalS);
      expect(clamped.endS).toBeGreaterThanOrEqual(clamped.startS);
      expect(clamped.endS - clamped.startS).toBeGreaterThanOrEqual(
        expectedMin - 1e-9,
      );

      const trimmed = applyTrimToSegments(segments, startInput, endInput);
      const keptRawDuration = rawDurationOf(trimmed.segments);

      expect(trimmed.segments.length).toBeGreaterThan(0);
      expect(trimmed.trimStartS).toBeGreaterThanOrEqual(0);
      expect(trimmed.trimEndS).toBeLessThanOrEqual(keptRawDuration + 1e-12);
      expect(
        Math.abs(
          trimmed.trimEndS -
            trimmed.trimStartS -
            (clamped.endS - clamped.startS),
        ),
      ).toBeLessThan(1e-9);
      expect(trimmed.segments[0].discontinuity).toBeUndefined();

      let cursor = 0;
      const expectedKeptUris: string[] = [];
      for (const seg of segments) {
        const segStart = cursor;
        const segEnd = segStart + seg.durationS;
        cursor = segEnd;
        if (segEnd > clamped.startS && segStart < clamped.endS)
          expectedKeptUris.push(seg.uri);
      }
      expect(trimmed.segments.map((seg) => seg.uri)).toEqual(expectedKeptUris);

      const originalByUri = new Map(segments.map((seg) => [seg.uri, seg]));
      for (const kept of trimmed.segments) {
        const original = originalByUri.get(kept.uri);
        expect(original).toBeDefined();
        if (original) expect(kept.bytes).toEqual(original.bytes);
      }

      const idempotent = applyTrimToSegments(
        trimmed.segments,
        trimmed.trimStartS,
        trimmed.trimEndS,
      );
      expect(idempotent.segments.map((seg) => seg.uri)).toEqual(
        trimmed.segments.map((seg) => seg.uri),
      );
      expect(Math.abs(idempotent.trimStartS - trimmed.trimStartS)).toBeLessThan(
        1e-9,
      );
      expect(Math.abs(idempotent.trimEndS - trimmed.trimEndS)).toBeLessThan(
        1e-9,
      );

      const subDuration = trimmed.trimEndS - trimmed.trimStartS;
      const subStartRel = nextRand() * subDuration;
      const subEndRel = nextRand() * subDuration;
      const retrimmed = applyTrimToSegments(
        trimmed.segments,
        trimmed.trimStartS + subStartRel,
        trimmed.trimStartS + subEndRel,
      );
      const retrimmedRaw = rawDurationOf(retrimmed.segments);
      expect(retrimmed.segments.length).toBeGreaterThan(0);
      expect(retrimmed.trimStartS).toBeGreaterThanOrEqual(0);
      expect(retrimmed.trimEndS).toBeLessThanOrEqual(retrimmedRaw + 1e-12);
      expect(retrimmed.segments[0].discontinuity).toBeUndefined();
    }
  });

  test("applyTrimToSegments returns empty result for empty input", () => {
    expect(applyTrimToSegments([], 0, 5)).toEqual({
      segments: [],
      trimStartS: 0,
      trimEndS: 0,
    });
  });
});

describe("recording-store", () => {
  test("recording-store falls back to in-memory Map when indexedDB is unavailable", async () => {
    const clipA: RecordingClip = {
      id: "store-test-a",
      cameraId: "cam-1",
      cameraName: "Cam A",
      cameraDistrict: "KLOJEN",
      streamId: "1",
      startedAt: 1_000,
      endedAt: 3_000,
      segments: [
        { uri: "a.ts", durationS: 2, bytes: new Uint8Array([1, 2, 3]) },
      ],
      trimStartS: 0,
      trimEndS: 2,
    };
    const clipB: RecordingClip = {
      ...clipA,
      id: "store-test-b",
      startedAt: 5_000,
      endedAt: 7_000,
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* saveClip(clipA);
        yield* saveClip(clipB);
        const all = yield* loadAllClips();
        expect(all.map((clip) => clip.id)).toEqual([
          "store-test-b",
          "store-test-a",
        ]);
        expect((yield* loadClip("store-test-a"))?.id).toBe("store-test-a");
        yield* deleteStoredClip("store-test-a");
        yield* deleteStoredClip("store-test-b");
        expect(yield* loadClip("store-test-a")).toBeNull();
      }),
    );
  });
});

describe("RecordingService multi-camera recording", () => {
  test("records two cameras concurrently, stops one while the other continues, enforces max limit, trims and deletes", async () => {
    const baseline = await readFixture("segment-baseline-head.bin");
    const main = await readFixture("segment-main-head.bin");
    const sequence = new Map<string, number>();

    const fetcher: StreamFetcher = {
      async fetchPlaylist(streamId) {
        const step = sequence.get(streamId) ?? 0;
        sequence.set(streamId, step + 1);
        const base = `http://localhost:1337/api/stream/${streamId}.m3u8`;
        const text = [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-TARGETDURATION:2",
          `#EXT-X-MEDIA-SEQUENCE:${step}`,
          "#EXTINF:2.000000,",
          `${streamId}_0p${step}.ts`,
          "#EXTINF:2.000000,",
          `${streamId}_0p${step + 1}.ts`,
        ].join("\n");
        return { ok: true, status: 200, url: base, text };
      },
      async fetchSegment(uri) {
        const bytes = uri.includes("1_0p") ? baseline : main;
        return { ok: true, status: 200, bytes };
      },
    };

    const cams = Array.from({ length: 5 }, (_, i) => makeCamera(i + 1));

    expect(ToggleRecording.make({ camera: cams[0] })).toBeDefined();
    expect(StopRecording.make({ cameraId: "cam-1" })).toBeDefined();
    expect(StopAllRecordings.make({})).toBeDefined();
    expect(DeleteRecording.make({ id: "clip-1" })).toBeDefined();
    expect(
      TrimRecording.make({ id: "clip-1", startS: 0, endS: 2 }),
    ).toBeDefined();
    expect(DismissRecordingNotice.make({})).toBeDefined();

    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* RecordingService;

        yield* service.toggle(cams[0]);
        yield* service.toggle(cams[1]);
        yield* Effect.promise(flush);

        expect(service.state().active.map((a) => a.cameraId)).toEqual([
          "cam-1",
          "cam-2",
        ]);
        expect(service.state().active[0].segmentCount).toBe(1);
        expect(service.state().active[1].segmentCount).toBe(1);

        yield* TestClock.adjust(1_000);
        yield* Effect.promise(flush);
        yield* TestClock.adjust(1_000);
        yield* Effect.promise(flush);

        expect(
          service.state().active.find((a) => a.cameraId === "cam-1")
            ?.segmentCount,
        ).toBeGreaterThanOrEqual(2);

        yield* service.stop("cam-1");
        expect(service.state().active.map((a) => a.cameraId)).toEqual([
          "cam-2",
        ]);
        expect(service.state().clips).toHaveLength(1);
        const savedCam1 = service.state().clips[0];
        expect(savedCam1.cameraId).toBe("cam-1");
        expect(savedCam1.segmentCount).toBeGreaterThanOrEqual(2);

        const beforeCam2Count =
          service.state().active.find((a) => a.cameraId === "cam-2")
            ?.segmentCount ?? 0;
        yield* TestClock.adjust(1_000);
        yield* Effect.promise(flush);
        const afterCam2Count =
          service.state().active.find((a) => a.cameraId === "cam-2")
            ?.segmentCount ?? 0;
        expect(afterCam2Count).toBeGreaterThan(beforeCam2Count);

        yield* service.toggle(cams[0]);
        yield* service.toggle(cams[2]);
        yield* service.toggle(cams[3]);
        expect(service.state().active).toHaveLength(MAX_CONCURRENT_RECORDINGS);

        yield* service.toggle(cams[4]);
        expect(service.state().active).toHaveLength(MAX_CONCURRENT_RECORDINGS);
        expect(service.state().notice).not.toBeNull();

        yield* service.dismissNotice();
        expect(service.state().notice).toBeNull();

        yield* service.stopAll();
        expect(service.state().active).toHaveLength(0);

        const clipBeforeTrim = service.getClip(savedCam1.id);
        expect(clipBeforeTrim).not.toBeNull();
        const rawBefore = clipBeforeTrim
          ? rawDurationOf(clipBeforeTrim.segments)
          : 0;
        const bytesBefore = clipBeforeTrim
          ? byteLengthOf(clipBeforeTrim.segments)
          : 0;
        expect(rawBefore).toBeGreaterThanOrEqual(4);
        expect(bytesBefore).toBeGreaterThan(0);

        yield* service.trimClip(savedCam1.id, 2.2, 3.8);
        const trimmedClip = service.getClip(savedCam1.id);
        expect(trimmedClip).not.toBeNull();
        expect(trimmedClip?.segments.length).toBe(1);
        expect(trimmedClip?.trimStartS).toBeCloseTo(0.2, 6);
        expect(trimmedClip?.trimEndS).toBeCloseTo(1.8, 6);

        const summaryAfterTrim = service
          .state()
          .clips.find((clip) => clip.id === savedCam1.id);
        expect(summaryAfterTrim?.durationS).toBeCloseTo(1.6, 6);

        yield* service.deleteClip(savedCam1.id);
        expect(service.getClip(savedCam1.id)).toBeNull();
        expect(
          service.state().clips.some((clip) => clip.id === savedCam1.id),
        ).toBe(false);
      }).pipe(
        Effect.provide(
          makeRecordingLayer({ fetcher, persist: false }).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  });

  test("marks discontinuity on playlist gap and saves partial clip when stream returns 404", async () => {
    const baseline = await readFixture("segment-baseline-head.bin");
    let poll = 0;

    const fetcher: StreamFetcher = {
      async fetchPlaylist(streamId) {
        poll++;
        const base = `http://localhost:1337/api/stream/${streamId}.m3u8`;
        if (poll === 1)
          return {
            ok: true,
            status: 200,
            url: base,
            text: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\ns1.ts\n",
          };
        if (poll === 2)
          return {
            ok: true,
            status: 200,
            url: base,
            text: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\ns99.ts\n",
          };
        return { ok: false, status: 404, url: base, text: "" };
      },
      async fetchSegment() {
        return { ok: true, status: 200, bytes: baseline };
      },
    };

    const camera = makeCamera(7);

    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* RecordingService;
        const firstState = yield* service.changes.pipe(
          Stream.take(1),
          Stream.runCollect,
        );
        expect(firstState).toHaveLength(1);

        yield* service.toggle(camera);
        yield* Effect.promise(flush);
        yield* TestClock.adjust(1_000);
        yield* Effect.promise(flush);
        yield* TestClock.adjust(1_000);
        yield* Effect.promise(flush);

        expect(service.state().active).toHaveLength(0);
        expect(service.state().clips).toHaveLength(1);
        expect(service.state().notice).toContain("offline");

        const clip = service.getClip(service.state().clips[0].id);
        expect(clip?.segments).toHaveLength(2);
        expect(clip?.segments[0].discontinuity).toBeUndefined();
        expect(clip?.segments[1].discontinuity).toBe(true);
      }).pipe(
        Effect.provide(
          makeRecordingLayer({ fetcher, persist: false }).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  });

  test("stops after consecutive poll errors and auto-saves when duration limit is reached", async () => {
    const baseline = await readFixture("segment-baseline-head.bin");
    let polls = 0;

    const errorFetcher: StreamFetcher = {
      async fetchPlaylist(streamId) {
        polls++;
        const base = `http://localhost:1337/api/stream/${streamId}.m3u8`;
        if (polls === 1)
          return {
            ok: true,
            status: 200,
            url: base,
            text: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\ns1.ts\n",
          };
        return { ok: false, status: 502, url: base, text: "" };
      },
      async fetchSegment() {
        return { ok: true, status: 200, bytes: baseline };
      },
    };

    const camera = makeCamera(9);
    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* RecordingService;
        yield* service.toggle(camera);
        yield* Effect.promise(flush);
        for (let step = 0; step < 5; step++) {
          yield* TestClock.adjust(1_000);
          yield* Effect.promise(flush);
        }
        expect(service.state().active).toHaveLength(0);
        expect(service.state().clips).toHaveLength(1);
        expect(service.state().notice).toContain("lost connection");
      }).pipe(
        Effect.provide(
          makeRecordingLayer({ fetcher: errorFetcher, persist: false }).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );

    const longSegmentFetcher: StreamFetcher = {
      async fetchPlaylist(streamId) {
        const base = `http://localhost:1337/api/stream/${streamId}.m3u8`;
        return {
          ok: true,
          status: 200,
          url: base,
          text: "#EXTM3U\n#EXT-X-TARGETDURATION:180\n#EXTINF:180,\nfull.ts\n",
        };
      },
      async fetchSegment() {
        return { ok: true, status: 200, bytes: baseline };
      },
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* RecordingService;
        yield* service.toggle(camera);
        yield* Effect.promise(flush);
        expect(service.state().active).toHaveLength(0);
        expect(service.state().clips).toHaveLength(1);
        expect(service.state().notice).toContain("180s");
      }).pipe(
        Effect.provide(
          makeRecordingLayer({
            fetcher: longSegmentFetcher,
            persist: false,
          }).pipe(Layer.provideMerge(TestClock.layer())),
        ),
      ),
    );
  });
});

type Mp4Box = {
  readonly type: string;
  readonly offset: number;
  readonly size: number;
  readonly payloadOffset: number;
  readonly payloadSize: number;
};

function readFourCc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function listBoxes(
  bytes: Uint8Array,
  start = 0,
  end = bytes.byteLength,
): Mp4Box[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size = view.getUint32(offset);
    if (size < 8 || offset + size > end) break;
    boxes.push({
      type: readFourCc(bytes, offset + 4),
      offset,
      size,
      payloadOffset: offset + 8,
      payloadSize: size - 8,
    });
    offset += size;
  }
  return boxes;
}

function findBox(
  bytes: Uint8Array,
  type: string,
  start = 0,
  end = bytes.byteLength,
): Mp4Box {
  const found = listBoxes(bytes, start, end).find((box) => box.type === type);
  if (!found) throw new Error(`Missing MP4 box ${type}`);
  return found;
}

function extractFirstSpsFromTs(tsBytes: Uint8Array): Uint8Array {
  const payloads: Uint8Array[] = [];
  let videoPid = -1;
  let pmtPid = -1;
  for (let offset = 0; offset + 188 <= tsBytes.length; offset += 188) {
    if (tsBytes[offset] !== 0x47) continue;
    const pusi = (tsBytes[offset + 1] & 0x40) !== 0;
    const pid = ((tsBytes[offset + 1] & 0x1f) << 8) | tsBytes[offset + 2];
    const afc = (tsBytes[offset + 3] >> 4) & 0x03;
    let payload = offset + 4;
    if (afc & 2) payload += 1 + tsBytes[payload];
    if (!(afc & 1) || payload >= offset + 188) continue;
    if (pid === 0 && pusi) {
      const table = payload + 1 + tsBytes[payload];
      pmtPid = ((tsBytes[table + 10] & 0x1f) << 8) | tsBytes[table + 11];
    } else if (pid === pmtPid && pusi) {
      const table = payload + 1 + tsBytes[payload];
      const piLen = ((tsBytes[table + 10] & 0x0f) << 8) | tsBytes[table + 11];
      videoPid =
        ((tsBytes[table + 13 + piLen] & 0x1f) << 8) |
        tsBytes[table + 14 + piLen];
    } else if (pid === videoPid) {
      const dataStart = pusi ? payload + 9 + tsBytes[payload + 8] : payload;
      if (dataStart < offset + 188) {
        payloads.push(tsBytes.subarray(dataStart, offset + 188));
      }
    }
  }
  const merged = new Uint8Array(
    payloads.reduce((sum, part) => sum + part.byteLength, 0),
  );
  let cursor = 0;
  for (const part of payloads) {
    merged.set(part, cursor);
    cursor += part.byteLength;
  }
  const starts: number[] = [];
  for (let i = 0; i + 3 < merged.length; i++) {
    if (merged[i] === 0 && merged[i + 1] === 0 && merged[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  }
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    let end = i + 1 < starts.length ? starts[i + 1] - 3 : merged.length;
    while (end > start && merged[end - 1] === 0) end--;
    if ((merged[start] & 0x1f) === 7) return merged.slice(start, end);
  }
  throw new Error("No SPS found in TS fixture");
}

function encodePesTimestamp33(prefixBits: number, value: number): Uint8Array {
  const wrapped = ((value % 8_589_934_592) + 8_589_934_592) % 8_589_934_592;
  const high3 = Math.floor(wrapped / 1_073_741_824) & 0x07;
  const rem30 = wrapped - high3 * 1_073_741_824;
  return new Uint8Array([
    (prefixBits << 4) | (high3 << 1) | 0x01,
    (rem30 >>> 22) & 0xff,
    (((rem30 >>> 15) & 0x7f) << 1) | 0x01,
    (rem30 >>> 7) & 0xff,
    ((rem30 & 0x7f) << 1) | 0x01,
  ]);
}

function makeTsPacket(
  pid: number,
  pusi: boolean,
  cc: number,
  payload: Uint8Array,
): Uint8Array {
  const pkt = new Uint8Array(188);
  pkt.fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  pkt[2] = pid & 0xff;
  const maxPayload = 184;
  if (payload.byteLength < maxPayload) {
    const stuffBytes = maxPayload - payload.byteLength;
    pkt[3] = 0x30 | (cc & 0x0f);
    pkt[4] = stuffBytes - 1;
    if (stuffBytes >= 2) pkt[5] = 0x00;
    pkt.set(payload, 4 + stuffBytes);
  } else {
    pkt[3] = 0x10 | (cc & 0x0f);
    pkt.set(payload.subarray(0, maxPayload), 4);
  }
  return pkt;
}

function makeSyntheticTs(options: {
  readonly sps: Uint8Array;
  readonly pps: Uint8Array;
  readonly frames: readonly {
    readonly pts: number;
    readonly dts: number;
    readonly idr: boolean;
    readonly body: Uint8Array;
  }[];
  readonly audioFrames?: readonly {
    readonly pts: number;
    readonly rawAac: Uint8Array;
  }[];
}): Uint8Array {
  const packets: Uint8Array[] = [];
  const pat = new Uint8Array([
    0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xf0,
    0x00, 0x00, 0x00, 0x00, 0x00,
  ]);
  packets.push(makeTsPacket(0, true, 0, pat));

  const hasAudio = (options.audioFrames?.length ?? 0) > 0;
  const pmtEntries = hasAudio
    ? [0x1b, 0xe1, 0x00, 0xf0, 0x00, 0x0f, 0xe1, 0x01, 0xf0, 0x00]
    : [0x1b, 0xe1, 0x00, 0xf0, 0x00];
  const pmtSectionLength = 9 + pmtEntries.length + 4;
  const pmt = new Uint8Array([
    0x00,
    0x02,
    0xb0 | ((pmtSectionLength >> 8) & 0x0f),
    pmtSectionLength & 0xff,
    0x00,
    0x01,
    0xc1,
    0x00,
    0x00,
    0xe1,
    0x00,
    0xf0,
    0x00,
    ...pmtEntries,
    0x00,
    0x00,
    0x00,
    0x00,
  ]);
  packets.push(makeTsPacket(4096, true, 0, pmt));

  let videoCc = 0;
  for (const frame of options.frames) {
    const nals: Uint8Array[] = frame.idr
      ? [
          new Uint8Array([0, 0, 0, 1]),
          options.sps,
          new Uint8Array([0, 0, 0, 1]),
          options.pps,
          new Uint8Array([0, 0, 0, 1, 0x65]),
          frame.body,
        ]
      : [new Uint8Array([0, 0, 0, 1, 0x41]), frame.body];
    const esLength = nals.reduce((sum, part) => sum + part.byteLength, 0);
    const hasDistinctDts = frame.dts !== frame.pts;
    const headerLen = hasDistinctDts ? 10 : 5;
    const pes = new Uint8Array(9 + headerLen + esLength);
    pes.set([
      0,
      0,
      1,
      0xe0,
      0,
      0,
      0x80,
      hasDistinctDts ? 0xc0 : 0x80,
      headerLen,
    ]);
    pes.set(encodePesTimestamp33(hasDistinctDts ? 3 : 2, frame.pts), 9);
    if (hasDistinctDts) pes.set(encodePesTimestamp33(1, frame.dts), 14);
    let cursor = 9 + headerLen;
    for (const part of nals) {
      pes.set(part, cursor);
      cursor += part.byteLength;
    }
    for (let off = 0; off < pes.length; off += 184) {
      packets.push(
        makeTsPacket(
          256,
          off === 0,
          videoCc++,
          pes.subarray(off, Math.min(pes.length, off + 184)),
        ),
      );
    }
  }

  let audioCc = 0;
  for (const frame of options.audioFrames ?? []) {
    const adtsLength = 7 + frame.rawAac.byteLength;
    const adts = new Uint8Array(adtsLength);
    adts[0] = 0xff;
    adts[1] = 0xf1;
    adts[2] = (1 << 6) | (3 << 2) | 0;
    adts[3] = (2 << 6) | ((adtsLength >> 11) & 0x03);
    adts[4] = (adtsLength >> 3) & 0xff;
    adts[5] = ((adtsLength & 0x07) << 5) | 0x1f;
    adts[6] = 0xfc;
    adts.set(frame.rawAac, 7);

    const pes = new Uint8Array(14 + adts.byteLength);
    const pesLen = 8 + adts.byteLength;
    pes.set([
      0,
      0,
      1,
      0xc0,
      (pesLen >> 8) & 0xff,
      pesLen & 0xff,
      0x80,
      0x80,
      5,
    ]);
    pes.set(encodePesTimestamp33(2, frame.pts), 9);
    pes.set(adts, 14);
    packets.push(makeTsPacket(257, true, audioCc++, pes));
  }

  const out = new Uint8Array(packets.length * 188);
  for (let i = 0; i < packets.length; i++) out.set(packets[i], i * 188);
  return out;
}

describe("parseSpsDimensions and remuxSegmentsToMp4", () => {
  test("decodes exact pixel dimensions and profile/level from both real Malang SPS fixtures and High 1080p", async () => {
    const baselineTs = await readFixture("segment-baseline-head.bin");
    const mainTs = await readFixture("segment-main-head.bin");

    const baselineSps = parseSpsDimensions(extractFirstSpsFromTs(baselineTs));
    expect(baselineSps).toEqual({
      width: 1280,
      height: 720,
      profileIdc: 66,
      profileCompat: 0,
      levelIdc: 31,
      chromaFormatIdc: 1,
      bitDepthLumaMinus8: 0,
      bitDepthChromaMinus8: 0,
    });

    const mainSps = parseSpsDimensions(extractFirstSpsFromTs(mainTs));
    expect(mainSps).toEqual({
      width: 1280,
      height: 720,
      profileIdc: 77,
      profileCompat: 96,
      levelIdc: 32,
      chromaFormatIdc: 1,
      bitDepthLumaMinus8: 0,
      bitDepthChromaMinus8: 0,
    });

    const high1080pSps = new Uint8Array([
      0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0,
      0x44, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xf0, 0x3c,
      0x60, 0xc6, 0x58,
    ]);
    const highInfo = parseSpsDimensions(high1080pSps);
    expect(highInfo.width).toBe(1920);
    expect(highInfo.height).toBe(1080);
    expect(highInfo.profileIdc).toBe(100);
    expect(highInfo.levelIdc).toBe(40);
    expect(highInfo.chromaFormatIdc).toBe(1);

    expect(parseSpsDimensions(new Uint8Array(0)).width).toBe(0);
    expect(parseSpsDimensions(new Uint8Array([0x67, 0x42])).height).toBe(0);
  });

  test("remuxes single-segment and multi-segment clips from both Malang fixtures into faststart ISO BMFF MP4", async () => {
    const baseline = await readFixture("segment-baseline-head.bin");
    const main = await readFixture("segment-main-head.bin");

    expect(remuxSegmentsToMp4([])).toBeNull();
    expect(
      remuxSegmentsToMp4([
        { uri: "bad.ts", durationS: 2, bytes: new Uint8Array([1, 2, 3, 4]) },
      ]),
    ).toBeNull();

    for (const fixture of [
      { name: "baseline", bytes: baseline, codec: "avc1.42001f" },
      { name: "main", bytes: main, codec: "avc1.4d6020" },
    ]) {
      const single = remuxSegmentsToMp4([
        { uri: `${fixture.name}-0.ts`, durationS: 2, bytes: fixture.bytes },
      ]);
      expect(single).not.toBeNull();
      if (!single) continue;

      expect(single.width).toBe(1280);
      expect(single.height).toBe(720);
      expect(single.codec).toBe(fixture.codec);
      expect(single.durationS).toBeCloseTo(2, 6);
      expect(single.sampleCount).toBe(2);
      expect(single.hasAudio).toBe(false);
      expect(single.blob.type).toBe("video/mp4");
      expect(single.blob.size).toBe(single.bytes.byteLength);

      const topBoxes = listBoxes(single.bytes);
      expect(topBoxes.map((box) => box.type)).toEqual(["ftyp", "moov", "mdat"]);

      const [ftyp, moov, mdat] = topBoxes;
      const view = new DataView(
        single.bytes.buffer,
        single.bytes.byteOffset,
        single.bytes.byteLength,
      );
      expect(readFourCc(single.bytes, ftyp.payloadOffset)).toBe("isom");
      expect(view.getUint32(ftyp.payloadOffset + 4)).toBe(0x00000200);
      const brands = [
        readFourCc(single.bytes, ftyp.payloadOffset + 8),
        readFourCc(single.bytes, ftyp.payloadOffset + 12),
        readFourCc(single.bytes, ftyp.payloadOffset + 16),
        readFourCc(single.bytes, ftyp.payloadOffset + 20),
      ];
      expect(brands).toEqual(["isom", "iso2", "avc1", "mp41"]);

      const mvhd = findBox(
        single.bytes,
        "mvhd",
        moov.payloadOffset,
        moov.offset + moov.size,
      );
      expect(view.getUint32(mvhd.payloadOffset + 12)).toBe(90_000);
      expect(view.getUint32(mvhd.payloadOffset + 16)).toBe(180_000);

      const trak = findBox(
        single.bytes,
        "trak",
        moov.payloadOffset,
        moov.offset + moov.size,
      );
      const mdia = findBox(
        single.bytes,
        "mdia",
        trak.payloadOffset,
        trak.offset + trak.size,
      );
      const minf = findBox(
        single.bytes,
        "minf",
        mdia.payloadOffset,
        mdia.offset + mdia.size,
      );
      const stbl = findBox(
        single.bytes,
        "stbl",
        minf.payloadOffset,
        minf.offset + minf.size,
      );
      const stblTypes = listBoxes(
        single.bytes,
        stbl.payloadOffset,
        stbl.offset + stbl.size,
      ).map((box) => box.type);
      expect(stblTypes).toEqual([
        "stsd",
        "stts",
        "stss",
        "stsc",
        "stsz",
        "stco",
      ]);

      const stsd = findBox(
        single.bytes,
        "stsd",
        stbl.payloadOffset,
        stbl.offset + stbl.size,
      );
      const avc1 = findBox(
        single.bytes,
        "avc1",
        stsd.payloadOffset + 8,
        stsd.offset + stsd.size,
      );
      expect(view.getUint16(avc1.payloadOffset + 24)).toBe(1280);
      expect(view.getUint16(avc1.payloadOffset + 26)).toBe(720);
      const avcC = findBox(
        single.bytes,
        "avcC",
        avc1.payloadOffset + 78,
        avc1.offset + avc1.size,
      );
      expect(single.bytes[avcC.payloadOffset]).toBe(1);

      const stss = findBox(
        single.bytes,
        "stss",
        stbl.payloadOffset,
        stbl.offset + stbl.size,
      );
      expect(view.getUint32(stss.payloadOffset + 4)).toBe(1);
      expect(view.getUint32(stss.payloadOffset + 8)).toBe(1);

      const stsz = findBox(
        single.bytes,
        "stsz",
        stbl.payloadOffset,
        stbl.offset + stbl.size,
      );
      const sampleCount = view.getUint32(stsz.payloadOffset + 8);
      expect(sampleCount).toBe(2);
      let sampleBytesSum = 0;
      const sampleSizes: number[] = [];
      for (let i = 0; i < sampleCount; i++) {
        const size = view.getUint32(stsz.payloadOffset + 12 + i * 4);
        sampleSizes.push(size);
        sampleBytesSum += size;
      }
      expect(sampleBytesSum).toBe(mdat.payloadSize);

      const stco = findBox(
        single.bytes,
        "stco",
        stbl.payloadOffset,
        stbl.offset + stbl.size,
      );
      const chunkOffset = view.getUint32(stco.payloadOffset + 8);
      expect(chunkOffset).toBe(mdat.payloadOffset);

      let sampleCursor = chunkOffset;
      for (const sampleSize of sampleSizes) {
        const sampleEnd = sampleCursor + sampleSize;
        while (sampleCursor < sampleEnd) {
          const nalLength = view.getUint32(sampleCursor);
          expect(nalLength).toBeGreaterThan(0);
          const nalType = single.bytes[sampleCursor + 4] & 0x1f;
          expect(nalType).toBeGreaterThanOrEqual(1);
          expect(nalType).toBeLessThanOrEqual(6);
          sampleCursor += 4 + nalLength;
        }
        expect(sampleCursor).toBe(sampleEnd);
      }

      const multi = remuxSegmentsToMp4([
        { uri: `${fixture.name}-0.ts`, durationS: 2, bytes: fixture.bytes },
        { uri: `${fixture.name}-1.ts`, durationS: 2, bytes: fixture.bytes },
        { uri: `${fixture.name}-2.ts`, durationS: 2, bytes: fixture.bytes },
      ]);
      expect(multi).not.toBeNull();
      if (!multi) continue;
      expect(multi.durationS).toBeCloseTo(6, 6);
      expect(multi.sampleCount).toBe(6);

      const multiTop = listBoxes(multi.bytes);
      expect(multiTop.map((box) => box.type)).toEqual(["ftyp", "moov", "mdat"]);
      const multiView = new DataView(
        multi.bytes.buffer,
        multi.bytes.byteOffset,
        multi.bytes.byteLength,
      );
      const multiMoov = multiTop[1];
      const multiMdat = multiTop[2];
      const multiTrak = findBox(
        multi.bytes,
        "trak",
        multiMoov.payloadOffset,
        multiMoov.offset + multiMoov.size,
      );
      const multiMdia = findBox(
        multi.bytes,
        "mdia",
        multiTrak.payloadOffset,
        multiTrak.offset + multiTrak.size,
      );
      const multiMinf = findBox(
        multi.bytes,
        "minf",
        multiMdia.payloadOffset,
        multiMdia.offset + multiMdia.size,
      );
      const multiStbl = findBox(
        multi.bytes,
        "stbl",
        multiMinf.payloadOffset,
        multiMinf.offset + multiMinf.size,
      );
      const multiStss = findBox(
        multi.bytes,
        "stss",
        multiStbl.payloadOffset,
        multiStbl.offset + multiStbl.size,
      );
      expect(multiView.getUint32(multiStss.payloadOffset + 4)).toBe(3);
      expect([
        multiView.getUint32(multiStss.payloadOffset + 8),
        multiView.getUint32(multiStss.payloadOffset + 12),
        multiView.getUint32(multiStss.payloadOffset + 16),
      ]).toEqual([1, 3, 5]);

      const multiStco = findBox(
        multi.bytes,
        "stco",
        multiStbl.payloadOffset,
        multiStbl.offset + multiStbl.size,
      );
      expect(multiView.getUint32(multiStco.payloadOffset + 8)).toBe(
        multiMdat.payloadOffset,
      );
    }
  });

  test("honors exact segment boundary trims and emits edts/elst for sub-segment trims", async () => {
    const baseline = await readFixture("segment-baseline-head.bin");
    const segments: RecordedSegment[] = [
      { uri: "seg-0.ts", durationS: 2, bytes: baseline },
      { uri: "seg-1.ts", durationS: 2, bytes: baseline },
      { uri: "seg-2.ts", durationS: 2, bytes: baseline },
    ];

    const exactBoundary = remuxSegmentsToMp4(segments, 2, 4);
    expect(exactBoundary).not.toBeNull();
    if (!exactBoundary) return;
    expect(exactBoundary.durationS).toBeCloseTo(2, 6);
    expect(exactBoundary.sampleCount).toBe(2);
    const exactMoov = findBox(exactBoundary.bytes, "moov");
    const exactTrak = findBox(
      exactBoundary.bytes,
      "trak",
      exactMoov.payloadOffset,
      exactMoov.offset + exactMoov.size,
    );
    const exactTrakChildren = listBoxes(
      exactBoundary.bytes,
      exactTrak.payloadOffset,
      exactTrak.offset + exactTrak.size,
    ).map((box) => box.type);
    expect(exactTrakChildren).toEqual(["tkhd", "mdia"]);

    const subSegment = remuxSegmentsToMp4(segments, 0.5, 3.5);
    expect(subSegment).not.toBeNull();
    if (!subSegment) return;
    expect(subSegment.durationS).toBeCloseTo(3, 6);
    expect(subSegment.sampleCount).toBe(4);

    const view = new DataView(
      subSegment.bytes.buffer,
      subSegment.bytes.byteOffset,
      subSegment.bytes.byteLength,
    );
    const [ftyp, moov, mdat] = listBoxes(subSegment.bytes);
    expect(ftyp.type).toBe("ftyp");
    expect(moov.type).toBe("moov");
    expect(mdat.type).toBe("mdat");

    const mvhd = findBox(
      subSegment.bytes,
      "mvhd",
      moov.payloadOffset,
      moov.offset + moov.size,
    );
    expect(view.getUint32(mvhd.payloadOffset + 16)).toBe(270_000);

    const trak = findBox(
      subSegment.bytes,
      "trak",
      moov.payloadOffset,
      moov.offset + moov.size,
    );
    const edts = findBox(
      subSegment.bytes,
      "edts",
      trak.payloadOffset,
      trak.offset + trak.size,
    );
    const elst = findBox(
      subSegment.bytes,
      "elst",
      edts.payloadOffset,
      edts.offset + edts.size,
    );
    expect(view.getUint32(elst.payloadOffset + 4)).toBe(1);
    expect(view.getUint32(elst.payloadOffset + 8)).toBe(270_000);
    expect(view.getInt32(elst.payloadOffset + 12)).toBe(45_000);

    const mdia = findBox(
      subSegment.bytes,
      "mdia",
      trak.payloadOffset,
      trak.offset + trak.size,
    );
    const mdhd = findBox(
      subSegment.bytes,
      "mdhd",
      mdia.payloadOffset,
      mdia.offset + mdia.size,
    );
    expect(view.getUint32(mdhd.payloadOffset + 16)).toBe(315_000);

    const minf = findBox(
      subSegment.bytes,
      "minf",
      mdia.payloadOffset,
      mdia.offset + mdia.size,
    );
    const stbl = findBox(
      subSegment.bytes,
      "stbl",
      minf.payloadOffset,
      minf.offset + minf.size,
    );
    const stts = findBox(
      subSegment.bytes,
      "stts",
      stbl.payloadOffset,
      stbl.offset + stbl.size,
    );
    const sttsCount = view.getUint32(stts.payloadOffset + 4);
    let sttsTotal = 0;
    for (let i = 0; i < sttsCount; i++) {
      const count = view.getUint32(stts.payloadOffset + 8 + i * 8);
      const delta = view.getUint32(stts.payloadOffset + 12 + i * 8);
      sttsTotal += count * delta;
    }
    expect(sttsTotal).toBe(315_000);

    const stco = findBox(
      subSegment.bytes,
      "stco",
      stbl.payloadOffset,
      stbl.offset + stbl.size,
    );
    expect(view.getUint32(stco.payloadOffset + 8)).toBe(mdat.payloadOffset);
  });

  test("handles 33-bit timestamp wraparound, B-frame ctts offsets, and optional ADTS AAC audio track", async () => {
    const baselineTs = await readFixture("segment-baseline-head.bin");
    const sps = extractFirstSpsFromTs(baselineTs);
    const pps = new Uint8Array([0x68, 0xce, 0x3c, 0x80]);
    const nearWrap = 8_589_934_592 - 3_600;

    const seg0Bytes = makeSyntheticTs({
      sps,
      pps,
      frames: [
        {
          dts: nearWrap,
          pts: nearWrap + 3_600,
          idr: true,
          body: new Uint8Array([1, 2, 3, 4]),
        },
        {
          dts: nearWrap + 3_600,
          pts: nearWrap + 7_200,
          idr: false,
          body: new Uint8Array([5, 6, 7]),
        },
      ],
      audioFrames: [
        { pts: nearWrap, rawAac: new Uint8Array([0x21, 0x10, 0x04, 0x60]) },
        {
          pts: nearWrap + 1_920,
          rawAac: new Uint8Array([0x21, 0x10, 0x04, 0x61]),
        },
      ],
    });
    const seg1Bytes = makeSyntheticTs({
      sps,
      pps,
      frames: [
        {
          dts: 3_600,
          pts: 3_600,
          idr: true,
          body: new Uint8Array([8, 9, 10, 11]),
        },
        {
          dts: 7_200,
          pts: 7_200,
          idr: false,
          body: new Uint8Array([12, 13]),
        },
      ],
      audioFrames: [
        { pts: 3_600, rawAac: new Uint8Array([0x21, 0x10, 0x04, 0x62]) },
      ],
    });

    const result = remuxSegmentsToMp4([
      { uri: "wrap-0.ts", durationS: 0.08, bytes: seg0Bytes },
      { uri: "wrap-1.ts", durationS: 0.08, bytes: seg1Bytes },
    ]);
    expect(result).not.toBeNull();
    if (!result) return;

    expect(result.hasAudio).toBe(true);
    expect(result.sampleCount).toBe(4);
    expect(result.durationS).toBeCloseTo(14_400 / 90_000, 6);

    const view = new DataView(
      result.bytes.buffer,
      result.bytes.byteOffset,
      result.bytes.byteLength,
    );
    const [, moov, mdat] = listBoxes(result.bytes);
    const traks = listBoxes(
      result.bytes,
      moov.payloadOffset,
      moov.offset + moov.size,
    ).filter((box) => box.type === "trak");
    expect(traks).toHaveLength(2);

    const videoMdia = findBox(
      result.bytes,
      "mdia",
      traks[0].payloadOffset,
      traks[0].offset + traks[0].size,
    );
    const videoMinf = findBox(
      result.bytes,
      "minf",
      videoMdia.payloadOffset,
      videoMdia.offset + videoMdia.size,
    );
    const videoStbl = findBox(
      result.bytes,
      "stbl",
      videoMinf.payloadOffset,
      videoMinf.offset + videoMinf.size,
    );
    const ctts = findBox(
      result.bytes,
      "ctts",
      videoStbl.payloadOffset,
      videoStbl.offset + videoStbl.size,
    );
    expect(view.getUint32(ctts.payloadOffset + 4)).toBe(2);
    expect(view.getUint32(ctts.payloadOffset + 8)).toBe(2);
    expect(view.getUint32(ctts.payloadOffset + 12)).toBe(3_600);
    expect(view.getUint32(ctts.payloadOffset + 16)).toBe(2);
    expect(view.getUint32(ctts.payloadOffset + 20)).toBe(0);

    const videoStco = findBox(
      result.bytes,
      "stco",
      videoStbl.payloadOffset,
      videoStbl.offset + videoStbl.size,
    );
    const videoStsz = findBox(
      result.bytes,
      "stsz",
      videoStbl.payloadOffset,
      videoStbl.offset + videoStbl.size,
    );
    const videoCount = view.getUint32(videoStsz.payloadOffset + 8);
    let videoBytesTotal = 0;
    for (let i = 0; i < videoCount; i++) {
      videoBytesTotal += view.getUint32(videoStsz.payloadOffset + 12 + i * 4);
    }

    const audioMdia = findBox(
      result.bytes,
      "mdia",
      traks[1].payloadOffset,
      traks[1].offset + traks[1].size,
    );
    const audioMinf = findBox(
      result.bytes,
      "minf",
      audioMdia.payloadOffset,
      audioMdia.offset + audioMdia.size,
    );
    const audioStbl = findBox(
      result.bytes,
      "stbl",
      audioMinf.payloadOffset,
      audioMinf.offset + audioMinf.size,
    );
    const audioStsd = findBox(
      result.bytes,
      "stsd",
      audioStbl.payloadOffset,
      audioStbl.offset + audioStbl.size,
    );
    const mp4a = findBox(
      result.bytes,
      "mp4a",
      audioStsd.payloadOffset + 8,
      audioStsd.offset + audioStsd.size,
    );
    const esds = findBox(
      result.bytes,
      "esds",
      mp4a.payloadOffset + 28,
      mp4a.offset + mp4a.size,
    );
    expect(result.bytes[esds.payloadOffset + 4 + 22]).toBe(0x11);
    expect(result.bytes[esds.payloadOffset + 4 + 23]).toBe(0x90);

    const audioStco = findBox(
      result.bytes,
      "stco",
      audioStbl.payloadOffset,
      audioStbl.offset + audioStbl.size,
    );
    const audioStsz = findBox(
      result.bytes,
      "stsz",
      audioStbl.payloadOffset,
      audioStbl.offset + audioStbl.size,
    );
    const audioCount = view.getUint32(audioStsz.payloadOffset + 8);
    expect(audioCount).toBe(3);
    let audioBytesTotal = 0;
    for (let i = 0; i < audioCount; i++) {
      audioBytesTotal += view.getUint32(audioStsz.payloadOffset + 12 + i * 4);
    }

    expect(view.getUint32(videoStco.payloadOffset + 8)).toBe(
      mdat.payloadOffset,
    );
    expect(view.getUint32(audioStco.payloadOffset + 8)).toBe(
      mdat.payloadOffset + videoBytesTotal,
    );
    expect(videoBytesTotal + audioBytesTotal).toBe(mdat.payloadSize);
  });
});
