import type { RecordedSegment } from "./hls-recording";

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const PAT_PID = 0;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_AAC_ADTS = 0x0f;
const NAL_IDR = 5;
const NAL_SEI = 6;
const NAL_SPS = 7;
const NAL_PPS = 8;
const TIMESCALE_90K = 90_000;
const DEFAULT_FRAME_DELTA_90K = 3_600;
const MOD_33 = 8_589_934_592;
const HALF_MOD_33 = 4_294_967_296;
const MAX_CONTINUOUS_GAP_90K = 5 * TIMESCALE_90K;
const AAC_SAMPLES_PER_FRAME = 1_024;
const MAX_EXP_GOLOMB_ZEROS = 31;
const MAX_POC_CYCLE_ENTRIES = 256;
const TRACK_FLAGS_ENABLED_IN_MOVIE = 3;
const IDENTITY_MATRIX = [
  0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000,
] as const;
const LANGUAGE_UND = 0x55c4;

const HIGH_PROFILE_IDCS = new Set([
  44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244,
]);
const AVCC_EXTENDED_PROFILES = new Set([100, 110, 122, 144]);
const ADTS_SAMPLE_RATES = [
  96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000,
  12_000, 11_025, 8_000, 7_350,
] as const;

export type SpsDimensions = {
  readonly width: number;
  readonly height: number;
  readonly profileIdc: number;
  readonly profileCompat: number;
  readonly levelIdc: number;
  readonly chromaFormatIdc: number;
  readonly bitDepthLumaMinus8: number;
  readonly bitDepthChromaMinus8: number;
};

export type RemuxResult = {
  readonly bytes: Uint8Array;
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
  readonly durationS: number;
  readonly sampleCount: number;
  readonly hasAudio: boolean;
  readonly codec: string;
};

type RawVideoSample = {
  readonly rawPts: number;
  readonly rawDts: number;
  readonly data: Uint8Array;
  readonly isKey: boolean;
};

type AudioConfig = {
  readonly profile: number;
  readonly samplingFrequencyIndex: number;
  readonly channelConfiguration: number;
  readonly sampleRate: number;
};

type RawAudioSample = {
  readonly rawPts: number;
  readonly data: Uint8Array;
  readonly config: AudioConfig;
};

type DemuxedSegment = {
  readonly video: readonly RawVideoSample[];
  readonly audio: readonly RawAudioSample[];
  readonly sps: Uint8Array | null;
  readonly pps: Uint8Array | null;
};

type TimedVideoSample = {
  dts90k: number;
  pts90k: number;
  duration90k: number;
  readonly data: Uint8Array;
  readonly isKey: boolean;
};

type TimedAudioSample = {
  readonly pts90k: number;
  readonly duration90k: number;
  readonly data: Uint8Array;
  readonly config: AudioConfig;
};

type TrimmedVideoSample = {
  readonly dts90k: number;
  readonly duration90k: number;
  readonly cts90k: number;
  readonly data: Uint8Array;
  readonly isKey: boolean;
};

type TrimmedTimeline = {
  readonly video: readonly TrimmedVideoSample[];
  readonly audio: readonly TimedAudioSample[];
  readonly audioConfig: AudioConfig | null;
  readonly mediaDuration90k: number;
  readonly presentationDuration90k: number;
  readonly editMediaTime90k: number | null;
  readonly hasNonZeroCts: boolean;
};

type PesCollector = {
  chunks: Uint8Array[];
  collectedBytes: number;
  expectedBytes: number;
  pts: number;
  dts: number;
};

class BitReader {
  private readonly bytes: Uint8Array;
  private bitOffset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  readBits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byteIndex = this.bitOffset >> 3;
      if (byteIndex >= this.bytes.length) return value * 2 ** (count - i);
      const shift = 7 - (this.bitOffset & 7);
      value = value * 2 + ((this.bytes[byteIndex] >> shift) & 1);
      this.bitOffset++;
    }
    return value;
  }

  readUe(): number {
    let leadingZeros = 0;
    while (
      leadingZeros < MAX_EXP_GOLOMB_ZEROS &&
      this.bitOffset < this.bytes.length * 8 &&
      this.readBits(1) === 0
    ) {
      leadingZeros++;
    }
    if (leadingZeros === 0) return 0;
    return 2 ** leadingZeros - 1 + this.readBits(leadingZeros);
  }

  readSe(): number {
    const code = this.readUe();
    const magnitude = Math.ceil(code / 2);
    return code % 2 === 1 ? magnitude : -magnitude;
  }
}

function stripEmulationPrevention(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.max(0, nal.length - 1));
  let writeIndex = 0;
  let zeroCount = 0;
  for (let i = 1; i < nal.length; i++) {
    const byte = nal[i];
    if (zeroCount >= 2 && byte === 0x03) {
      zeroCount = 0;
      continue;
    }
    out[writeIndex++] = byte;
    zeroCount = byte === 0 ? zeroCount + 1 : 0;
  }
  return out.subarray(0, writeIndex);
}

