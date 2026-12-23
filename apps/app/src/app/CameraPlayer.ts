import { Effect, Schema, Stream } from "effect";
import * as Queue from "effect/Queue";
import { Mount, UiSchema } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";

import { streamUrl } from "../api/contract";
import {
  loadFrames,
  saveFrame,
  type StoredFrame,
} from "../components/frameStore";
import type { Keyframe } from "../components/keyframe";
import { canDecodeKeyframes, keyframeJpeg } from "../components/keyframeImage";
import {
  canUseMediaSource,
  claimLiveStart,
  PLAYLIST_FIRST_BYTE_MS,
} from "../components/liveStart";
import { loadHls } from "../components/loadHls";
import { streamLoaders } from "../components/streamLoaders";
import { Camera } from "../domain/types";
import { ActiveRecording, formatClipTime } from "../recording/hls-recording";
import { RecordIcon, StopIcon } from "./icons";

export const StreamStatus = Schema.Literals([
  "loading",
  "playing",
  "offline",
  "failed",
]);
export type StreamStatus = typeof StreamStatus.Type;

const STATUS_MESSAGE: Record<Exclude<StreamStatus, "playing">, string> = {
  loading: "Connecting to live stream…",
  offline: "This camera is offline right now.",
  failed: "The stream could not be loaded.",
};

export const PlayStream = Mount.makeStream(
  "PlayStream",
  { args: { streamId: Schema.String, cameraId: Schema.String } },
  (video: HTMLVideoElement, { streamId, cameraId }) =>
    Stream.callback<StreamStatus>((queue) =>
      Effect.gen(function* () {
        const report = (status: StreamStatus) =>
          Queue.offerUnsafe(queue, status);
        const url = streamUrl(streamId);
        const onPlaying = () => report("playing");
        const onWaiting = () => report("loading");
        const onNativeError = () => report("failed");
        let destroyHls = () => {};
        let lastPhotoUrl: string | null = null;
        let livePicture = false;
        let closed = false;
        let stored: "unknown" | "none" | "kept" = "unknown";
        let unsaved: StoredFrame | null = null;
        const saveIfNew = (frame: StoredFrame) => {
          if (stored === "none") saveFrame(cameraId, frame);
          else if (stored === "unknown") unsaved = frame;
        };
        const live = canUseMediaSource() ? claimLiveStart(streamId) : null;
        const showPhoto = (blob: Blob) => {
          if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
          if (lastPhotoUrl) URL.revokeObjectURL(lastPhotoUrl);
          lastPhotoUrl = URL.createObjectURL(blob);
          video.poster = lastPhotoUrl;
        };
        const onKeyframe = (keyframe: Keyframe) => {
          if (!canDecodeKeyframes()) return;
          const capturedAt = new Date();
          keyframeJpeg(keyframe).then(
            (blob) => {
              if (closed) return;
              livePicture = true;
              showPhoto(blob);
              saveIfNew({ blob, capturedAt });
            },
            () => {},
          );
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true;
            live?.release();
            destroyHls();
            if (lastPhotoUrl) URL.revokeObjectURL(lastPhotoUrl);
            video.removeEventListener("playing", onPlaying);
            video.removeEventListener("waiting", onWaiting);
            video.removeEventListener("error", onNativeError);
            video.removeAttribute("src");
            video.load();
          }),
        );
        yield* loadFrames([cameraId]).pipe(
          Effect.map((frames) => frames.get(cameraId)),
          Effect.tap((frame) =>
            Effect.sync(() => {
              stored = frame ? "kept" : "none";
              if (unsaved && !frame) saveFrame(cameraId, unsaved);
              if (frame && !livePicture) showPhoto(frame.blob);
            }),
          ),
          Effect.forkScoped,
        );
        video.muted = true;
        video.addEventListener("playing", onPlaying);
        video.addEventListener("waiting", onWaiting);
        const Hls = yield* Effect.promise(loadHls);
        if (live && Hls.isSupported()) {
          const hls = new Hls({
            manifestLoadPolicy: {
              default: {
                ...Hls.DefaultConfig.manifestLoadPolicy.default,
                maxTimeToFirstByteMs: PLAYLIST_FIRST_BYTE_MS,
              },
            },
            ...streamLoaders({
              takePlaylist: live.takePlaylist,
              takeFragment: live.takeFragment,
              onKeyframe,
            }),
          });
          destroyHls = () => {
            hls.destroy();
            destroyHls = () => {};
          };
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data.fatal) return;
            report(data.response?.code === 404 ? "offline" : "failed");
            destroyHls();
          });
          hls.attachMedia(video);
          const plan = yield* Effect.promise(() => live.plan);
          if (plan && "failedWith" in plan) {
            destroyHls();
            report(plan.failedWith === 404 ? "offline" : "failed");
            return;
          }
          hls.config.startPosition = plan?.startPosition ?? -1;
          hls.loadSource(url);
        } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
          live?.release();
          video.addEventListener("error", onNativeError);
          video.src = url;
        } else report("failed");
      }),
    ),
);

