import { Clock, Effect } from "effect";

import type { Camera } from "#/domain/types";

import { streamUrl } from "../api/contract";
import type { StoredFrame } from "./frameStore";
import { CameraOffline } from "./snapshotQueue";

export const TIMEOUT_MS = 60_000;

export const RETRY_DELAYS_MS = [2_000, 5_000] as const;
export const PLAYLIST_TIMEOUT_MS = 15_000;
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

export function newestSegmentPlaylist(playlist: string, base: string) {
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
  const single = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${Math.ceil(newest.duration)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    `#EXTINF:${newest.duration},`,
    new URL(newest.uri, base).href,
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
  return { playlist: single, ended: playlist.includes("#EXT-X-ENDLIST") };
}

export const withRetries = <A, E, R>(
  once: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | CaptureTimedOut, R> =>
  Effect.gen(function* () {
    for (const delayMs of RETRY_DELAYS_MS) {
      const result = yield* Effect.result(once);
      if (result._tag === "Success") return result.success;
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
  single: string;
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
    const { playlist: single, ended } = yield* Effect.try({
      try: () => newestSegmentPlaylist(text, src),
      catch: (error) => error,
    });
    const capturedAt = new Date(yield* Clock.currentTimeMillis);
    const endedAt = ended ? (lastModified(response) ?? capturedAt) : undefined;
    const playlist: Playlist = {
      src,
      single,
      capturedAt,
      ...(endedAt ? { endedAt } : {}),
    };
    return playlist;
  });

async function decodeFirstFrame(
  { src, single }: Playlist,
  signal: AbortSignal,
): Promise<Blob> {
  const { default: Hls } = await import("hls.js");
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
    const scale = Math.min(1, MAX_WIDTH / video.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas
      .getContext("2d")
      ?.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY),
    );
    if (!blob) throw new Error("The frame could not be encoded");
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