function skipScalingList(reader: BitReader, size: number) {
  let lastScale = 8;
  let nextScale = 8;
  for (let i = 0; i < size; i++) {
    if (nextScale !== 0) {
      const deltaScale = reader.readSe();
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

export function parseSpsDimensions(sps: Uint8Array): SpsDimensions {
  if (sps.length < 4) {
    return {
      width: 0,
      height: 0,
      profileIdc: 0,
      profileCompat: 0,
      levelIdc: 0,
      chromaFormatIdc: 1,
      bitDepthLumaMinus8: 0,
      bitDepthChromaMinus8: 0,
    };
  }
  const reader = new BitReader(stripEmulationPrevention(sps));
  const profileIdc = reader.readBits(8);
  const profileCompat = reader.readBits(8);
  const levelIdc = reader.readBits(8);
  reader.readUe();

  let chromaFormatIdc = 1;
  let separateColourPlaneFlag = 0;
  let bitDepthLumaMinus8 = 0;
  let bitDepthChromaMinus8 = 0;

  if (HIGH_PROFILE_IDCS.has(profileIdc)) {
    chromaFormatIdc = reader.readUe();
    if (chromaFormatIdc === 3) separateColourPlaneFlag = reader.readBits(1);
    bitDepthLumaMinus8 = reader.readUe();
    bitDepthChromaMinus8 = reader.readUe();
    reader.readBits(1);
    const seqScalingMatrixPresent = reader.readBits(1);
    if (seqScalingMatrixPresent === 1) {
      const listCount = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < listCount; i++) {
        if (reader.readBits(1) === 1) skipScalingList(reader, i < 6 ? 16 : 64);
      }
    }
  }

  reader.readUe();
  const picOrderCntType = reader.readUe();
  if (picOrderCntType === 0) {
    reader.readUe();
  } else if (picOrderCntType === 1) {
    reader.readBits(1);
    reader.readSe();
    reader.readSe();
    const cycleCount = Math.min(reader.readUe(), MAX_POC_CYCLE_ENTRIES);
    for (let i = 0; i < cycleCount; i++) reader.readSe();
  }

  reader.readUe();
  reader.readBits(1);
  const picWidthInMbsMinus1 = reader.readUe();
  const picHeightInMapUnitsMinus1 = reader.readUe();
  const frameMbsOnlyFlag = reader.readBits(1);
  if (frameMbsOnlyFlag === 0) reader.readBits(1);
  reader.readBits(1);

  let cropLeft = 0;
  let cropRight = 0;
  let cropTop = 0;
  let cropBottom = 0;
  if (reader.readBits(1) === 1) {
    cropLeft = reader.readUe();
    cropRight = reader.readUe();
    cropTop = reader.readUe();
    cropBottom = reader.readUe();
  }

  const chromaArrayType = separateColourPlaneFlag === 0 ? chromaFormatIdc : 0;
  const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
  const cropUnitX = chromaArrayType === 0 ? 1 : subWidthC;
  const cropUnitY =
    chromaArrayType === 0
      ? 2 - frameMbsOnlyFlag
      : subHeightC * (2 - frameMbsOnlyFlag);

  const width =
    (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
  const height =
    (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
    (cropTop + cropBottom) * cropUnitY;

  return {
    width,
    height,
    profileIdc,
    profileCompat,
    levelIdc,
    chromaFormatIdc,
    bitDepthLumaMinus8,
    bitDepthChromaMinus8,
  };
}

function parseTimestamp33(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] & 0x0e) * 536_870_912 +
    bytes[offset + 1] * 4_194_304 +
    (bytes[offset + 2] & 0xfe) * 16_384 +
    bytes[offset + 3] * 128 +
    ((bytes[offset + 4] >> 1) & 0x7f)
  );
}

function unwrapDelta33(current: number, reference: number): number {
  let delta = current - reference;
  if (delta < -HALF_MOD_33) delta += MOD_33;
  else if (delta > HALF_MOD_33) delta -= MOD_33;
  return delta;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function splitAnnexBNals(payload: Uint8Array): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 3 < payload.length; i++) {
    if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  }
  const nals: Uint8Array[] = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    let end = i + 1 < starts.length ? starts[i + 1] - 3 : payload.length;
    while (end > start && payload[end - 1] === 0) end--;
    if (end > start) nals.push(payload.subarray(start, end));
  }
  return nals;
}

function buildAvccPayload(nals: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const nal of nals) total += 4 + nal.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = 0;
  for (const nal of nals) {
    view.setUint32(offset, nal.byteLength);
    out.set(nal, offset + 4);
    offset += 4 + nal.byteLength;
  }
  return out;
}

function parseAdtsFrames(
  payload: Uint8Array,
  pesPts: number,
  out: RawAudioSample[],
) {
  let offset = 0;
  let frameIndex = 0;
  while (offset + 7 <= payload.length) {
    if (payload[offset] !== 0xff || (payload[offset + 1] & 0xf0) !== 0xf0) {
      offset++;
      continue;
    }
    const protectionAbsent = payload[offset + 1] & 0x01;
    const headerLength = protectionAbsent === 1 ? 7 : 9;
    const profile = ((payload[offset + 2] >> 6) & 0x03) + 1;
    const samplingFrequencyIndex = (payload[offset + 2] >> 2) & 0x0f;
    const channelConfiguration =
      ((payload[offset + 2] & 0x01) << 2) | ((payload[offset + 3] >> 6) & 0x03);
    const frameLength =
      ((payload[offset + 3] & 0x03) << 11) |
      (payload[offset + 4] << 3) |
      ((payload[offset + 5] >> 5) & 0x07);
    const sampleRate: number | undefined =
      ADTS_SAMPLE_RATES[samplingFrequencyIndex];
    if (
      sampleRate === undefined ||
      frameLength <= headerLength ||
      offset + frameLength > payload.length
    ) {
      offset++;
      continue;
    }
    const frameDuration90k =
      (AAC_SAMPLES_PER_FRAME * TIMESCALE_90K) / sampleRate;
    out.push({
      rawPts: (pesPts + Math.round(frameIndex * frameDuration90k)) % MOD_33,
      data: payload.slice(offset + headerLength, offset + frameLength),
      config: {
        profile,
        samplingFrequencyIndex,
        channelConfiguration,
        sampleRate,
      },
    });
    frameIndex++;
    offset += frameLength;
  }
}

