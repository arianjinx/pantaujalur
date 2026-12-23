import { Effect, Layer, Option, Schema, Stream } from "effect";
import * as Queue from "effect/Queue";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";

import { loadHls } from "../components/loadHls";
import { camerasAlongRoute } from "../domain/cameras-along-route";
import {
  Camera,
  type CameraOnRoute,
  LatLng,
  Place,
  type Route,
} from "../domain/types";
import { fixtureFrom } from "../flow/fixtures";
import {
  GEOLOCATION_ERRORS,
  NO_GEOLOCATION,
  originPlace,
  PlaceField,
  RouteFlow,
  type RouteFlowEvent,
  selectedCamera,
  startFlow,
  transition,
} from "../flow/route-flow";
import {
  mapsDirectionsUrl,
  mapsPlace,
  readMapsPaste,
  sharedText,
  withoutShared,
} from "../gmaps/gmaps-link";
import {
  exampleTrip,
  forgetTrip,
  parsePlaces,
  PLACES_KEY,
  PlacesState,
  readPlaces,
  RecentTrip,
  recordTrip,
  removeSaved,
  renamePlace,
  savePlace,
  shortLabel,
  tripName,
  writePlaces,
} from "../places/places-store";
import { GetCameras } from "../queries/GetCameras";
import { GetPointLabel } from "../queries/GetPointLabel";
import { GetRoute } from "../queries/GetRoute";
import { ResolveMapsLink } from "../queries/ResolveMapsLink";
import { SearchPlaces } from "../queries/SearchPlaces";
import {
  type ActiveRecording,
  EMPTY_RECORDING_STATE,
  formatClipTime,
  RecordingState,
} from "../recording/hls-recording";
import {
  DismissRecordingNotice,
  RecordingLayer,
  StopAllRecordings,
  StopRecording,
  ToggleRecording,
  watchRecordings,
} from "../recording/RecordingService";
import { DrawMap, MapReport } from "./DrawMap";
import { BUFFER_OPTIONS_M, BufferM, formatKm } from "./format";
import { BrandMark, CloseIcon, FilmIcon, RecordIcon, StopIcon } from "./icons";
import { type LinkStatus, PlaceInput } from "./PlaceInput";
import {
  holdSnapshots,
  pauseSnapshots,
  SnapshotLayer,
  StartWallCaptures,
} from "./SnapshotCaptures";

const loadCameraWall = () => import("./CameraWall");
const loadCameraPlayer = () => import("./CameraPlayer");
const loadRecordingStudio = () => import("./RecordingStudio");

const CameraWall = Component.lazy("CameraWall", () =>
  loadCameraWall().then((module) => module.CameraWall),
);
const CameraPlayer = Component.lazy("CameraPlayer", () =>
  loadCameraPlayer().then((module) => module.CameraPlayer),
);
const RecordingStudio = Component.lazy("RecordingStudio", () =>
  loadRecordingStudio().then((module) => module.RecordingStudio),
);

const PlaceNameInput = Html.ref("PlaceNameInput", "input");

export const AppMessage = UiSchema.TaggedEnum({
  SucceededLocateUser: { attempt: Schema.Number, position: LatLng },
  FailedLocateUser: { attempt: Schema.Number, error: Schema.String },
  ChangedStoredPlaces: { places: PlacesState },
  ChangedRouteResult: { found: Schema.Boolean },
  ClickedTrip: { origin: Place, destination: Place },
  ClickedForgetTrip: { trip: RecentTrip },
  ClickedManagePlaces: {},
  ClickedDonePlaces: {},
  ClickedPlacesBackdrop: {},
  PressedPlacesEscape: {},
  UpdatedPlaceName: { id: Schema.String, value: Schema.String },
  BlurredPlaceName: { id: Schema.String },
  PressedPlaceNameEnter: { id: Schema.String },
  ClickedDeletePlace: { id: Schema.String },
  ChosePlaceInput: { field: PlaceField, place: Place },
  ClearedPlaceInput: { field: PlaceField },
  RequestedPickPlaceInput: { field: PlaceField },
  CancelledPickPlaceInput: {},
  RequestedLocatePlaceInput: {},
  SavedPlaceInput: { name: Schema.String, place: Place },
  RequestedLinkPlaceInput: { field: PlaceField, url: Schema.String },
  ChangedLinkResult: { place: Schema.NullOr(Place), failed: Schema.Boolean },
  ChangedBuffer: { value: Schema.String },
  ClickedCamera: { camera: Camera },
  ClickedWatchAll: {},
  PressedWatchAll: { pointerType: Schema.String },
  LoadedMap: {},
  ClickedMap: { position: LatLng },
  ClickedMapCamera: { camera: Camera },
  RequestedLiveCameraWall: { camera: Camera },
  RequestedCloseCameraWall: {},
  RequestedCloseCameraPlayer: {},
  ClickedRetryCameras: {},
  ChangedRecordings: { recordings: RecordingState },
  ClickedToggleRecordCamera: { camera: Camera },
  ClickedStopRecording: { cameraId: Schema.String },
  ClickedStopAllRecordings: {},
  ClickedDismissRecordingNotice: {},
  ClickedOpenRecordings: { clipId: Schema.NullOr(Schema.String) },
  RequestedCloseRecordingStudio: {},
});
type AppMessage = typeof AppMessage.Type;

