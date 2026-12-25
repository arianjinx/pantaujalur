import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { join } from "node:path";

import { HELD_FRAME_MS, SHARED_FRAME_MS } from "../api/contract";
import { createKeyframeReader, nalTypes } from "../components/keyframe";
import { CctvUnavailable, forgetCctvSessions } from "./cctv-session";
import {
  cityCapturesRunning,
  forgetFrames,
  MAX_CITY_CAPTURES,
  MAX_WAITING_CAPTURES,
  RANGE_BYTES,
  SLOT_LOST_AFTER_MS,
  streamFrame,
} from "./frame";

const TESTDATA = join(import.meta.dir, "../../../../testdata");
const TS_PACKET = 188;
const LAST_MODIFIED = "Mon, 30 Nov 2026 03:00:00 GMT";
const STREAM_BASE = "/teman/WebRTCApp/streams/";

const recordedHeads = [
  {
    file: "segment-baseline-head.bin",
    codec: "avc1.42001f",
    size: 18381,
    nals: [9, 7, 8, 6, 5],
  },
  {
    file: "segment-main-head.bin",
    codec: "avc1.4d6020",
    size: 33191,
    nals: [9, 7, 8, 5],
  },
];

async function recorded(file: string) {
  return new Uint8Array(await Bun.file(join(TESTDATA, file)).arrayBuffer());
}

function nullPackets(count: number) {
  const bytes = new Uint8Array(count * TS_PACKET).fill(0xff);
  for (let i = 0; i < count; i++)
    bytes.set([0x47, 0x1f, 0xff, 0x10], i * TS_PACKET);
  return bytes;
}

