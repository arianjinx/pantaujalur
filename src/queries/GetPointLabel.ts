import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";

import { API, NoRoute, PointLabel, Unavailable } from "../api/contract";
import { getJson } from "../client/api";

export class GetPointLabel extends Query.Service<GetPointLabel>()(
  "geo/GetPointLabel",
  {
    args: { lat: Schema.Number, lng: Schema.Number },
    success: PointLabel,
    error: Schema.Union([Unavailable, NoRoute]),
    staleTime: "Infinity",
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) => getJson(PointLabel, API.pointLabel, args)),
  );
}