const Msg = AppMessage;

export const AppModel = Schema.Struct({
  flow: RouteFlow,
  bufferM: BufferM,
  places: PlacesState,
  managing: Schema.Boolean,
  drafts: Schema.Record(Schema.String, Schema.String),
  mapLoaded: Schema.Boolean,
  incomingLink: Schema.NullOr(
    Schema.Struct({ field: PlaceField, url: Schema.String }),
  ),
  unreadableLink: Schema.NullOr(PlaceField),
  fixture: Schema.NullOr(Schema.String),
  recordings: RecordingState,
  recordingsOpen: Schema.Boolean,
  focusedClipId: Schema.NullOr(Schema.String),
});
type AppModel = typeof AppModel.Type;

const LocateUser = Command.make(
  "LocateUser",
  { args: { attempt: Schema.Number } },
  ({ attempt }) =>
    Effect.callback<AppMessage>((resume) => {
      if (!("geolocation" in navigator)) {
        resume(
          Effect.succeed(
            Msg.FailedLocateUser({ attempt, error: NO_GEOLOCATION }),
          ),
        );
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (position) =>
          resume(
            Effect.succeed(
              Msg.SucceededLocateUser({
                attempt,
                position: {
                  lat: position.coords.latitude,
                  lng: position.coords.longitude,
                },
              }),
            ),
          ),
        (error) =>
          resume(
            Effect.succeed(
              Msg.FailedLocateUser({
                attempt,
                error:
                  GEOLOCATION_ERRORS[error.code] ??
                  "Could not get your position.",
              }),
            ),
          ),
        { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
      );
    }),
);

const untilIdle = Effect.callback<void>((resume) => {
  const resumeNow = () => resume(Effect.void);
  if ("requestIdleCallback" in window)
    requestIdleCallback(resumeNow, { timeout: 2_000 });
  else setTimeout(resumeNow, 0);
});

const WarmViewers = Command.make("WarmViewers", { args: {} }, () =>
  untilIdle.pipe(
    Effect.andThen(
      Effect.tryPromise(() =>
        Promise.all([loadCameraPlayer(), loadCameraWall(), loadHls()]),
      ),
    ),
    Effect.ignore,
    Effect.as(Component.noop),
  ),
);

const startWallCaptures = StartWallCaptures.make({}).pipe(Command.asNoop);

const StorePlaces = Command.make(
  "StorePlaces",
  { args: { places: PlacesState } },
  ({ places }) =>
    Effect.sync(() => writePlaces(places)).pipe(Effect.as(Component.noop)),
);

const RetryCameras = Command.make("RetryCameras", { args: {} }, () =>
  GetCameras.invalidate().pipe(Effect.as(Component.noop)),
);

const ForgetSharedLink = Command.make("ForgetSharedLink", { args: {} }, () =>
  Effect.sync(() =>
    window.history.replaceState(
      window.history.state,
      "",
      withoutShared(window.location.href),
    ),
  ).pipe(Effect.as(Component.noop)),
);

const watchStoredPlaces = Subscription.make(
  "stored-places",
  Stream.callback<AppMessage>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onStorage = (event: StorageEvent) => {
          if (event.key === PLACES_KEY || event.key === null)
            Queue.offerUnsafe(
              queue,
              Msg.ChangedStoredPlaces({ places: parsePlaces(event.newValue) }),
            );
        };
        window.addEventListener("storage", onStorage);
        return onStorage;
      }),
      (onStorage) =>
        Effect.sync(() => window.removeEventListener("storage", onStorage)),
    ),
  ),
);

let along: {
  route: Route;
  cameras: readonly Camera[];
  bufferM: number;
  result: CameraOnRoute[];
} | null = null;

function camerasOn(
  route: Route | undefined,
  cameras: readonly Camera[] | undefined,
  bufferM: number,
): CameraOnRoute[] {
  if (!route || !cameras) return [];
  if (
    along?.route !== route ||
    along.cameras !== cameras ||
    along.bufferM !== bufferM
  )
    along = {
      route,
      cameras,
      bufferM,
      result: camerasAlongRoute(route, [...cameras], bufferM),
    };
  return along.result;
}

const AppDef = Html.component({
  name: "App",
  props: Schema.Struct({}),
  model: AppModel,
  message: AppMessage,
  queries: {
    cameras: { query: GetCameras, args: () => ({}) },
    route: {
      query: GetRoute,
      args: ({ model }) => {
        const origin = originPlace(model.flow.origin);
        const destination = model.flow.destination;
        return origin && destination
          ? {
              fromLat: origin.position.lat,
              fromLng: origin.position.lng,
              toLat: destination.position.lat,
              toLng: destination.position.lng,
            }
          : undefined;
      },
      onChange: (result) =>
        Msg.ChangedRouteResult({ found: AsyncResult.isSuccess(result) }),
    },
    link: {
      query: ResolveMapsLink,
      args: ({ model }) =>
        model.incomingLink ? { url: model.incomingLink.url } : undefined,
      onChange: (result) =>
        Msg.ChangedLinkResult({
          place: AsyncResult.isSuccess(result) ? result.value : null,
          failed: AsyncResult.isFailure(result),
        }),
    },
  },
});

