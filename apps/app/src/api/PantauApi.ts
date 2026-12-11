import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";

import {
  API,
  Cameras,
  FrameParams,
  FrameQuery,
  MapsLinkQuery,
  NoRoute,
  Place,
  Places,
  PlacesQuery,
  PointLabel,
  PointQuery,
  Route,
  RouteQuery,
  StreamParams,
  Unavailable,
} from "./contract";

export const PantauApi = HttpApi.make("pantaujalur").add(
  HttpApiGroup.make("city")
    .add(
      HttpApiEndpoint.get("cameras", API.cameras, {
        success: Cameras,
        error: Unavailable,
      }),
    )
    .add(
      HttpApiEndpoint.get("stream", `${API.stream}/:file`, {
        params: StreamParams,
        success: HttpApiSchema.StreamUint8Array(),
        error: Unavailable,
      }),
    )
    .add(
      HttpApiEndpoint.get("frame", `${API.frame}/:streamId`, {
        params: FrameParams,
        query: FrameQuery,
        success: HttpApiSchema.StreamUint8Array(),
        error: Unavailable,
      }),
    ),
  HttpApiGroup.make("geo")
    .add(
      HttpApiEndpoint.get("route", API.route, {
        query: RouteQuery,
        success: Route,
        error: [NoRoute, Unavailable],
      }),
    )
    .add(
      HttpApiEndpoint.get("places", API.places, {
        query: PlacesQuery,
        success: Places,
        error: Unavailable,
      }),
    )
    .add(
      HttpApiEndpoint.get("pointLabel", API.pointLabel, {
        query: PointQuery,
        success: PointLabel,
        error: Unavailable,
      }),
    )
    .add(
      HttpApiEndpoint.get("mapsPlace", API.mapsPlace, {
        query: MapsLinkQuery,
        success: Place,
        error: Unavailable,
      }),
    ),
);
