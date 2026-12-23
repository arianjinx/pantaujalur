import { Effect, Layer, Schema } from "effect";

import { Cameras, NoRoute, Route, Unavailable } from "../api/contract";
import { createKeyframeReader } from "../components/keyframe";
import { canDecodeKeyframes, keyframeJpeg } from "../components/keyframeImage";
import { camerasAlongRoute } from "../domain/cameras-along-route";
import type { Camera } from "../domain/types";
import {
  EMPTY_PLACES,
  EXAMPLE_TRIP,
  type PlacesState,
} from "../places/places-store";
import { GetCameras } from "../queries/GetCameras";
import { GetRoute } from "../queries/GetRoute";
import type {
  RecordedSegment,
  RecordingClip,
} from "../recording/hls-recording";
import {
  makeRecordingLayer,
  type RecordingLayer,
  type StreamFetcher,
} from "../recording/RecordingService";
import { GEOLOCATION_ERRORS, Origin, startFlow, type Step } from "./route-flow";

type RouteAnswer = "pending" | "none" | "recorded";
type CamerasAnswer = "failed" | "none" | "recorded";
type RecordingsFixture = "none" | "live" | "seeded";

export type Fixture = {
  id: string;
  step: Step;
  places: PlacesState;
  queries: Layer.Layer<GetRoute | GetCameras>;
  recordings?: typeof RecordingLayer;
  openRecordings?: boolean;
};

type FixtureSpec = {
  origin: Origin;
  trip: boolean;
  places: PlacesState;
  route: RouteAnswer;
  cameras: CamerasAnswer;
  recordings?: RecordingsFixture;
  openRecordings?: boolean;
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

let cachedSegments: Promise<{
  baseline: Uint8Array;
  main: Uint8Array;
}> | null = null;

function loadFixtureSegmentBytes() {
  cachedSegments ??= Promise.all([
    import("../../../../testdata/segment-baseline-head.bin?url").then((m) =>
      fetch(m.default).then((r) => r.arrayBuffer()),
    ),
    import("../../../../testdata/segment-main-head.bin?url").then((m) =>
      fetch(m.default).then((r) => r.arrayBuffer()),
    ),
  ]).then(([baseline, main]) => ({
    baseline: new Uint8Array(baseline),
    main: new Uint8Array(main),
  }));
  return cachedSegments;
}

function streamParity(streamId: string): number {
  let sum = 0;
  for (let i = 0; i < streamId.length; i++) sum += streamId.charCodeAt(i);
  return sum % 2;
}

function fixtureStreamFetcher(): StreamFetcher {
  const sequences = new Map<string, number>();
  return {
    async fetchPlaylist(streamId) {
      const seq = (sequences.get(streamId) ?? 0) + 1;
      sequences.set(streamId, seq);
      const url = `https://fixture.local/stream/${streamId}/index.m3u8`;
      const text = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:2",
        `#EXT-X-MEDIA-SEQUENCE:${seq}`,
        "#EXTINF:2.000000,",
        `${streamId}_${seq}.ts`,
        "",
      ].join("\n");
      return { ok: true, status: 200, url, text };
    },
    async fetchSegment(uri) {
      const { baseline, main } = await loadFixtureSegmentBytes();
      const segmentName = uri.split("/").at(-1) ?? "";
      const streamId = segmentName.split("_")[0] ?? "";
      const bytes = streamParity(streamId) === 0 ? baseline : main;
      return { ok: true, status: 200, bytes };
    },
  };
}

function posterOf(bytes: Uint8Array) {
  return Effect.gen(function* () {
    if (bytes.byteLength === 0 || !canDecodeKeyframes()) return undefined;
    const reader = createKeyframeReader();
    const keyframe = reader.push(bytes) ?? reader.end();
    if (!keyframe) return undefined;
    const decoded = yield* Effect.tryPromise(() => keyframeJpeg(keyframe)).pipe(
      Effect.option,
    );
    return decoded._tag === "Some" ? decoded.value : undefined;
  });
}