function locating(locate: number | null) {
  return locate === null ? [] : [LocateUser.make({ attempt: locate })];
}

function storing(places: PlacesState) {
  return fixture ? [] : [StorePlaces.make({ places })];
}

const blurPlaceName = (id: string) =>
  HtmlCommand.Blur.make({ ref: PlaceNameInput.at(id) }).pipe(Command.asNoop);

function originStatus(flow: RouteFlow) {
  switch (flow.origin._tag) {
    case "Locating":
      return "Finding your location…";
    case "LocateFailed":
      return `${flow.origin.error} Search or pick on the map instead.`;
    default:
      return "Not set";
  }
}

function placeAt(flow: RouteFlow, field: PlaceField) {
  return field === "origin" ? originPlace(flow.origin) : flow.destination;
}

function linkStatus(model: AppModel, field: PlaceField): LinkStatus {
  if (model.incomingLink?.field === field) return "reading";
  return model.unreadableLink === field ? "failed" : "idle";
}

type H = Html.H<AppMessage>;

function YourTrips(h: H, model: AppModel) {
  const { places } = model;
  const example = exampleTrip(places);
  const heading =
    places.recentTrips.length === 0 && places.saved.length === 0
      ? "Try an example"
      : "Your trips";
  return h.section
    .class("space-y-2")
    .attr("aria-label", heading)
    .children(
      h.div
        .class("flex items-center justify-between gap-2")
        .children(
          h.h2
            .class(
              "text-xs font-semibold tracking-wide text-slate-500 uppercase",
            )
            .children(heading),
          places.saved.length > 0 &&
            h.button
              .attr("type", "button")
              .class("btn")
              .on("click", Msg.ClickedManagePlaces())
              .children("Manage places"),
        ),
      places.recentTrips.length > 0 &&
        h.ul.class("flex flex-wrap gap-2").children(
          places.recentTrips.map((trip) => {
            const name = tripName(places, trip);
            return h.li
              .key(
                JSON.stringify([
                  trip.origin.position,
                  trip.destination.position,
                ]),
              )
              .class(
                "flex items-center rounded-full border border-slate-300 bg-white text-sm",
              )
              .children(
                h.button
                  .attr("type", "button")
                  .class(
                    "min-h-11 rounded-l-full py-1.5 pr-1 pl-3 font-medium text-slate-800 hover:bg-slate-50",
                  )
                  .on(
                    "click",
                    Msg.ClickedTrip({
                      origin: trip.origin,
                      destination: trip.destination,
                    }),
                  )
                  .children(name),
                h.button
                  .attrs({ type: "button", "aria-label": `Forget ${name}` })
                  .class(
                    "flex min-h-11 min-w-11 items-center justify-center rounded-r-full text-slate-400 hover:text-slate-700",
                  )
                  .on("click", Msg.ClickedForgetTrip({ trip }))
                  .children(CloseIcon(h, "size-3.5")),
              );
          }),
        ),
      example &&
        h.button
          .attrs({
            type: "button",
            "data-testid": "example-trip",
          })
          .class(
            "flex min-h-11 w-full items-center gap-2 rounded-full border border-dashed border-slate-400 bg-white py-1.5 pr-4 pl-1.5 text-left text-sm font-medium text-slate-800 hover:bg-slate-50",
          )
          .on(
            "click",
            Msg.ClickedTrip({
              origin: example.origin,
              destination: example.destination,
            }),
          )
          .children(
            h.span
              .class(
                "shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900",
              )
              .children("Example"),
            h.span.class("min-w-0").children(example.name),
          ),
      model.managing && ManagePlaces(h, model),
    );
}

function ManagePlaces(h: H, model: AppModel) {
  const { saved } = model.places;
  return h.div
    .class(
      "fixed inset-0 z-[2000] flex items-end justify-center bg-black/40 md:items-center md:p-3",
    )
    .children(
      h.div
        .class("absolute inset-0")
        .attr("aria-hidden", "true")
        .on("click", Msg.ClickedPlacesBackdrop()),
      h.div
        .attrs({
          role: "dialog",
          "aria-modal": "true",
          "aria-label": "Manage places",
        })
        .class(
          "relative max-h-[80dvh] w-full max-w-md overflow-y-auto rounded-t-xl bg-white p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] shadow-2xl md:rounded-xl md:pb-4",
        )
        .children(
          h.div
            .class("mb-3 flex items-center justify-between gap-3")
            .children(
              h.h2.class("font-semibold").children("Manage places"),
              h.button
                .attr("type", "button")
                .class("btn")
                .on("click", Msg.ClickedDonePlaces())
                .children("Done"),
            ),
          saved.length === 0
            ? h.p.class("text-sm text-slate-500").children("No saved places.")
            : h.ul.class("space-y-2").children(
                saved.map((place) =>
                  h.li
                    .key(place.id)
                    .class("flex items-center gap-2")
                    .children(
                      h.div.class("min-w-0 flex-1").children(
                        h.input
                          .ref(PlaceNameInput.at(place.id))
                          .value(model.drafts[place.id] ?? place.name)
                          .attr(
                            "aria-label",
                            `Name for ${shortLabel(place.place.label)}`,
                          )
                          .class(
                            "min-h-11 w-full rounded-md border border-slate-300 px-2 py-1.5 text-base font-medium outline-none focus:border-blue-500",
                          )
                          .on("input", ({ value }) =>
                            Msg.UpdatedPlaceName({ id: place.id, value }),
                          )
                          .on("keydown", ({ key }) =>
                            key === "Enter"
                              ? Msg.PressedPlaceNameEnter({ id: place.id })
                              : undefined,
                          )
                          .on("blur", Msg.BlurredPlaceName({ id: place.id })),
                        h.p
                          .class("mt-0.5 truncate text-xs text-slate-500")
                          .children(place.place.label),
                      ),
                      h.button
                        .attrs({
                          type: "button",
                          "aria-label": `Delete ${place.name}`,
                        })
                        .class("btn self-start py-1.5")
                        .on("click", Msg.ClickedDeletePlace({ id: place.id }))
                        .children("Delete"),
                    ),
                ),
              ),
          h.p
            .class("mt-4 text-xs text-slate-500")
            .children("Saved on this device only."),
        ),
    );
}

