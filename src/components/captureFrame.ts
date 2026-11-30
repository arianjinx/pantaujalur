import { Clock, Effect } from "effect";

import type { Camera } from "#/domain/types";

import { frameUrl, streamUrl } from "../api/contract";
import { newestSegmentEntry } from "../api/playlist";
import type { StoredFrame } from "./frameStore";
import { KeyframeUnavailable } from "./keyframe";
import {
  canDecodeKeyframes,
  CodecUnsupported,
  encodeJpeg,
  keyframeJpeg,
} from "./keyframeImage";
import { loadHls } from "./loadHls";
import { CameraOffline } from "./snapshotQueue";

export const TIMEOUT_MS = 60_000;

export const RETRY_DELAYS_MS = [2_000, 5_000] as const;
export const PLAYLIST_TIMEOUT_MS = 15_000;
const FRAME_TIMEOUT_MS = 25_000;

const ONE_TRY = {
  default: {
    maxTimeToFirstByteMs: 15_000,
    maxLoadTimeMs: 20_000,
    timeoutRetry: null,
    errorRetry: null,
  },
};

export class CaptureTimedOut extends Error {}

type Segment = { url: string; duration: number; ended: boolean };

export function newestSegment(playlist: string, base: string): Segment {
  const newest = newestSegmentEntry(playlist);
  if (!newest) throw new CameraOffline("The playlist lists no segment");
  return {
    url: new URL(newest.uri, base).href,
    duration: newest.duration,
    ended: newest.ended,
  };
}

export function newestSegmentPlaylist(playlist: string, base: string) {
  const { url, duration, ended } = newestSegment(playlist, base);
  return { playlist: singleSegmentPlaylist(url, duration), ended };
}

function singleSegmentPlaylist(url: string, duration: number) {
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${Math.ceil(duration)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    `#EXTINF:${duration},`,
    url,
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
}

export const withRetries = <A, E, R>(
  once: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | CaptureTimedOut, R> =>
  Effect.gen(function* () {
    for (const delayMs of RETRY_DELAYS_MS) {
      const result = yield* Effect.result(once);
      if (result._tag === "Success") return result.success;
      if (result.failure instanceof CameraOffline)
        return yield* Effect.fail(result.failure);
      yield* Effect.logDebug("Capture failed, retrying", result.failure);
      yield* Effect.sleep(delayMs);
    }
    return yield* once;
  }).pipe(
    Effect.timeoutOrElse({
      duration: TIMEOUT_MS,
      orElse: () =>
        Effect.fail(new CaptureTimedOut("The capture took over 60 s")),
    }),
  );

type Playlist = {
  src: string;
  segment: Segment;
  capturedAt: Date;
  endedAt?: Date;
};

const fetchPlaylist = (camera: Camera) =>
  Effect.gen(function* () {
    const src = new URL(streamUrl(camera.streamId), location.href).href;
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(src, { signal }),
      catch: (error) => error,
    }).pipe(
      Effect.timeoutOrElse({
        duration: PLAYLIST_TIMEOUT_MS,
        orElse: () => Effect.fail(new Error("The playlist took over 15 s")),
      }),
    );
    if (response.status === 404)
      return yield* Effect.fail(new CameraOffline("HTTP 404"));
    if (!response.ok)
      return yield* Effect.fail(new Error(`HTTP ${response.status}`));
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (error) => error,
    });
    const segment = yield* Effect.try({
      try: () => newestSegment(text, src),
      catch: (error) => error,
    });
    const capturedAt = new Date(yield* Clock.currentTimeMillis);
    const endedAt = segment.ended
      ? (lastModified(response) ?? capturedAt)
      : undefined;
    const playlist: Playlist = {
      src,
      segment,
      capturedAt,
      ...(endedAt ? { endedAt } : {}),
    };
    return playlist;
  });

let keyframeDecoding = canDecodeKeyframes();

export type CaptureOptions = { fresh?: boolean };

export function frameTimes(headers: Headers, receivedAt: number) {
  const serverNow = Date.parse(headers.get("Date") ?? "");
  const skew = Number.isNaN(serverNow) ? 0 : receivedAt - serverNow;
  const onDevice = (name: string) => {
    const value = headers.get(name);
    const at = value === null ? Number.NaN : Number(value);
    return Number.isFinite(at) ? new Date(at + skew) : undefined;
  };
  const captured = onDevice("X-Frame-Captured-At");
  const endedAt = onDevice("X-Frame-Ended-At");
  const capturedAt = new Date(
    Math.min(receivedAt, captured?.getTime() ?? receivedAt),
  );
  return { capturedAt, ...(endedAt ? { endedAt } : {}) };
}

