import { Effect, Schema, Stream } from "effect";
import * as Queue from "effect/Queue";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";

import { loadHls } from "../components/loadHls";
import {
  type ActiveRecording,
  clampTrimRange,
  clipDownloadName,
  concatSegments,
  formatByteSize,
  formatClipTime,
  formatPreciseTime,
  MIN_TRIM_DURATION_S,
  type RecordingClipSummary,
  RecordingState,
} from "../recording/hls-recording";
import {
  createLocalVodLoaders,
  LOCAL_VOD_URL,
} from "../recording/localVodLoader";
import {
  DeleteRecording,
  DismissRecordingNotice,
  RecordingService,
  StopAllRecordings,
  StopRecording,
  TrimRecording,
} from "../recording/RecordingService";
import {
  CloseIcon,
  DownloadIcon,
  FilmIcon,
  PauseIcon,
  PlayIcon,
  StopIcon,
  TrashIcon,
} from "./icons";

const HANDLE_GRAB_PX = 24;
const TRIM_EPSILON_S = 0.05;
const TRIM_NOTICE_MS = 3_000;
const DOWNLOAD_REVOKE_MS = 1_000;

type PlaybackEvent =
  | { readonly kind: "ready" }
  | { readonly kind: "error" }
  | { readonly kind: "time"; readonly timeS: number }
  | { readonly kind: "playing" }
  | { readonly kind: "paused" };

const TrimDragTarget = Schema.Literals(["start", "end", "playhead"]);
type TrimDragTarget = typeof TrimDragTarget.Type;

type TrimDragEvent = {
  readonly target: TrimDragTarget;
  readonly timeS: number;
};

const PlayerStatus = Schema.Literals(["loading", "ready", "error"]);
type PlayerStatus = typeof PlayerStatus.Type;

class DownloadRecording extends Command.Service<DownloadRecording>()(
  "recording/DownloadRecording",
  { args: { id: Schema.String }, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const recordings = yield* RecordingService;
      return ({ id }) =>
        Effect.sync(() => {
          const clip = recordings.getClip(id);
          if (!clip || clip.segments.length === 0) return;
          const blob = concatSegments(clip.segments);
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = clipDownloadName(clip);
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_REVOKE_MS);
        });
    }),
  );
}

const PlayRecordedClip = Mount.makeStream(
  "PlayRecordedClip",
  {
    args: {
      clipId: Schema.String,
      trimStartS: Schema.Number,
      trimEndS: Schema.Number,
      seekNonce: Schema.Number,
      seekTimeS: Schema.Number,
      playNonce: Schema.Number,
    },
  },
  (video: HTMLVideoElement, initialArgs, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const recordings = yield* RecordingService;
        const clip = recordings.getClip(initialArgs.clipId);
        if (!clip || clip.segments.length === 0)
          return Stream.succeed<PlaybackEvent>({ kind: "error" });

        return Stream.callback<PlaybackEvent>((queue) =>
          Effect.gen(function* () {
            const report = (event: PlaybackEvent) =>
              Queue.offerUnsafe(queue, event);
            const baseOffset = clip.trimStartS;
            const clipDurationS = Math.max(0, clip.trimEndS - clip.trimStartS);
            let windowStart = baseOffset + initialArgs.trimStartS;
            let windowEnd = baseOffset + initialArgs.trimEndS;
            let lastSeekNonce = initialArgs.seekNonce;
            let lastPlayNonce = initialArgs.playNonce;
            let pendingSeek: number | null = null;
            let initialSeekDone = false;
            let closed = false;
            let destroyHls = () => {};

            const relativeOf = (absoluteS: number) =>
              Math.max(0, Math.min(clipDurationS, absoluteS - baseOffset));

            const applySeek = (absoluteS: number) => {
              const clamped = Math.max(
                baseOffset,
                Math.min(clip.trimEndS, absoluteS),
              );
              if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
                video.currentTime = clamped;
                pendingSeek = null;
              } else {
                pendingSeek = clamped;
              }
              report({ kind: "time", timeS: relativeOf(clamped) });
            };

            const onReady = () => {
              if (!initialSeekDone) {
                initialSeekDone = true;
                const startTarget = pendingSeek ?? windowStart;
                pendingSeek = null;
                if (Math.abs(video.currentTime - startTarget) > 0.05)
                  video.currentTime = startTarget;
              }
              report({ kind: "ready" });
              report({ kind: "time", timeS: relativeOf(video.currentTime) });
            };

            const onTimeUpdate = () => {
              if (video.currentTime >= windowEnd - TRIM_EPSILON_S) {
                if (!video.paused) {
                  video.pause();
                  video.currentTime = windowEnd;
                  report({ kind: "time", timeS: relativeOf(windowEnd) });
                  report({ kind: "paused" });
                  return;
                }
              }
              if (
                video.currentTime < windowStart - 0.15 &&
                !video.paused &&
                video.readyState >= HTMLMediaElement.HAVE_METADATA
              )
                video.currentTime = windowStart;
              report({ kind: "time", timeS: relativeOf(video.currentTime) });
            };

            const onPlaying = () => report({ kind: "playing" });
            const onPause = () => report({ kind: "paused" });
            const onEnded = () => {
              report({ kind: "paused" });
              report({ kind: "time", timeS: relativeOf(windowEnd) });
            };
            const onError = () => report({ kind: "error" });

            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed = true;
                destroyHls();
                video.removeEventListener("loadedmetadata", onReady);
                video.removeEventListener("canplay", onReady);
                video.removeEventListener("timeupdate", onTimeUpdate);
                video.removeEventListener("play", onPlaying);
                video.removeEventListener("playing", onPlaying);
                video.removeEventListener("pause", onPause);
                video.removeEventListener("ended", onEnded);
                video.removeEventListener("error", onError);
                video.pause();
                video.removeAttribute("src");
                video.load();
              }),
            );

            video.muted = true;
            video.addEventListener("loadedmetadata", onReady);
            video.addEventListener("canplay", onReady);
            video.addEventListener("timeupdate", onTimeUpdate);
            video.addEventListener("play", onPlaying);
            video.addEventListener("playing", onPlaying);
            video.addEventListener("pause", onPause);
            video.addEventListener("ended", onEnded);
            video.addEventListener("error", onError);

            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => {
                windowStart = baseOffset + next.trimStartS;
                windowEnd = baseOffset + next.trimEndS;
                if (next.seekNonce !== lastSeekNonce) {
                  lastSeekNonce = next.seekNonce;
                  applySeek(baseOffset + next.seekTimeS);
                }
                if (next.playNonce !== lastPlayNonce) {
                  lastPlayNonce = next.playNonce;
                  if (video.paused || video.ended) {
                    if (
                      video.currentTime < windowStart - TRIM_EPSILON_S ||
                      video.currentTime >= windowEnd - TRIM_EPSILON_S
                    )
                      applySeek(windowStart);
                    void video.play().catch(() => {
                      report({ kind: "paused" });
                    });
                  } else {
                    video.pause();
                  }
                }
              }),
            ).pipe(Effect.forkScoped);

            const Hls = yield* Effect.promise(loadHls);
            if (closed) return;
            if (!Hls.isSupported()) {
              report({ kind: "error" });
              return;
            }
            const hls = new Hls({
              startPosition: windowStart,
              ...createLocalVodLoaders(clip.segments),
            });
            destroyHls = () => {
              hls.destroy();
              destroyHls = () => {};
            };
            hls.on(Hls.Events.MANIFEST_PARSED, () => {
              report({ kind: "ready" });
            });
            hls.on(Hls.Events.ERROR, (_event, data) => {
              if (!data.fatal) return;
              report({ kind: "error" });
              destroyHls();
            });
            hls.attachMedia(video);
            hls.loadSource(LOCAL_VOD_URL);
          }),
        );
      }),
    ),
);

