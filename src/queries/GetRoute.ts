import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";

import { API, NoRoute, Route, Unavailable } from "../api/contract";
import { getJson, retrying } from "../client/api";

export class GetRoute extends Query.Service<GetRoute>()("geo/GetRoute", {
  args: {
    fromLat: Schema.Number,
    fromLng: Schema.Number,
    toLat: Schema.Number,
    toLng: Schema.Number,
  },
  success: Route,
  error: Schema.Union([Unavailable, NoRoute]),
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) =>
      getJson(Route, API.route, args).pipe(
        retrying([1_000], (error) => error instanceof Unavailable),
      ),
    ),
  );
}
