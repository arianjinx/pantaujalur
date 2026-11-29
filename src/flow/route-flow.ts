import { UiSchema } from "@effect/ui";
import { Schema } from "effect";

import { Camera, type LatLng, pinLabel, Place } from "../domain/types";

export const PlaceField = Schema.Literals(["origin", "destination"]);
export type PlaceField = typeof PlaceField.Type;

export const Origin = UiSchema.TaggedEnum({
  Locating: {},
  Located: { place: Place },
  LocateFailed: { error: Schema.String },
  Manual: { place: Schema.NullOr(Place) },
});
export type Origin = typeof Origin.Type;

export const MapPick = Schema.Literals(["off", "origin", "destination"]);
export type MapPick = typeof MapPick.Type;

export const Viewer = UiSchema.TaggedEnum({
  Closed: {},
  Single: { camera: Camera },
  Wall: {},
  WallSingle: { camera: Camera },
});
export type Viewer = typeof Viewer.Type;

export const RouteFlow = Schema.Struct({
  origin: Origin,
  destination: Schema.NullOr(Place),
  mapPick: MapPick,
  viewer: Viewer,
  attempt: Schema.Number,
});
export type RouteFlow = typeof RouteFlow.Type;

export type RouteFlowEvent =
  | { type: "USE_MY_LOCATION" }
  | { type: "LOCATED"; attempt: number; position: LatLng }
  | { type: "LOCATE_FAILED"; attempt: number; error: string }
  | { type: "PLACE_CHOSEN"; field: PlaceField; place: Place }
  | { type: "TRIP_CHOSEN"; origin: Place; destination: Place }
  | { type: "PLACE_CLEARED"; field: PlaceField }
  | { type: "PICK_ON_MAP"; field: PlaceField }
  | { type: "CANCEL_MAP_PICK" }
  | { type: "MAP_CLICKED"; position: LatLng }
  | { type: "CAMERA_SELECTED"; camera: Camera }
  | { type: "PLAYER_CLOSED" }
  | { type: "WALL_OPENED" }
  | { type: "WALL_CLOSED" };

export type Step = { flow: RouteFlow; locate: number | null };

export const GEOLOCATION_ERRORS: Record<number, string> = {
  1: "Location permission was denied.",
  2: "Your position is unavailable.",
  3: "Timed out while finding your position.",
};
export const NO_GEOLOCATION = "This browser cannot share its location.";

export function startFlow(): Step {
  return {
    flow: {
      origin: Origin.Locating(),
      destination: null,
      mapPick: "off",
      viewer: Viewer.Closed(),
      attempt: 1,
    },
    locate: 1,
  };
}

export function originPlace(origin: Origin): Place | null {
  return origin._tag === "Located" || origin._tag === "Manual"
    ? origin.place
    : null;
}

export function selectedCamera(viewer: Viewer): Camera | null {
  return viewer._tag === "Single" || viewer._tag === "WallSingle"
    ? viewer.camera
    : null;
}

function locate(flow: RouteFlow): Step {
  const attempt = flow.attempt + 1;
  return {
    flow: { ...flow, origin: Origin.Locating(), attempt },
    locate: attempt,
  };
}

function choose(flow: RouteFlow, field: PlaceField, place: Place): RouteFlow {
  return field === "origin"
    ? { ...flow, origin: Origin.Manual({ place }) }
    : { ...flow, destination: place };
}

function only(flow: RouteFlow): Step {
  return { flow, locate: null };
}

function viewerAfter(viewer: Viewer, event: RouteFlowEvent): Viewer {
  switch (event.type) {
    case "CAMERA_SELECTED":
      return viewer._tag === "Wall" || viewer._tag === "WallSingle"
        ? Viewer.WallSingle({ camera: event.camera })
        : Viewer.Single({ camera: event.camera });
    case "PLAYER_CLOSED":
      return viewer._tag === "Single"
        ? Viewer.Closed()
        : viewer._tag === "WallSingle"
          ? Viewer.Wall()
          : viewer;
    case "WALL_OPENED":
      return viewer._tag === "Closed" ? Viewer.Wall() : viewer;
    case "WALL_CLOSED":
      return viewer._tag === "Wall" || viewer._tag === "WallSingle"
        ? Viewer.Closed()
        : viewer;
    default:
      return viewer;
  }
}

export function transition(flow: RouteFlow, event: RouteFlowEvent): Step {
  switch (event.type) {
    case "USE_MY_LOCATION":
      return locate(flow);
    case "LOCATED":
      return only(
        flow.origin._tag === "Locating" && event.attempt === flow.attempt
          ? {
              ...flow,
              origin: Origin.Located({
                place: {
                  label: "My location",
                  position: event.position,
                  source: "gps",
                },
              }),
            }
          : flow,
      );
    case "LOCATE_FAILED":
      return only(
        flow.origin._tag === "Locating" && event.attempt === flow.attempt
          ? { ...flow, origin: Origin.LocateFailed({ error: event.error }) }
          : flow,
      );
    case "PLACE_CHOSEN":
      return only(choose(flow, event.field, event.place));
    case "PLACE_CLEARED":
      return only(
        event.field === "origin"
          ? { ...flow, origin: Origin.Manual({ place: null }) }
          : { ...flow, destination: null },
      );
    case "TRIP_CHOSEN":
      return event.origin.source === "gps"
        ? locate({ ...flow, destination: event.destination })
        : only({
            ...flow,
            origin: Origin.Manual({ place: event.origin }),
            destination: event.destination,
          });
    case "PICK_ON_MAP":
      return only({ ...flow, mapPick: event.field });
    case "CANCEL_MAP_PICK":
      return only({ ...flow, mapPick: "off" });
    case "MAP_CLICKED":
      return only(
        flow.mapPick === "off"
          ? flow
          : {
              ...choose(flow, flow.mapPick, {
                label: pinLabel(event.position),
                position: event.position,
                source: "map",
              }),
              mapPick: "off",
            },
      );
    default:
      return only({ ...flow, viewer: viewerAfter(flow.viewer, event) });
  }
}