function RecordingsPanel(h: H, recordings: RecordingState) {
  if (
    recordings.active.length === 0 &&
    recordings.clips.length === 0 &&
    recordings.notice === null
  )
    return false;

  return h.section
    .attrs({
      "aria-label": "Recordings",
      "data-testid": "recordings-panel",
    })
    .class("space-y-2.5 rounded-md border border-slate-200 bg-slate-50/70 p-3")
    .children(
      recordings.notice !== null &&
        h.div
          .attr("role", "alert")
          .class(
            "flex items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-950",
          )
          .children(
            h.p.class("min-w-0 flex-1").children(recordings.notice),
            h.button
              .attr("type", "button")
              .class("btn shrink-0 px-2.5")
              .on("click", Msg.ClickedDismissRecordingNotice())
              .children("Dismiss"),
          ),
      recordings.active.length > 0 &&
        h.div.class("space-y-2").children(
          h.div.class("flex items-center justify-between gap-2").children(
            h.div
              .class("flex items-center gap-2")
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class("h-2.5 w-2.5 animate-pulse rounded-full bg-red-600"),
                h.h2
                  .class(
                    "text-xs font-bold tracking-wide text-red-700 uppercase",
                  )
                  .children(
                    `Recording ${recordings.active.length} ${recordings.active.length === 1 ? "camera" : "cameras"}`,
                  ),
              ),
            recordings.active.length >= 2 &&
              h.button
                .attrs({
                  type: "button",
                  "data-testid": "stop-all-recordings-btn",
                })
                .class(
                  "inline-flex min-h-11 items-center justify-center gap-1 rounded-md bg-red-600 px-3 text-xs font-semibold text-white hover:bg-red-700",
                )
                .on("click", Msg.ClickedStopAllRecordings())
                .children(StopIcon(h, "size-2.5"), "Stop all"),
          ),
          h.ul.class("space-y-1.5").children(
            recordings.active.map((rec) =>
              h.li
                .key(rec.cameraId)
                .class(
                  "flex items-center justify-between gap-2 rounded-md border border-red-200 bg-white px-2.5 py-1",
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
                            .class(
                              "truncate text-xs font-semibold text-slate-900",
                            )
                            .children(rec.cameraName),
                          h.p
                            .class("text-xs text-slate-600 tabular-nums")
                            .children(formatClipTime(rec.durationS)),
                        ),
                    ),
                  h.button
                    .attrs({
                      type: "button",
                      "aria-label": `Stop recording ${rec.cameraName}`,
                    })
                    .class(
                      "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-md bg-red-600 px-2.5 text-xs font-semibold text-white hover:bg-red-700",
                    )
                    .on(
                      "click",
                      Msg.ClickedStopRecording({ cameraId: rec.cameraId }),
                    )
                    .children(StopIcon(h, "size-2.5"), "Stop"),
                ),
            ),
          ),
        ),
      h.button
        .attrs({
          type: "button",
          "data-testid": "open-recordings-btn",
        })
        .class(
          "inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-100",
        )
        .on("click", Msg.ClickedOpenRecordings({ clipId: null }))
        .children(
          FilmIcon(h, "size-4"),
          `Recordings (${recordings.clips.length})`,
        ),
    );
}

