const PACKET = 188;
const SYNC_BYTE = 0x47;
const PAT_PID = 0;
const H264_STREAM_TYPE = 0x1b;
const NAL_IDR = 5;
const NAL_SPS = 7;
const NAL_PPS = 8;

export type Keyframe = { codec: string; data: Uint8Array };

export class KeyframeUnavailable extends Error {}

export function nalTypes(unit: Uint8Array): number[] {
  return nalStarts(unit).map((start) => unit[start] & 0x1f);
}

function nalStarts(unit: Uint8Array): number[] {
  const starts: number[] = [];
  for (let i = 0; i + 3 < unit.length; i++)
    if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  return starts;
}

function nalUnits(unit: Uint8Array): Uint8Array[] {
  const starts = nalStarts(unit);
  return starts.map((start, index) => {
    let end = index + 1 < starts.length ? starts[index + 1] - 3 : unit.length;
    while (end > start && unit[end - 1] === 0) end--;
    return unit.subarray(start, end);
  });
}

function hex(byte: number) {
  return byte.toString(16).padStart(2, "0");
}

function annexB(nals: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(
    nals.reduce((sum, nal) => sum + 4 + nal.length, 0),
  );
  let offset = 0;
  for (const nal of nals) {
    out.set([0, 0, 0, 1], offset);
    out.set(nal, offset + 4);
    offset += 4 + nal.length;
  }
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function createKeyframeReader() {
  let pending = new Uint8Array(0);
  let pmtPid = -1;
  let videoPid = -1;
  let unit: Uint8Array[] | null = null;
  let unitBytes = 0;
  let unitExpected = 0;
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  let found: Keyframe | null = null;

  function finishUnit() {
    if (!unit) return;
    const nals = nalUnits(concat(unit));
    unit = null;
    for (const nal of nals) {
      const type = nal[0] & 0x1f;
      if (type === NAL_SPS) sps = nal;
      if (type === NAL_PPS) pps = nal;
    }
    if (!sps || !pps || !nals.some((nal) => (nal[0] & 0x1f) === NAL_IDR))
      return;
    const types = nals.map((nal) => nal[0] & 0x1f);
    const parameters = [
      ...(types.includes(NAL_SPS) ? [] : [sps]),
      ...(types.includes(NAL_PPS) ? [] : [pps]),
    ];
    found = {
      codec: `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`,
      data: annexB([...parameters, ...nals]),
    };
  }

  function readPat(bytes: Uint8Array, start: number, end: number) {
    const table = start + 1 + bytes[start];
    const sectionEnd = Math.min(
      end,
      table + 3 + (((bytes[table + 1] & 0x0f) << 8) | bytes[table + 2]) - 4,
    );
    for (let entry = table + 8; entry + 4 <= sectionEnd; entry += 4) {
      const program = (bytes[entry] << 8) | bytes[entry + 1];
      if (program !== 0) {
        pmtPid = ((bytes[entry + 2] & 0x1f) << 8) | bytes[entry + 3];
        return;
      }
    }
  }

  function readPmt(bytes: Uint8Array, start: number, end: number) {
    const table = start + 1 + bytes[start];
    const sectionEnd = Math.min(
      end,
      table + 3 + (((bytes[table + 1] & 0x0f) << 8) | bytes[table + 2]) - 4,
    );
    const programInfo = ((bytes[table + 10] & 0x0f) << 8) | bytes[table + 11];
    for (let entry = table + 12 + programInfo; entry + 5 <= sectionEnd;) {
      const pid = ((bytes[entry + 1] & 0x1f) << 8) | bytes[entry + 2];
      if (bytes[entry] === H264_STREAM_TYPE) {
        videoPid = pid;
        return;
      }
      entry += 5 + (((bytes[entry + 3] & 0x0f) << 8) | bytes[entry + 4]);
    }
  }

  function readPacket(bytes: Uint8Array, offset: number) {
    const end = offset + PACKET;
    const unitStart = (bytes[offset + 1] & 0x40) !== 0;
    const pid = ((bytes[offset + 1] & 0x1f) << 8) | bytes[offset + 2];
    const adaptation = (bytes[offset + 3] >> 4) & 0x03;
    let payload = offset + 4;
    if (adaptation & 0x02) payload += 1 + bytes[payload];
    if (!(adaptation & 0x01) || payload >= end) return;

    if (pid === PAT_PID && unitStart) return readPat(bytes, payload, end);
    if (pid === pmtPid && unitStart) return readPmt(bytes, payload, end);
    if (pid !== videoPid) return;

    if (unitStart) {
      finishUnit();
      if (found) return;
      const isPes =
        bytes[payload] === 0 &&
        bytes[payload + 1] === 0 &&
        bytes[payload + 2] === 1;
      if (!isPes) return;
      const pesLength = (bytes[payload + 4] << 8) | bytes[payload + 5];
      const headerLength = bytes[payload + 8];
      unit = [];
      unitBytes = 0;
      unitExpected = pesLength === 0 ? 0 : pesLength - 3 - headerLength;
      payload += 9 + headerLength;
    }
    if (!unit || payload >= end) return;
    const chunk = bytes.subarray(payload, end);
    unit.push(chunk);
    unitBytes += chunk.length;
    if (unitExpected > 0 && unitBytes >= unitExpected) finishUnit();
  }

  return {
    push(chunk: Uint8Array): Keyframe | null {
      const bytes = pending.length > 0 ? concat([pending, chunk]) : chunk;
      let offset = 0;
      while (!found && offset + PACKET <= bytes.length) {
        if (bytes[offset] !== SYNC_BYTE) {
          offset++;
          continue;
        }
        readPacket(bytes, offset);
        offset += PACKET;
      }
      pending = found ? new Uint8Array(0) : bytes.slice(offset);
      return found;
    },
    end(): Keyframe {
      finishUnit();
      if (!found) throw new KeyframeUnavailable("The segment has no keyframe");
      return found;
    },
  };
}

export async function readKeyframe(
  body: ReadableStream<Uint8Array>,
): Promise<Keyframe> {
  const reader = createKeyframeReader();
  const source = body.getReader();
  try {
    for (;;) {
      const { done, value } = await source.read();
      if (done) return reader.end();
      const keyframe = reader.push(value);
      if (keyframe) return keyframe;
    }
  } finally {
    void source.cancel().catch(() => {});
  }
}