export const CameraPlayerMessage = UiSchema.TaggedEnum({
  ChangedStreamStatus: { status: StreamStatus },
  ClickedRecord: {},
  ClickedClose: {},
  ClickedBackdrop: {},
  PressedEscape: {},
});

export const CameraPlayerEvents = UiSchema.TaggedEnum({
  RequestedToggleRecord: { camera: Camera },
  RequestedClose: {},
});

const Msg = CameraPlayerMessage;
const Events = CameraPlayerEvents;

export const CameraPlayer = Html.component({
  name: "CameraPlayer",
  props: Schema.Struct({
    camera: Camera,
    activeRecording: Schema.NullOr(ActiveRecording),
  }),
  model: Schema.Struct({ status: StreamStatus }),
  message: CameraPlayerMessage,
  events: CameraPlayerEvents,
}).make({
  init: () => ({ status: "loading" as const }),
  update: {
    ChangedStreamStatus: ($, { status }) => $.evolve({ status }),
    ClickedRecord: ($) =>
      $.emit(Events.RequestedToggleRecord({ camera: $.props.camera })),
    ClickedClose: ($) => $.emit(Events.RequestedClose()),
    ClickedBackdrop: ($) => $.emit(Events.RequestedClose()),
    PressedEscape: ($) => $.emit(Events.RequestedClose()),
  },
  subscriptions: () => [
    HtmlSubscription.onDocument("keydown", ({ key }) =>
      key === "Escape" ? Msg.PressedEscape() : undefined,
    ),
  ],
  view: (h, model) => {
    const { camera, activeRecording } = h.props;
    return h.div
      .class(
        "fixed inset-0 z-[2000] flex items-center justify-center bg-black/60 pt-[max(0.75rem,env(safe-area-inset-top))] pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))]",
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
            "aria-label": `Live camera: ${camera.name}`,
          })
          .class(
            "relative max-h-full w-full max-w-3xl overflow-y-auto rounded-lg bg-white shadow-2xl",
          )
          .children(
            h.div
              .class("flex items-start justify-between gap-3 px-4 py-3")
              .children(
                h.div
                  .class("min-w-0")
                  .children(
                    h.h2.class("truncate font-semibold").children(camera.name),
                    h.p
                      .class("truncate text-xs text-slate-500")
                      .children(`${camera.district} · ${camera.address}`),
                  ),
                h.div.class("flex shrink-0 items-center gap-2").children(
                  h.button
                    .attrs({
                      type: "button",
                      "data-testid": "player-record-btn",
                      "aria-pressed": activeRecording ? "true" : "false",
                      "aria-label": activeRecording
                        ? `Stop recording ${camera.name}`
                        : `Record ${camera.name}`,
                    })
                    .class(
                      activeRecording
                        ? "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white tabular-nums hover:bg-red-700"
                        : "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50",
                    )
                    .on("click", Msg.ClickedRecord())
                    .children(
                      activeRecording
                        ? StopIcon(h, "size-3")
                        : RecordIcon(h, "size-3 text-red-600"),
                      activeRecording
                        ? `Stop · ${formatClipTime(activeRecording.durationS)}`
                        : "Record",
                    ),
                  h.button
                    .attr("type", "button")
                    .class("btn")
                    .on("click", Msg.ClickedClose())
                    .children("Close"),
                ),
              ),
            h.div.class("relative aspect-video bg-black").children(
              h.video
                .class("h-full w-full")
                .attrs({
                  autoplay: "",
                  muted: "",
                  playsinline: "",
                  controls: "",
                  "data-testid": "camera-video",
                })
                .onMount(
                  PlayStream({
                    streamId: camera.streamId,
                    cameraId: camera.id,
                  }).pipe(
                    Mount.map((status) => Msg.ChangedStreamStatus({ status })),
                  ),
                ),
              model.status !== "playing" &&
                h.p
                  .class(
                    "pointer-events-none absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-white",
                  )
                  .children(STATUS_MESSAGE[model.status]),
            ),
          ),
      );
  },
});
