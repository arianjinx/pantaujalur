import { type LatLng, pinLabel, type Place } from "../domain/types";

const SHORT_LINK_HOSTS = new Set(["maps.app.goo.gl", "goo.gl"]);
const MAPS_ONLY_HOSTS = new Set(["maps.google.com", "maps.google.co.id"]);
const GOOGLE_HOSTS = new Set([
  "www.google.com",
  "google.com",
  "www.google.co.id",
  "google.co.id",
]);
const LINK_IN_TEXT =
  /(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}[/?][^\s<>"']*/gi;
const TRAILING_PUNCTUATION = /[).,;!]+$/;
const TYPED_PAIR = /^\s*(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})\s*$/;
const LINK_PAIR =
  /^\s*(?:loc:)?\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;
const PIN_IN_DATA = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/;
const VIEW_IN_PATH = /@(-?\d+\.\d+),(-?\d+\.\d+)/;
const FEATURE_IN_DATA = /!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i;
const FEATURE_ID = /^0x[0-9a-f]{1,16}:0x[0-9a-f]{1,16}$/i;
const POINT_PARAMS = ["q", "query", "ll", "destination", "daddr"];
const NAME_PARAMS = ["q", "query"];
const LABEL_PARTS = 4;
const HOME_CITY = "Malang";
const MAPS_SEARCH_URL = "https://www.google.com/maps/search/";
const MAPS_DIRECTIONS_URL = "https://www.google.com/maps/dir/";
const SHARED_PARAMS = ["title", "text", "url"];

export type MapsPaste =
  | { kind: "point"; position: LatLng; name: string | null }
  | { kind: "link"; url: string };

function pointFrom(lat: string, lng: string): LatLng | null {
  const position = { lat: Number(lat), lng: Number(lng) };
  return Math.abs(position.lat) <= 90 && Math.abs(position.lng) <= 180
    ? position
    : null;
}

function pairIn(text: string, pattern: RegExp): LatLng | null {
  const match = pattern.exec(text);
  return match ? pointFrom(match[1], match[2]) : null;
}

function decoded(part: string) {
  try {
    return decodeURIComponent(part.replace(/\+/g, " "));
  } catch {
    return part;
  }
}

function pathParts(url: URL) {
  return url.pathname.split("/").filter(Boolean).map(decoded);
}

export function mapsUrl(raw: string): URL | null {
  const text = raw.trim();
  const candidate = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  if (!URL.canParse(candidate)) return null;
  const url = new URL(candidate);
  if (url.username !== "" || url.password !== "" || url.port !== "")
    return null;
  url.protocol = "https:";
  const host = url.hostname.toLowerCase();
  if (host === "maps.app.goo.gl" || MAPS_ONLY_HOSTS.has(host)) return url;
  if (host === "goo.gl") return url.pathname.startsWith("/maps/") ? url : null;
  return GOOGLE_HOSTS.has(host) && /^\/maps(\/|$)/.test(url.pathname)
    ? url
    : null;
}

export function isShortLink(url: URL) {
  return SHORT_LINK_HOSTS.has(url.hostname.toLowerCase());
}

export function findMapsUrl(text: string): URL | null {
  for (const [candidate] of text.matchAll(LINK_IN_TEXT)) {
    const url = mapsUrl(candidate.replace(TRAILING_PUNCTUATION, ""));
    if (url) return url;
  }
  return null;
}

export function typedPoint(text: string): LatLng | null {
  return pairIn(text, TYPED_PAIR);
}

export function pointInUrl(url: URL): LatLng | null {
  const pin = pairIn(decoded(url.pathname), PIN_IN_DATA);
  if (pin) return pin;
  for (const name of POINT_PARAMS) {
    const point = pairIn(url.searchParams.get(name) ?? "", LINK_PAIR);
    if (point) return point;
  }
  for (const part of pathParts(url).reverse()) {
    const point = pairIn(part, LINK_PAIR);
    if (point) return point;
  }
  return null;
}

export function viewInUrl(url: URL): LatLng | null {
  return pairIn(url.pathname, VIEW_IN_PATH);
}

export function featureInUrl(url: URL): string | null {
  const feature =
    url.searchParams.get("ftid") ??
    FEATURE_IN_DATA.exec(decoded(url.pathname))?.[1] ??
    "";
  return FEATURE_ID.test(feature) ? feature : null;
}

export function mapsLabel(name: string) {
  return name
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, LABEL_PARTS)
    .join(", ");
}

export function nameInUrl(url: URL): string | null {
  const parts = pathParts(url);
  const place = parts.indexOf("place");
  const candidates = [
    place === -1 ? undefined : parts[place + 1],
    ...NAME_PARAMS.map((name) => url.searchParams.get(name) ?? undefined),
  ];
  for (const candidate of candidates) {
    if (
      candidate === undefined ||
      candidate.startsWith("@") ||
      candidate.startsWith("data=") ||
      pairIn(candidate, LINK_PAIR)
    )
      continue;
    const label = mapsLabel(candidate);
    if (label !== "") return label;
  }
  return null;
}

export function mapsPlace(position: LatLng, name: string | null): Place {
  return name === null
    ? { label: pinLabel(position), position, source: "map" }
    : { label: name, position, source: "gmaps" };
}

export function readMapsPaste(text: string): MapsPaste | null {
  const typed = typedPoint(text);
  if (typed) return { kind: "point", position: typed, name: null };
  const url = findMapsUrl(text);
  if (!url) return null;
  const position = pointInUrl(url);
  return position
    ? { kind: "point", position, name: nameInUrl(url) }
    : { kind: "link", url: url.href };
}

export function sharedText(search: string) {
  const params = new URLSearchParams(search);
  return SHARED_PARAMS.map((name) => params.get(name) ?? "")
    .filter(Boolean)
    .join("\n");
}

export function withoutShared(href: string) {
  const url = new URL(href);
  for (const name of SHARED_PARAMS) url.searchParams.delete(name);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function mapsSearchUrl(text: string) {
  const wanted = text.trim();
  const query = wanted.toLowerCase().includes(HOME_CITY.toLowerCase())
    ? wanted
    : `${wanted} ${HOME_CITY}`;
  return `${MAPS_SEARCH_URL}?${new URLSearchParams({ api: "1", query })}`;
}

export function mapsDirectionsUrl(origin: LatLng | null, destination: LatLng) {
  return `${MAPS_DIRECTIONS_URL}?${new URLSearchParams({
    api: "1",
    ...(origin ? { origin: `${origin.lat},${origin.lng}` } : {}),
    destination: `${destination.lat},${destination.lng}`,
    travelmode: "driving",
  })}`;
}
