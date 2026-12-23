import { Schema } from "effect";

export const MAX_CONCURRENT_RECORDINGS = 4;
export const MAX_RECORDING_DURATION_S = 180;
export const MAX_RECORDING_BYTES = 32 * 1024 * 1024;
export const MIN_TRIM_DURATION_S = 1;
export const POLL_FALLBACK_MS = 2_000;
export const MAX_CONSECUTIVE_POLL_ERRORS = 5;
export const PLAYLIST_FETCH_TIMEOUT_MS = 8_000;
export const SEGMENT_FETCH_TIMEOUT_MS = 10_000;

export type PlaylistSegment = {
  readonly uri: string;
  readonly durationS: number;
};

export type ParsedPlaylist = {
  readonly segments: readonly PlaylistSegment[];
  readonly targetDurationS: number;
  readonly ended: boolean;
};

export type RecordedSegment = {
  readonly uri: string;
  readonly durationS: number;
  readonly bytes: Uint8Array;
  readonly discontinuity?: boolean | undefined;
};

export type RecordingTrim = {
  readonly startS: number;
  readonly endS: number;
};

export type RecordingClip = {
  readonly id: string;
  readonly cameraId: string;
  readonly cameraName: string;
  readonly cameraDistrict: string;
  readonly streamId: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly segments: readonly RecordedSegment[];
  readonly trimStartS: number;
  readonly trimEndS: number;
  readonly poster?: Blob | undefined;
};

export const ActiveRecordingStatus = Schema.Literals([
  "starting",
  "recording",
  "stopping",
  "error",
]);
export type ActiveRecordingStatus = typeof ActiveRecordingStatus.Type;

export const ActiveRecording = Schema.Struct({
  cameraId: Schema.String,
  cameraName: Schema.String,
  cameraDistrict: Schema.String,
  streamId: Schema.String,
  startedAt: Schema.Number,
  durationS: Schema.Number,
  segmentCount: Schema.Number,
  byteLength: Schema.Number,
  status: ActiveRecordingStatus,
  error: Schema.NullOr(Schema.String),
});
export type ActiveRecording = typeof ActiveRecording.Type;

export const RecordingClipSummary = Schema.Struct({
  id: Schema.String,
  cameraId: Schema.String,
  cameraName: Schema.String,
  cameraDistrict: Schema.String,
  streamId: Schema.String,
  startedAt: Schema.Number,
  endedAt: Schema.Number,
  durationS: Schema.Number,
  rawDurationS: Schema.Number,
  trimStartS: Schema.Number,
  trimEndS: Schema.Number,
  segmentCount: Schema.Number,
  byteLength: Schema.Number,
  posterUrl: Schema.NullOr(Schema.String),
});
export type RecordingClipSummary = typeof RecordingClipSummary.Type;

export const RecordingState = Schema.Struct({
  active: Schema.Array(ActiveRecording),
  clips: Schema.Array(RecordingClipSummary),
  notice: Schema.NullOr(Schema.String),
});
export type RecordingState = typeof RecordingState.Type;

export const EMPTY_RECORDING_STATE: RecordingState = {
  active: [],
  clips: [],
  notice: null,
};

function positiveFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function parsePlaylist(text: string, baseUrl: string): ParsedPlaylist {
  const segments: PlaylistSegment[] = [];
  let parsedTarget: number | null = null;
  let pendingDuration: number | null = null;
  let maxDuration = 0;
  let ended = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      const value = Number.parseFloat(
        line.slice("#EXT-X-TARGETDURATION:".length),
      );
      if (Number.isFinite(value) && value > 0) parsedTarget = value;
      continue;
    }
    if (line === "#EXT-X-ENDLIST") {
      ended = true;
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const value = Number.parseFloat(line.slice("#EXTINF:".length));
      pendingDuration = Number.isFinite(value) && value > 0 ? value : null;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pendingDuration === null) continue;
    const durationS = pendingDuration;
    pendingDuration = null;
    try {
      const uri = new URL(line, baseUrl).href;
      segments.push({ uri, durationS });
      if (durationS > maxDuration) maxDuration = durationS;
    } catch {
      continue;
    }
  }

  const targetDurationS =
    parsedTarget ?? (maxDuration > 0 ? Math.ceil(maxDuration) : 0);

  return { segments, targetDurationS, ended };
}

export function selectNewSegments(
  playlist: ParsedPlaylist,
  seenUris: ReadonlySet<string>,
  initial: boolean,
): readonly PlaylistSegment[] {
  if (playlist.segments.length === 0) return [];
  if (initial) {
    const newest = playlist.segments.at(-1);
    return newest && !seenUris.has(newest.uri) ? [newest] : [];
  }
  return playlist.segments.filter((segment) => !seenUris.has(segment.uri));
}

export function rawDurationOf(
  segments: readonly Pick<RecordedSegment, "durationS">[],
): number {
  let total = 0;
  for (const segment of segments) total += positiveFinite(segment.durationS);
  return total;
}

export function byteLengthOf(
  segments: readonly Pick<RecordedSegment, "bytes">[],
): number {
  let total = 0;
  for (const segment of segments) total += segment.bytes.byteLength;
  return total;
}

