import { HELD_FRAME_MS, SHARED_FRAME_MS } from "../api/contract";
import { newestSegmentEntry } from "../api/playlist";
import {
  createKeyframeReader,
  type Keyframe,
  KeyframeUnavailable,
} from "../components/keyframe";
import {
  cctvFetch,
  CctvUnavailable,
  SESSION_REJECTED,
  withCctvSession,
} from "./cctv-session";
import { STREAM_FILE } from "./stream";

export const RANGE_BYTES = 65_536;
export const MAX_RANGES = 2;
export const MAX_CITY_CAPTURES = 6;
export const MAX_MEMORY_FRAMES = 256;
export const MAX_MEMORY_BYTES = 8 * 1024 * 1024;
const CAPTURE_TIMEOUT_MS = 20_000;
const WAIT_LIMIT_MS = 25_000;
const STREAM_ID = /^\d{1,40}$/;
const STREAMS_PATH = "/cctv-stream/streams/";
const PLAYLIST_BASE = `https://city.invalid${STREAMS_PATH}`;
const CACHE_PATH = "/api/frame-cache/";

export type Frame = {
  codec: string;
  data: Uint8Array<ArrayBuffer>;
  capturedAt: number;
  endedAt?: number;
};

type Outcome =
  | { kind: "frame"; frame: Frame }
  | { kind: "refused"; status: 404 | 422; reason: string }
  | { kind: "unavailable"; reason: string };

type Held = { outcome: Outcome; at: number; bytes: number };

type Capture = { outcome: Promise<Outcome>; startedAt: number };

export type FrameRequest = {
  streamId: string;
  fresh: boolean;
  origin: string;
  waitUntil: (promise: Promise<unknown>) => void;
};

const held = new Map<string, Held>();
let heldBytes = 0;
const inFlight = new Map<string, Capture>();
let citySlotsInUse = 0;
const waitingForSlot: (() => void)[] = [];

export function forgetFrames() {
  held.clear();
  heldBytes = 0;
  inFlight.clear();
  citySlotsInUse = 0;
  waitingForSlot.length = 0;
}

export function cityCapturesRunning() {
  return citySlotsInUse;
}

function hold(streamId: string, outcome: Outcome) {
  forget(streamId);
  const at = outcome.kind === "frame" ? outcome.frame.capturedAt : Date.now();
  const bytes = outcome.kind === "frame" ? outcome.frame.data.length : 0;
  held.set(streamId, { outcome, at, bytes });
  heldBytes += bytes;
  while (held.size > MAX_MEMORY_FRAMES || heldBytes > MAX_MEMORY_BYTES) {
    const oldest = held.keys().next().value;
    if (oldest === undefined) break;
    forget(oldest);
  }
}

function forget(streamId: string) {
  const entry = held.get(streamId);
  if (!entry) return;
  heldBytes -= entry.bytes;
  held.delete(streamId);
}

function recall(streamId: string, fresh: boolean): Outcome | null {
  const entry = held.get(streamId);
  if (!entry) return null;
  const age = Date.now() - entry.at;
  if (age < HELD_FRAME_MS) return entry.outcome;
  if (entry.outcome.kind === "frame" && age < SHARED_FRAME_MS)
    return fresh ? null : entry.outcome;
  forget(streamId);
  return null;
}

async function citySlot(): Promise<() => void> {
  if (citySlotsInUse >= MAX_CITY_CAPTURES)
    await new Promise<void>((resolve) => waitingForSlot.push(resolve));
  else citySlotsInUse++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waitingForSlot.shift();
    if (next) next();
    else citySlotsInUse--;
  };
}

function sharedCache(): Cache | null {
  try {
    const storage = globalThis.caches as
      (CacheStorage & { default?: Cache }) | undefined;
    return storage?.default ?? null;
  } catch {
    return null;
  }
}

const cacheKey = (origin: string, streamId: string) =>
  new URL(`${CACHE_PATH}${streamId}`, origin).href;

function frameHeaders(frame: Frame, cacheControl: string) {
  const headers = new Headers({
    "Content-Type": "video/h264",
    "X-Frame-Codec": frame.codec,
    "X-Frame-Captured-At": String(frame.capturedAt),
    "Cache-Control": cacheControl,
  });
  if (frame.endedAt !== undefined)
    headers.set("X-Frame-Ended-At", String(frame.endedAt));
  return headers;
}