function makeFixtureSegments(
  streamId: string,
  count: number,
  bytes: Uint8Array,
): RecordedSegment[] {
  return Array.from({ length: count }, (_, index) => ({
    uri: `https://fixture.local/stream/${streamId}/${streamId}_${index + 1}.ts`,
    durationS: 2,
    bytes,
    ...(index > 0 ? { discontinuity: true } : {}),
  }));
}

function seededRecordingsLayer(): typeof RecordingLayer {
  return Layer.unwrap(
    Effect.gen(function* () {
      const cameras = yield* recordedCameras.pipe(
        Effect.catch(() => Effect.succeed([] as typeof Cameras.Type)),
      );
      const route = yield* recordedRoute.pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      const onRoute = route
        ? camerasAlongRoute(route, [...cameras], 100).map((c) => c.camera)
        : [];
      const pick = (index: number, fallback: Camera): Camera =>
        onRoute[index] ?? cameras[index] ?? fallback;

      const firstCamera = pick(0, {
        id: "fixture-cam-1",
        name: "Simpang Balapan",
        streamId: "101",
        address: "Jl. Ijen",
        district: "KLOJEN",
        position: { lat: -7.971, lng: 112.625 },
      });
      const secondCamera = pick(1, {
        id: "fixture-cam-2",
        name: "Bundaran Tugu",
        streamId: "102",
        address: "Jl. Tugu",
        district: "KLOJEN",
        position: { lat: -7.977, lng: 112.634 },
      });
      const thirdCamera = pick(2, {
        id: "fixture-cam-3",
        name: "Simpang Veteran",
        streamId: "103",
        address: "Jl. Veteran",
        district: "LOWOKWARU",
        position: { lat: -7.957, lng: 112.615 },
      });

      const bytes = yield* Effect.tryPromise(loadFixtureSegmentBytes).pipe(
        Effect.catch(() =>
          Effect.succeed({
            baseline: new Uint8Array(0),
            main: new Uint8Array(0),
          }),
        ),
      );
      const [firstPoster, secondPoster] = yield* Effect.all([
        posterOf(bytes.baseline),
        posterOf(bytes.main),
      ]);

      const now = Date.now();
      const firstClip: RecordingClip = {
        id: "fixture-clip-1",
        cameraId: firstCamera.id,
        cameraName: firstCamera.name,
        cameraDistrict: firstCamera.district,
        streamId: firstCamera.streamId,
        startedAt: now - 120_000,
        endedAt: now - 108_000,
        segments: makeFixtureSegments(firstCamera.streamId, 6, bytes.baseline),
        trimStartS: 0,
        trimEndS: 12,
        ...(firstPoster ? { poster: firstPoster } : {}),
      };
      const secondClip: RecordingClip = {
        id: "fixture-clip-2",
        cameraId: secondCamera.id,
        cameraName: secondCamera.name,
        cameraDistrict: secondCamera.district,
        streamId: secondCamera.streamId,
        startedAt: now - 45_000,
        endedAt: now - 37_000,
        segments: makeFixtureSegments(secondCamera.streamId, 4, bytes.main),
        trimStartS: 0,
        trimEndS: 8,
        ...(secondPoster ? { poster: secondPoster } : {}),
      };

      return makeRecordingLayer({
        clips: [firstClip, secondClip],
        activeCameras: [thirdCamera],
        fetcher: fixtureStreamFetcher(),
        persist: false,
      });
    }),
  );
}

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
  "route-with-cameras": { ...onTrip, route: "recorded", recordings: "live" },
  "route-empty": { ...onTrip, route: "recorded", cameras: "none" },
  recordings: {
    ...onTrip,
    route: "recorded",
    recordings: "seeded",
    openRecordings: true,
  },
};

export function fixtureFrom(search: string): Fixture | null {
  const id = new URLSearchParams(search).get("fixture");
  const spec = id === null ? undefined : FIXTURES[id];
  if (id === null || !spec) return null;
  const recordings =
    spec.recordings === "live"
      ? makeRecordingLayer({
          fetcher: fixtureStreamFetcher(),
          persist: false,
        })
      : spec.recordings === "seeded"
        ? seededRecordingsLayer()
        : undefined;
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
    ...(recordings ? { recordings } : {}),
    ...(spec.openRecordings ? { openRecordings: true } : {}),
  };
}
