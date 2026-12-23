import {
  Clock,
  Context,
  Effect,
  Fiber,
  Layer,
  Schema,
  type Scope,
  Stream,
} from "effect";
import * as Queue from "effect/Queue";
import { Command, Subscription } from "effect/ui";

import { streamUrl } from "../api/contract";
import { createKeyframeReader, type Keyframe } from "../components/keyframe";
import { canDecodeKeyframes, keyframeJpeg } from "../components/keyframeImage";
import { Camera } from "../domain/types";
import {
  type ActiveRecording,
  type ActiveRecordingStatus,
  applyTrimToSegments,
  formatByteSize,
  MAX_CONCURRENT_RECORDINGS,
  MAX_CONSECUTIVE_POLL_ERRORS,
  MAX_RECORDING_BYTES,
  MAX_RECORDING_DURATION_S,
  parsePlaylist,
  PLAYLIST_FETCH_TIMEOUT_MS,
  POLL_FALLBACK_MS,
  rawDurationOf,
  type RecordedSegment,
  type RecordingClip,
  type RecordingState,
  SEGMENT_FETCH_TIMEOUT_MS,
  selectNewSegments,
  summarizeClip,
} from "./hls-recording";
import {
  deleteClip as deleteStoredClip,
  loadAllClips,
  saveClip,
} from "./recording-store";

export type StreamFetcher = {
  fetchPlaylist: (
    streamId: string,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; status: number; url: string; text: string }>;
  fetchSegment: (
    uri: string,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; status: number; bytes: Uint8Array }>;
};

export type RecordingSeed = {
  activeCameras?: readonly Camera[];
  clips?: readonly RecordingClip[];
  fetcher?: StreamFetcher;
  persist?: boolean;
};

export interface RecordingServiceApi {
  readonly toggle: (camera: Camera) => Effect.Effect<void>;
  readonly stop: (cameraId: string) => Effect.Effect<void>;
  readonly stopAll: () => Effect.Effect<void>;
  readonly deleteClip: (id: string) => Effect.Effect<void>;
  readonly trimClip: (
    id: string,
    relativeStartS: number,
    relativeEndS: number,
  ) => Effect.Effect<void>;
  readonly dismissNotice: () => Effect.Effect<void>;
  readonly getClip: (id: string) => RecordingClip | null;
  readonly state: () => RecordingState;
  readonly changes: Stream.Stream<RecordingState>;
}

const MIN_POLL_MS = 500;
const TICK_INTERVAL_MS = 1_000;

function resolvedStreamUrl(streamId: string): string {
  const path = streamUrl(streamId);
  const base =
    typeof location !== "undefined" ? location.href : "http://localhost";
  return new URL(path, base).href;
}

const liveFetcher: StreamFetcher = {
  async fetchPlaylist(streamId, signal) {
    const target = resolvedStreamUrl(streamId);
    const response = await fetch(target, {
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(PLAYLIST_FETCH_TIMEOUT_MS),
      ]),
    });
    const url = response.url || target;
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { ok: false, status: response.status, url, text: "" };
    }
    const text = await response.text();
    return { ok: true, status: response.status, url, text };
  },
  async fetchSegment(uri, signal) {
    const response = await fetch(uri, {
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(SEGMENT_FETCH_TIMEOUT_MS),
      ]),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { ok: false, status: response.status, bytes: new Uint8Array(0) };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { ok: true, status: response.status, bytes };
  },
};

type ActiveSession = {
  readonly camera: Camera;
  readonly startedAt: number;
  status: ActiveRecordingStatus;
  error: string | null;
  readonly segments: RecordedSegment[];
  readonly seenUris: Set<string>;
  byteLength: number;
  poster: Blob | undefined;
  posterTried: boolean;
  fiber: Fiber.Fiber<void, never> | null;
  finalized: boolean;
};

function readFirstKeyframe(bytes: Uint8Array): Keyframe | null {
  try {
    const reader = createKeyframeReader();
    const found = reader.push(bytes);
    if (found) return found;
    return reader.end();
  } catch {
    return null;
  }
}

