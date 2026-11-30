import { Clock, Effect } from "effect";

import type { Camera } from "#/domain/types";

import { streamUrl } from "../api/contract";
import type { StoredFrame } from "./frameStore";
import { type Keyframe, KeyframeUnavailable, readKeyframe } from "./keyframe";
import { loadHls } from "./loadHls";
import { CameraOffline } from "./snapshotQueue";

export const TIMEOUT_MS = 60_000;

export const RETRY_DELAYS_MS = [2_000, 5_000] as const;
export const PLAYLIST_TIMEOUT_MS = 15_000;
const SEGMENT_TIMEOUT_MS = 20_000;
const MAX_WIDTH = 640;
const JPEG_QUALITY = 0.75;

const MIN_SEGMENT_S = 1;

const ONE_TRY = {
  default: {
    maxTimeToFirstByteMs: 15_000,
    maxLoadTimeMs: 20_000,
    timeoutRetry: null,
    errorRetry: null,
  },
};

export class CaptureTimedOut extends Error {}

class CodecUnsupported extends KeyframeUnavailable {}

type Segment = { url: string; duration: number; ended: boolean };

export function newestSegment(playlist: string, base: string): Segment {
  let newest: { duration: number; uri: string } | null = null;
  let duration: number | null = null;
  for (const line of playlist.split(/\r?\n/).map((l) => l.trim())) {
    if (line.startsWith("#EXTINF:"))
      duration = Number.parseFloat(line.slice("#EXTINF:".length));
    else if (line && !line.startsWith("#") && duration !== null) {
      if (duration >= MIN_SEGMENT_S || !newest)
        newest = { duration, uri: line };
      duration = null;
    }
  }
  if (!newest) throw new CameraOffline("The playlist lists no segment");
  return {
    url: new URL(newest.uri, base).href,
    duration: newest.duration,
    ended: playlist.includes("#EXT-X-ENDLIST"),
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

let keyframeDecoding = typeof VideoDecoder === "function";

async function keyframeSnapshot(
  segment: Segment,
  signal: AbortSignal,
): Promise<Blob | null> {
  if (!keyframeDecoding) return null;
  const response = await fetch(segment.url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(SEGMENT_TIMEOUT_MS)]),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  try {
    const frame = await decodeKeyframe(await readKeyframe(response.body));
    try {
      return await encodeJpeg(frame, frame.displayWidth, frame.displayHeight);
    } finally {
      frame.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof KeyframeUnavailable)) throw error;
    console.info("Decoding the keyframe failed, using the player:", error);
    if (error instanceof CodecUnsupported) keyframeDecoding = false;
    return null;
  }
}

async function decodeKeyframe({ codec, data }: Keyframe): Promise<VideoFrame> {
  const config = { codec, optimizeForLatency: true };
  const { supported } = await VideoDecoder.isConfigSupported(config);
  if (!supported) throw new CodecUnsupported(`Cannot decode ${codec}`);
  const frames: VideoFrame[] = [];
  let failure: unknown = null;
  const decoder = new VideoDecoder({
    output: (frame) => frames.push(frame),
    error: (error) => {
      failure = error;
    },
  });
  try {
    decoder.configure(config);
    decoder.decode(new EncodedVideoChunk({ type: "key", timestamp: 0, data }));
    await decoder.flush();
  } catch (error) {
    failure ??= error;
  } finally {
    if (decoder.state !== "closed") decoder.close();
  }
  const [frame, ...extra] = frames;
  for (const other of extra) other.close();
  if (failure !== null || !frame) {
    frame?.close();
    throw new KeyframeUnavailable(String(failure ?? "No frame decoded"));
  }
  return frame;
}

async function encodeJpeg(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Blob> {
  const scale = Math.min(1, MAX_WIDTH / width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d")?.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY),
  );
  if (!blob) throw new Error("The frame could not be encoded");
  return blob;
}

async function decodeFirstFrame(
  { src, segment }: Playlist,
  signal: AbortSignal,
): Promise<Blob> {
  const fromKeyframe = await keyframeSnapshot(segment, signal);
  if (fromKeyframe) return fromKeyframe;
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

const captureOnce = (camera: Camera) =>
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

export const captureFrame = (camera: Camera) =>
  withRetries(captureOnce(camera)).pipe(
    Effect.annotateLogs("streamId", camera.streamId),
  );

function lastModified(response: Response): Date | undefined {
  const header = response.headers.get("Last-Modified");
  const date = header ? new Date(header) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date : undefined;
}