const DragTrimTrack = Mount.makeStream(
  "DragTrimTrack",
  {
    args: {
      durationS: Schema.Number,
      trimStartS: Schema.Number,
      trimEndS: Schema.Number,
    },
  },
  (track: HTMLElement, initialArgs, changes) =>
    Stream.callback<TrimDragEvent>((queue) =>
      Effect.gen(function* () {
        let current = initialArgs;
        let activePointerId: number | null = null;
        let activeTarget: TrimDragTarget | null = null;

        const timeAt = (clientX: number) => {
          const rect = track.getBoundingClientRect();
          if (rect.width <= 0 || current.durationS <= 0) return 0;
          const ratio = Math.max(
            0,
            Math.min(1, (clientX - rect.left) / rect.width),
          );
          return Math.round(ratio * current.durationS * 10) / 10;
        };

        const pickTarget = (event: PointerEvent): TrimDragTarget => {
          if (event.target instanceof Element) {
            if (event.target.closest("[data-trim-handle='start']"))
              return "start";
            if (event.target.closest("[data-trim-handle='end']")) return "end";
          }
          const rect = track.getBoundingClientRect();
          if (rect.width <= 0 || current.durationS <= 0) return "playhead";
          const startX =
            rect.left + (current.trimStartS / current.durationS) * rect.width;
          const endX =
            rect.left + (current.trimEndS / current.durationS) * rect.width;
          const distStart = Math.abs(event.clientX - startX);
          const distEnd = Math.abs(event.clientX - endX);
          if (distStart <= HANDLE_GRAB_PX && distStart <= distEnd)
            return "start";
          if (distEnd <= HANDLE_GRAB_PX) return "end";
          if (event.clientX < startX) return "start";
          if (event.clientX > endX) return "end";
          return "playhead";
        };

        const onPointerDown = (event: PointerEvent) => {
          if (current.durationS <= 0) return;
          activeTarget = pickTarget(event);
          activePointerId = event.pointerId;
          track.setPointerCapture(event.pointerId);
          event.preventDefault();
          Queue.offerUnsafe(queue, {
            target: activeTarget,
            timeS: timeAt(event.clientX),
          });
        };

        const onPointerMove = (event: PointerEvent) => {
          if (activePointerId !== event.pointerId || activeTarget === null)
            return;
          Queue.offerUnsafe(queue, {
            target: activeTarget,
            timeS: timeAt(event.clientX),
          });
        };

        const onPointerUp = (event: PointerEvent) => {
          if (activePointerId !== event.pointerId) return;
          if (track.hasPointerCapture(event.pointerId))
            track.releasePointerCapture(event.pointerId);
          activePointerId = null;
          activeTarget = null;
        };

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            track.addEventListener("pointerdown", onPointerDown);
            track.addEventListener("pointermove", onPointerMove);
            track.addEventListener("pointerup", onPointerUp);
            track.addEventListener("pointercancel", onPointerUp);
          }),
          () =>
            Effect.sync(() => {
              track.removeEventListener("pointerdown", onPointerDown);
              track.removeEventListener("pointermove", onPointerMove);
              track.removeEventListener("pointerup", onPointerUp);
              track.removeEventListener("pointercancel", onPointerUp);
            }),
        );

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            current = next;
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export const RecordingStudioProps = Schema.Struct({
  recordings: RecordingState,
  initialClipId: Schema.NullOr(Schema.String),
});
type RecordingStudioProps = typeof RecordingStudioProps.Type;

export const RecordingStudioEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
});