function pollDelayFrom(targetDurationS: number): number {
  if (!Number.isFinite(targetDurationS) || targetDurationS <= 0)
    return POLL_FALLBACK_MS;
  return Math.max(MIN_POLL_MS, Math.round(targetDurationS * 500));
}

function createBlobUrl(blob: Blob): string | null {
  if (typeof URL.createObjectURL !== "function") return null;
  return URL.createObjectURL(blob);
}

function revokeBlobUrl(url: string): void {
  if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}

const makeRecordingService = (
  layerScope: Scope.Scope,
  clock: Clock.Clock,
  seed?: RecordingSeed,
) =>
  Effect.gen(function* () {
    const fetcher = seed?.fetcher ?? liveFetcher;
    const persist = seed?.persist ?? true;
    const now = () => clock.currentTimeMillisUnsafe();

    const activeSessions = new Map<string, ActiveSession>();
    const clips = new Map<string, RecordingClip>();
    const posterUrls = new Map<string, string>();
    const listeners = new Set<() => void>();
    let notice: string | null = null;
    let tickerFiber: Fiber.Fiber<void, never> | null = null;
    let clipSequence = 0;
    let closed = false;

    const posterUrlOf = (clip: RecordingClip): string | null => {
      if (!clip.poster) return null;
      const existing = posterUrls.get(clip.id);
      if (existing) return existing;
      const created = createBlobUrl(clip.poster);
      if (created) posterUrls.set(clip.id, created);
      return created;
    };

    const revokePoster = (id: string) => {
      const url = posterUrls.get(id);
      if (!url) return;
      posterUrls.delete(id);
      revokeBlobUrl(url);
    };

    const toActiveRecording = (session: ActiveSession): ActiveRecording => {
      const elapsedS = Math.max(0, (now() - session.startedAt) / 1000);
      const capturedS = rawDurationOf(session.segments);
      return {
        cameraId: session.camera.id,
        cameraName: session.camera.name,
        cameraDistrict: session.camera.district,
        streamId: session.camera.streamId,
        startedAt: session.startedAt,
        durationS: Math.max(capturedS, elapsedS),
        segmentCount: session.segments.length,
        byteLength: session.byteLength,
        status: session.status,
        error: session.error,
      };
    };

    const state = (): RecordingState => ({
      active: [...activeSessions.values()].map(toActiveRecording),
      clips: [...clips.values()]
        .sort((a, b) => b.startedAt - a.startedAt)
        .map((clip) => summarizeClip(clip, posterUrlOf(clip))),
      notice,
    });

    const emit = () => {
      for (const listener of listeners) listener();
    };

    const stopTicker = Effect.suspend(() => {
      const current = tickerFiber;
      if (!current) return Effect.void;
      tickerFiber = null;
      return Fiber.interrupt(current).pipe(Effect.asVoid);
    });

    const ensureTicker = Effect.suspend(() => {
      if (closed || tickerFiber || activeSessions.size === 0)
        return Effect.void;
      const tickLoop = Effect.gen(function* () {
        while (!closed && activeSessions.size > 0) {
          yield* Effect.sleep(TICK_INTERVAL_MS);
          if (closed || activeSessions.size === 0) break;
          emit();
        }
        tickerFiber = null;
      });
      return Effect.forkIn(tickLoop, layerScope).pipe(
        Effect.tap((fiber) =>
          Effect.sync(() => {
            tickerFiber = fiber;
          }),
        ),
        Effect.asVoid,
      );
    });

    const finalizeSession = (session: ActiveSession, noticeMessage?: string) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (session.finalized) return;
          session.finalized = true;
          activeSessions.delete(session.camera.id);
          if (activeSessions.size === 0) yield* stopTicker;

          if (session.segments.length > 0) {
            const rawDurationS = rawDurationOf(session.segments);
            const endedAt = Math.max(session.startedAt, now());
            const id = `rec-${session.camera.id}-${session.startedAt}-${++clipSequence}`;
            const clip: RecordingClip = {
              id,
              cameraId: session.camera.id,
              cameraName: session.camera.name,
              cameraDistrict: session.camera.district,
              streamId: session.camera.streamId,
              startedAt: session.startedAt,
              endedAt,
              segments: session.segments.slice(),
              trimStartS: 0,
              trimEndS: rawDurationS,
              ...(session.poster ? { poster: session.poster } : {}),
            };
            clips.set(clip.id, clip);
            if (persist) yield* saveClip(clip);
          }

          if (noticeMessage !== undefined) notice = noticeMessage;
          emit();
        }),
      );

    const tryCapturePoster = (session: ActiveSession, bytes: Uint8Array) =>
      Effect.gen(function* () {
        if (session.poster || session.posterTried || !canDecodeKeyframes())
          return;
        session.posterTried = true;
        const keyframe = readFirstKeyframe(bytes);
        if (!keyframe) return;
        const blob = yield* Effect.tryPromise(() =>
          keyframeJpeg(keyframe),
        ).pipe(Effect.option);
        if (blob._tag === "Some") session.poster = blob.value;
      });

    const recordLoop = (session: ActiveSession) =>
      Effect.gen(function* () {
        let initial = true;
        let consecutiveErrors = 0;
        let pollDelayMs = POLL_FALLBACK_MS;

        while (!closed && !session.finalized) {
          if ((now() - session.startedAt) / 1000 >= MAX_RECORDING_DURATION_S) {
            yield* finalizeSession(
              session,
              `${session.camera.name} reached the ${MAX_RECORDING_DURATION_S}s recording limit and was saved.`,
            );
            return;
          }

          const playlistResult = yield* Effect.tryPromise({
            try: (signal) =>
              fetcher.fetchPlaylist(session.camera.streamId, signal),
            catch: (error) => error,
          }).pipe(Effect.result);

          if (closed || session.finalized) return;

          if (playlistResult._tag === "Failure" || !playlistResult.success.ok) {
            const status =
              playlistResult._tag === "Success"
                ? playlistResult.success.status
                : 0;
            if (status === 404) {
              const message =
                session.segments.length > 0
                  ? `${session.camera.name} went offline. Saved captured clip.`
                  : `${session.camera.name} is offline right now.`;
              yield* finalizeSession(session, message);
              return;
            }
            consecutiveErrors++;
            if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
              const message =
                session.segments.length > 0
                  ? `${session.camera.name} lost connection. Saved captured clip.`
                  : `${session.camera.name} could not be recorded.`;
              yield* finalizeSession(session, message);
              return;
            }
            yield* Effect.sleep(pollDelayMs);
            continue;
          }

          consecutiveErrors = 0;
          const parsed = parsePlaylist(
            playlistResult.success.text,
            playlistResult.success.url,
          );
          pollDelayMs = pollDelayFrom(parsed.targetDurationS);

          const hasOverlap = parsed.segments.some((segment) =>
            session.seenUris.has(segment.uri),
          );
          let markDiscontinuity =
            !initial &&
            session.seenUris.size > 0 &&
            parsed.segments.length > 0 &&
            !hasOverlap;

          const selected = selectNewSegments(parsed, session.seenUris, initial);
          if (initial && parsed.segments.length > 0) {
            const selectedUris = new Set(
              selected.map((segment) => segment.uri),
            );
            for (const segment of parsed.segments)
              if (!selectedUris.has(segment.uri))
                session.seenUris.add(segment.uri);
            initial = false;
          }

          for (const segment of selected) {
            if (closed || session.finalized) return;
            const segResult = yield* Effect.tryPromise({
              try: (signal) => fetcher.fetchSegment(segment.uri, signal),
              catch: (error) => error,
            }).pipe(Effect.result);

            if (closed || session.finalized) return;

            if (segResult._tag === "Failure" || !segResult.success.ok) {
              const status =
                segResult._tag === "Success" ? segResult.success.status : 0;
              if (status === 404) {
                session.seenUris.add(segment.uri);
                continue;
              }
              consecutiveErrors++;
              if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
                const message =
                  session.segments.length > 0
                    ? `${session.camera.name} lost connection. Saved captured clip.`
                    : `${session.camera.name} could not be recorded.`;
                yield* finalizeSession(session, message);
                return;
              }
              break;
            }

            consecutiveErrors = 0;
            const bytes = segResult.success.bytes;
            if (
              session.segments.length > 0 &&
              session.byteLength + bytes.byteLength > MAX_RECORDING_BYTES
            ) {
              yield* finalizeSession(
                session,
                `${session.camera.name} reached the ${formatByteSize(MAX_RECORDING_BYTES)} size limit and was saved.`,
              );
              return;
            }

            session.seenUris.add(segment.uri);
            const recorded: RecordedSegment = markDiscontinuity
              ? {
                  uri: segment.uri,
                  durationS: segment.durationS,
                  bytes,
                  discontinuity: true,
                }
              : {
                  uri: segment.uri,
                  durationS: segment.durationS,
                  bytes,
                };
            markDiscontinuity = false;
            session.segments.push(recorded);
            session.byteLength += bytes.byteLength;
            session.status = "recording";
            yield* tryCapturePoster(session, bytes);
            emit();

            if (rawDurationOf(session.segments) >= MAX_RECORDING_DURATION_S) {
              yield* finalizeSession(
                session,
                `${session.camera.name} reached the ${MAX_RECORDING_DURATION_S}s recording limit and was saved.`,
              );
              return;
            }
            if (session.byteLength >= MAX_RECORDING_BYTES) {
              yield* finalizeSession(
                session,
                `${session.camera.name} reached the ${formatByteSize(MAX_RECORDING_BYTES)} size limit and was saved.`,
              );
              return;
            }
          }

          if (parsed.ended) {
            const message =
              session.segments.length > 0
                ? `${session.camera.name} stream ended. Saved clip.`
                : `${session.camera.name} stream ended before video arrived.`;
            yield* finalizeSession(session, message);
            return;
          }

          yield* Effect.sleep(pollDelayMs);
        }
      });

    const start = (camera: Camera) =>
      Effect.gen(function* () {
        if (closed || activeSessions.has(camera.id)) return;
        if (activeSessions.size >= MAX_CONCURRENT_RECORDINGS) {
          notice = `At most ${MAX_CONCURRENT_RECORDINGS} cameras can record at once.`;
          emit();
          return;
        }
        const session: ActiveSession = {
          camera,
          startedAt: now(),
          status: "starting",
          error: null,
          segments: [],
          seenUris: new Set(),
          byteLength: 0,
          poster: undefined,
          posterTried: false,
          fiber: null,
          finalized: false,
        };
        activeSessions.set(camera.id, session);
        notice = null;
        emit();
        yield* ensureTicker;
        const fiber = yield* Effect.forkIn(recordLoop(session), layerScope, {
          startImmediately: true,
        });
        session.fiber = fiber;
      });

    const stop = (cameraId: string) =>
      Effect.gen(function* () {
        const session = activeSessions.get(cameraId);
        if (!session) return;
        session.status = "stopping";
        emit();
        if (session.fiber) yield* Fiber.interrupt(session.fiber);
        yield* finalizeSession(session);
      });

    const stopAll = () =>
      Effect.gen(function* () {
        const ids = [...activeSessions.keys()];
        yield* Effect.forEach(ids, (id) => stop(id), {
          concurrency: "unbounded",
        });
      });

    const toggle = (camera: Camera) =>
      Effect.suspend(() =>
        activeSessions.has(camera.id) ? stop(camera.id) : start(camera),
      );

    const deleteClip = (id: string) =>
      Effect.gen(function* () {
        if (!clips.has(id)) return;
        clips.delete(id);
        revokePoster(id);
        if (persist) yield* deleteStoredClip(id);
        emit();
      });

    const trimClip = (
      id: string,
      relativeStartS: number,
      relativeEndS: number,
    ) =>
      Effect.gen(function* () {
        const existing = clips.get(id);
        if (!existing) return;
        const trimmed = applyTrimToSegments(
          existing.segments,
          existing.trimStartS + relativeStartS,
          existing.trimStartS + relativeEndS,
        );
        if (trimmed.segments.length === 0) return;
        const updated: RecordingClip = {
          ...existing,
          segments: trimmed.segments,
          trimStartS: trimmed.trimStartS,
          trimEndS: trimmed.trimEndS,
        };
        clips.set(id, updated);
        if (persist) yield* saveClip(updated);
        emit();
      });

    const dismissNotice = () =>
      Effect.sync(() => {
        if (notice === null) return;
        notice = null;
        emit();
      });

    const getClip = (id: string): RecordingClip | null => clips.get(id) ?? null;

    const changes = Stream.callback<RecordingState>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const push = () => Queue.offerUnsafe(queue, state());
          listeners.add(push);
          push();
          return push;
        }),
        (push) => Effect.sync(() => listeners.delete(push)),
      ),
    );

    if (persist) {
      const stored = yield* loadAllClips();
      for (const clip of stored) clips.set(clip.id, clip);
    }
    if (seed?.clips) for (const clip of seed.clips) clips.set(clip.id, clip);

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
        activeSessions.clear();
        tickerFiber = null;
        for (const url of posterUrls.values()) revokeBlobUrl(url);
        posterUrls.clear();
        listeners.clear();
      }),
    );

    if (seed?.activeCameras)
      for (const camera of seed.activeCameras) yield* start(camera);

    const api: RecordingServiceApi = {
      toggle,
      stop,
      stopAll,
      deleteClip,
      trimClip,
      dismissNotice,
      getClip,
      state,
      changes,
    };
    return api;
  });