async function serverKeyframe(
  camera: Camera,
  fresh: boolean,
  signal: AbortSignal,
): Promise<StoredFrame | null> {
  if (!keyframeDecoding) return null;
  const response = await fetch(frameUrl(camera.streamId, fresh), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(FRAME_TIMEOUT_MS)]),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    throw new CameraOffline("HTTP 404");
  }
  if (response.status === 422) {
    await response.body?.cancel();
    console.info("The segment has no keyframe, using the player");
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const codec = response.headers.get("X-Frame-Codec") ?? "";
  const data = new Uint8Array(await response.arrayBuffer());
  const times = frameTimes(response.headers, Date.now());
  try {
    const blob = await keyframeJpeg({ codec, data });
    return { blob, ...times };
  } catch (error) {
    signal.throwIfAborted();
    if (
      !(error instanceof KeyframeUnavailable) &&
      !(error instanceof TypeError)
    )
      throw error;
    console.info("Decoding the keyframe failed, using the player:", error);
    if (error instanceof CodecUnsupported) keyframeDecoding = false;
    return null;
  }
}

async function decodeFirstFrame(
  { src, segment }: Playlist,
  signal: AbortSignal,
): Promise<Blob> {
  const single = singleSegmentPlaylist(segment.url, segment.duration);
  const Hls = await loadHls();
  signal.throwIfAborted();
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  const playlistUrl = URL.createObjectURL(
    new Blob([single], { type: "application/vnd.apple.mpegurl" }),
  );
  let hls: InstanceType<typeof Hls> | null = null;
  let onAbort = () => {};

  const firstFrame = new Promise<void>((resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort);
    video.addEventListener("loadeddata", () => resolve(), { once: true });
    video.addEventListener(
      "error",
      () => reject(new Error("The stream could not be decoded")),
      { once: true },
    );
    if (Hls.isSupported()) {
      hls = new Hls({
        capLevelToPlayerSize: false,
        manifestLoadPolicy: ONE_TRY,
        playlistLoadPolicy: ONE_TRY,
        fragLoadPolicy: ONE_TRY,
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal)
          reject(
            new Error(
              data.response?.code ? `HTTP ${data.response.code}` : data.details,
            ),
          );
      });
      hls.loadSource(playlistUrl);
      hls.attachMedia(video);
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = src;
    } else {
      reject(new Error("This browser cannot play HLS"));
    }
    void video.play().catch(() => {});
  });

  try {
    await firstFrame;
    const blob = await encodeJpeg(video, video.videoWidth, video.videoHeight);
    signal.throwIfAborted();
    return blob;
  } finally {
    signal.removeEventListener("abort", onAbort);
    (hls as InstanceType<typeof Hls> | null)?.destroy();
    URL.revokeObjectURL(playlistUrl);
    video.removeAttribute("src");
    video.load();
  }
}

const captureFromPlaylist = (camera: Camera) =>
  Effect.gen(function* () {
    const playlist = yield* fetchPlaylist(camera);
    const blob = yield* Effect.tryPromise({
      try: (signal) => decodeFirstFrame(playlist, signal),
      catch: (error) => error,
    });
    const frame: StoredFrame = {
      blob,
      capturedAt: playlist.capturedAt,
      ...(playlist.endedAt ? { endedAt: playlist.endedAt } : {}),
    };
    return frame;
  });

const captureOnce = (camera: Camera, fresh: boolean) =>
  Effect.gen(function* () {
    const fromServer = yield* Effect.tryPromise({
      try: (signal) => serverKeyframe(camera, fresh, signal),
      catch: (error) => error,
    });
    return fromServer ?? (yield* captureFromPlaylist(camera));
  });

export const captureFrame = (camera: Camera, options: CaptureOptions = {}) =>
  withRetries(captureOnce(camera, options.fresh === true)).pipe(
    Effect.annotateLogs("streamId", camera.streamId),
  );

function lastModified(response: Response): Date | undefined {
  const header = response.headers.get("Last-Modified");
  const date = header ? new Date(header) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date : undefined;
}