function headerNumber(headers: Headers, name: string): number | undefined {
  const value = headers.get(name);
  const parsed = value === null ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function cachedFrame(key: string): Promise<Frame | null> {
  try {
    const response = await sharedCache()?.match(key);
    if (!response) return null;
    const codec = response.headers.get("X-Frame-Codec");
    const capturedAt = headerNumber(response.headers, "X-Frame-Captured-At");
    const endedAt = headerNumber(response.headers, "X-Frame-Ended-At");
    const data = new Uint8Array(await response.arrayBuffer());
    if (!codec || capturedAt === undefined || data.length === 0) return null;
    if (Date.now() - capturedAt >= SHARED_FRAME_MS) return null;
    return {
      codec,
      data,
      capturedAt,
      ...(endedAt === undefined ? {} : { endedAt }),
    };
  } catch {
    return null;
  }
}

async function storeShared(key: string, frame: Frame) {
  try {
    const maxAge = Math.max(
      1,
      Math.floor((frame.capturedAt + SHARED_FRAME_MS - Date.now()) / 1000),
    );
    await sharedCache()?.put(
      key,
      new Response(frame.data, {
        headers: frameHeaders(frame, `public, max-age=${maxAge}`),
      }),
    );
  } catch {
    return;
  }
}

async function cityFile(file: string, init: RequestInit): Promise<Response> {
  return withCctvSession(async (headers) => {
    const response = await cctvFetch(`/cctv-stream/streams/${file}`, {
      ...init,
      headers: { ...headers, ...(init.headers as Record<string, string>) },
    });
    if (response.status !== 403) return response;
    await response.body?.cancel();
    return SESSION_REJECTED;
  });
}

function segmentFile(uri: string): string | null {
  const url = new URL(uri, PLAYLIST_BASE);
  if (url.origin !== new URL(PLAYLIST_BASE).origin || url.search) return null;
  if (!url.pathname.startsWith(STREAMS_PATH)) return null;
  const file = url.pathname.slice(STREAMS_PATH.length);
  return STREAM_FILE.test(file) && file.endsWith(".ts") ? file : null;
}

function lastModified(response: Response): number | undefined {
  const header = response.headers.get("Last-Modified");
  const at = header ? Date.parse(header) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

async function pushUntilKeyframe(
  reader: ReturnType<typeof createKeyframeReader>,
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<{ keyframe: Keyframe | null; bytes: number; done: boolean }> {
  const source = body.getReader();
  let bytes = 0;
  try {
    while (bytes < limit) {
      const { done, value } = await source.read();
      if (done) return { keyframe: null, bytes, done: true };
      const chunk = value.subarray(0, limit - bytes);
      bytes += chunk.length;
      const keyframe = reader.push(chunk);
      if (keyframe) return { keyframe, bytes, done: false };
    }
    return { keyframe: null, bytes, done: false };
  } finally {
    void source.cancel().catch(() => {});
  }
}

const incomplete = () =>
  new KeyframeUnavailable(
    `The keyframe is not complete within ${MAX_RANGES} ranges`,
  );

export async function segmentKeyframe(
  fetchRange: (start: number, end: number) => Promise<Response>,
): Promise<Keyframe> {
  const reader = createKeyframeReader();
  let start = 0;
  for (let range = 0; range < MAX_RANGES; range++) {
    const response = await fetchRange(start, start + RANGE_BYTES - 1);
    if (response.status === 416) {
      await response.body?.cancel();
      return reader.end();
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new CctvUnavailable(`The segment answered HTTP ${response.status}`);
    }
    const ranged = response.status === 206;
    if (!ranged && start > 0) {
      await response.body.cancel();
      throw incomplete();
    }
    const limit = ranged ? RANGE_BYTES : MAX_RANGES * RANGE_BYTES;
    const { keyframe, bytes, done } = await pushUntilKeyframe(
      reader,
      response.body,
      limit,
    );
    if (keyframe) return keyframe;
    if (!ranged) {
      if (done) return reader.end();
      throw incomplete();
    }
    const total = rangeTotal(response.headers.get("Content-Range"));
    start += bytes;
    if (bytes < RANGE_BYTES || (total !== null && start >= total))
      return reader.end();
  }
  throw incomplete();
}

function rangeTotal(header: string | null): number | null {
  const match = header?.match(/\/(\d+)\s*$/);
  return match ? Number(match[1]) : null;
}

async function capture(
  streamId: string,
  signal: AbortSignal,
): Promise<Outcome> {
  const playlistResponse = await cityFile(`${streamId}.m3u8`, { signal });
  if (playlistResponse.status === 404) {
    await playlistResponse.body?.cancel();
    return { kind: "refused", status: 404, reason: "Stream is offline" };
  }
  if (!playlistResponse.ok) {
    await playlistResponse.body?.cancel();
    return {
      kind: "unavailable",
      reason: `The playlist answered HTTP ${playlistResponse.status}`,
    };
  }
  const playlist = await playlistResponse.text();
  const capturedAt = Date.now();
  const newest = newestSegmentEntry(playlist);
  if (!newest)
    return {
      kind: "refused",
      status: 404,
      reason: "The playlist lists no segment",
    };
  const file = segmentFile(newest.uri);
  if (!file)
    return {
      kind: "unavailable",
      reason: "The playlist names a segment outside the stream proxy",
    };
  try {
    const keyframe = await segmentKeyframe((start, end) =>
      cityFile(file, { signal, headers: { Range: `bytes=${start}-${end}` } }),
    );
    const endedAt = newest.ended
      ? (lastModified(playlistResponse) ?? capturedAt)
      : undefined;
    return {
      kind: "frame",
      frame: {
        codec: keyframe.codec,
        data: new Uint8Array(keyframe.data),
        capturedAt,
        ...(endedAt === undefined ? {} : { endedAt }),
      },
    };
  } catch (error) {
    if (error instanceof KeyframeUnavailable)
      return { kind: "refused", status: 422, reason: error.message };
    throw error;
  }
}

function abandoned(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    }),
  );
}

