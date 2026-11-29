import { describe, expect, test } from "bun:test";

import type { Camera, LatLng, Place } from "#/domain/types";

import {
  originPlace,
  type RouteFlowEvent,
  selectedCamera,
  startFlow,
  type Step,
  transition,
} from "./route-flow";

const station: LatLng = { lat: -7.9773, lng: 112.637 };
const campus: Place = {
  label: "Universitas Brawijaya",
  position: { lat: -7.9525, lng: 112.6145 },
  source: "search",
};
const camera: Camera = {
  id: "cam-1",
  name: "Jl. Ijen",
  streamId: "123",
  address: "",
  district: "KLOJEN",
  position: station,
};

function run(...events: RouteFlowEvent[]): Step {
  return events.reduce<Step>((step, event) => {
    const next = transition(step.flow, event);
    return { flow: next.flow, locate: next.locate ?? step.locate };
  }, startFlow());
}

describe("route flow", () => {
  test("starts by locating the user and uses the GPS fix as origin", () => {
    const start = startFlow();
    expect(start.flow.origin._tag).toBe("Locating");
    expect(start.locate).toBe(1);

    const { flow } = run({ type: "LOCATED", attempt: 1, position: station });
    expect(flow.origin._tag).toBe("Located");
    expect(originPlace(flow.origin)).toEqual({
      label: "My location",
      position: station,
      source: "gps",
    });
  });

  test("a geolocation failure keeps its message and leaves the origin empty", () => {
    const { flow } = run({
      type: "LOCATE_FAILED",
      attempt: 1,
      error: "Location permission was denied.",
    });
    expect(flow.origin).toEqual({
      _tag: "LocateFailed",
      error: "Location permission was denied.",
    });
    expect(originPlace(flow.origin)).toBeNull();
  });

  test("choosing a searched origin switches to manual mode; destination is independent", () => {
    const { flow } = run(
      {
        type: "PLACE_CHOSEN",
        field: "origin",
        place: { ...campus, label: "Stasiun Malang" },
      },
      { type: "PLACE_CHOSEN", field: "destination", place: campus },
    );
    expect(flow.origin._tag).toBe("Manual");
    expect(originPlace(flow.origin)?.label).toBe("Stasiun Malang");
    expect(flow.destination).toEqual(campus);
  });

  test("a fix that arrives after a manual origin is dropped", () => {
    const { flow } = run(
      { type: "PLACE_CHOSEN", field: "origin", place: campus },
      { type: "LOCATED", attempt: 1, position: station },
    );
    expect(originPlace(flow.origin)).toEqual(campus);
  });

  test("choosing a saved trip sets both ends and leaves auto mode", () => {
    const stationPlace: Place = {
      label: "Stasiun Malang",
      position: station,
      source: "search",
    };
    const { flow } = run({
      type: "TRIP_CHOSEN",
      origin: stationPlace,
      destination: campus,
    });
    expect(flow.origin._tag).toBe("Manual");
    expect(originPlace(flow.origin)).toEqual(stationPlace);
    expect(flow.destination).toEqual(campus);
  });

  test("a trip from my location locates the user again instead of reusing the old fix", () => {
    const here: LatLng = { lat: -7.96, lng: 112.63 };
    const chosen = run(
      { type: "PLACE_CHOSEN", field: "origin", place: campus },
      {
        type: "TRIP_CHOSEN",
        origin: { label: "My location", position: station, source: "gps" },
        destination: campus,
      },
    );
    expect(chosen.flow.origin._tag).toBe("Locating");
    expect(chosen.locate).toBe(2);
    expect(chosen.flow.destination).toEqual(campus);

    const stale = transition(chosen.flow, {
      type: "LOCATED",
      attempt: 1,
      position: station,
    });
    expect(stale.flow.origin._tag).toBe("Locating");

    const located = transition(chosen.flow, {
      type: "LOCATED",
      attempt: 2,
      position: here,
    });
    expect(originPlace(located.flow.origin)).toEqual({
      label: "My location",
      position: here,
      source: "gps",
    });
    expect(located.flow.destination).toEqual(campus);
  });

  test("a map click fills only the field being picked, then picking ends", () => {
    const idle = run({ type: "MAP_CLICKED", position: station });
    expect(idle.flow.destination).toBeNull();

    const { flow } = run(
      { type: "PICK_ON_MAP", field: "destination" },
      { type: "MAP_CLICKED", position: station },
    );
    expect(flow.mapPick).toBe("off");
    expect(flow.destination).toMatchObject({
      position: station,
      source: "map",
    });
    expect(originPlace(flow.origin)).toBeNull();
  });

  test("picking the origin on the map leaves auto mode", () => {
    const { flow } = run(
      { type: "PICK_ON_MAP", field: "origin" },
      { type: "MAP_CLICKED", position: station },
    );
    expect(flow.origin._tag).toBe("Manual");
    expect(originPlace(flow.origin)).toMatchObject({
      position: station,
      source: "map",
    });
  });

  test("selecting a camera opens the player; closing clears the selection", () => {
    const opened = run({ type: "CAMERA_SELECTED", camera });
    expect(opened.flow.viewer._tag).toBe("Single");
    expect(selectedCamera(opened.flow.viewer)).toEqual(camera);

    const other = { ...camera, id: "cam-2" };
    const switched = transition(opened.flow, {
      type: "CAMERA_SELECTED",
      camera: other,
    });
    expect(selectedCamera(switched.flow.viewer)).toEqual(other);

    const closed = transition(switched.flow, { type: "PLAYER_CLOSED" });
    expect(closed.flow.viewer._tag).toBe("Closed");
    expect(selectedCamera(closed.flow.viewer)).toBeNull();
  });

  test("a camera opened from the wall returns to the wall when its player closes", () => {
    const wall = run({ type: "WALL_OPENED" });
    expect(wall.flow.viewer._tag).toBe("Wall");
    expect(selectedCamera(wall.flow.viewer)).toBeNull();

    const single = transition(wall.flow, { type: "CAMERA_SELECTED", camera });
    expect(single.flow.viewer._tag).toBe("WallSingle");
    expect(selectedCamera(single.flow.viewer)).toEqual(camera);

    const back = transition(single.flow, { type: "PLAYER_CLOSED" });
    expect(back.flow.viewer._tag).toBe("Wall");
    expect(selectedCamera(back.flow.viewer)).toBeNull();

    const closed = transition(back.flow, { type: "WALL_CLOSED" });
    expect(closed.flow.viewer._tag).toBe("Closed");
  });

  test("closing the wall with a camera open over it closes both", () => {
    const { flow } = run(
      { type: "WALL_OPENED" },
      { type: "CAMERA_SELECTED", camera },
      { type: "WALL_CLOSED" },
      { type: "PLAYER_CLOSED" },
    );
    expect(flow.viewer._tag).toBe("Closed");
    expect(selectedCamera(flow.viewer)).toBeNull();
  });
});
