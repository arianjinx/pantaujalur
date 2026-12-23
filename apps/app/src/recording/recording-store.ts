import { Effect } from "effect";

import type { RecordingClip } from "./hls-recording";

const DB_NAME = "pantaujalur-recordings";
const DB_VERSION = 1;
const STORE = "clips";

const memory = new Map<string, RecordingClip>();
let database: IDBDatabase | null = null;

function settle<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  if (typeof indexedDB === "undefined")
    throw new Error("IndexedDB is unavailable");
  const request = indexedDB.open(DB_NAME, DB_VERSION);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains(STORE))
      db.createObjectStore(STORE, { keyPath: "id" });
  };
  const db = await settle(request);
  db.onclose = () => {
    if (database === db) database = null;
  };
  db.onversionchange = () => {
    db.close();
    if (database === db) database = null;
  };
  database = db;
  return db;
}

async function readAllFromDb(): Promise<RecordingClip[]> {
  const db = await openDatabase();
  const store = db.transaction(STORE, "readonly").objectStore(STORE);
  return settle<RecordingClip[]>(store.getAll());
}

async function readOneFromDb(id: string): Promise<RecordingClip | null> {
  const db = await openDatabase();
  const store = db.transaction(STORE, "readonly").objectStore(STORE);
  const clip = await settle<RecordingClip | undefined>(store.get(id));
  return clip ?? null;
}

async function writeToDb(clip: RecordingClip): Promise<void> {
  const db = await openDatabase();
  const store = db.transaction(STORE, "readwrite").objectStore(STORE);
  await settle(store.put(clip));
}

async function removeFromDb(id: string): Promise<void> {
  const db = await openDatabase();
  const store = db.transaction(STORE, "readwrite").objectStore(STORE);
  await settle(store.delete(id));
}

export const loadAllClips = (): Effect.Effect<readonly RecordingClip[]> =>
  Effect.gen(function* () {
    const stored = yield* Effect.tryPromise(() => readAllFromDb()).pipe(
      Effect.orElseSucceed((): RecordingClip[] => []),
    );
    const merged = new Map<string, RecordingClip>();
    for (const clip of stored) merged.set(clip.id, clip);
    for (const [id, clip] of memory) merged.set(id, clip);
    return [...merged.values()].sort((a, b) => b.startedAt - a.startedAt);
  });

export const loadClip = (id: string): Effect.Effect<RecordingClip | null> =>
  Effect.gen(function* () {
    const cached = memory.get(id);
    if (cached) return cached;
    return yield* Effect.tryPromise(() => readOneFromDb(id)).pipe(
      Effect.orElseSucceed(() => null),
    );
  });

export const saveClip = (clip: RecordingClip): Effect.Effect<void> =>
  Effect.tryPromise(() => writeToDb(clip)).pipe(
    Effect.tap(() => Effect.sync(() => memory.delete(clip.id))),
    Effect.catch(() => Effect.sync(() => void memory.set(clip.id, clip))),
  );

export const deleteClip = (id: string): Effect.Effect<void> =>
  Effect.sync(() => {
    memory.delete(id);
  }).pipe(
    Effect.andThen(
      Effect.tryPromise(() => removeFromDb(id)).pipe(Effect.ignore),
    ),
  );
