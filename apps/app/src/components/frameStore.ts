import { Clock, Effect } from "effect";

import { isExpired } from "./snapshotQueue";

export type StoredFrame = {
  blob: Blob;
  capturedAt: Date;
  endedAt?: Date | undefined;
};

type FrameRecord = StoredFrame & { cameraId: string };

const DB_NAME = "pantaujalur";
const STORE = "frames";

const memory = new Map<string, StoredFrame>();
let database: IDBDatabase | null = null;

async function open(): Promise<IDBDatabase> {
  if (database) return database;
  const request = indexedDB.open(DB_NAME, 1);
  request.onupgradeneeded = () =>
    request.result.createObjectStore(STORE, { keyPath: "cameraId" });
  database = await settle(request);
  return database;
}

function settle<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readRecords(cameraIds: readonly string[]) {
  const store = (await open())
    .transaction(STORE, "readonly")
    .objectStore(STORE);
  return Promise.all(
    cameraIds.map((id) => settle<FrameRecord | undefined>(store.get(id))),
  );
}

export const loadFrames = (cameraIds: readonly string[]) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const records = yield* Effect.tryPromise(() => readRecords(cameraIds)).pipe(
      Effect.orElseSucceed(() => []),
    );
    const frames = new Map<string, StoredFrame>();
    for (const record of records)
      if (record)
        frames.set(record.cameraId, {
          blob: record.blob,
          capturedAt: record.capturedAt,
          ...(record.endedAt ? { endedAt: record.endedAt } : {}),
        });
    for (const [id, frame] of memory) {
      const stored = frames.get(id);
      if (
        cameraIds.includes(id) &&
        (!stored || stored.capturedAt < frame.capturedAt)
      )
        frames.set(id, frame);
    }
    for (const [id, frame] of frames)
      if (isExpired(frame.capturedAt, now)) frames.delete(id);
    return frames;
  });

export function saveFrame(cameraId: string, frame: StoredFrame) {
  memory.set(cameraId, frame);
  const record: FrameRecord = { cameraId, ...frame };
  Effect.runFork(
    Effect.tryPromise(async () => {
      await settle(
        (await open())
          .transaction(STORE, "readwrite")
          .objectStore(STORE)
          .put(record),
      );
    }).pipe(Effect.ignore),
  );
}

const FAILURES_KEY = "pantaujalur:offline";

export function loadFailures(): Map<string, Date> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(FAILURES_KEY) ?? "{}");
    if (typeof raw !== "object" || raw === null) return new Map();
    return new Map(
      Object.entries(raw)
        .filter(
          (entry): entry is [string, number] => typeof entry[1] === "number",
        )
        .map(([id, at]) => [id, new Date(at)]),
    );
  } catch {
    return new Map();
  }
}

export function saveFailure(cameraId: string, at: Date | null): void {
  try {
    const failures = Object.fromEntries(
      [...loadFailures()].map(([id, date]) => [id, date.getTime()]),
    );
    if (at) failures[cameraId] = at.getTime();
    else delete failures[cameraId];
    localStorage.setItem(FAILURES_KEY, JSON.stringify(failures));
  } catch {
    return;
  }
}
