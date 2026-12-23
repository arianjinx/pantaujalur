import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { Effect, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import type {
  FragmentLoaderContext,
  HlsConfig,
  LoaderCallbacks,
  LoaderConfiguration,
  PlaylistLoaderContext,
} from "hls.js";

import type { Camera } from "#/domain/types";

import {
  applyTrimToSegments,
  buildVodPlaylist,
  byteLengthOf,
  clampTrimRange,
  clipDownloadName,
  concatSegments,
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
import { createLocalVodLoaders, LOCAL_VOD_URL } from "./localVodLoader";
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

describe("buildVodPlaylist, concatSegments, and formatting", () => {
  test("builds valid VOD playlists with and without discontinuity tags", () => {
    const plain = buildVodPlaylist([
      { durationS: 2 },
      { durationS: 2.4 },
      { durationS: 1.5 },
    ]);
    expect(plain).toBe(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:3",
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:VOD",
        "#EXTINF:2.000000,",
        "seg-0.ts",
        "#EXTINF:2.400000,",
        "seg-1.ts",
        "#EXTINF:1.500000,",
        "seg-2.ts",
        "#EXT-X-ENDLIST",
        "",
      ].join("\n"),
    );

    const discontinuous = buildVodPlaylist([
      { durationS: 2, discontinuity: true },
      { durationS: 2, discontinuity: true },
      { durationS: 2 },
    ]);
    expect(discontinuous).toBe(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:2",
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:VOD",
        "#EXTINF:2.000000,",
        "seg-0.ts",
        "#EXT-X-DISCONTINUITY",
        "#EXTINF:2.000000,",
        "seg-1.ts",
        "#EXTINF:2.000000,",
        "seg-2.ts",
        "#EXT-X-ENDLIST",
        "",
      ].join("\n"),
    );
  });

  test("concatSegments preserves exact recorded segment bytes in order", async () => {
    const baseline = await readFixture("segment-baseline-head.bin");
    const main = await readFixture("segment-main-head.bin");
    const segments: RecordedSegment[] = [
      { uri: "seg-0.ts", durationS: 2, bytes: baseline },
      { uri: "seg-1.ts", durationS: 2, bytes: main },
    ];
    const blob = concatSegments(segments);
    expect(blob.type).toBe("video/mp2t");
    expect(blob.size).toBe(baseline.byteLength + main.byteLength);
    const merged = new Uint8Array(await blob.arrayBuffer());
    expect(merged.subarray(0, baseline.byteLength)).toEqual(baseline);
    expect(merged.subarray(baseline.byteLength)).toEqual(main);
  });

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
    ).toBe("pantaujalur-alun-alun-malang-20261223-101530.ts");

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

describe("createLocalVodLoaders and recording-store", () => {
  test("serves VOD playlist and copies segment buffers without detaching originals", async () => {
    const baseline = await readFixture("segment-baseline-head.bin");
    const main = await readFixture("segment-main-head.bin");
    const segments: RecordedSegment[] = [
      { uri: "a.ts", durationS: 2, bytes: baseline },
      { uri: "b.ts", durationS: 2.5, bytes: main, discontinuity: true },
    ];
    const { pLoader: PlaylistLoader, fLoader: FragmentLoader } =
      createLocalVodLoaders(segments);

    const playlistData = await new Promise<string>((resolve, reject) => {
      const loader = new PlaylistLoader({} as HlsConfig);
      const callbacks: LoaderCallbacks<PlaylistLoaderContext> = {
        onSuccess: (response) => resolve(String(response.data)),
        onError: (err) => reject(new Error(err.text)),
        onTimeout: () => reject(new Error("timeout")),
      };
      loader.load(
        { url: LOCAL_VOD_URL } as PlaylistLoaderContext,
        {} as LoaderConfiguration,
        callbacks,
      );
    });
    expect(playlistData).toBe(buildVodPlaylist(segments));

    const fragmentBuffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const loader = new FragmentLoader({} as HlsConfig);
      const callbacks: LoaderCallbacks<FragmentLoaderContext> = {
        onSuccess: (response) => resolve(response.data as ArrayBuffer),
        onError: (err) => reject(new Error(err.text)),
        onTimeout: () => reject(new Error("timeout")),
      };
      loader.load(
        {
          url: "https://recording.local/clip/seg-1.ts",
        } as FragmentLoaderContext,
        {} as LoaderConfiguration,
        callbacks,
      );
    });
    expect(new Uint8Array(fragmentBuffer)).toEqual(main);
    expect(fragmentBuffer).not.toBe(main.buffer);

    const missingCode = await new Promise<number>((resolve, reject) => {
      const loader = new FragmentLoader({} as HlsConfig);
      const callbacks: LoaderCallbacks<FragmentLoaderContext> = {
        onSuccess: () => reject(new Error("expected error")),
        onError: (err) => resolve(err.code),
        onTimeout: () => reject(new Error("timeout")),
      };
      loader.load(
        {
          url: "https://recording.local/clip/seg-99.ts",
        } as FragmentLoaderContext,
        {} as LoaderConfiguration,
        callbacks,
      );
    });
    expect(missingCode).toBe(404);

    let abortedCallbackFired = false;
    let successAfterAbort = false;
    const abortLoader = new PlaylistLoader({} as HlsConfig);
    abortLoader.load(
      { url: LOCAL_VOD_URL } as PlaylistLoaderContext,
      {} as LoaderConfiguration,
      {
        onSuccess: () => {
          successAfterAbort = true;
        },
        onError: () => {},
        onTimeout: () => {},
        onAbort: () => {
          abortedCallbackFired = true;
        },
      },
    );
    abortLoader.abort();
    await flush();
    expect(abortedCallbackFired).toBe(true);
    expect(successAfterAbort).toBe(false);
    abortLoader.destroy();
  });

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