function CameraList(
  h: H,
  camerasOnRoute: readonly CameraOnRoute[],
  bufferM: BufferM,
  selectedCameraId: string | null,
  activeRecordings: readonly ActiveRecording[],
) {
  const activeByCamera = new Map(
    activeRecordings.map((rec) => [rec.cameraId, rec]),
  );
  return h.section
    .class("space-y-2")
    .attr("aria-label", "Cameras along the route")
    .children(
      h.div.class("flex items-center justify-between gap-2").children(
        h.h2
          .class("text-xs font-semibold tracking-wide text-slate-500 uppercase")
          .children(`Cameras along the route (${camerasOnRoute.length})`),
        h.label
          .class("flex items-center gap-1 text-xs text-slate-600")
          .children(
            "within",
            h.select
              .class("min-h-11 rounded border border-slate-300 px-1 text-base")
              .value(String(bufferM))
              .on("change", ({ value }) => Msg.ChangedBuffer({ value }))
              .children(
                BUFFER_OPTIONS_M.map((m) =>
                  h.option
                    .key(String(m))
                    .attr("value", String(m))
                    .children(`${m} m`),
                ),
              ),
          ),
      ),
      camerasOnRoute.length === 0
        ? h.p
            .class("text-sm text-slate-500")
            .children(`No public cameras within ${bufferM} m of this route.`)
        : h.ol
            .class(
              "divide-y divide-slate-100 rounded-md border border-slate-200",
            )
            .attr("data-testid", "camera-list")
            .children(
              camerasOnRoute.map(({ camera, alongM, offsetM }, index) => {
                const activeRec = activeByCamera.get(camera.id);
                return h.li
                  .key(camera.id)
                  .class("flex items-stretch")
                  .children(
                    h.button
                      .attr("type", "button")
                      .on("click", Msg.ClickedCamera({ camera }))
                      .on(
                        "pointerdown",
                        (pointer) =>
                          void import("../components/liveStart").then(
                            (module) =>
                              module.prefetchLiveStart(
                                camera.streamId,
                                pointer,
                              ),
                          ),
                      )
                      .class(
                        `flex min-w-0 flex-1 gap-3 px-3 py-2 text-left hover:bg-orange-50 ${
                          camera.id === selectedCameraId ? "bg-orange-50" : ""
                        }`,
                      )
                      .children(
                        h.span
                          .class(
                            "mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-orange-500 text-[11px] font-bold text-white",
                          )
                          .children(String(index + 1)),
                        h.span
                          .class("min-w-0")
                          .children(
                            h.span
                              .class(
                                "block truncate text-sm font-medium text-slate-900",
                              )
                              .children(camera.name),
                            h.span
                              .class("block text-xs text-slate-500")
                              .children(
                                `${camera.district} · ${formatKm(alongM)} from start · ${Math.round(offsetM)} m off route`,
                              ),
                          ),
                      ),
                    h.button
                      .attrs({
                        type: "button",
                        "data-testid": "camera-record-btn",
                        "aria-pressed": activeRec ? "true" : "false",
                        "aria-label": activeRec
                          ? `Stop recording ${camera.name}`
                          : `Record ${camera.name}`,
                      })
                      .on("click", Msg.ClickedToggleRecordCamera({ camera }))
                      .class(
                        activeRec
                          ? "mr-2 inline-flex min-h-11 min-w-11 shrink-0 self-center items-center justify-center gap-1 rounded-md bg-red-600 px-2.5 text-xs font-semibold text-white tabular-nums hover:bg-red-700"
                          : "mr-2 inline-flex min-h-11 min-w-11 shrink-0 self-center items-center justify-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50",
                      )
                      .children(
                        activeRec
                          ? StopIcon(h, "size-2.5")
                          : RecordIcon(h, "size-2.5 text-red-600"),
                        activeRec
                          ? `Stop · ${formatClipTime(activeRec.durationS)}`
                          : "Rec",
                      ),
                  );
              }),
            ),
    );
}

const fromMap = (report: MapReport): AppMessage =>
  MapReport.match(report, {
    Loaded: () => Msg.LoadedMap(),
    Clicked: ({ position }) => Msg.ClickedMap({ position }),
    ClickedCamera: ({ camera }) => Msg.ClickedMapCamera({ camera }),
  });

const fixture = fixtureFrom(window.location.search);