const RecordingStudioModel = Schema.Struct({
  selectedId: Schema.NullOr(Schema.String),
  editKey: Schema.NullOr(Schema.String),
  trimStartS: Schema.Number,
  trimEndS: Schema.Number,
  currentTimeS: Schema.Number,
  playing: Schema.Boolean,
  playerStatus: PlayerStatus,
  seekNonce: Schema.Number,
  seekTimeS: Schema.Number,
  playNonce: Schema.Number,
  confirmDeleteId: Schema.NullOr(Schema.String),
  trimmedClipId: Schema.NullOr(Schema.String),
  trimNoticeNonce: Schema.Number,
});
type RecordingStudioModel = typeof RecordingStudioModel.Type;

const RecordingStudioMessage = UiSchema.TaggedEnum({
  ClickedClose: {},
  ClickedBackdrop: {},
  PressedEscape: {},
  ClickedDismissNotice: {},
  ClickedStopCamera: { cameraId: Schema.String },
  ClickedStopAll: {},
  SelectedClip: { id: Schema.String },
  ReportedPlayback: {
    kind: Schema.Literals(["ready", "error", "time", "playing", "paused"]),
    timeS: Schema.NullOr(Schema.Number),
  },
  ClickedPlayToggle: {},
  ClickedDownload: { id: Schema.String },
  ClickedDeleteClip: { id: Schema.String },
  ClickedCancelDelete: {},
  ClickedConfirmDelete: { id: Schema.String },
  DraggedTrimTrack: { target: TrimDragTarget, timeS: Schema.Number },
  ChangedTrimStartInput: { value: Schema.String },
  ChangedTrimEndInput: { value: Schema.String },
  ClickedSetStartHere: {},
  ClickedSetStopHere: {},
  ClickedApplyTrim: {},
  ClickedResetTrim: {},
  ClearedTrimNotice: {},
});
type RecordingStudioMessage = typeof RecordingStudioMessage.Type;

const Msg = RecordingStudioMessage;
const Events = RecordingStudioEvents;

function clipRevisionKey(clip: RecordingClipSummary): string {
  return `${clip.id}:${clip.trimStartS.toFixed(3)}:${clip.trimEndS.toFixed(3)}:${clip.segmentCount}`;
}

function resolveSelectedClip(
  clips: readonly RecordingClipSummary[],
  selectedId: string | null,
): RecordingClipSummary | null {
  if (clips.length === 0) return null;
  if (selectedId !== null) {
    const found = clips.find((clip) => clip.id === selectedId);
    if (found) return found;
  }
  return clips[0] ?? null;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampStartHandle(
  durationS: number,
  candidateS: number,
  endS: number,
): number {
  const minGap = Math.min(MIN_TRIM_DURATION_S, durationS);
  const maxStart = Math.max(0, endS - minGap);
  const safe = Number.isFinite(candidateS) ? candidateS : 0;
  return roundTenth(Math.max(0, Math.min(maxStart, safe)));
}

function clampEndHandle(
  durationS: number,
  startS: number,
  candidateS: number,
): number {
  const minGap = Math.min(MIN_TRIM_DURATION_S, durationS);
  const minEnd = Math.min(durationS, startS + minGap);
  const safe = Number.isFinite(candidateS) ? candidateS : durationS;
  return roundTenth(Math.max(minEnd, Math.min(durationS, safe)));
}

function effectiveClipState(
  model: RecordingStudioModel,
  clip: RecordingClipSummary,
) {
  const revKey = clipRevisionKey(clip);
  if (model.editKey !== revKey) {
    return {
      revKey,
      trimStartS: 0,
      trimEndS: clip.durationS,
      currentTimeS: 0,
      playing: false,
      playerStatus: "loading" as PlayerStatus,
    };
  }
  const clamped = clampTrimRange(
    clip.durationS,
    model.trimStartS,
    model.trimEndS,
  );
  return {
    revKey,
    trimStartS: clamped.startS,
    trimEndS: clamped.endS,
    currentTimeS: Math.max(0, Math.min(clip.durationS, model.currentTimeS)),
    playing: model.playing,
    playerStatus: model.playerStatus,
  };
}

function clockTime(epochMs: number): string {
  const date = new Date(Number.isFinite(epochMs) ? epochMs : 0);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function segmentLabel(count: number): string {
  return count === 1 ? "1 seg" : `${count} segs`;
}

function percentOf(value: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, (value / total) * 100));
}

type H = Html.H<RecordingStudioMessage>;

