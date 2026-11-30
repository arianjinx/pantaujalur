import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";

import { API, NoRoute, Place, Unavailable } from "../api/contract";
import { getJson } from "../client/api";

export class ResolveMapsLink extends Query.Service<ResolveMapsLink>()(
  "geo/ResolveMapsLink",
  {
    args: { url: Schema.String },
    success: Place,
    error: Schema.Union([Unavailable, NoRoute]),
    staleTime: "10 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ url }) => getJson(Place, API.mapsPlace, { url })),
  );
}
