import { Mount, UiSchema } from "@effect/ui";
import { Effect, Schema, Stream } from "effect";
import * as Queue from "effect/Queue";
import type * as L from "leaflet";

import {
  Camera,
  CameraOnRoute,
  LatLng,
  MALANG_CENTER,
  Place,
  Route,
} from "../domain/types";

export const MapReport = UiSchema.TaggedEnum({
  Loaded: {},
  Clicked: { position: LatLng },
  ClickedCamera: { camera: Camera },
});
export type MapReport = typeof MapReport.Type;

const MapArgs = {
  cameras: Schema.Array(Camera),
  camerasOnRoute: Schema.Array(CameraOnRoute),
  route: Schema.NullOr(Route),
  origin: Schema.NullOr(Place),
  destination: Schema.NullOr(Place),
  selectedCameraId: Schema.NullOr(Schema.String),
  picking: Schema.Boolean,
};
type MapArgs = Schema.Struct.Type<typeof MapArgs>;

const ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

function fitKey({ route, origin, destination }: MapArgs) {
  return JSON.stringify([
    route?.path.length ?? null,
    route?.path[0] ?? null,
    route?.path.at(-1) ?? null,
    origin?.position ?? null,
    destination?.position ?? null,
  ]);
}

function fit(leaflet: typeof L, map: L.Map, args: MapArgs) {
  const points: LatLng[] = args.route
    ? [...args.route.path]
    : [args.origin?.position, args.destination?.position].filter(
        (point) => point !== undefined,
      );
  const [first] = points;
  if (first === undefined) return;
  if (points.length === 1) map.setView(first, Math.max(map.getZoom(), 14));
  else map.fitBounds(leaflet.latLngBounds(points), { padding: [40, 40] });
}

function draw(
  leaflet: typeof L,
  layer: L.LayerGroup,
  args: MapArgs,
  report: (value: MapReport) => void,
) {
  layer.clearLayers();
  if (args.route)
    leaflet
      .polyline([...args.route.path], {
        color: "#2563eb",
        weight: 5,
        opacity: 0.8,
      })
      .addTo(layer);

  const onRoute = new Set(args.camerasOnRoute.map((c) => c.camera.id));
  for (const camera of args.cameras) {
    if (onRoute.has(camera.id)) continue;
    leaflet
      .circleMarker(camera.position, {
        radius: 4,
        bubblingMouseEvents: false,
        color: "#334155",
        weight: 1,
        fillColor: "#64748b",
        fillOpacity: 0.55,
        opacity: 0.7,
      })
      .bindTooltip(camera.name)
      .on("click", () => report(MapReport.ClickedCamera({ camera })))
      .addTo(layer);
  }

  args.camerasOnRoute.forEach(({ camera }, index) => {
    leaflet
      .circleMarker(camera.position, {
        radius: camera.id === args.selectedCameraId ? 10 : 7,
        bubblingMouseEvents: false,
        color: "#9a3412",
        weight: 2,
        fillColor: "#f97316",
        fillOpacity: 0.95,
      })
      .bindTooltip(`${index + 1}. ${camera.name}`)
      .on("click", () => report(MapReport.ClickedCamera({ camera })))
      .addTo(layer);
  });

  const endpoint = (place: Place, color: string, title: string) =>
    leaflet
      .circleMarker(place.position, {
        radius: 9,
        color: "#fff",
        weight: 3,
        fillColor: color,
        fillOpacity: 1,
      })
      .bindTooltip(title, {
        permanent: true,
        direction: "top",
        offset: [0, -8],
      })
      .addTo(layer);
  if (args.origin) endpoint(args.origin, "#16a34a", "Origin");
  if (args.destination) endpoint(args.destination, "#dc2626", "Destination");
}

export const DrawMap = Mount.makeStream(
  "DrawMap",
  { args: MapArgs },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<MapReport>((queue) =>
      Effect.gen(function* () {
        const report = (value: MapReport) => Queue.offerUnsafe(queue, value);
        const [leaflet] = yield* Effect.promise(() =>
          Promise.all([
            import("leaflet").then((m) => m.default),
            import("leaflet/dist/leaflet.css"),
          ]),
        );
        const map = yield* Effect.acquireRelease(
          Effect.sync(() =>
            leaflet.map(node, { center: MALANG_CENTER, zoom: 13 }),
          ),
          (map) => Effect.sync(() => map.remove()),
        );
        leaflet
          .tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
            attribution: ATTRIBUTION,
          })
          .addTo(map);
        const layer = leaflet.layerGroup().addTo(map);
        map.on("click", (event) =>
          report(
            MapReport.Clicked({
              position: { lat: event.latlng.lat, lng: event.latlng.lng },
            }),
          ),
        );
        report(MapReport.Loaded());
        let fitted: string | null = null;
        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            node.classList.toggle("cursor-crosshair", args.picking);
            draw(leaflet, layer, args, report);
            const key = fitKey(args);
            if (key !== fitted) {
              fitted = key;
              fit(leaflet, map, args);
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);
