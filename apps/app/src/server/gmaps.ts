import type { LatLng, Place } from "../domain/types";
import {
  featureInUrl,
  mapsLabel,
  mapsPlace,
  mapsUrl,
  nameInUrl,
  pointInUrl,
  viewInUrl,
} from "../gmaps/gmaps-link";

const PLACE_PREVIEW_URL = "https://www.google.com/maps/preview/place";
const PLAIN_USER_AGENT = "Mozilla/5.0";
const MAX_HOPS = 5;
const WRAPPED_LINK_PARAM = "link";
const NO_PLACE = "That Google Maps link has no place in it.";

export class UnreadableMapsLink extends Error {}

export type MapsFetch = (url: string, init: RequestInit) => Promise<Response>;

const plainFetch: MapsFetch = (url, init) => fetch(url, init);

function at(value: unknown, ...path: number[]): unknown {
  return path.reduce<unknown>(
    (node, index) => (Array.isArray(node) ? node[index] : undefined),
    value,
  );
}

function pointOf(lat: unknown, lng: unknown): LatLng | null {
  return typeof lat === "number" &&
    typeof lng === "number" &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
    ? { lat, lng }
    : null;
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function previewBody(text: string): unknown {
  try {
    return JSON.parse(text.slice(text.indexOf("\n") + 1));
  } catch {
    return null;
  }
}

export function placeInPreview(text: string, hint: string | null): Place {
  const body = previewBody(text);
  const position =
    pointOf(at(body, 6, 9, 2), at(body, 6, 9, 3)) ??
    pointOf(at(body, 4, 0, 2), at(body, 4, 0, 1));
  if (!position) throw new UnreadableMapsLink(NO_PLACE);
  const name = textOf(at(body, 6, 18)) ?? textOf(at(body, 6, 11));
  return mapsPlace(position, name === null ? hint : mapsLabel(name));
}

async function previewedPlace(
  feature: string,
  hint: string | null,
  get: MapsFetch,
): Promise<Place> {
  const pb = `!1m2!1s${feature.replace(":", "%3A")}!2sx`;
  const response = await get(
    `${PLACE_PREVIEW_URL}?authuser=0&hl=id&gl=id&pb=${pb}`,
    { headers: { "User-Agent": PLAIN_USER_AGENT } },
  );
  if (!response.ok)
    throw new UnreadableMapsLink(
      `Google Maps did not answer (HTTP ${response.status})`,
    );
  return placeInPreview(await response.text(), hint);
}

export async function placeFromMapsLink(
  link: string,
  get: MapsFetch = plainFetch,
): Promise<Place> {
  let url = mapsUrl(link);
  let view: Place | null = null;
  for (let hop = 0; url !== null && hop < MAX_HOPS; hop++) {
    const wrapped = mapsUrl(url.searchParams.get(WRAPPED_LINK_PARAM) ?? "");
    if (wrapped) {
      url = wrapped;
      continue;
    }
    const name = nameInUrl(url);
    const position = pointInUrl(url);
    if (position) return mapsPlace(position, name);
    const seen = viewInUrl(url);
    if (seen) view = mapsPlace(seen, name);
    const feature = featureInUrl(url);
    if (feature) {
      try {
        return await previewedPlace(feature, name, get);
      } catch (error) {
        if (view) return view;
        throw error;
      }
    }
    const response = await get(url.href, {
      redirect: "manual",
      headers: { "User-Agent": PLAIN_USER_AGENT },
    });
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null)
      break;
    url = mapsUrl(new URL(location, url).href);
  }
  if (view) return view;
  throw new UnreadableMapsLink(NO_PLACE);
}
