import { Schema, SchemaTransformation } from "effect";

import type { Camera } from "#/domain/types";

import {
  CCTV_TIMEOUT_MS,
  cctvFetch,
  CctvUnavailable,
  portalHeaders,
  type StreamTarget,
  timedOutAs,
  upstreamErrorSummary,
} from "./cctv-session";

const CACHE_TTL_MS = 10 * 60 * 1000;
const NEXT_FLIGHT_CHUNK = /self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g;
const INITIAL_CAMERAS_KEY = '"initialCameras":';

const coordinateString = Schema.String.check(
  Schema.isPattern(/^-?\d+(\.\d+)?$/),
).pipe(Schema.decodeTo(Schema.Number, SchemaTransformation.numberFromString));

const Coordinate = Schema.Union([coordinateString, Schema.Finite]);

const HubPublicTarget = Schema.Struct({
  stream_server_id: Schema.optional(Schema.NullOr(Schema.Finite)),
  priority_order: Schema.optional(Schema.NullOr(Schema.Finite)),
  server_code: Schema.optional(Schema.NullOr(Schema.String)),
  base_url: Schema.optional(Schema.NullOr(Schema.String)),
  hls_pattern: Schema.optional(Schema.NullOr(Schema.String)),
  is_active: Schema.optional(Schema.NullOr(Schema.Finite)),
});

const CameraRow = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String,
  stream_id: Schema.String.check(Schema.isPattern(/^\d{1,40}$/)),
  address: Schema.optional(Schema.NullOr(Schema.String)),
  latitude: Coordinate,
  longitude: Coordinate,
  nama_kecamatan: Schema.optional(Schema.NullOr(Schema.String)),
  stream_server_id: Schema.optional(Schema.NullOr(Schema.Finite)),
  stream_server_code: Schema.optional(Schema.NullOr(Schema.String)),
  stream_server_base_url: Schema.optional(Schema.NullOr(Schema.String)),
  stream_server_hls_pattern: Schema.optional(Schema.NullOr(Schema.String)),
  hub_public_targets: Schema.optional(
    Schema.NullOr(Schema.Array(HubPublicTarget)),
  ),
});

const decodeRow = Schema.decodeUnknownOption(CameraRow);

const cleanText = (value: string | null | undefined) => {
  const trimmed = value?.trim() ?? "";
  return trimmed === "$undefined" ? "" : trimmed;
};

const toCamera = (row: typeof CameraRow.Type): Camera => ({
  id: row.id,
  name: cleanText(row.name),
  streamId: row.stream_id,
  address: cleanText(row.address),
  district: cleanText(row.nama_kecamatan),
  position: { lat: row.latitude, lng: row.longitude },
});

function toStreamTarget(fields: {
  readonly id?: number | null | undefined;
  readonly code?: string | null | undefined;
  readonly baseUrl?: string | null | undefined;
  readonly hlsPattern?: string | null | undefined;
}): StreamTarget | null {
  const code = cleanText(fields.code);
  const baseUrl = cleanText(fields.baseUrl);
  const hlsPattern = cleanText(fields.hlsPattern);
  const id = fields.id ?? undefined;
  if (!code && !baseUrl && !hlsPattern && id === undefined) return null;
  const node = code || (id !== undefined ? String(id) : "");
  return {
    ...(node ? { node } : {}),
    ...(id !== undefined ? { streamServerId: id } : {}),
    ...(code ? { streamServerCode: code } : {}),
    ...(baseUrl ? { streamServerBaseUrl: baseUrl } : {}),
    ...(hlsPattern ? { streamServerHlsPattern: hlsPattern } : {}),
  };
}

function targetsFor(row: typeof CameraRow.Type): StreamTarget[] {
  const hubTargets = (row.hub_public_targets ?? [])
    .filter((entry) => entry.is_active !== 0)
    .sort(
      (a, b) =>
        (a.priority_order ?? Number.MAX_SAFE_INTEGER) -
        (b.priority_order ?? Number.MAX_SAFE_INTEGER),
    )
    .map((entry) =>
      toStreamTarget({
        id: entry.stream_server_id,
        code: entry.server_code,
        baseUrl: entry.base_url,
        hlsPattern: entry.hls_pattern,
      }),
    )
    .filter((target): target is StreamTarget => target !== null);
  if (hubTargets.length > 0) return hubTargets;
  const fallback = toStreamTarget({
    id: row.stream_server_id,
    code: row.stream_server_code,
    baseUrl: row.stream_server_base_url,
    hlsPattern: row.stream_server_hls_pattern,
  });
  return fallback ? [fallback] : [];
}