async function captureOnce(
  streamId: string,
  key: string,
  waitUntil: FrameRequest["waitUntil"],
): Promise<Outcome> {
  const release = await citySlot();
  const signal = AbortSignal.timeout(CAPTURE_TIMEOUT_MS);
  let outcome: Outcome;
  try {
    outcome = await Promise.race([
      capture(streamId, signal),
      abandoned(signal),
    ]);
  } catch (error) {
    outcome = {
      kind: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    release();
  }
  hold(streamId, outcome);
  if (outcome.kind === "frame") waitUntil(storeShared(key, outcome.frame));
  return outcome;
}

function startCapture(
  streamId: string,
  key: string,
  waitUntil: FrameRequest["waitUntil"],
): Capture {
  const entry: Capture = {
    startedAt: Date.now(),
    outcome: captureOnce(streamId, key, waitUntil).finally(() => {
      if (inFlight.get(streamId) === entry) inFlight.delete(streamId);
    }),
  };
  inFlight.set(streamId, entry);
  waitUntil(entry.outcome);
  return entry;
}

async function awaitCapture(streamId: string, entry: Capture) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Outcome>((resolve) => {
    timer = setTimeout(
      () => {
        if (inFlight.get(streamId) === entry) inFlight.delete(streamId);
        resolve({ kind: "unavailable", reason: "The capture did not finish" });
      },
      Math.max(0, entry.startedAt + WAIT_LIMIT_MS - Date.now()),
    );
  });
  try {
    return await Promise.race([entry.outcome, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function findFrame({
  streamId,
  fresh,
  origin,
  waitUntil,
}: FrameRequest): Promise<Outcome> {
  const key = cacheKey(origin, streamId);
  const local = recall(streamId, fresh);
  if (local) return local;
  const running = inFlight.get(streamId);
  if (running) return awaitCapture(streamId, running);
  if (!fresh) {
    const shared = await cachedFrame(key);
    if (shared) {
      const outcome: Outcome = { kind: "frame", frame: shared };
      hold(streamId, outcome);
      return outcome;
    }
  }
  const entry =
    inFlight.get(streamId) ?? startCapture(streamId, key, waitUntil);
  return awaitCapture(streamId, entry);
}

export async function streamFrame(request: FrameRequest): Promise<Response> {
  if (!STREAM_ID.test(request.streamId))
    return new Response("Invalid stream id", { status: 400 });
  const outcome = await findFrame(request);
  if (outcome.kind === "unavailable") throw new CctvUnavailable(outcome.reason);
  if (outcome.kind === "refused")
    return new Response(outcome.reason, {
      status: outcome.status,
      headers: { "Cache-Control": "no-store" },
    });
  return new Response(outcome.frame.data, {
    headers: frameHeaders(outcome.frame, "no-store"),
  });
}