function parsePat(bytes: Uint8Array, start: number, end: number): number {
  if (start >= end) return -1;
  const table = start + 1 + bytes[start];
  if (table + 8 > end) return -1;
  const sectionLength = ((bytes[table + 1] & 0x0f) << 8) | bytes[table + 2];
  const sectionEnd = Math.min(end, table + 3 + sectionLength - 4);
  for (let entry = table + 8; entry + 4 <= sectionEnd; entry += 4) {
    const program = (bytes[entry] << 8) | bytes[entry + 1];
    if (program !== 0) {
      return ((bytes[entry + 2] & 0x1f) << 8) | bytes[entry + 3];
    }
  }
  return -1;
}

function parsePmt(
  bytes: Uint8Array,
  start: number,
  end: number,
): { readonly videoPid: number; readonly audioPid: number } {
  let videoPid = -1;
  let audioPid = -1;
  if (start >= end) return { videoPid, audioPid };
  const table = start + 1 + bytes[start];
  if (table + 12 > end) return { videoPid, audioPid };
  const sectionLength = ((bytes[table + 1] & 0x0f) << 8) | bytes[table + 2];
  const sectionEnd = Math.min(end, table + 3 + sectionLength - 4);
  const programInfo = ((bytes[table + 10] & 0x0f) << 8) | bytes[table + 11];
  for (let entry = table + 12 + programInfo; entry + 5 <= sectionEnd;) {
    const streamType = bytes[entry];
    const pid = ((bytes[entry + 1] & 0x1f) << 8) | bytes[entry + 2];
    const esInfo = ((bytes[entry + 3] & 0x0f) << 8) | bytes[entry + 4];
    if (streamType === STREAM_TYPE_H264 && videoPid < 0) videoPid = pid;
    if (streamType === STREAM_TYPE_AAC_ADTS && audioPid < 0) audioPid = pid;
    entry += 5 + esInfo;
  }
  return { videoPid, audioPid };
}

function startPesCollector(
  bytes: Uint8Array,
  payload: number,
  end: number,
): { readonly collector: PesCollector; readonly dataStart: number } | null {
  if (payload + 9 > end) return null;
  if (
    bytes[payload] !== 0 ||
    bytes[payload + 1] !== 0 ||
    bytes[payload + 2] !== 1
  ) {
    return null;
  }
  const pesLength = (bytes[payload + 4] << 8) | bytes[payload + 5];
  const flags = bytes[payload + 7];
  const headerLength = bytes[payload + 8];
  const hasPts = (flags & 0x80) !== 0 && payload + 14 <= end;
  const hasDts = hasPts && (flags & 0x40) !== 0 && payload + 19 <= end;
  const pts = hasPts ? parseTimestamp33(bytes, payload + 9) : 0;
  const dts = hasDts ? parseTimestamp33(bytes, payload + 14) : pts;
  const expectedBytes =
    pesLength === 0 ? 0 : Math.max(0, pesLength - 3 - headerLength);
  return {
    collector: {
      chunks: [],
      collectedBytes: 0,
      expectedBytes,
      pts,
      dts,
    },
    dataStart: payload + 9 + headerLength,
  };
}

function appendPesChunk(
  collector: PesCollector,
  bytes: Uint8Array,
  start: number,
  end: number,
): boolean {
  if (start >= end) return false;
  let sliceEnd = end;
  if (collector.expectedBytes > 0) {
    const remaining = collector.expectedBytes - collector.collectedBytes;
    if (remaining <= 0) return true;
    sliceEnd = Math.min(end, start + remaining);
  }
  const chunk = bytes.subarray(start, sliceEnd);
  collector.chunks.push(chunk);
  collector.collectedBytes += chunk.byteLength;
  return (
    collector.expectedBytes > 0 &&
    collector.collectedBytes >= collector.expectedBytes
  );
}

