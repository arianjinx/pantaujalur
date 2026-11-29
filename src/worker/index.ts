import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { NoRoute, Unavailable } from "../api/contract";
import { PantauApi } from "../api/PantauApi";
import { getCameras } from "../server/cctv-cameras";
import { CctvUnavailable } from "../server/cctv-session";
import {
  describePoint,
  fastestDrivingRoute,
  NoDrivingRoute,
  searchPlaces,
} from "../server/geo";
import { streamFile } from "../server/stream";

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const city = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error }).pipe(
    Effect.catch((error) =>
      error instanceof CctvUnavailable
        ? Effect.fail(new Unavailable({ message: error.message }))
        : Effect.die(error),
    ),
  );

const upstream = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => new Unavailable({ message: message(error) }),
  });

const CityLive = HttpApiBuilder.group(PantauApi, "city", (handlers) =>
  handlers
    .handle("cameras", () => city(getCameras))
    .handle("stream", ({ params }) =>
      city(() => streamFile(params.file)).pipe(
        Effect.map(HttpServerResponse.fromWeb),
      ),
    ),
);

const GeoLive = HttpApiBuilder.group(PantauApi, "geo", (handlers) =>
  handlers
    .handle("route", ({ query }) =>
      Effect.tryPromise({
        try: () =>
          fastestDrivingRoute(
            { lat: query.fromLat, lng: query.fromLng },
            { lat: query.toLat, lng: query.toLng },
          ),
        catch: (error) =>
          error instanceof NoDrivingRoute
            ? new NoRoute({ message: error.message })
            : new Unavailable({ message: message(error) }),
      }),
    )
    .handle("places", ({ query }) => upstream(() => searchPlaces(query.text)))
    .handle("pointLabel", ({ query }) => upstream(() => describePoint(query))),
);

const ApiLive = HttpApiBuilder.layer(PantauApi).pipe(
  Layer.provide([CityLive, GeoLive, HttpServer.layerServices]),
);

const { handler } = HttpRouter.toWebHandler(ApiLive, { disableLogger: true });

export default {
  fetch: (request: Request) => handler(request),
};
