import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";

import { API, NoRoute, Places, Unavailable } from "../api/contract";
import { getJson } from "../client/api";

export class SearchPlaces extends Query.Service<SearchPlaces>()(
  "geo/SearchPlaces",
  {
    args: { text: Schema.String },
    success: Places,
    error: Schema.Union([Unavailable, NoRoute]),
    staleTime: "10 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }) => getJson(Places, API.places, { text })),
  );
}
