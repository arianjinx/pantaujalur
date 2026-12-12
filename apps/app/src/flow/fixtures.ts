import { Effect, Layer, Schema } from "effect";

import { Cameras, NoRoute, Route, Unavailable } from "../api/contract";
import {
  EMPTY_PLACES,
  EXAMPLE_TRIP,
  type PlacesState,
} from "../places/places-store";
import { GetCameras } from "../queries/GetCameras";
import { GetRoute } from "../queries/GetRoute";
import { GEOLOCATION_ERRORS, Origin, startFlow, type Step } from "./route-flow";

type RouteAnswer = "pending" | "none" | "recorded";
type CamerasAnswer = "failed" | "none" | "recorded";

export type Fixture = {
  id: string;
  step: Step;
  places: PlacesState;
  queries: Layer.Layer<GetRoute | GetCameras>;
};

type FixtureSpec = {
  origin: Origin;
  trip: boolean;
  places: PlacesState;
  route: RouteAnswer;
  cameras: CamerasAnswer;
};

const RecordedTrips = Schema.fromJsonString(
  Schema.Struct({
    trips: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        path: Route.fields.path,
        distance_m: Schema.Number,
        duration_s: Schema.Number,
      }),
    ),
  }),
);
const RecordedCameras = Schema.fromJsonString(
  Schema.Struct({ cameras: Cameras }),
);

const recordedRoute = Effect.gen(function* () {
  const raw = yield* Effect.promise(
    () => import("../../../../testdata/routes.json?raw"),
  );
  const { trips } = yield* Schema.decodeUnknownEffect(RecordedTrips)(
    raw.default,
  ).pipe(Effect.orDie);
  const trip = trips.find((t) => t.id === "stasiun-ub") ?? trips[0];
  return {
    path: trip.path,
    distanceM: trip.distance_m,
    durationS: trip.duration_s,
  };
});

const recordedCameras = Effect.gen(function* () {
  const raw = yield* Effect.promise(
    () => import("../../../../testdata/cameras.json?raw"),
  );
  const { cameras } = yield* Schema.decodeUnknownEffect(RecordedCameras)(
    raw.default,
  ).pipe(Effect.orDie);
  return cameras;
});

const routeAnswers = {
  pending: Effect.never,
  none: Effect.fail(
    new NoRoute({ message: "No driving route found (NoRoute)" }),
  ),
  recorded: recordedRoute,
} satisfies Record<RouteAnswer, Effect.Effect<Route, NoRoute>>;

const camerasAnswers = {
  failed: Effect.fail(
    new Unavailable({ message: "The city answered HTTP 403." }),
  ),
  none: Effect.succeed([]),
  recorded: recordedCameras,
} satisfies Record<
  CamerasAnswer,
  Effect.Effect<typeof Cameras.Type, Unavailable>
>;

const homeToWork: PlacesState = {
  version: 1,
  saved: [
    { id: "home", name: "Home", place: EXAMPLE_TRIP.origin },
    { id: "work", name: "Work", place: EXAMPLE_TRIP.destination },
  ],
  recentPlaces: [],
  recentTrips: [
    {
      origin: EXAMPLE_TRIP.origin,
      destination: EXAMPLE_TRIP.destination,
      lastUsedAt: 0,
      uses: 1,
    },
  ],
};

const home: FixtureSpec = {
  origin: Origin.Manual({ place: null }),
  trip: false,
  places: EMPTY_PLACES,
  route: "pending",
  cameras: "none",
};
const onTrip: FixtureSpec = {
  ...home,
  origin: Origin.Manual({ place: EXAMPLE_TRIP.origin }),
  trip: true,
  cameras: "recorded",
};

const FIXTURES: Record<string, FixtureSpec> = {
  "first-visit": home,
  locating: { ...home, origin: Origin.Locating() },
  "location-denied": {
    ...home,
    origin: Origin.LocateFailed({ error: GEOLOCATION_ERRORS[1] ?? "" }),
  },
  "saved-trip": { ...home, places: homeToWork },
  "cameras-error": { ...home, cameras: "failed" },
  "route-pending": onTrip,
  "route-error": { ...onTrip, route: "none" },
  "route-with-cameras": { ...onTrip, route: "recorded" },
  "route-empty": { ...onTrip, route: "recorded", cameras: "none" },
};

export function fixtureFrom(search: string): Fixture | null {
  const id = new URLSearchParams(search).get("fixture");
  const spec = id === null ? undefined : FIXTURES[id];
  if (id === null || !spec) return null;
  return {
    id,
    step: {
      flow: {
        ...startFlow().flow,
        origin: spec.origin,
        destination: spec.trip ? EXAMPLE_TRIP.destination : null,
      },
      locate: null,
    },
    places: spec.places,
    queries: Layer.mergeAll(
      GetRoute.toLayer(Effect.succeed(() => routeAnswers[spec.route])),
      GetCameras.toLayer(Effect.succeed(() => camerasAnswers[spec.cameras])),
    ),
  };
}
