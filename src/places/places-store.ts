import { Schema } from "effect";

import { type LatLng, pinLabel, Place } from "../domain/types";

export const SavedPlace = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  place: Place,
});
export type SavedPlace = typeof SavedPlace.Type;

export const RecentPlace = Schema.Struct({
  place: Place,
  lastUsedAt: Schema.Number,
});
export type RecentPlace = typeof RecentPlace.Type;

export const RecentTrip = Schema.Struct({
  origin: Place,
  destination: Place,
  lastUsedAt: Schema.Number,
  uses: Schema.Number,
});
export type RecentTrip = typeof RecentTrip.Type;

export const PlacesState = Schema.Struct({
  version: Schema.Literal(1),
  saved: Schema.Array(SavedPlace),
  recentPlaces: Schema.Array(RecentPlace),
  recentTrips: Schema.Array(RecentTrip),
});
export type PlacesState = typeof PlacesState.Type;

const decodePlaces = Schema.decodeUnknownOption(
  Schema.fromJsonString(PlacesState),
);

export const EMPTY_PLACES: PlacesState = {
  version: 1,
  saved: [],
  recentPlaces: [],
  recentTrips: [],
};

export const MAX_RECENT = 8;
export const SAME_PLACE_M = 30;
export const QUICK_NAMES = ["Home", "Work", "School"] as const;

const M_PER_DEG_LAT = 111_195;

function distanceM(a: LatLng, b: LatLng) {
  const mPerDegLng =
    M_PER_DEG_LAT * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  return Math.hypot(
    (a.lat - b.lat) * M_PER_DEG_LAT,
    (a.lng - b.lng) * mPerDegLng,
  );
}

export function isSamePlace(a: Place, b: Place) {
  return distanceM(a.position, b.position) < SAME_PLACE_M;
}

function isSameTripEnd(a: Place, b: Place) {
  if (a.source === "gps" || b.source === "gps") return a.source === b.source;
  return isSamePlace(a, b);
}

function isSameTrip(trip: RecentTrip, origin: Place, destination: Place) {
  return (
    isSameTripEnd(trip.origin, origin) &&
    isSameTripEnd(trip.destination, destination)
  );
}

export function recordPlace(
  state: PlacesState,
  place: Place,
  now: number,
): PlacesState {
  if (place.source === "gps") return state;
  const others = state.recentPlaces.filter((r) => !isSamePlace(r.place, place));
  return {
    ...state,
    recentPlaces: [{ place, lastUsedAt: now }, ...others].slice(0, MAX_RECENT),
  };
}

export function recordTrip(
  state: PlacesState,
  origin: Place,
  destination: Place,
  now: number,
): PlacesState {
  const previous = state.recentTrips.find((t) =>
    isSameTrip(t, origin, destination),
  );
  const others = state.recentTrips.filter((t) => t !== previous);
  const trip: RecentTrip = {
    origin,
    destination,
    lastUsedAt: now,
    uses: (previous?.uses ?? 0) + 1,
  };
  const withTrip = {
    ...state,
    recentTrips: [trip, ...others].slice(0, MAX_RECENT),
  };
  return recordPlace(recordPlace(withTrip, origin, now), destination, now);
}

export function savePlace(
  state: PlacesState,
  name: string,
  place: Place,
  id: string,
): PlacesState {
  const trimmed = name.trim();
  if (!trimmed) return state;

  const fixed: Place =
    place.source === "gps"
      ? {
          label: pinLabel(place.position),
          position: place.position,
          source: "map",
        }
      : place;
  const replaced = state.saved.find(
    (s) => isSamePlace(s.place, fixed) || sameName(s.name, trimmed),
  );
  const entry: SavedPlace = {
    id: replaced?.id ?? id,
    name: trimmed,
    place: fixed,
  };
  const others = state.saved.filter(
    (s) => !isSamePlace(s.place, fixed) && !sameName(s.name, trimmed),
  );
  return { ...state, saved: [...others, entry] };
}

export function renamePlace(
  state: PlacesState,
  id: string,
  name: string,
): PlacesState {
  const target = state.saved.find((s) => s.id === id);
  if (!target) return state;
  return savePlace(state, name, target.place, id);
}

export function removeSaved(state: PlacesState, id: string): PlacesState {
  return { ...state, saved: state.saved.filter((s) => s.id !== id) };
}

export function forgetTrip(state: PlacesState, trip: RecentTrip): PlacesState {
  return {
    ...state,
    recentTrips: state.recentTrips.filter(
      (t) => !isSameTrip(t, trip.origin, trip.destination),
    ),
  };
}

function sameName(a: string, b: string) {
  return a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;
}

export function savedPlaceAt(
  state: PlacesState,
  place: Place,
): SavedPlace | undefined {
  if (place.source === "gps") return undefined;
  return state.saved.find((s) => isSamePlace(s.place, place));
}

export function shortLabel(label: string) {
  return label.split(",")[0].trim();
}

export function placeName(state: PlacesState, place: Place) {
  if (place.source === "gps") return "My location";
  return savedPlaceAt(state, place)?.name ?? shortLabel(place.label);
}

export function tripName(state: PlacesState, trip: RecentTrip) {
  return `${placeName(state, trip.origin)} → ${placeName(state, trip.destination)}`;
}

export type PlaceSuggestion = { place: Place; name: string | null };

export function placeSuggestions(
  state: PlacesState,
  text: string,
): PlaceSuggestion[] {
  const needle = text.trim().toLowerCase();
  const matches = (s: PlaceSuggestion) =>
    !needle ||
    (s.name?.toLowerCase().includes(needle) ?? false) ||
    s.place.label.toLowerCase().includes(needle);
  const saved = state.saved.map((s) => ({ place: s.place, name: s.name }));
  const recent = state.recentPlaces
    .filter((r) => !savedPlaceAt(state, r.place))
    .map((r) => ({ place: r.place, name: null }));
  return [...saved, ...recent].filter(matches);
}

export const EXAMPLE_TRIP = {
  name: "Stasiun Malang → Universitas Brawijaya",
  origin: {
    label:
      "Stasiun Malang Bangunan Lama, Jalan Trunojoyo, RW. 08, KEL. KIDUL DALEM, KOTA MALANG, Kiduldalem, Klojen, Jawa Timur, 65111, Indonesia",
    position: { lat: -7.9775053, lng: 112.6370284 },
    source: "search",
  },
  destination: {
    label:
      "Universitas Brawijaya, Jalan Bunga Andong Barat, Jatimulyo, Kota Malang, Lowokwaru, Jawa Timur, 65145, Indonesia",
    position: { lat: -7.9517994, lng: 112.6138388 },
    source: "search",
  },
} as const satisfies { name: string; origin: Place; destination: Place };

export function exampleTrip(state: PlacesState) {
  return state.recentTrips.length === 0 ? EXAMPLE_TRIP : null;
}

export function parsePlaces(raw: string | null): PlacesState {
  if (raw === null) return EMPTY_PLACES;
  const parsed = decodePlaces(raw);
  return parsed._tag === "Some" ? parsed.value : EMPTY_PLACES;
}

export const PLACES_KEY = "pantaujalur:places";

export function readPlaces(): PlacesState {
  try {
    return parsePlaces(localStorage.getItem(PLACES_KEY));
  } catch {
    return EMPTY_PLACES;
  }
}

export function writePlaces(state: PlacesState) {
  try {
    localStorage.setItem(PLACES_KEY, JSON.stringify(state));
  } catch {
    return;
  }
}