function demuxSegment(bytes: Uint8Array): DemuxedSegment {
  const video: RawVideoSample[] = [];
  const audio: RawAudioSample[] = [];
  let pmtPid = -1;
  let videoPid = -1;
  let audioPid = -1;
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  let videoPes: PesCollector | null = null;
  let audioPes: PesCollector | null = null;

  function flushVideo() {
    if (!videoPes || videoPes.chunks.length === 0) {
      videoPes = null;
      return;
    }
    const payload = concatBytes(videoPes.chunks);
    const { pts, dts } = videoPes;
    videoPes = null;
    const nals = splitAnnexBNals(payload);
    const kept: Uint8Array[] = [];
    let isKey = false;
    for (const nal of nals) {
      const nalType = nal[0] & 0x1f;
      if (nalType === NAL_SPS) {
        sps = nal.slice();
        continue;
      }
      if (nalType === NAL_PPS) {
        pps = nal.slice();
        continue;
      }
      if (nalType >= 1 && nalType <= NAL_SEI) {
        kept.push(nal);
        if (nalType === NAL_IDR) isKey = true;
      }
    }
    if (kept.length === 0) return;
    video.push({
      rawPts: pts,
      rawDts: dts,
      data: buildAvccPayload(kept),
      isKey,
    });
  }

  function flushAudio() {
    if (!audioPes || audioPes.chunks.length === 0) {
      audioPes = null;
      return;
    }
    const payload = concatBytes(audioPes.chunks);
    const { pts } = audioPes;
    audioPes = null;
    parseAdtsFrames(payload, pts, audio);
  }

  for (let offset = 0; offset + TS_PACKET_SIZE <= bytes.length;) {
    if (bytes[offset] !== TS_SYNC_BYTE) {
      offset++;
      continue;
    }
    const end = offset + TS_PACKET_SIZE;
    const unitStart = (bytes[offset + 1] & 0x40) !== 0;
    const pid = ((bytes[offset + 1] & 0x1f) << 8) | bytes[offset + 2];
    const adaptation = (bytes[offset + 3] >> 4) & 0x03;
    let payload = offset + 4;
    if (adaptation & 0x02) {
      if (payload >= end) {
        offset = end;
        continue;
      }
      payload += 1 + bytes[payload];
    }
    offset = end;
    if (!(adaptation & 0x01) || payload >= end) continue;

    if (pid === PAT_PID && unitStart) {
      const parsed = parsePat(bytes, payload, end);
      if (parsed >= 0) pmtPid = parsed;
      continue;
    }
    if (pid === pmtPid && unitStart) {
      const parsed = parsePmt(bytes, payload, end);
      if (parsed.videoPid >= 0) videoPid = parsed.videoPid;
      if (parsed.audioPid >= 0) audioPid = parsed.audioPid;
      continue;
    }
    if (pid === videoPid) {
      let dataStart = payload;
      if (unitStart) {
        flushVideo();
        const started = startPesCollector(bytes, payload, end);
        if (!started) continue;
        videoPes = started.collector;
        dataStart = started.dataStart;
      }
      if (videoPes && appendPesChunk(videoPes, bytes, dataStart, end)) {
        flushVideo();
      }
      continue;
    }
    if (pid === audioPid) {
      let dataStart = payload;
      if (unitStart) {
        flushAudio();
        const started = startPesCollector(bytes, payload, end);
        if (!started) continue;
        audioPes = started.collector;
        dataStart = started.dataStart;
      }
      if (audioPes && appendPesChunk(audioPes, bytes, dataStart, end)) {
        flushAudio();
      }
    }
  }

  flushVideo();
  flushAudio();
  return { video, audio, sps, pps };
}