export class RecordingService extends Context.Service<
  RecordingService,
  RecordingServiceApi
>()("recording/RecordingService") {
  static makeLayer(seed?: RecordingSeed) {
    return Layer.effect(
      RecordingService,
      Effect.gen(function* () {
        const layerScope = yield* Effect.scope;
        const clock = yield* Clock.Clock;
        return yield* makeRecordingService(layerScope, clock, seed);
      }),
    );
  }

  static readonly layer = RecordingService.makeLayer();
}

export const watchRecordings = <Msg>(
  toMessage: (state: RecordingState) => Msg,
) =>
  Subscription.make(
    "recordings",
    Stream.unwrap(
      Effect.gen(function* () {
        const recordings = yield* RecordingService;
        return recordings.changes.pipe(Stream.map(toMessage));
      }),
    ),
  );

export class ToggleRecording extends Command.Service<ToggleRecording>()(
  "recording/ToggleRecording",
  { args: { camera: Camera }, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const recordings = yield* RecordingService;
      return ({ camera }) => recordings.toggle(camera);
    }),
  );
}

export class StopRecording extends Command.Service<StopRecording>()(
  "recording/StopRecording",
  { args: { cameraId: Schema.String }, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const recordings = yield* RecordingService;
      return ({ cameraId }) => recordings.stop(cameraId);
    }),
  );
}