export const AppNoDeps = AppDef.make({
  init: ($) => {
    const { flow, locate } = fixture?.step ?? startFlow();
    const shared = fixture
      ? null
      : readMapsPaste(sharedText(window.location.search));
    return $.set({
      flow:
        shared?.kind === "point"
          ? transition(flow, {
              type: "PLACE_CHOSEN",
              field: "destination",
              place: mapsPlace(shared.position, shared.name),
            }).flow
          : flow,
      bufferM: 100,
      places: fixture?.places ?? readPlaces(),
      managing: false,
      drafts: {},
      mapLoaded: false,
      incomingLink:
        shared?.kind === "link"
          ? { field: "destination", url: shared.url }
          : null,
      unreadableLink: null,
      fixture: fixture?.id ?? null,
      recordings: EMPTY_RECORDING_STATE,
      recordingsOpen: fixture?.openRecordings ?? false,
      focusedClipId: null,
    }).run(...locating(locate), ...(shared ? [ForgetSharedLink.make({})] : []));
  },
  update: ($, message) => {
    const send = (event: RouteFlowEvent) => {
      const next = transition($.model.flow, event);
      const unreadable = $.model.unreadableLink;
      return $.evolve({
        flow: next.flow,
        unreadableLink:
          unreadable !== null &&
          placeAt(next.flow, unreadable) === placeAt($.model.flow, unreadable)
            ? unreadable
            : null,
      }).run(...locating(next.locate));
    };
    const changePlaces = (
      places: PlacesState,
      fields: Partial<Pick<AppModel, "managing" | "drafts">> = {},
    ) => $.evolve({ places, ...fields }).run(...storing(places));

    return AppMessage.match(message, {
      SucceededLocateUser: ({ attempt, position }) =>
        send({ type: "LOCATED", attempt, position }),
      FailedLocateUser: ({ attempt, error }) =>
        send({ type: "LOCATE_FAILED", attempt, error }),
      ChangedStoredPlaces: ({ places }) => $.evolve({ places }),
      ChangedRouteResult: ({ found }) => {
        const origin = originPlace($.model.flow.origin);
        const destination = $.model.flow.destination;
        return found && origin && destination
          ? changePlaces(
              recordTrip($.model.places, origin, destination, Date.now()),
            ).run(WarmViewers.make({}))
          : $.model;
      },
      ClickedTrip: ({ origin, destination }) =>
        send({ type: "TRIP_CHOSEN", origin, destination }),
      ClickedForgetTrip: ({ trip }) =>
        changePlaces(forgetTrip($.model.places, trip)),
      ClickedManagePlaces: () => $.evolve({ managing: true }),
      ClickedDonePlaces: () => $.evolve({ managing: false, drafts: {} }),
      ClickedPlacesBackdrop: () => $.evolve({ managing: false, drafts: {} }),
      PressedPlacesEscape: () => $.evolve({ managing: false, drafts: {} }),
      UpdatedPlaceName: ({ id, value }) =>
        $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: value }) }),
      PressedPlaceNameEnter: ({ id }) => $.run(blurPlaceName(id)),
      BlurredPlaceName: ({ id }) => {
        const { [id]: draft, ...drafts } = $.model.drafts;
        const saved = $.model.places.saved.find((s) => s.id === id);
        const name = draft?.trim() ?? "";
        return saved && name && name !== saved.name
          ? changePlaces(renamePlace($.model.places, id, name), { drafts })
          : $.evolve({ drafts });
      },
      ClickedDeletePlace: ({ id }) =>
        changePlaces(removeSaved($.model.places, id)),
      ChosePlaceInput: ({ field, place }) =>
        send({ type: "PLACE_CHOSEN", field, place }),
      ClearedPlaceInput: ({ field }) => send({ type: "PLACE_CLEARED", field }),
      RequestedPickPlaceInput: ({ field }) =>
        send({ type: "PICK_ON_MAP", field }),
      CancelledPickPlaceInput: () => send({ type: "CANCEL_MAP_PICK" }),
      RequestedLocatePlaceInput: () => send({ type: "USE_MY_LOCATION" }),
      SavedPlaceInput: ({ name, place }) =>
        changePlaces(
          savePlace($.model.places, name, place, crypto.randomUUID()),
        ),
      RequestedLinkPlaceInput: ({ field, url }) =>
        $.evolve({ incomingLink: { field, url }, unreadableLink: null }),
      ChangedLinkResult: ({ place, failed }) => {
        const incoming = $.model.incomingLink;
        if (incoming === null) return $.model;
        if (place)
          return $.evolve({
            flow: transition($.model.flow, {
              type: "PLACE_CHOSEN",
              field: incoming.field,
              place,
            }).flow,
            incomingLink: null,
          });
        return failed
          ? $.evolve({ incomingLink: null, unreadableLink: incoming.field })
          : $.model;
      },
      ChangedBuffer: ({ value }) => {
        const bufferM = BUFFER_OPTIONS_M.find((m) => String(m) === value);
        return bufferM === undefined ? $.model : $.evolve({ bufferM });
      },
      ClickedCamera: ({ camera }) => send({ type: "CAMERA_SELECTED", camera }),
      ClickedWatchAll: () =>
        send({ type: "WALL_OPENED" }).run(startWallCaptures),
      PressedWatchAll: ({ pointerType }) =>
        pointerType === "mouse" || pointerType === "pen"
          ? $.run(startWallCaptures)
          : $.model,
      LoadedMap: () => $.evolve({ mapLoaded: true }),
      ClickedMap: ({ position }) => send({ type: "MAP_CLICKED", position }),
      ClickedMapCamera: ({ camera }) =>
        send({ type: "CAMERA_SELECTED", camera }),
      RequestedLiveCameraWall: ({ camera }) =>
        send({ type: "CAMERA_SELECTED", camera }),
      RequestedCloseCameraWall: () => send({ type: "WALL_CLOSED" }),
      RequestedCloseCameraPlayer: () => send({ type: "PLAYER_CLOSED" }),
      ClickedRetryCameras: () => $.run(RetryCameras.make({})),
      ChangedRecordings: ({ recordings }) => $.evolve({ recordings }),
      ClickedToggleRecordCamera: ({ camera }) =>
        $.run(ToggleRecording.make({ camera }).pipe(Command.asNoop)),
      ClickedStopRecording: ({ cameraId }) =>
        $.run(StopRecording.make({ cameraId }).pipe(Command.asNoop)),
      ClickedStopAllRecordings: () =>
        $.run(StopAllRecordings.make({}).pipe(Command.asNoop)),
      ClickedDismissRecordingNotice: () =>
        $.run(DismissRecordingNotice.make({}).pipe(Command.asNoop)),
      ClickedOpenRecordings: ({ clipId }) =>
        $.evolve({ recordingsOpen: true, focusedClipId: clipId }),
      RequestedCloseRecordingStudio: () =>
        $.evolve({ recordingsOpen: false, focusedClipId: null }),
    });
  },
  subscriptions: ({ model, queries }) => {
    const onRoute = camerasOn(
      AsyncResult.isSuccess(queries.route) ? queries.route.value : undefined,
      AsyncResult.isSuccess(queries.cameras)
        ? queries.cameras.value
        : undefined,
      model.bufferM,
    );
    return [
      watchStoredPlaces,
      watchRecordings((recordings) => Msg.ChangedRecordings({ recordings })),
      model.managing &&
        HtmlSubscription.onDocument("keydown", ({ key }) =>
          key === "Escape" ? Msg.PressedPlacesEscape() : undefined,
        ),
      onRoute.length > 0 &&
        holdSnapshots(
          onRoute.map((c) => c.camera),
          untilIdle,
        ),
      selectedCamera(model.flow.viewer) !== null && pauseSnapshots,
    ];
  },
  view: (h, model) => {
    const { flow, bufferM, places } = model;
    const origin = originPlace(flow.origin);
    const destination = flow.destination;
    const selected = selectedCamera(flow.viewer);
    const camerasResult = h.queries.cameras;
    const routeResult = h.queries.route;
    const cameras = AsyncResult.isSuccess(camerasResult)
      ? camerasResult.value
      : undefined;
    const route = AsyncResult.isSuccess(routeResult)
      ? routeResult.value
      : undefined;
    const camerasOnRoute = camerasOn(route, cameras, bufferM);
    const wallOpen =
      flow.viewer._tag === "Wall" || flow.viewer._tag === "WallSingle";

    return h.div
      .class("flex h-dvh flex-col md:flex-row")
      .attrs(model.fixture ? { "data-fixture": model.fixture } : {})
      .children(
        h.aside
          .class(
            "order-2 min-h-0 flex-1 panel-safe space-y-5 overflow-y-auto border-slate-200 md:order-1 md:w-[400px] md:flex-none md:border-r",
          )
          .children(
            h.header
              .class("flex items-start gap-3")
              .children(
                BrandMark(h, "mt-0.5 size-9 rounded-lg"),
                h.div.children(
                  h.h1.class("text-lg font-bold").children("Malang CCTV Route"),
                  h.p
                    .class("text-sm text-slate-500")
                    .children(
                      "Fastest driving route and the public city cameras along it.",
                    ),
                ),
              ),
            YourTrips(h, model),
            PlaceInput(h, {
              key: "origin",
              props: {
                field: "origin",
                title: "From",
                place: origin,
                status: originStatus(flow),
                picking: flow.mapPick === "origin",
                withLocate: true,
                places,
                link: linkStatus(model, "origin"),
              },
              onEmit: placeInputEvents("origin"),
            }),
            PlaceInput(h, {
              key: "destination",
              props: {
                field: "destination",
                title: "To",
                place: destination,
                status: "Not set",
                picking: flow.mapPick === "destination",
                withLocate: false,
                places,
                link: linkStatus(model, "destination"),
              },
              onEmit: placeInputEvents("destination"),
            }),
            AsyncResult.isFailure(camerasResult) &&
              h.div
                .attr("role", "alert")
                .class("flex items-center justify-between gap-3 text-sm")
                .children(
                  h.div.children(
                    h.p
                      .class("text-red-600")
                      .children("Could not load the city camera list."),
                    h.p
                      .class("text-xs text-slate-500")
                      .attr("data-testid", "cameras-error-reason")
                      .children(
                        Option.match(AsyncResult.error(camerasResult), {
                          onNone: () => "The page could not tell why.",
                          onSome: (error) => error.message,
                        }),
                      ),
                  ),
                  h.button
                    .attr("type", "button")
                    .class(
                      "min-h-11 shrink-0 rounded-md border border-slate-300 px-2 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50",
                    )
                    .disabled(camerasResult.waiting)
                    .on("click", Msg.ClickedRetryCameras())
                    .children(
                      camerasResult.waiting ? "Trying again…" : "Try again",
                    ),
                ),
            origin &&
              destination &&
              h.section
                .attr("aria-label", "Route summary")
                .class("rounded-md border border-slate-200 p-3 text-sm")
                .children(
                  !AsyncResult.isSuccess(routeResult) &&
                    !AsyncResult.isFailure(routeResult) &&
                    h.p
                      .class("text-slate-500")
                      .children("Finding the fastest route…"),
                  AsyncResult.isFailure(routeResult) &&
                    h.p
                      .class("text-red-600")
                      .children(routeErrorMessage(routeResult)),
                  route &&
                    h.p
                      .attr("data-testid", "route-summary")
                      .children(
                        h.span
                          .class("font-semibold")
                          .children(formatKm(route.distanceM)),
                        " · ",
                        h.span
                          .class("font-semibold")
                          .children(`${Math.round(route.durationS / 60)} min`),
                        " by car",
                      ),
                  route &&
                    h.a
                      .attrs({
                        href: mapsDirectionsUrl(
                          origin.source === "gps" ? null : origin.position,
                          destination.position,
                        ),
                        target: "_blank",
                        rel: "noopener",
                      })
                      .class(
                        "mt-3 flex min-h-11 items-center justify-center gap-2 rounded-md border border-slate-300 px-3 py-2 font-semibold text-slate-800 hover:bg-slate-50",
                      )
                      .children(
                        "Navigate in Google Maps",
                        h.span.attr("aria-hidden", "true").children("↗"),
                      ),
                  route &&
                    h.p
                      .class("mt-2 text-xs text-slate-500")
                      .children(
                        "Google Maps may pick a different road than the one shown here.",
                      ),
                ),
            route &&
              camerasOnRoute.length > 0 &&
              h.button
                .attr("type", "button")
                .class(
                  "min-h-11 w-full rounded-md bg-slate-900 px-3 py-2 text-sm font-semibold text-white hover:bg-slate-700",
                )
                .on("pointerdown", ({ pointerType }) =>
                  Msg.PressedWatchAll({ pointerType }),
                )
                .on("click", Msg.ClickedWatchAll())
                .children(
                  `Watch all cameras on this route (${camerasOnRoute.length})`,
                ),
            RecordingsPanel(h, model.recordings),
            route &&
              cameras &&
              CameraList(
                h,
                camerasOnRoute,
                bufferM,
                selected?.id ?? null,
                model.recordings.active,
              ),
            route &&
              !cameras &&
              !AsyncResult.isFailure(camerasResult) &&
              h.p
                .class("text-sm text-slate-500")
                .children("Loading the city cameras…"),
          ),
        h.main
          .class(
            "relative order-1 h-[45dvh] shrink-0 md:order-2 md:h-auto md:flex-1",
          )
          .children(
            h.div.class("h-full w-full").onMount(
              DrawMap({
                cameras: cameras ?? [],
                camerasOnRoute,
                route: route ?? null,
                origin,
                destination,
                selectedCameraId: selected?.id ?? null,
                picking: flow.mapPick !== "off",
              }).pipe(Mount.map(fromMap)),
            ),
            !model.mapLoaded &&
              h.div
                .class(
                  "absolute inset-0 flex h-full items-center justify-center bg-slate-100 text-sm text-slate-500",
                )
                .children("Loading map…"),
          ),
        wallOpen &&
          route &&
          origin &&
          destination &&
          CameraWall(h, {
            props: {
              camerasOnRoute,
              origin,
              destination,
              route,
              interactive: flow.viewer._tag === "Wall" && !model.recordingsOpen,
              activeRecordings: model.recordings.active,
              clipCount: model.recordings.clips.length,
            },
            onEmit: {
              RequestedLive: ({ camera }) =>
                Msg.RequestedLiveCameraWall({ camera }),
              RequestedToggleRecord: ({ camera }) =>
                Msg.ClickedToggleRecordCamera({ camera }),
              RequestedOpenRecordings: () =>
                Msg.ClickedOpenRecordings({ clipId: null }),
              RequestedClose: () => Msg.RequestedCloseCameraWall(),
            },
            fallback: () => h.span.attr("hidden", ""),
          }),
        selected &&
          CameraPlayer(h, {
            key: selected.id,
            props: {
              camera: selected,
              activeRecording:
                model.recordings.active.find(
                  (rec) => rec.cameraId === selected.id,
                ) ?? null,
            },
            onEmit: {
              RequestedToggleRecord: ({ camera }) =>
                Msg.ClickedToggleRecordCamera({ camera }),
              RequestedClose: () => Msg.RequestedCloseCameraPlayer(),
            },
            fallback: () => h.span.attr("hidden", ""),
          }),
        model.recordingsOpen &&
          RecordingStudio(h, {
            props: {
              recordings: model.recordings,
              initialClipId: model.focusedClipId,
            },
            onEmit: {
              RequestedClose: () => Msg.RequestedCloseRecordingStudio(),
            },
            fallback: () => h.span.attr("hidden", ""),
          }),
      );
  },
});