function medianPositive(values: readonly number[]): number {
  if (values.length === 0) return DEFAULT_FRAME_DELTA_90K;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function positiveDuration90k(durationS: number): number {
  return Number.isFinite(durationS) && durationS > 0
    ? Math.max(1, Math.round(durationS * TIMESCALE_90K))
    : 0;
}

function stitchSegments(segments: readonly RecordedSegment[]): {
  readonly video: TimedVideoSample[];
  readonly audio: TimedAudioSample[];
  readonly sps: Uint8Array | null;
  readonly pps: Uint8Array | null;
} {
  const video: TimedVideoSample[] = [];
  const audio: TimedAudioSample[] = [];
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  let prevRawLastDts: number | null = null;
  let prevTimelineLastDts = 0;
  let nextSegmentStartDts90k = 0;

  for (const segment of segments) {
    const demuxed = demuxSegment(segment.bytes);
    if (demuxed.sps) sps = demuxed.sps;
    if (demuxed.pps) pps = demuxed.pps;
    if (demuxed.video.length === 0) continue;

    const firstRawDts = demuxed.video[0].rawDts;
    const rawGap =
      prevRawLastDts === null ? -1 : unwrapDelta33(firstRawDts, prevRawLastDts);
    const continuous =
      !segment.discontinuity &&
      prevRawLastDts !== null &&
      rawGap > 0 &&
      rawGap <= MAX_CONTINUOUS_GAP_90K;

    const segmentStartDts90k = continuous
      ? prevTimelineLastDts + rawGap
      : nextSegmentStartDts90k;

    if (continuous && video.length > 0) {
      video[video.length - 1].duration90k = Math.max(1, rawGap);
    }

    const segVideo: TimedVideoSample[] = [];
    let prevSampleRawDts = firstRawDts;
    let currentDts90k = segmentStartDts90k;
    for (let i = 0; i < demuxed.video.length; i++) {
      const sample = demuxed.video[i];
      if (i > 0) {
        const step = unwrapDelta33(sample.rawDts, prevSampleRawDts);
        currentDts90k += Math.max(1, step);
        prevSampleRawDts = sample.rawDts;
      }
      const ptsOffset = unwrapDelta33(sample.rawPts, sample.rawDts);
      segVideo.push({
        dts90k: currentDts90k,
        pts90k: currentDts90k + ptsOffset,
        duration90k: DEFAULT_FRAME_DELTA_90K,
        data: sample.data,
        isKey: sample.isKey,
      });
    }

    const segmentDuration90k = positiveDuration90k(segment.durationS);
    if (segVideo.length === 1) {
      segVideo[0].duration90k =
        segmentDuration90k > 0 ? segmentDuration90k : DEFAULT_FRAME_DELTA_90K;
    } else {
      const deltas: number[] = [];
      for (let i = 0; i + 1 < segVideo.length; i++) {
        const delta = Math.max(1, segVideo[i + 1].dts90k - segVideo[i].dts90k);
        segVideo[i].duration90k = delta;
        deltas.push(delta);
      }
      const medianDelta = medianPositive(deltas);
      const covered = segVideo[segVideo.length - 1].dts90k - segmentStartDts90k;
      const remaining = segmentDuration90k - covered;
      segVideo[segVideo.length - 1].duration90k =
        segmentDuration90k > 0 &&
        remaining >= Math.max(1, Math.floor(medianDelta / 2))
          ? remaining
          : medianDelta;
    }

    for (const sample of segVideo) video.push(sample);

    for (const frame of demuxed.audio) {
      const offsetFromVideo = unwrapDelta33(frame.rawPts, firstRawDts);
      const duration90k = Math.max(
        1,
        Math.round(
          (AAC_SAMPLES_PER_FRAME * TIMESCALE_90K) / frame.config.sampleRate,
        ),
      );
      audio.push({
        pts90k: segmentStartDts90k + offsetFromVideo,
        duration90k,
        data: frame.data,
        config: frame.config,
      });
    }

    const lastSample = segVideo[segVideo.length - 1];
    prevRawLastDts = demuxed.video[demuxed.video.length - 1].rawDts;
    prevTimelineLastDts = lastSample.dts90k;
    nextSegmentStartDts90k = lastSample.dts90k + lastSample.duration90k;
  }

  return { video, audio, sps, pps };
}

function trimTimeline(
  video: readonly TimedVideoSample[],
  audio: readonly TimedAudioSample[],
  trimStartS?: number,
  trimEndS?: number,
): TrimmedTimeline {
  const lastVideo = video[video.length - 1];
  const totalDuration90k = Math.max(
    1,
    lastVideo.dts90k + lastVideo.duration90k,
  );
  const totalDurationS = totalDuration90k / TIMESCALE_90K;

  const rawStartS =
    trimStartS !== undefined && Number.isFinite(trimStartS)
      ? Math.max(0, Math.min(totalDurationS, trimStartS))
      : 0;
  const rawEndS =
    trimEndS !== undefined && Number.isFinite(trimEndS)
      ? Math.max(0, Math.min(totalDurationS, trimEndS))
      : totalDurationS;

  let trimStart90k = Math.round(rawStartS * TIMESCALE_90K);
  let trimEnd90k = Math.round(rawEndS * TIMESCALE_90K);
  if (trimStart90k >= totalDuration90k) trimStart90k = totalDuration90k - 1;
  if (trimEnd90k <= trimStart90k) {
    trimEnd90k = Math.min(totalDuration90k, trimStart90k + 1);
  }

  let startIdx = 0;
  for (let i = 0; i < video.length; i++) {
    if (video[i].dts90k > trimStart90k) break;
    if (video[i].isKey) startIdx = i;
  }

  const keptRaw: TimedVideoSample[] = [];
  for (let i = startIdx; i < video.length; i++) {
    if (video[i].dts90k >= trimEnd90k && keptRaw.length > 0) break;
    keptRaw.push(video[i]);
  }

  const keptOriginDts90k = keptRaw[0].dts90k;
  let minCts = 0;
  for (const sample of keptRaw) {
    const cts = sample.pts90k - sample.dts90k;
    if (cts < minCts) minCts = cts;
  }
  const ctsShift = minCts < 0 ? -minCts : 0;

  const targetMediaEnd90k = Math.max(1, trimEnd90k - keptOriginDts90k);
  const keptVideo: TrimmedVideoSample[] = [];
  let hasNonZeroCts = false;

  for (let i = 0; i < keptRaw.length; i++) {
    const sample = keptRaw[i];
    const dts90k = sample.dts90k - keptOriginDts90k;
    const cts90k = sample.pts90k - sample.dts90k + ctsShift;
    if (cts90k !== 0) hasNonZeroCts = true;
    const duration90k =
      i + 1 < keptRaw.length
        ? Math.max(1, keptRaw[i + 1].dts90k - sample.dts90k)
        : Math.max(1, targetMediaEnd90k - dts90k);
    keptVideo.push({
      dts90k,
      duration90k,
      cts90k,
      data: sample.data,
      isKey: sample.isKey,
    });
  }

  let mediaDuration90k = 0;
  for (const sample of keptVideo) mediaDuration90k += sample.duration90k;
  const trimOffset90k = Math.max(0, trimStart90k - keptOriginDts90k);
  const needsEditList = trimOffset90k > 0 || ctsShift > 0;
  const presentationDuration90k = Math.max(1, trimEnd90k - trimStart90k);
  const editMediaTime90k = needsEditList
    ? trimOffset90k + keptVideo[0].cts90k
    : null;

  const keptAudio = audio.filter(
    (frame) =>
      frame.pts90k + frame.duration90k > trimStart90k &&
      frame.pts90k < trimEnd90k,
  );
  const audioConfig = keptAudio.length > 0 ? keptAudio[0].config : null;

  return {
    video: keptVideo,
    audio: keptAudio,
    audioConfig,
    mediaDuration90k,
    presentationDuration90k,
    editMediaTime90k,
    hasNonZeroCts,
  };
}

function writeAscii(target: Uint8Array, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) {
    target[offset + i] = text.charCodeAt(i) & 0xff;
  }
}