export function clampTrimRange(
  rawDurationS: number,
  startS: number,
  endS: number,
  minDurationS = MIN_TRIM_DURATION_S,
): RecordingTrim {
  const total = positiveFinite(rawDurationS);
  if (total === 0) return { startS: 0, endS: 0 };

  const effectiveMin = Math.min(positiveFinite(minDurationS), total);
  const clampedStart = Number.isNaN(startS)
    ? 0
    : Math.min(total, Math.max(0, startS));
  const clampedEnd = Number.isNaN(endS)
    ? total
    : Math.min(total, Math.max(0, endS));

  let start = Math.min(clampedStart, clampedEnd);
  let end = Math.max(clampedStart, clampedEnd);

  if (end - start < effectiveMin) {
    end = Math.min(total, start + effectiveMin);
    if (end - start < effectiveMin) start = Math.max(0, end - effectiveMin);
  }

  return { startS: start, endS: end };
}

export function applyTrimToSegments(
  segments: readonly RecordedSegment[],
  startS: number,
  endS: number,
): {
  readonly segments: readonly RecordedSegment[];
  readonly trimStartS: number;
  readonly trimEndS: number;
} {
  if (segments.length === 0)
    return { segments: [], trimStartS: 0, trimEndS: 0 };

  const totalDurationS = rawDurationOf(segments);
  if (totalDurationS === 0) return { segments: [], trimStartS: 0, trimEndS: 0 };

  const clamped = clampTrimRange(totalDurationS, startS, endS);
  const kept: RecordedSegment[] = [];
  let cursor = 0;
  let firstKeptStartS: number | null = null;

  for (const segment of segments) {
    const segDuration = positiveFinite(segment.durationS);
    const segStart = cursor;
    const segEnd = segStart + segDuration;
    cursor = segEnd;
    if (segEnd <= clamped.startS || segStart >= clamped.endS) continue;
    if (firstKeptStartS === null) {
      firstKeptStartS = segStart;
      if (segment.discontinuity) {
        const { discontinuity: _cleared, ...withoutDiscontinuity } = segment;
        kept.push(withoutDiscontinuity);
      } else {
        kept.push(segment);
      }
    } else {
      kept.push(segment);
    }
  }

  if (kept.length === 0 || firstKeptStartS === null)
    return { segments: [], trimStartS: 0, trimEndS: 0 };

  const keptDurationS = rawDurationOf(kept);
  const trimStartS = Math.max(
    0,
    Math.min(keptDurationS, clamped.startS - firstKeptStartS),
  );
  const trimEndS = Math.max(
    trimStartS,
    Math.min(keptDurationS, clamped.endS - firstKeptStartS),
  );

  return { segments: kept, trimStartS, trimEndS };
}

export function buildVodPlaylist(
  segments: readonly Pick<RecordedSegment, "durationS" | "discontinuity">[],
): string {
  let maxDuration = 0;
  for (const segment of segments) {
    const duration = positiveFinite(segment.durationS);
    if (duration > maxDuration) maxDuration = duration;
  }
  const targetDuration = Math.max(1, Math.ceil(maxDuration));
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (segment.discontinuity && index > 0) lines.push("#EXT-X-DISCONTINUITY");
    lines.push(`#EXTINF:${positiveFinite(segment.durationS).toFixed(6)},`);
    lines.push(`seg-${index}.ts`);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

export function concatSegments(
  segments: readonly Pick<RecordedSegment, "bytes">[],
): Blob {
  return new Blob(
    segments.map((segment) => new Uint8Array(segment.bytes)),
    { type: "video/mp2t" },
  );
}

export function summarizeClip(
  clip: RecordingClip,
  posterUrl: string | null,
): RecordingClipSummary {
  const rawDurationS = rawDurationOf(clip.segments);
  const durationS = Math.max(0, clip.trimEndS - clip.trimStartS);
  return {
    id: clip.id,
    cameraId: clip.cameraId,
    cameraName: clip.cameraName,
    cameraDistrict: clip.cameraDistrict,
    streamId: clip.streamId,
    startedAt: clip.startedAt,
    endedAt: clip.endedAt,
    durationS,
    rawDurationS,
    trimStartS: clip.trimStartS,
    trimEndS: clip.trimEndS,
    segmentCount: clip.segments.length,
    byteLength: byteLengthOf(clip.segments),
    posterUrl,
  };
}

export function formatClipTime(seconds: number): string {
  const safe = Math.floor(positiveFinite(seconds));
  const minutes = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

export function formatPreciseTime(seconds: number): string {
  const totalTenths = Math.round(positiveFinite(seconds) * 10);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const minutes = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${minutes}:${String(secs).padStart(2, "0")}.${tenths}`;
}

export function formatByteSize(bytes: number): string {
  const safe = positiveFinite(bytes);
  if (safe < 1024) return `${Math.round(safe)} B`;
  const kb = safe / 1024;
  if (kb < 1023.5) return `${Math.round(kb)} KB`;
  const mb = safe / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

export function clipDownloadName(
  clip: Pick<RecordingClip, "cameraName" | "startedAt">,
): string {
  const slug =
    clip.cameraName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "camera";
  const date = new Date(Number.isFinite(clip.startedAt) ? clip.startedAt : 0);
  const pad2 = (value: number) => String(value).padStart(2, "0");
  const stamp = [
    date.getFullYear(),
    pad2(date.getMonth() + 1),
    pad2(date.getDate()),
    "-",
    pad2(date.getHours()),
    pad2(date.getMinutes()),
    pad2(date.getSeconds()),
  ].join("");
  return `pantaujalur-${slug}-${stamp}.ts`;
}