function sliceJsonArray(text: string, openIndex: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = openIndex; index < text.length; index++) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex, index + 1);
    }
  }
  return null;
}

export function extractInitialCameras(html: string): unknown[] {
  const fragments: string[] = [];
  for (const match of html.matchAll(NEXT_FLIGHT_CHUNK)) {
    try {
      const value: unknown = JSON.parse(match[1] ?? '""');
      if (typeof value === "string") fragments.push(value);
    } catch {
      continue;
    }
  }
  const rsc = fragments.join("");
  const keyIndex = rsc.indexOf(INITIAL_CAMERAS_KEY);
  if (keyIndex === -1)
    throw new CctvUnavailable("CCTV portal did not include initialCameras");
  const start = rsc.indexOf("[", keyIndex + INITIAL_CAMERAS_KEY.length);
  if (start === -1)
    throw new CctvUnavailable("CCTV portal initialCameras was not a list");
  const slice = sliceJsonArray(rsc, start);
  if (slice === null)
    throw new CctvUnavailable("CCTV portal initialCameras list was truncated");
  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch {
    throw new CctvUnavailable("CCTV portal contained invalid camera JSON");
  }
  if (!Array.isArray(parsed))
    throw new CctvUnavailable("CCTV portal initialCameras was not a list");
  return parsed;
}

type CameraList = {
  readonly cameras: Camera[];
  readonly targets: ReadonlyMap<string, readonly StreamTarget[]>;
  readonly fetchedAt: number;
};

async function fetchCameraList(): Promise<CameraList> {
  const response = await cctvFetch("/", {
    headers: {
      ...portalHeaders(),
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
    signal: AbortSignal.timeout(CCTV_TIMEOUT_MS),
  })
    .catch(timedOutAs("send the camera list"))
    .catch((error: unknown) => {
      if (error instanceof CctvUnavailable) throw error;
      throw new CctvUnavailable(
        `Could not reach the CCTV server: ${String(error)}`,
      );
    });
  if (!response.ok) {
    throw new CctvUnavailable(
      `CCTV camera list failed (${await upstreamErrorSummary(response)})`,
    );
  }
  const rows = extractInitialCameras(await response.text());
  const cameras: Camera[] = [];
  const targets = new Map<string, readonly StreamTarget[]>();
  for (const row of rows) {
    const parsed = decodeRow(row);
    if (parsed._tag !== "Some") continue;
    cameras.push(toCamera(parsed.value));
    targets.set(parsed.value.stream_id, targetsFor(parsed.value));
  }
  if (cameras.length === 0)
    throw new CctvUnavailable("CCTV portal contained no valid cameras");
  if (cameras.length < rows.length) {
    console.warn(
      `Skipped ${rows.length - cameras.length} malformed camera rows`,
    );
  }
  return { cameras, targets, fetchedAt: Date.now() };
}

let cache: CameraList | null = null;
let loading: Promise<CameraList> | null = null;

export function forgetCamerasCache() {
  cache = null;
  loading = null;
}

function cameraList(): Promise<CameraList> {
  if (cache !== null && Date.now() - cache.fetchedAt < CACHE_TTL_MS)
    return Promise.resolve(cache);
  if (loading !== null) return loading;
  const pending = fetchCameraList()
    .then((list) => {
      cache = list;
      return list;
    })
    .finally(() => {
      if (loading === pending) loading = null;
    });
  loading = pending;
  return pending;
}

export async function getCameras(): Promise<Camera[]> {
  return (await cameraList()).cameras;
}

export async function streamTargets(
  streamId: string,
): Promise<readonly StreamTarget[]> {
  return (await cameraList()).targets.get(streamId) ?? [];
}