function placeInputEvents(field: PlaceField) {
  return {
    Chose: ({ place }: { place: Place }) =>
      Msg.ChosePlaceInput({ field, place }),
    Cleared: () => Msg.ClearedPlaceInput({ field }),
    RequestedPick: () => Msg.RequestedPickPlaceInput({ field }),
    CancelledPick: () => Msg.CancelledPickPlaceInput(),
    RequestedLocate: () => Msg.RequestedLocatePlaceInput(),
    Saved: ({ name, place }: { name: string; place: Place }) =>
      Msg.SavedPlaceInput({ name, place }),
    RequestedLink: ({ url }: { url: string }) =>
      Msg.RequestedLinkPlaceInput({ field, url }),
  };
}

function routeErrorMessage(result: AsyncResult.Failure<unknown, unknown>) {
  const error = AsyncResult.error(result);
  return error._tag === "Some" &&
    typeof error.value === "object" &&
    error.value !== null &&
    "message" in error.value &&
    typeof error.value.message === "string"
    ? error.value.message
    : "Could not find a route.";
}

export const QueryLayer = Layer.mergeAll(
  fixture?.queries ?? Layer.mergeAll(GetCameras.layer, GetRoute.layer),
  SearchPlaces.layer,
  GetPointLabel.layer,
  ResolveMapsLink.layer,
);

export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      QueryLayer,
      SnapshotLayer,
      fixture?.recordings ?? RecordingLayer,
    ),
  ),
);