function ActiveStrip(h: H, active: readonly ActiveRecording[]) {
  if (active.length === 0) return null;
  return h.section
    .attr("aria-label", "Active recordings")
    .class(
      "border-b border-red-200 bg-red-50/80 px-4 py-3 text-slate-900 space-y-2",
    )
    .children(
      h.div
        .class("flex flex-wrap items-center justify-between gap-2")
        .children(
          h.div
            .class("flex items-center gap-2")
            .children(
              h.span
                .attr("aria-hidden", "true")
                .class("h-2.5 w-2.5 animate-pulse rounded-full bg-red-600"),
              h.h3
                .class("text-xs font-bold tracking-wide text-red-800 uppercase")
                .children(
                  `Recording ${active.length} ${active.length === 1 ? "camera" : "cameras"} now`,
                ),
            ),
          active.length > 1 &&
            h.button
              .attr("type", "button")
              .attr("data-testid", "studio-stop-all-btn")
              .class(
                "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700",
              )
              .on("click", Msg.ClickedStopAll())
              .children(StopIcon(h, "size-3"), "Stop all"),
        ),
      h.ul.class("grid grid-cols-1 gap-2 sm:grid-cols-2").children(
        active.map((rec) =>
          h.li
            .key(rec.cameraId)
            .class(
              "flex items-center justify-between gap-2 rounded-md border border-red-200 bg-white px-3 py-1.5",
            )
            .children(
              h.div
                .class("flex min-w-0 items-center gap-2")
                .children(
                  h.span
                    .attr("aria-hidden", "true")
                    .class(
                      "h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-600",
                    ),
                  h.div
                    .class("min-w-0")
                    .children(
                      h.p
                        .class("truncate text-sm font-semibold text-slate-900")
                        .children(rec.cameraName),
                      h.p
                        .class("text-xs text-slate-600 tabular-nums")
                        .children(
                          `${formatClipTime(rec.durationS)} · ${segmentLabel(rec.segmentCount)}`,
                        ),
                    ),
                ),
              h.button
                .attrs({
                  type: "button",
                  "aria-label": `Stop recording ${rec.cameraName}`,
                })
                .class(
                  "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-md bg-red-600 px-3 text-xs font-semibold text-white hover:bg-red-700",
                )
                .on("click", Msg.ClickedStopCamera({ cameraId: rec.cameraId }))
                .children(StopIcon(h, "size-2.5"), "Stop"),
            ),
        ),
      ),
    );
}

function ClipListPane(
  h: H,
  clips: readonly RecordingClipSummary[],
  selectedId: string | null,
) {
  return h.section
    .attr("aria-label", "Saved clips")
    .class(
      "shrink-0 border-b border-slate-200 bg-slate-50/70 p-3 md:w-72 md:overflow-y-auto md:border-r md:border-b-0",
    )
    .children(
      h.h3
        .class(
          "mb-2 text-xs font-semibold tracking-wide text-slate-600 uppercase",
        )
        .children(`Saved clips (${clips.length})`),
      clips.length === 0
        ? h.p
            .class(
              "rounded-md border border-dashed border-slate-300 bg-white p-4 text-sm text-slate-600",
            )
            .children(
              "No saved clips yet. Tap Rec on one or more cameras to record them at the same time.",
            )
        : h.ul.class("space-y-2").children(
            clips.map((clip) => {
              const isSelected = clip.id === selectedId;
              return h.li.key(clip.id).children(
                h.button
                  .attrs({
                    type: "button",
                    "data-testid": "clip-card",
                    "data-clip-id": clip.id,
                    "aria-pressed": isSelected ? "true" : "false",
                  })
                  .on("click", Msg.SelectedClip({ id: clip.id }))
                  .class(
                    `flex min-h-11 w-full items-center gap-2.5 rounded-lg border p-2 text-left transition-colors ${
                      isSelected
                        ? "border-orange-500 bg-orange-50 ring-1 ring-orange-500"
                        : "border-slate-200 bg-white hover:bg-slate-50"
                    }`,
                  )
                  .children(
                    h.div
                      .class(
                        "flex aspect-video w-20 shrink-0 items-center justify-center overflow-hidden rounded bg-slate-900 text-slate-300",
                      )
                      .children(
                        clip.posterUrl
                          ? h.img
                              .attrs({ src: clip.posterUrl, alt: "" })
                              .class("h-full w-full object-cover")
                          : FilmIcon(h, "size-5 text-slate-400"),
                      ),
                    h.div
                      .class("min-w-0 flex-1")
                      .children(
                        h.p
                          .class(
                            "truncate text-sm font-semibold text-slate-900",
                          )
                          .children(clip.cameraName),
                        h.p
                          .class("truncate text-xs text-slate-600")
                          .children(
                            `${clip.cameraDistrict} · ${clockTime(clip.startedAt)}`,
                          ),
                        h.p
                          .class("mt-0.5 text-xs text-slate-600 tabular-nums")
                          .children(
                            `${formatClipTime(clip.durationS)} · ${formatByteSize(clip.byteLength)}`,
                          ),
                      ),
                  ),
              );
            }),
          ),
    );
}