function makeBox(
  type: string,
  ...payloads: readonly Uint8Array[]
): Uint8Array<ArrayBuffer> {
  let payloadLength = 0;
  for (const payload of payloads) payloadLength += payload.byteLength;
  const out = new Uint8Array(8 + payloadLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength);
  writeAscii(out, 4, type);
  let offset = 8;
  for (const payload of payloads) {
    out.set(payload, offset);
    offset += payload.byteLength;
  }
  return out;
}

function makeFullBox(
  type: string,
  version: number,
  flags: number,
  ...payloads: readonly Uint8Array[]
): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array([
    version & 0xff,
    (flags >> 16) & 0xff,
    (flags >> 8) & 0xff,
    flags & 0xff,
  ]);
  return makeBox(type, header, ...payloads);
}

function makeRleRuns(
  values: readonly number[],
): readonly { readonly count: number; readonly value: number }[] {
  const runs: { count: number; value: number }[] = [];
  for (const value of values) {
    const previous = runs[runs.length - 1];
    if (previous && previous.value === value) {
      previous.count++;
    } else {
      runs.push({ count: 1, value });
    }
  }
  return runs;
}

function makeFtyp(): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(24);
  const view = new DataView(body.buffer);
  writeAscii(body, 0, "isom");
  view.setUint32(4, 0x00000200);
  writeAscii(body, 8, "isom");
  writeAscii(body, 12, "iso2");
  writeAscii(body, 16, "avc1");
  writeAscii(body, 20, "mp41");
  return makeBox("ftyp", body);
}

function makeMvhd(
  duration90k: number,
  nextTrackId: number,
): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(96);
  const view = new DataView(body.buffer);
  view.setUint32(8, TIMESCALE_90K);
  view.setUint32(12, duration90k);
  view.setUint32(16, 0x00010000);
  view.setUint16(20, 0x0100);
  for (let i = 0; i < IDENTITY_MATRIX.length; i++) {
    view.setUint32(32 + i * 4, IDENTITY_MATRIX[i]);
  }
  view.setUint32(92, nextTrackId);
  return makeFullBox("mvhd", 0, 0, body);
}

function makeTkhd(
  trackId: number,
  duration90k: number,
  width: number,
  height: number,
  volume: number,
): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(80);
  const view = new DataView(body.buffer);
  view.setUint32(8, trackId);
  view.setUint32(16, duration90k);
  view.setUint16(32, volume);
  for (let i = 0; i < IDENTITY_MATRIX.length; i++) {
    view.setUint32(36 + i * 4, IDENTITY_MATRIX[i]);
  }
  view.setUint32(72, (width << 16) >>> 0);
  view.setUint32(76, (height << 16) >>> 0);
  return makeFullBox("tkhd", 0, TRACK_FLAGS_ENABLED_IN_MOVIE, body);
}

function makeEdts(
  segmentDuration90k: number,
  mediaTime90k: number,
): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(16);
  const view = new DataView(body.buffer);
  view.setUint32(0, 1);
  view.setUint32(4, segmentDuration90k);
  view.setInt32(8, mediaTime90k);
  view.setInt16(12, 1);
  view.setInt16(14, 0);
  return makeBox("edts", makeFullBox("elst", 0, 0, body));
}

function makeMdhd(
  timescale: number,
  duration: number,
): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(20);
  const view = new DataView(body.buffer);
  view.setUint32(8, timescale);
  view.setUint32(12, duration);
  view.setUint16(16, LANGUAGE_UND);
  return makeFullBox("mdhd", 0, 0, body);
}

function makeHdlr(handlerType: string, name: string): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(20 + name.length + 1);
  writeAscii(body, 4, handlerType);
  writeAscii(body, 20, name);
  return makeFullBox("hdlr", 0, 0, body);
}

function makeDinf(): Uint8Array<ArrayBuffer> {
  const url = makeFullBox("url ", 0, 1);
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, 1);
  return makeBox("dinf", makeFullBox("dref", 0, 0, count, url));
}

function makeAvcC(
  sps: Uint8Array,
  pps: Uint8Array,
  spsInfo: SpsDimensions,
): Uint8Array<ArrayBuffer> {
  const extended = AVCC_EXTENDED_PROFILES.has(spsInfo.profileIdc);
  const body = new Uint8Array(
    11 + sps.byteLength + pps.byteLength + (extended ? 4 : 0),
  );
  const view = new DataView(body.buffer);
  body[0] = 1;
  body[1] = spsInfo.profileIdc;
  body[2] = spsInfo.profileCompat;
  body[3] = spsInfo.levelIdc;
  body[4] = 0xff;
  body[5] = 0xe1;
  view.setUint16(6, sps.byteLength);
  body.set(sps, 8);
  const ppsOffset = 8 + sps.byteLength;
  body[ppsOffset] = 1;
  view.setUint16(ppsOffset + 1, pps.byteLength);
  body.set(pps, ppsOffset + 3);
  if (extended) {
    const extOffset = ppsOffset + 3 + pps.byteLength;
    body[extOffset] = 0xfc | (spsInfo.chromaFormatIdc & 0x03);
    body[extOffset + 1] = 0xf8 | (spsInfo.bitDepthLumaMinus8 & 0x07);
    body[extOffset + 2] = 0xf8 | (spsInfo.bitDepthChromaMinus8 & 0x07);
    body[extOffset + 3] = 0;
  }
  return makeBox("avcC", body);
}

