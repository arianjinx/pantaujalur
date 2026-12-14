import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { API, NoRoute, Unavailable } from "../api/contract";
import { PantauApi } from "../api/PantauApi";
import { getCameras } from "../server/cctv-cameras";
import { CctvTimeout, CctvUnavailable } from "../server/cctv-session";
import { streamFrame } from "../server/frame";
import {
  describePoint,
  fastestDrivingRoute,
  NoDrivingRoute,
  searchPlaces,
} from "../server/geo";
import { placeFromMapsLink } from "../server/gmaps";
import { streamFile } from "../server/stream";
import type { LimitName } from "./limits";

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const city = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error }).pipe(
    Effect.catch((error) =>
      error instanceof CctvUnavailable
        ? Effect.fail(
            new Unavailable({
              message: error.message,
              timedOut: error instanceof CctvTimeout,
            }),
          )
        : Effect.die(error),
    ),
  );

const upstream = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => new Unavailable({ message: message(error) }),
  });

class WorkerContext extends Context.Service<
  WorkerContext,
  { waitUntil(promise: Promise<unknown>): void }
>()("worker/WorkerContext") {}

const CityLive = HttpApiBuilder.group(PantauApi, "city", (handlers) =>
  handlers
    .handle("cameras", () => city(getCameras))
    .handle("stream", ({ params }) =>
      city(() => streamFile(params.file)).pipe(
        Effect.map(HttpServerResponse.fromWeb),
      ),
    )
    .handle("frame", ({ params, query, request }) =>
      Effect.gen(function* () {
        const worker = yield* WorkerContext;
        const response = yield* city(() =>
          streamFrame({
            streamId: params.streamId,
            fresh: query.fresh === "1",
            origin: new URL(request.originalUrl, "http://localhost").origin,
            waitUntil: (promise) => worker.waitUntil(promise),
          }),
        );
        return HttpServerResponse.fromWeb(response);
      }),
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
    .handle("pointLabel", ({ query }) => upstream(() => describePoint(query)))
    .handle("mapsPlace", ({ query }) =>
      upstream(() => placeFromMapsLink(query.url)),
    ),
);

const ApiLive = HttpApiBuilder.layer(PantauApi).pipe(
  Layer.provide([CityLive, GeoLive, HttpServer.layerServices]),
);

const { handler } = HttpRouter.toWebHandler(ApiLive, { disableLogger: true });

const DAY_S = 24 * 60 * 60;
const BROWSER_CACHE: Partial<Record<string, string>> = {
  [API.cameras]: `public, max-age=600, stale-while-revalidate=${DAY_S}`,
  [API.route]: `public, max-age=${DAY_S}`,
  [API.places]: `public, max-age=${DAY_S}`,
  [API.pointLabel]: `public, max-age=${DAY_S}`,
};

async function withBrowserCache(
  request: Request,
  context: Context.Context<WorkerContext>,
): Promise<Response> {
  const response = await handler(request, context);
  const policy = BROWSER_CACHE[new URL(request.url).pathname];
  if (
    request.method !== "GET" ||
    policy === undefined ||
    response.status !== 200
  )
    return response;
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", policy);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const TOO_MANY = JSON.stringify({
  _tag: "Unavailable",
  message: "Too many requests. Wait a few seconds and try again.",
});

type Limiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};
type LimitedEnv = Record<LimitName, Limiter>;

const LIMITED_PATHS: Record<LimitName, readonly string[]> = {
  GEO_LIMIT: [API.route, API.places, API.pointLabel, API.mapsPlace],
  CITY_LIMIT: [API.cameras, `${API.stream}/`, `${API.frame}/`],
};

const limiterFor = (pathname: string) =>
  (Object.keys(LIMITED_PATHS) as LimitName[]).find((name) =>
    LIMITED_PATHS[name].some((path) => pathname.startsWith(path)),
  );

async function overLimit(request: Request, env: LimitedEnv) {
  const name = limiterFor(new URL(request.url).pathname);
  if (name === undefined) return false;
  const key = request.headers.get("cf-connecting-ip") ?? "unknown";
  const { success } = await env[name].limit({ key });
  return !success;
}

export default {
  fetch: async (
    request: Request,
    env: LimitedEnv,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ) => {
    if (await overLimit(request, env))
      return new Response(TOO_MANY, {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "10",
          "Cache-Control": "no-store",
        },
      });
    return withBrowserCache(
      request,
      Context.make(WorkerContext, {
        waitUntil: (promise) => ctx.waitUntil(promise),
      }),
    );
  },
};