function ClipEditorPane(
  h: H,
  model: RecordingStudioModel,
  clip: RecordingClipSummary,
) {
  const { revKey, trimStartS, trimEndS, currentTimeS, playing, playerStatus } =
    effectiveClipState(model, clip);
  const durationS = clip.durationS;
  const startPct = percentOf(trimStartS, durationS);
  const endPct = percentOf(trimEndS, durationS);
  const playheadPct = percentOf(currentTimeS, durationS);
  const untouched =
    trimStartS <= TRIM_EPSILON_S && trimEndS >= durationS - TRIM_EPSILON_S;
  const applyDisabled = untouched || durationS <= MIN_TRIM_DURATION_S;
  const confirmingDelete = model.confirmDeleteId === clip.id;

  return h.section
    .attr("aria-label", `Clip editor for ${clip.cameraName}`)
    .class("min-w-0 flex-1 space-y-3 p-3.5 md:overflow-y-auto")
    .children(
      h.div
        .class("flex flex-wrap items-baseline justify-between gap-2")
        .children(
          h.div
            .class("min-w-0")
            .children(
              h.h3
                .class("truncate text-base font-semibold text-slate-900")
                .children(clip.cameraName),
              h.p
                .class("truncate text-xs text-slate-600 tabular-nums")
                .children(
                  `${clip.cameraDistrict} · ${clockTime(clip.startedAt)} · ${formatByteSize(clip.byteLength)}`,
                ),
            ),
          model.trimmedClipId === clip.id &&
            h.span
              .attr("role", "status")
              .class(
                "rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800 ring-1 ring-emerald-200",
              )
              .children("Clip trimmed"),
        ),
      h.div
        .class(
          "relative aspect-video w-full overflow-hidden rounded-lg bg-black md:aspect-auto md:h-[250px]",
        )
        .children(
          h.video
            .key(revKey)
            .attrs({
              muted: "",
              playsinline: "",
              "data-testid": "recording-video",
              ...(clip.posterUrl ? { poster: clip.posterUrl } : {}),
            })
            .class("h-full w-full object-contain")
            .onMount(
              PlayRecordedClip({
                clipId: clip.id,
                trimStartS,
                trimEndS,
                seekNonce: model.seekNonce,
                seekTimeS: model.seekTimeS,
                playNonce: model.playNonce,
              }).pipe(
                Mount.map((event) =>
                  Msg.ReportedPlayback({
                    kind: event.kind,
                    timeS: event.kind === "time" ? event.timeS : null,
                  }),
                ),
              ),
            ),
          playerStatus === "error" &&
            h.p
              .class(
                "pointer-events-none absolute inset-0 flex items-center justify-center bg-black/60 p-4 text-center text-sm text-white",
              )
              .children("Could not play this recording in your browser."),
        ),
      h.div
        .class(
          "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2",
        )
        .children(
          h.div.class("flex items-center gap-2").children(
            h.button
              .attrs({
                type: "button",
                "data-testid": "clip-play-toggle",
                "aria-label": playing ? "Pause clip" : "Play clip",
              })
              .class(
                "inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-md bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-700",
              )
              .on("click", Msg.ClickedPlayToggle())
              .children(
                playing ? PauseIcon(h, "size-3.5") : PlayIcon(h, "size-3"),
                playing ? "Pause" : "Play",
              ),
            h.span
              .attr("data-testid", "clip-time-readout")
              .class("px-1 text-xs font-medium text-slate-700 tabular-nums")
              .children(
                `${formatPreciseTime(currentTimeS)} / ${formatPreciseTime(durationS)}`,
              ),
          ),
          h.div.class("flex flex-wrap items-center gap-2").children(
            h.button
              .attrs({
                type: "button",
                "data-testid": "download-clip-btn",
                "aria-label": `Download ${clip.cameraName} as .ts`,
              })
              .class(
                "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100",
              )
              .on("click", Msg.ClickedDownload({ id: clip.id }))
              .children(DownloadIcon(h, "size-4"), "Download .ts"),
            confirmingDelete
              ? h.div.class("flex items-center gap-1.5").children(
                  h.button
                    .attrs({
                      type: "button",
                      "data-testid": "confirm-delete-clip-btn",
                    })
                    .class(
                      "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md bg-red-600 px-3 text-xs font-semibold text-white hover:bg-red-700",
                    )
                    .on("click", Msg.ClickedConfirmDelete({ id: clip.id }))
                    .children("Confirm delete"),
                  h.button
                    .attr("type", "button")
                    .class("btn px-3")
                    .on("click", Msg.ClickedCancelDelete())
                    .children("Cancel"),
                )
              : h.button
                  .attrs({
                    type: "button",
                    "data-testid": "delete-clip-btn",
                    "aria-label": `Delete clip from ${clip.cameraName}`,
                  })
                  .class(
                    "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-semibold text-red-700 hover:bg-red-50",
                  )
                  .on("click", Msg.ClickedDeleteClip({ id: clip.id }))
                  .children(TrashIcon(h, "size-4"), "Delete"),
          ),
        ),
      h.section
        .attrs({
          "aria-label": "Trim clip",
          "data-testid": "trim-panel",
        })
        .class("space-y-3 rounded-lg border border-slate-200 bg-white p-3")
        .children(
          h.div.class("flex items-center justify-between gap-2").children(
            h.h4
              .class("text-sm font-semibold text-slate-900")
              .children("Trim clip"),
            h.span
              .attr("data-testid", "trim-keeping-readout")
              .class("text-xs font-medium text-slate-600 tabular-nums")
              .children(
                `Keeping ${formatPreciseTime(Math.max(0, trimEndS - trimStartS))}`,
              ),
          ),
          h.div.class("rounded-md bg-slate-900 px-2.5 py-2").children(
            h.div
              .attrs({
                "data-testid": "trim-track",
                "aria-label": "Trim timeline track",
              })
              .class(
                "relative h-12 w-full cursor-ew-resize touch-none select-none rounded bg-slate-800",
              )
              .onMount(
                DragTrimTrack({
                  durationS,
                  trimStartS,
                  trimEndS,
                }).pipe(
                  Mount.map(({ target, timeS }) =>
                    Msg.DraggedTrimTrack({ target, timeS }),
                  ),
                ),
              )
              .children(
                h.div
                  .class(
                    "pointer-events-none absolute inset-y-0 left-0 rounded-l bg-slate-950/75",
                  )
                  .style({ width: `${startPct}%` }),
                h.div
                  .class(
                    "pointer-events-none absolute inset-y-0 right-0 rounded-r bg-slate-950/75",
                  )
                  .style({ width: `${Math.max(0, 100 - endPct)}%` }),
                h.div
                  .class(
                    "pointer-events-none absolute inset-y-0 border-y-2 border-orange-500 bg-orange-500/25",
                  )
                  .style({
                    left: `${startPct}%`,
                    width: `${Math.max(0, endPct - startPct)}%`,
                  }),
                h.div
                  .attr("aria-hidden", "true")
                  .class(
                    "pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-white shadow",
                  )
                  .style({ left: `${playheadPct}%` }),
                h.div
                  .attrs({
                    "data-trim-handle": "start",
                    "aria-hidden": "true",
                  })
                  .class(
                    "absolute inset-y-0 flex w-4 -translate-x-1/2 items-center justify-center rounded-sm bg-orange-500 shadow",
                  )
                  .style({ left: `${startPct}%` })
                  .children(h.span.class("h-4 w-0.5 rounded-full bg-white")),
                h.div
                  .attrs({
                    "data-trim-handle": "end",
                    "aria-hidden": "true",
                  })
                  .class(
                    "absolute inset-y-0 flex w-4 -translate-x-1/2 items-center justify-center rounded-sm bg-orange-500 shadow",
                  )
                  .style({ left: `${endPct}%` })
                  .children(h.span.class("h-4 w-0.5 rounded-full bg-white")),
              ),
          ),
          h.div.class("grid grid-cols-1 gap-3 sm:grid-cols-2").children(
            h.div
              .class("space-y-1.5 rounded-md border border-slate-200 p-2.5")
              .children(
                h.div
                  .class("flex items-center justify-between gap-2")
                  .children(
                    h.span
                      .class("text-xs font-semibold text-slate-700")
                      .children("Start"),
                    h.span
                      .class(
                        "text-xs font-semibold text-slate-900 tabular-nums",
                      )
                      .children(formatPreciseTime(trimStartS)),
                  ),
                h.input
                  .attrs({
                    type: "range",
                    min: "0",
                    max: String(durationS),
                    step: "0.1",
                    "aria-label": "Trim start time",
                    "data-testid": "trim-start-input",
                  })
                  .value(String(trimStartS))
                  .class("min-h-11 w-full cursor-pointer accent-orange-600")
                  .on("input", ({ value }) =>
                    Msg.ChangedTrimStartInput({ value }),
                  ),
                h.button
                  .attrs({
                    type: "button",
                    "data-testid": "trim-start-here-btn",
                    "aria-label": "Set trim start to current time",
                  })
                  .class("btn w-full px-3")
                  .on("click", Msg.ClickedSetStartHere())
                  .children("Set here"),
              ),
            h.div
              .class("space-y-1.5 rounded-md border border-slate-200 p-2.5")
              .children(
                h.div
                  .class("flex items-center justify-between gap-2")
                  .children(
                    h.span
                      .class("text-xs font-semibold text-slate-700")
                      .children("Stop"),
                    h.span
                      .class(
                        "text-xs font-semibold text-slate-900 tabular-nums",
                      )
                      .children(formatPreciseTime(trimEndS)),
                  ),
                h.input
                  .attrs({
                    type: "range",
                    min: "0",
                    max: String(durationS),
                    step: "0.1",
                    "aria-label": "Trim stop time",
                    "data-testid": "trim-stop-input",
                  })
                  .value(String(trimEndS))
                  .class("min-h-11 w-full cursor-pointer accent-orange-600")
                  .on("input", ({ value }) =>
                    Msg.ChangedTrimEndInput({ value }),
                  ),
                h.button
                  .attrs({
                    type: "button",
                    "data-testid": "trim-stop-here-btn",
                    "aria-label": "Set trim stop to current time",
                  })
                  .class("btn w-full px-3")
                  .on("click", Msg.ClickedSetStopHere())
                  .children("Set here"),
              ),
          ),
          h.div.class("flex flex-wrap items-center gap-2 pt-1").children(
            h.button
              .attrs({
                type: "button",
                "data-testid": "apply-trim-btn",
              })
              .disabled(applyDisabled)
              .class(
                "inline-flex min-h-11 items-center justify-center rounded-md bg-orange-700 px-4 text-xs font-semibold text-white hover:bg-orange-800 disabled:cursor-not-allowed disabled:opacity-40",
              )
              .on("click", Msg.ClickedApplyTrim())
              .children("Apply trim"),
            h.button
              .attrs({
                type: "button",
                "data-testid": "reset-trim-btn",
              })
              .disabled(untouched)
              .class("btn px-4 disabled:cursor-not-allowed disabled:opacity-40")
              .on("click", Msg.ClickedResetTrim())
              .children("Reset"),
          ),
        ),
    );
}

