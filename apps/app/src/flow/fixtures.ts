import {
  EMPTY_PLACES,
  EXAMPLE_TRIP,
  type PlacesState,
} from "../places/places-store";
import { GEOLOCATION_ERRORS, Origin, startFlow, type Step } from "./route-flow";

export type Fixture = {
  id: string;
  step: Step;
  places: PlacesState;
};

const settled = (origin: Origin): Step => ({
  flow: { ...startFlow().flow, origin },
  locate: null,
});

const homeToWork: PlacesState = {
  version: 1,
  saved: [
    { id: "home", name: "Home", place: EXAMPLE_TRIP.origin },
    { id: "work", name: "Work", place: EXAMPLE_TRIP.destination },
  ],
  recentPlaces: [],
  recentTrips: [
    {
      origin: EXAMPLE_TRIP.origin,
      destination: EXAMPLE_TRIP.destination,
      lastUsedAt: 0,
      uses: 1,
    },
  ],
};

const FIXTURES: Record<string, Omit<Fixture, "id">> = {
  "first-visit": {
    step: settled(Origin.Manual({ place: null })),
    places: EMPTY_PLACES,
  },
  locating: { step: settled(Origin.Locating()), places: EMPTY_PLACES },
  "location-denied": {
    step: settled(Origin.LocateFailed({ error: GEOLOCATION_ERRORS[1] ?? "" })),
    places: EMPTY_PLACES,
  },
  "saved-trip": {
    step: settled(Origin.Manual({ place: null })),
    places: homeToWork,
  },
};

export function fixtureFrom(search: string): Fixture | null {
  const id = new URLSearchParams(search).get("fixture");
  const fixture = id === null ? undefined : FIXTURES[id];
  return id !== null && fixture ? { id, ...fixture } : null;
}