function makeAvc1(
  sps: Uint8Array,
  pps: Uint8Array,
  spsInfo: SpsDimensions,
): Uint8Array<ArrayBuffer> {
  const entry = new Uint8Array(78);
  const view = new DataView(entry.buffer);
  view.setUint16(6, 1);
  view.setUint16(24, spsInfo.width);
  view.setUint16(26, spsInfo.height);
  view.setUint32(28, 0x00480000);
  view.setUint32(32, 0x00480000);
  view.setUint16(40, 1);
  view.setUint16(74, 0x0018);
  view.setInt16(76, -1);
  return makeBox("avc1", entry, makeAvcC(sps, pps, spsInfo));
}

function makeEsds(config: AudioConfig): Uint8Array<ArrayBuffer> {
  const asc0 =
    ((config.profile & 0x1f) << 3) |
    ((config.samplingFrequencyIndex >> 1) & 0x07);
  const asc1 =
    ((config.samplingFrequencyIndex & 0x01) << 7) |
    ((config.channelConfiguration & 0x0f) << 3);
  const body = new Uint8Array(27);
  const view = new DataView(body.buffer);
  body[0] = 0x03;
  body[1] = 25;
  view.setUint16(2, 2);
  body[4] = 0x00;
  body[5] = 0x04;
  body[6] = 17;
  body[7] = 0x40;
  body[8] = 0x15;
  view.setUint32(12, 128_000);
  view.setUint32(16, 128_000);
  body[20] = 0x05;
  body[21] = 2;
  body[22] = asc0;
  body[23] = asc1;
  body[24] = 0x06;
  body[25] = 1;
  body[26] = 0x02;
  return makeFullBox("esds", 0, 0, body);
}

function makeMp4a(config: AudioConfig): Uint8Array<ArrayBuffer> {
  const entry = new Uint8Array(28);
  const view = new DataView(entry.buffer);
  view.setUint16(6, 1);
  view.setUint16(16, config.channelConfiguration || 2);
  view.setUint16(18, 16);
  view.setUint32(24, (config.sampleRate << 16) >>> 0);
  return makeBox("mp4a", entry, makeEsds(config));
}

function makeStsd(sampleEntry: Uint8Array): Uint8Array<ArrayBuffer> {
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, 1);
  return makeFullBox("stsd", 0, 0, count, sampleEntry);
}

function makePairTableBox(
  type: "stts" | "ctts",
  values: readonly number[],
): Uint8Array<ArrayBuffer> {
  const runs = makeRleRuns(values);
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length);
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(4 + i * 8, runs[i].count);
    view.setUint32(8 + i * 8, runs[i].value);
  }
  return makeFullBox(type, 0, 0, body);
}

function makeStss(
  samples: readonly TrimmedVideoSample[],
): Uint8Array<ArrayBuffer> {
  const syncIndices: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].isKey) syncIndices.push(i + 1);
  }
  const body = new Uint8Array(4 + syncIndices.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, syncIndices.length);
  for (let i = 0; i < syncIndices.length; i++) {
    view.setUint32(4 + i * 4, syncIndices[i]);
  }
  return makeFullBox("stss", 0, 0, body);
}

function makeStsc(sampleCount: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(16);
  const view = new DataView(body.buffer);
  view.setUint32(0, 1);
  view.setUint32(4, 1);
  view.setUint32(8, sampleCount);
  view.setUint32(12, 1);
  return makeFullBox("stsc", 0, 0, body);
}

function makeStsz(sizes: readonly number[]): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(8 + sizes.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0);
  view.setUint32(4, sizes.length);
  for (let i = 0; i < sizes.length; i++) {
    view.setUint32(8 + i * 4, sizes[i]);
  }
  return makeFullBox("stsz", 0, 0, body);
}

function makeStco(chunkOffset: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(8);
  const view = new DataView(body.buffer);
  view.setUint32(0, 1);
  view.setUint32(4, chunkOffset);
  return makeFullBox("stco", 0, 0, body);
}

function makeVideoTrak(
  timeline: TrimmedTimeline,
  sps: Uint8Array,
  pps: Uint8Array,
  spsInfo: SpsDimensions,
  chunkOffset: number,
): Uint8Array<ArrayBuffer> {
  const stblChildren: Uint8Array[] = [
    makeStsd(makeAvc1(sps, pps, spsInfo)),
    makePairTableBox(
      "stts",
      timeline.video.map((sample) => sample.duration90k),
    ),
  ];
  if (timeline.hasNonZeroCts) {
    stblChildren.push(
      makePairTableBox(
        "ctts",
        timeline.video.map((sample) => sample.cts90k),
      ),
    );
  }
  stblChildren.push(
    makeStss(timeline.video),
    makeStsc(timeline.video.length),
    makeStsz(timeline.video.map((sample) => sample.data.byteLength)),
    makeStco(chunkOffset),
  );

  const vmhd = makeFullBox("vmhd", 0, 1, new Uint8Array(8));
  const minf = makeBox(
    "minf",
    vmhd,
    makeDinf(),
    makeBox("stbl", ...stblChildren),
  );
  const mdia = makeBox(
    "mdia",
    makeMdhd(TIMESCALE_90K, timeline.mediaDuration90k),
    makeHdlr("vide", "VideoHandler"),
    minf,
  );
  const tkhd = makeTkhd(
    1,
    timeline.presentationDuration90k,
    spsInfo.width,
    spsInfo.height,
    0,
  );
  if (timeline.editMediaTime90k !== null) {
    return makeBox(
      "trak",
      tkhd,
      makeEdts(timeline.presentationDuration90k, timeline.editMediaTime90k),
      mdia,
    );
  }
  return makeBox("trak", tkhd, mdia);
}