export class StopAllRecordings extends Command.Service<StopAllRecordings>()(
  "recording/StopAllRecordings",
  { args: {}, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const recordings = yield* RecordingService;
      return () => recordings.stopAll();
    }),
  );
}

export class DeleteRecording extends Command.Service<DeleteRecording>()(
  "recording/DeleteRecording",
  { args: { id: Schema.String }, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const recordings = yield* RecordingService;
      return ({ id }) => recordings.deleteClip(id);
    }),
  );
}

export class TrimRecording extends Command.Service<TrimRecording>()(
  "recording/TrimRecording",
  {
    args: { id: Schema.String, startS: Schema.Number, endS: Schema.Number },
    success: Schema.Void,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const recordings = yield* RecordingService;
      return ({ id, startS, endS }) => recordings.trimClip(id, startS, endS);
    }),
  );
}

export class DismissRecordingNotice extends Command.Service<DismissRecordingNotice>()(
  "recording/DismissRecordingNotice",
  { args: {}, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const recordings = yield* RecordingService;
      return () => recordings.dismissNotice();
    }),
  );
}

export const makeRecordingLayer = (seed?: RecordingSeed) =>
  Layer.mergeAll(
    ToggleRecording.layer,
    StopRecording.layer,
    StopAllRecordings.layer,
    DeleteRecording.layer,
    TrimRecording.layer,
    DismissRecordingNotice.layer,
  ).pipe(Layer.provideMerge(RecordingService.makeLayer(seed)));

export const RecordingLayer = makeRecordingLayer();
