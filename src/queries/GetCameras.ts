import { Query } from "@effect/ui";
import { Effect } from "effect";

import { API, Cameras, NoRoute, Unavailable } from "../api/contract";
import { getJson, retrying } from "../client/api";

const toUnavailable = (error: Unavailable | NoRoute) =>
  error instanceof Unavailable
    ? error
    : new Unavailable({ message: error.message });

export class GetCameras extends Query.Service<GetCameras>()("city/GetCameras", {
  args: {},
  success: Cameras,
  error: Unavailable,
  staleTime: "30 minutes",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      getJson(Cameras, API.cameras).pipe(
        retrying([1_000, 2_000, 4_000]),
        Effect.mapError(toUnavailable),
      ),
    ),
  );
}
