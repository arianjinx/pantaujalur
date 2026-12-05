import { Schema, SchemaTransformation } from "effect";

import type { Camera } from "#/domain/types";

import {
  CCTV_TIMEOUT_MS,
  cctvFetch,
  CctvTimeout,
  CctvUnavailable,
  isTimeout,
  SESSION_REJECTED,
  withCctvSession,
} from "./cctv-session";

const ALL_DISTRICTS = "99";
const CACHE_TTL_MS = 10 * 60 * 1000;

const coordinate = Schema.String.check(
  Schema.isPattern(/^-?\d+(\.\d+)?$/),
).pipe(Schema.decodeTo(Schema.Number, SchemaTransformation.numberFromString));

const CameraRow = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String,
  stream_id: Schema.String.check(Schema.isPattern(/^\d+$/)),
  address: Schema.optional(Schema.NullOr(Schema.String)),
  latitude: coordinate,
  longitude: coordinate,
  nama_kecamatan: Schema.String,
});

const toCamera = (row: typeof CameraRow.Type): Camera => ({
  id: row.id,
  name: row.name.trim(),
  streamId: row.stream_id,
  address: row.address?.trim() ?? "",
  district: row.nama_kecamatan,
  position: { lat: row.latitude, lng: row.longitude },
});

const decodeRow = Schema.decodeUnknownOption(CameraRow);

const CamerasResponse = Schema.Struct({
  msg_main: Schema.Struct({ status: Schema.Boolean }),
  msg_detail: Schema.Unknown,
});
const CamerasDetail = Schema.Struct({
  list_data: Schema.Array(Schema.Unknown),
});

async function askCameraRows(headers: Record<string, string>) {
  const form = new FormData();
  form.set("m_kecamatan_id", ALL_DISTRICTS);
  const response = await cctvFetch("/api/v2/get-cameras", {
    method: "POST",
    headers,
    body: form,
    signal: AbortSignal.timeout(CCTV_TIMEOUT_MS),
  });
  if (response.status === 403) return SESSION_REJECTED;
  if (!response.ok)
    throw new CctvUnavailable(
      `CCTV camera list failed (HTTP ${response.status})`,
    );
  const body = Schema.decodeUnknownSync(CamerasResponse)(await response.json());
  if (!body.msg_main.status) return SESSION_REJECTED;
  return Schema.decodeUnknownSync(CamerasDetail)(body.msg_detail).list_data;
}

async function fetchCameras(): Promise<Camera[]> {
  const rows = await withCctvSession((headers) =>
    askCameraRows(headers).catch((error: unknown) => {
      if (!isTimeout(error)) throw error;
      throw new CctvTimeout(
        `The CCTV server did not send the camera list in ${CCTV_TIMEOUT_MS / 1000} s`,
      );
    }),
  );

  const cameras: Camera[] = [];
  for (const row of rows) {
    const parsed = decodeRow(row);
    if (parsed._tag === "Some") cameras.push(toCamera(parsed.value));
  }
  if (cameras.length < rows.length) {
    console.warn(
      `Skipped ${rows.length - cameras.length} malformed camera rows`,
    );
  }
  return cameras;
}

let cache: { cameras: Camera[]; fetchedAt: number } | null = null;

export async function getCameras(): Promise<Camera[]> {
  if (cache !== null && Date.now() - cache.fetchedAt < CACHE_TTL_MS)
    return cache.cameras;
  const cameras = await fetchCameras();
  cache = { cameras, fetchedAt: Date.now() };
  return cameras;
}