function trimBoundPatch(
  props: RecordingStudioProps,
  model: RecordingStudioModel,
  bound: "start" | "end",
  candidateS: number | null,
): Partial<RecordingStudioModel> | null {
  const clip = resolveSelectedClip(props.recordings.clips, model.selectedId);
  if (!clip) return null;
  const current = effectiveClipState(model, clip);
  const raw = candidateS ?? current.currentTimeS;
  const trimStartS =
    bound === "start"
      ? clampStartHandle(clip.durationS, raw, current.trimEndS)
      : current.trimStartS;
  const trimEndS =
    bound === "end"
      ? clampEndHandle(clip.durationS, current.trimStartS, raw)
      : current.trimEndS;
  const seekTimeS = bound === "start" ? trimStartS : trimEndS;
  return {
    editKey: current.revKey,
    trimStartS,
    trimEndS,
    currentTimeS: seekTimeS,
    seekNonce: model.seekNonce + 1,
    seekTimeS,
    trimmedClipId: null,
  };
}

function trimPlayheadPatch(
  props: RecordingStudioProps,
  model: RecordingStudioModel,
  timeS: number,
): Partial<RecordingStudioModel> | null {
  const clip = resolveSelectedClip(props.recordings.clips, model.selectedId);
  if (!clip) return null;
  const current = effectiveClipState(model, clip);
  const nextTime = roundTenth(
    Math.max(current.trimStartS, Math.min(current.trimEndS, timeS)),
  );
  return {
    editKey: current.revKey,
    trimStartS: current.trimStartS,
    trimEndS: current.trimEndS,
    currentTimeS: nextTime,
    seekNonce: model.seekNonce + 1,
    seekTimeS: nextTime,
  };
}