function makeAudioTrak(
  samples: readonly TimedAudioSample[],
  config: AudioConfig,
  chunkOffset: number,
): Uint8Array<ArrayBuffer> {
  const audioMediaDuration = samples.length * AAC_SAMPLES_PER_FRAME;
  const audioMovieDuration90k = Math.max(
    1,
    Math.round((audioMediaDuration * TIMESCALE_90K) / config.sampleRate),
  );
  const stbl = makeBox(
    "stbl",
    makeStsd(makeMp4a(config)),
    makePairTableBox(
      "stts",
      samples.map(() => AAC_SAMPLES_PER_FRAME),
    ),
    makeStsc(samples.length),
    makeStsz(samples.map((sample) => sample.data.byteLength)),
    makeStco(chunkOffset),
  );
  const smhd = makeFullBox("smhd", 0, 0, new Uint8Array(4));
  const minf = makeBox("minf", smhd, makeDinf(), stbl);
  const mdia = makeBox(
    "mdia",
    makeMdhd(config.sampleRate, audioMediaDuration),
    makeHdlr("soun", "SoundHandler"),
    minf,
  );
  return makeBox(
    "trak",
    makeTkhd(2, audioMovieDuration90k, 0, 0, 0x0100),
    mdia,
  );
}

function buildMoov(
  timeline: TrimmedTimeline,
  sps: Uint8Array,
  pps: Uint8Array,
  spsInfo: SpsDimensions,
  videoChunkOffset: number,
  audioChunkOffset: number,
): Uint8Array<ArrayBuffer> {
  const hasAudio = timeline.audioConfig !== null && timeline.audio.length > 0;
  const mvhd = makeMvhd(timeline.presentationDuration90k, hasAudio ? 3 : 2);
  const videoTrak = makeVideoTrak(
    timeline,
    sps,
    pps,
    spsInfo,
    videoChunkOffset,
  );
  if (hasAudio && timeline.audioConfig) {
    const audioTrak = makeAudioTrak(
      timeline.audio,
      timeline.audioConfig,
      audioChunkOffset,
    );
    return makeBox("moov", mvhd, videoTrak, audioTrak);
  }
  return makeBox("moov", mvhd, videoTrak);
}

function hexByte(value: number): string {
  return value.toString(16).padStart(2, "0");
}

export function remuxSegmentsToMp4(
  segments: readonly RecordedSegment[],
  trimStartS?: number,
  trimEndS?: number,
): RemuxResult | null {
  if (segments.length === 0) return null;
  const stitched = stitchSegments(segments);
  if (stitched.video.length === 0 || !stitched.sps || !stitched.pps) {
    return null;
  }

  const spsInfo = parseSpsDimensions(stitched.sps);
  if (spsInfo.width <= 0 || spsInfo.height <= 0) return null;

  const timeline = trimTimeline(
    stitched.video,
    stitched.audio,
    trimStartS,
    trimEndS,
  );
  const ftyp = makeFtyp();
  const placeholderMoov = buildMoov(
    timeline,
    stitched.sps,
    stitched.pps,
    spsInfo,
    0,
    0,
  );

  let totalVideoBytes = 0;
  for (const sample of timeline.video)
    totalVideoBytes += sample.data.byteLength;
  let totalAudioBytes = 0;
  for (const sample of timeline.audio)
    totalAudioBytes += sample.data.byteLength;

  const videoChunkOffset = ftyp.byteLength + placeholderMoov.byteLength + 8;
  const audioChunkOffset = videoChunkOffset + totalVideoBytes;
  const moov = buildMoov(
    timeline,
    stitched.sps,
    stitched.pps,
    spsInfo,
    videoChunkOffset,
    audioChunkOffset,
  );

  const mdatSize = 8 + totalVideoBytes + totalAudioBytes;
  const mdatHeader = new Uint8Array(8);
  new DataView(mdatHeader.buffer).setUint32(0, mdatSize);
  writeAscii(mdatHeader, 4, "mdat");

  const bytes = new Uint8Array(ftyp.byteLength + moov.byteLength + mdatSize);
  let cursor = 0;
  bytes.set(ftyp, cursor);
  cursor += ftyp.byteLength;
  bytes.set(moov, cursor);
  cursor += moov.byteLength;
  bytes.set(mdatHeader, cursor);
  cursor += 8;
  for (const sample of timeline.video) {
    bytes.set(sample.data, cursor);
    cursor += sample.data.byteLength;
  }
  for (const sample of timeline.audio) {
    bytes.set(sample.data, cursor);
    cursor += sample.data.byteLength;
  }

  const codec = `avc1.${hexByte(spsInfo.profileIdc)}${hexByte(spsInfo.profileCompat)}${hexByte(spsInfo.levelIdc)}`;

  return {
    bytes,
    blob: new Blob([bytes], { type: "video/mp4" }),
    width: spsInfo.width,
    height: spsInfo.height,
    durationS: timeline.presentationDuration90k / TIMESCALE_90K,
    sampleCount: timeline.video.length,
    hasAudio: timeline.audioConfig !== null && timeline.audio.length > 0,
    codec,
  };
}