function joined(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function referenceKeyframe(bytes: Uint8Array) {
  const reader = createKeyframeReader();
  return new Uint8Array((reader.push(bytes) ?? reader.end()).data);
}

const livePlaylist = `#EXTM3U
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

type City = {
  playlist: string | null;
  segment: Uint8Array;
  honorsRange: boolean;
  segmentName: string;
};

const portalPage = `<script>self.__next_f.push([1,${JSON.stringify(
  `a:{"initialCameras":${JSON.stringify([
    {
      id: "cam-42",
      name: "Jl. Ijen",
      stream_id: "42",
      latitude: "-7.97",
      longitude: "112.62",
    },
  ])}}`,
)}])</script>`;

let city: City;
let requests: Request[] = [];
let segmentBytesSent = 0;
const realFetch = globalThis.fetch;
const realCaches = globalThis.caches;

function chunked(bytes: Uint8Array) {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      const chunk = bytes.slice(offset, offset + 1000);
      offset += chunk.length;
      segmentBytesSent += chunk.length;
      controller.enqueue(chunk);
    },
  });
}

async function answer(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/") return new Response(portalPage);
  if (path === "/api/stream/session")
    return new Response(
      JSON.stringify({ status: true, data: { expires_in: 900 } }),
      {
        headers: [
          ["Content-Type", "application/json"],
          ["Set-Cookie", "__Host-psid=s1; Path=/; HttpOnly; Secure"],
        ],
      },
    );
  if (path === "/api/stream/token") {
    const body = (await request.clone().json()) as { stream_id?: string };
    const streamId = body.stream_id ?? "42";
    return new Response(
      JSON.stringify({
        status: true,
        data: {
          stream_id: streamId,
          ttl_seconds: 600,
          stream_url: `${STREAM_BASE}${streamId}.m3u8`,
        },
      }),
      {
        headers: [
          ["Content-Type", "application/json"],
          ["Set-Cookie", `__Secure-sg=t-${streamId}; Path=/; HttpOnly; Secure`],
        ],
      },
    );
  }
  if (path.endsWith(".m3u8"))
    return city.playlist === null
      ? new Response("Not Found", { status: 404 })
      : new Response(city.playlist, {
          headers: { "Last-Modified": LAST_MODIFIED },
        });
  if (path !== `${STREAM_BASE}${city.segmentName}`)
    return new Response("Not Found", { status: 404 });
  const range = request.headers.get("Range")?.match(/^bytes=(\d+)-(\d+)$/);
  if (!city.honorsRange || !range)
    return new Response(chunked(city.segment), {
      headers: { "Content-Type": "video/mp2t" },
    });
  const start = Number(range[1]);
  const end = Math.min(Number(range[2]), city.segment.length - 1);
  if (start >= city.segment.length) return new Response(null, { status: 416 });
  return new Response(chunked(city.segment.slice(start, end + 1)), {
    status: 206,
    headers: {
      "Content-Type": "video/mp2t",
      "Content-Range": `bytes ${start}-${end}/${city.segment.length}`,
    },
  });
}

let playlistGate: Promise<void> | null = null;

const fakeFetch = (async (
  input: string | URL | Request,
  init?: RequestInit,
) => {
  const request = new Request(input, init);
  requests.push(request);
  if (playlistGate && request.url.endsWith(".m3u8")) await playlistGate;
  return answer(request);
}) as unknown as typeof fetch;

beforeAll(() => {
  delete process.env.CCTV_UPSTREAM_URL;
  globalThis.fetch = fakeFetch;
});
afterAll(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
  globalThis.caches = realCaches;
});

let clock = Date.parse("2026-11-30T03:00:00Z");
const later = (ms: number) => {
  clock += ms;
  setSystemTime(new Date(clock));
};

beforeEach(async () => {
  later(SHARED_FRAME_MS);
  playlistGate = null;
  globalThis.fetch = fakeFetch;
  forgetFrames();
  forgetCctvSessions();
  requests = [];
  segmentBytesSent = 0;
  city = {
    playlist: livePlaylist,
    segment: await recorded("segment-baseline-head.bin"),
    honorsRange: true,
    segmentName: "42_0p28257.ts",
  };
  Reflect.deleteProperty(globalThis, "caches");
});

let pending: Promise<unknown>[] = [];
const ask = (streamId = "42", fresh = false) =>
  streamFrame({
    streamId,
    fresh,
    origin: "http://localhost:1337",
    waitUntil: (promise) => pending.push(promise),
  });

const cityAsks = () =>
  requests
    .map((r) => new URL(r.url).pathname)
    .filter((path) => path.startsWith(STREAM_BASE));

async function frameOf(response: Response) {
  return {
    status: response.status,
    codec: response.headers.get("X-Frame-Codec"),
    type: response.headers.get("Content-Type"),
    cache: response.headers.get("Cache-Control"),
    capturedAt: Number(response.headers.get("X-Frame-Captured-At")),
    endedAt: response.headers.get("X-Frame-Ended-At"),
    data: new Uint8Array(await response.arrayBuffer()),
  };
}

describe("streamFrame", () => {
  for (const head of recordedHeads)
    test(`replays ${head.file} through a city that honors Range: one 64 KiB range, the keyframe the reader finds`, async () => {
      city.segment = await recorded(head.file);
      const before = Date.now();
      const frame = await frameOf(await ask());
      expect(frame.status).toBe(200);
      expect(frame.type).toBe("video/h264");
      expect(frame.cache).toBe("no-store");
      expect(frame.codec).toBe(head.codec);
      expect(frame.data.length).toBe(head.size);
      expect(nalTypes(frame.data)).toEqual(head.nals);
      expect(frame.data).toEqual(referenceKeyframe(city.segment));
      expect(frame.capturedAt).toBeGreaterThanOrEqual(before);
      expect(frame.endedAt).toBeNull();
      const segmentAsks = requests.filter((r) => r.url.endsWith(".ts"));
      expect(segmentAsks.map((r) => r.headers.get("Range"))).toEqual([
        `bytes=0-${RANGE_BYTES - 1}`,
      ]);
    });

  test("reads a city that ignores Range, as the relay deployed today does, only until the keyframe", async () => {
    city.honorsRange = false;
    city.segment = joined(
      await recorded("segment-baseline-head.bin"),
      nullPackets(1000),
    );
    const frame = await frameOf(await ask());
    expect(frame.data).toEqual(referenceKeyframe(city.segment));
    expect(frame.data.length).toBe(18381);
    expect(segmentBytesSent).toBeLessThan(25_000);
  });

  test("continues with the next range when the keyframe crosses the first one", async () => {
    const head = await recorded("segment-main-head.bin");
    city.segment = joined(nullPackets(300), head);
    expect(300 * TS_PACKET + 564).toBeLessThan(RANGE_BYTES);
    expect(city.segment.length).toBeGreaterThan(RANGE_BYTES);
    const frame = await frameOf(await ask());
    expect(frame.codec).toBe("avc1.4d6020");
    expect(frame.data).toEqual(referenceKeyframe(head));
    expect(
      requests
        .filter((r) => r.url.endsWith(".ts"))
        .map((r) => r.headers.get("Range")),
    ).toEqual([
      `bytes=0-${RANGE_BYTES - 1}`,
      `bytes=${RANGE_BYTES}-${2 * RANGE_BYTES - 1}`,
    ]);
  });

  test("answers 404 when the city has no playlist, asks for no segment, holds the answer 10 s and no longer", async () => {
    city.playlist = null;
    expect((await ask()).status).toBe(404);
    later(HELD_FRAME_MS - 1);
    expect((await ask("42", true)).status).toBe(404);
    expect(cityAsks()).toEqual(["/teman/WebRTCApp/streams/42.m3u8"]);
    later(1);
    expect((await ask()).status).toBe(404);
    expect(cityAsks()).toEqual([
      "/teman/WebRTCApp/streams/42.m3u8",
      "/teman/WebRTCApp/streams/42.m3u8",
    ]);
  });

  test("answers 404 for a playlist that lists no segment", async () => {
    city.playlist = "#EXTM3U\n#EXT-X-VERSION:3\n";
    expect((await ask()).status).toBe(404);
  });

  test("answers 422 for a segment that ends before a keyframe, and asks the city again only after 10 s", async () => {
    city.segment = (await recorded("segment-baseline-head.bin")).slice(0, 564);
    expect((await ask()).status).toBe(422);
    expect((await ask("42", true)).status).toBe(422);
    later(HELD_FRAME_MS);
    expect((await ask()).status).toBe(422);
    expect(cityAsks().filter((path) => path.endsWith(".ts"))).toHaveLength(2);
  });

  test("gives up with 422 after two ranges when the keyframe is still incomplete", async () => {
    city.segment = joined(
      nullPackets(600),
      await recorded("segment-main-head.bin"),
    );
    expect(600 * TS_PACKET + 564 + 33_191).toBeGreaterThan(2 * RANGE_BYTES);
    expect((await ask()).status).toBe(422);
    expect(
      requests
        .filter((r) => r.url.endsWith(".ts"))
        .map((r) => r.headers.get("Range")),
    ).toEqual([
      `bytes=0-${RANGE_BYTES - 1}`,
      `bytes=${RANGE_BYTES}-${2 * RANGE_BYTES - 1}`,
    ]);
  });

  test("reads at most two ranges' worth from a city that ignores Range", async () => {
    city.honorsRange = false;
    city.segment = joined(
      nullPackets(800),
      await recorded("segment-main-head.bin"),
    );
    expect((await ask()).status).toBe(422);
    expect(segmentBytesSent).toBeLessThanOrEqual(2 * RANGE_BYTES + 2000);
  });

  test("dates an ended stream by its playlist's Last-Modified", async () => {
    city.playlist = `${livePlaylist}#EXT-X-ENDLIST\n`;
    const frame = await frameOf(await ask());
    expect(Number(frame.endedAt)).toBe(Date.parse(LAST_MODIFIED));
  });

  test("refuses a stream id that is not digits, and a segment name the proxy would not fetch", async () => {
    expect((await ask("../42")).status).toBe(400);
    city.playlist = "#EXTM3U\n#EXTINF:2.0,\n../../etc/passwd\n";
    await expect(ask()).rejects.toBeInstanceOf(CctvUnavailable);
    expect(cityAsks()).toEqual(["/teman/WebRTCApp/streams/42.m3u8"]);
  });

  test("serves a frame from the last 60 s without the city, and fresh=1 inside 10 s serves the held frame with no upstream call", async () => {
    const first = await frameOf(await ask());
    expect(cityAsks()).toHaveLength(2);
    later(HELD_FRAME_MS - 1);
    const held = await frameOf(await ask("42", true));
    expect(held.capturedAt).toBe(first.capturedAt);
    expect(held.data).toEqual(first.data);
    expect(cityAsks()).toHaveLength(2);
    later(SHARED_FRAME_MS - HELD_FRAME_MS);
    const shared = await frameOf(await ask());
    expect(shared.capturedAt).toBe(first.capturedAt);
    expect(cityAsks()).toHaveLength(2);
    const fresh = await frameOf(await ask("42", true));
    expect(fresh.capturedAt).toBeGreaterThan(first.capturedAt);
    expect(cityAsks()).toHaveLength(4);
    later(SHARED_FRAME_MS);
    await ask();
    expect(cityAsks()).toHaveLength(6);
  });

  test("joins concurrent asks for one stream into one capture, fresh=1 included", async () => {
    const together = await Promise.all([
      ask(),
      ask("42", true),
      ask(),
      ask("42", true),
    ]);
    expect(together.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(cityAsks()).toHaveLength(2);
  });

  test("keeps at most 6 captures toward the city at once: a 7th stream waits for a slot, a joined ask takes none", async () => {
    city.segment = await recorded("segment-baseline-head.bin");
    city.segmentName = "0_0p28257.ts";
    city.playlist = livePlaylist.replaceAll("42_", "0_");
    let open = () => {};
    playlistGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const ids = ["1", "2", "3", "4", "5", "6", "7"];
    const asked = [...ids.map((id) => ask(id)), ask("1", true)];
    await Bun.sleep(5);
    expect(MAX_CITY_CAPTURES).toBe(6);
    expect(cityCapturesRunning()).toBe(6);
    expect(cityAsks()).toEqual(
      ids.slice(0, 6).map((id) => `/teman/WebRTCApp/streams/${id}.m3u8`),
    );
    open();
    const answers = await Promise.all(asked);
    expect(answers.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(cityAsks().filter((path) => path.endsWith(".m3u8"))).toHaveLength(7);
    expect(cityAsks().at(-2)).toBe("/teman/WebRTCApp/streams/7.m3u8");
    expect(cityCapturesRunning()).toBe(0);
  });

  test("a full waiting line answers 502 at once and asks the city nothing more", async () => {
    city.segmentName = "0_0p28257.ts";
    city.playlist = livePlaylist.replaceAll("42_", "0_");
    let open = () => {};
    playlistGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const ids = Array.from(
      { length: MAX_CITY_CAPTURES + MAX_WAITING_CAPTURES },
      (_, i) => String(i + 1),
    );
    const asked = ids.map((id) => ask(id));
    await Bun.sleep(5);
    const refused = await ask("999").then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(CctvUnavailable);
    expect(cityAsks().filter((path) => path.endsWith(".m3u8"))).toHaveLength(
      MAX_CITY_CAPTURES,
    );
    open();
    const answers = await Promise.all(asked);
    expect(answers.every((r) => r.status === 200)).toBe(true);
    expect(cityAsks()).not.toContain("/teman/WebRTCApp/streams/999.m3u8");
    expect(cityCapturesRunning()).toBe(0);
  });

  test("a slot whose capture never came back is given out again after 30 s", async () => {
    city.segmentName = "0_0p28257.ts";
    city.playlist = livePlaylist.replaceAll("42_", "0_");
    let open = () => {};
    playlistGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const stuck = ["1", "2", "3", "4", "5", "6"].map((id) => ask(id));
    const waiting = ask("7");
    await Bun.sleep(5);
    expect(cityCapturesRunning()).toBe(6);
    playlistGate = null;
    later(SLOT_LOST_AFTER_MS + 1);
    const next = ask("8");
    expect((await waiting).status).toBe(200);
    expect((await next).status).toBe(200);
    open();
    await Promise.all(stuck);
    expect(cityCapturesRunning()).toBe(0);
  });

  test("keeps a frame in caches.default for another isolate, and a failing Cache API costs nothing", async () => {
    const stored = new Map<string, Response>();
    pending = [];
    Object.assign(globalThis, {
      caches: {
        default: {
          match: async (key: string) => stored.get(key)?.clone(),
          put: async (key: string, response: Response) => {
            stored.set(key, response);
          },
        },
      },
    });
    const first = await frameOf(await ask());
    await Promise.all(pending);
    expect([...stored.keys()]).toEqual([
      "http://localhost:1337/api/frame-cache/42",
    ]);
    forgetFrames();
    const other = await frameOf(await ask());
    expect(other.data).toEqual(first.data);
    expect(other.capturedAt).toBe(first.capturedAt);
    expect(other.cache).toBe("no-store");
    expect(cityAsks()).toHaveLength(2);

    Object.assign(globalThis, {
      caches: {
        default: {
          match: async () => {
            throw new Error("cache down");
          },
          put: async () => {
            throw new Error("cache down");
          },
        },
      },
    });
    forgetFrames();
    pending = [];
    expect((await ask()).status).toBe(200);
    await Promise.all(pending);
    expect(cityAsks()).toHaveLength(4);
  });
});