const RecordingStudioNoDeps = Html.component({
  name: "RecordingStudio",
  props: RecordingStudioProps,
  model: RecordingStudioModel,
  message: RecordingStudioMessage,
  events: RecordingStudioEvents,
}).make({
  init: ({ props }) => {
    const first = resolveSelectedClip(
      props.recordings.clips,
      props.initialClipId,
    );
    return {
      selectedId: first?.id ?? null,
      editKey: first ? clipRevisionKey(first) : null,
      trimStartS: 0,
      trimEndS: first?.durationS ?? 0,
      currentTimeS: 0,
      playing: false,
      playerStatus: "loading" as PlayerStatus,
      seekNonce: 0,
      seekTimeS: 0,
      playNonce: 0,
      confirmDeleteId: null,
      trimmedClipId: null,
      trimNoticeNonce: 0,
    };
  },
  update: {
    ClickedClose: ($) => $.emit(Events.RequestedClose()),
    ClickedBackdrop: ($) => $.emit(Events.RequestedClose()),
    PressedEscape: ($) => $.emit(Events.RequestedClose()),
    ClickedDismissNotice: ($) =>
      $.run(DismissRecordingNotice.make({}).pipe(Command.asNoop)),
    ClickedStopCamera: ($, { cameraId }) =>
      $.run(StopRecording.make({ cameraId }).pipe(Command.asNoop)),
    ClickedStopAll: ($) =>
      $.run(StopAllRecordings.make({}).pipe(Command.asNoop)),
    SelectedClip: ($, { id }) => {
      const clip = resolveSelectedClip($.props.recordings.clips, id);
      if (!clip) return $.evolve({ selectedId: null, confirmDeleteId: null });
      return $.evolve({
        selectedId: clip.id,
        editKey: clipRevisionKey(clip),
        trimStartS: 0,
        trimEndS: clip.durationS,
        currentTimeS: 0,
        playing: false,
        playerStatus: "loading",
        seekNonce: 0,
        seekTimeS: 0,
        playNonce: 0,
        confirmDeleteId: null,
        trimmedClipId: null,
      });
    },
    ReportedPlayback: ($, { kind, timeS }) => {
      const clip = resolveSelectedClip(
        $.props.recordings.clips,
        $.model.selectedId,
      );
      if (!clip) return $.model;
      const current = effectiveClipState($.model, clip);
      const base = {
        editKey: current.revKey,
        trimStartS: current.trimStartS,
        trimEndS: current.trimEndS,
      };
      if (kind === "ready") return $.evolve({ ...base, playerStatus: "ready" });
      if (kind === "error")
        return $.evolve({ ...base, playerStatus: "error", playing: false });
      if (kind === "playing")
        return $.evolve({ ...base, playerStatus: "ready", playing: true });
      if (kind === "paused") return $.evolve({ ...base, playing: false });
      return $.evolve({
        ...base,
        currentTimeS: timeS ?? current.currentTimeS,
      });
    },
    ClickedPlayToggle: ($) => {
      const clip = resolveSelectedClip(
        $.props.recordings.clips,
        $.model.selectedId,
      );
      if (!clip) return $.model;
      const current = effectiveClipState($.model, clip);
      return $.evolve({
        editKey: current.revKey,
        trimStartS: current.trimStartS,
        trimEndS: current.trimEndS,
        playNonce: $.model.playNonce + 1,
      });
    },
    ClickedDownload: ($, { id }) =>
      $.run(DownloadRecording.make({ id }).pipe(Command.asNoop)),
    ClickedDeleteClip: ($, { id }) => $.evolve({ confirmDeleteId: id }),
    ClickedCancelDelete: ($) => $.evolve({ confirmDeleteId: null }),
    ClickedConfirmDelete: ($, { id }) => {
      const remaining = $.props.recordings.clips.filter(
        (clip) => clip.id !== id,
      );
      const next = remaining[0] ?? null;
      return $.evolve({
        selectedId: next?.id ?? null,
        editKey: next ? clipRevisionKey(next) : null,
        trimStartS: 0,
        trimEndS: next?.durationS ?? 0,
        currentTimeS: 0,
        playing: false,
        playerStatus: "loading",
        confirmDeleteId: null,
        trimmedClipId: null,
      }).run(DeleteRecording.make({ id }).pipe(Command.asNoop));
    },
    DraggedTrimTrack: ($, { target, timeS }) => {
      const patch =
        target === "playhead"
          ? trimPlayheadPatch($.props, $.model, timeS)
          : trimBoundPatch($.props, $.model, target, timeS);
      return patch ? $.evolve(patch) : $.model;
    },
    ChangedTrimStartInput: ($, { value }) => {
      const patch = trimBoundPatch(
        $.props,
        $.model,
        "start",
        Number.parseFloat(value),
      );
      return patch ? $.evolve(patch) : $.model;
    },
    ChangedTrimEndInput: ($, { value }) => {
      const patch = trimBoundPatch(
        $.props,
        $.model,
        "end",
        Number.parseFloat(value),
      );
      return patch ? $.evolve(patch) : $.model;
    },
    ClickedSetStartHere: ($) => {
      const patch = trimBoundPatch($.props, $.model, "start", null);
      return patch ? $.evolve(patch) : $.model;
    },
    ClickedSetStopHere: ($) => {
      const patch = trimBoundPatch($.props, $.model, "end", null);
      return patch ? $.evolve(patch) : $.model;
    },
    ClickedApplyTrim: ($) => {
      const clip = resolveSelectedClip(
        $.props.recordings.clips,
        $.model.selectedId,
      );
      if (!clip || clip.durationS <= MIN_TRIM_DURATION_S) return $.model;
      const current = effectiveClipState($.model, clip);
      const clamped = clampTrimRange(
        clip.durationS,
        current.trimStartS,
        current.trimEndS,
      );
      return $.evolve({
        trimmedClipId: clip.id,
        trimNoticeNonce: $.model.trimNoticeNonce + 1,
      }).run(
        TrimRecording.make({
          id: clip.id,
          startS: clamped.startS,
          endS: clamped.endS,
        }).pipe(Command.asNoop),
      );
    },
    ClickedResetTrim: ($) => {
      const clip = resolveSelectedClip(
        $.props.recordings.clips,
        $.model.selectedId,
      );
      if (!clip) return $.model;
      const current = effectiveClipState($.model, clip);
      return $.evolve({
        editKey: current.revKey,
        trimStartS: 0,
        trimEndS: clip.durationS,
        currentTimeS: 0,
        seekNonce: $.model.seekNonce + 1,
        seekTimeS: 0,
        trimmedClipId: null,
      });
    },
    ClearedTrimNotice: ($) => $.evolve({ trimmedClipId: null }),
  },
  subscriptions: ({ model }) => [
    HtmlSubscription.onDocument("keydown", ({ key }) =>
      key === "Escape" ? Msg.PressedEscape() : undefined,
    ),
    model.trimmedClipId !== null &&
      Subscription.make(
        "clear-trim-notice",
        String(model.trimNoticeNonce),
        () =>
          Stream.fromEffect(
            Effect.as(Effect.sleep(TRIM_NOTICE_MS), Msg.ClearedTrimNotice()),
          ),
      ),
  ],
  view: (h, model) => {
    const { recordings } = h.props;
    const selectedClip = resolveSelectedClip(
      recordings.clips,
      model.selectedId,
    );

    return h.div
      .class(
        "fixed inset-0 z-[2200] flex items-end justify-center bg-black/60 md:items-center md:p-4",
      )
      .children(
        h.div
          .class("absolute inset-0")
          .attr("aria-hidden", "true")
          .on("click", Msg.ClickedBackdrop()),
        h.div
          .attrs({
            role: "dialog",
            "aria-modal": "true",
            "aria-label": "CCTV recordings",
            "data-testid": "recording-studio",
          })
          .class(
            "relative flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-xl bg-white pb-[env(safe-area-inset-bottom)] text-slate-900 shadow-2xl md:max-h-[88dvh] md:max-w-4xl md:rounded-xl md:pb-0",
          )
          .children(
            h.header
              .class(
                "flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 px-4 py-3",
              )
              .children(
                h.div
                  .class("flex min-w-0 items-center gap-2.5")
                  .children(
                    h.h2
                      .class("truncate text-base font-bold text-slate-900")
                      .children("CCTV recordings"),
                    recordings.active.length > 0 &&
                      h.span
                        .class(
                          "inline-flex shrink-0 items-center gap-1.5 rounded-full bg-red-600 px-2.5 py-0.5 text-xs font-bold text-white tabular-nums",
                        )
                        .children(
                          h.span
                            .attr("aria-hidden", "true")
                            .class(
                              "h-1.5 w-1.5 animate-pulse rounded-full bg-white",
                            ),
                          `REC ${recordings.active.length}`,
                        ),
                  ),
                h.button
                  .attrs({
                    type: "button",
                    "aria-label": "Close recordings",
                  })
                  .class(
                    "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-50",
                  )
                  .on("click", Msg.ClickedClose())
                  .children(CloseIcon(h, "size-4"), "Close"),
              ),
            recordings.notice !== null &&
              h.div
                .attr("role", "status")
                .class(
                  "flex shrink-0 items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-950",
                )
                .children(
                  h.p.class("min-w-0 flex-1").children(recordings.notice),
                  h.button
                    .attr("type", "button")
                    .class("btn shrink-0 px-3")
                    .on("click", Msg.ClickedDismissNotice())
                    .children("Dismiss"),
                ),
            ActiveStrip(h, recordings.active),
            h.div
              .class(
                "flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto md:flex-row md:overflow-hidden",
              )
              .children(
                ClipListPane(h, recordings.clips, selectedClip?.id ?? null),
                selectedClip
                  ? ClipEditorPane(h, model, selectedClip)
                  : h.div
                      .class(
                        "flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-sm text-slate-600",
                      )
                      .children(
                        FilmIcon(h, "size-8 text-slate-400"),
                        h.p.children(
                          recordings.active.length > 0
                            ? "Stop a recording to preview, trim, or download it here."
                            : "Select a saved clip to play, trim, or download.",
                        ),
                      ),
              ),
          ),
      );
  },
});

export const RecordingStudio = RecordingStudioNoDeps.pipe(
  Component.provide(DownloadRecording.layer),
);
