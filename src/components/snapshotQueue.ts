import { Clock, Effect, Exit, Scope, Stream } from "effect";
import * as Queue from "effect/Queue";

import type { Camera } from "#/domain/types";

import type { StoredFrame } from "./frameStore";

export type Frame = {
  url: string;
  capturedAt: Date;
  endedAt?: Date | undefined;
};

export type Snapshot =
  | { kind: "pending"; previous?: Frame }
  | { kind: "capturing"; previous?: Frame }
  | { kind: "captured"; frame: Frame }
  | { kind: "offline"; previous?: Frame; at: Date };

export type Snapshots = ReadonlyMap<string, Snapshot>;

export type CaptureFn = (
  camera: Camera,
  signal: AbortSignal,
) => Promise<StoredFrame>;

export type CaptureEffect = (
  camera: Camera,
) => Effect.Effect<StoredFrame, unknown>;

export class CameraOffline extends Error {}

export const MAX_CONCURRENT_CAPTURES = 3;

export const STALE_AFTER_MS = 15 * 60_000;

export const RECHECK_AFTER_MS = 5 * 60_000;

export const FRAME_EXPIRES_AFTER_MS = 60 * 60_000;

export function isStale(at: Date, now: number) {
  return now - at.getTime() > STALE_AFTER_MS;
}

export function isExpired(capturedAt: Date, now: number) {
  return now - capturedAt.getTime() > FRAME_EXPIRES_AFTER_MS;
}

function frameIsDue(frame: Pick<Frame, "capturedAt" | "endedAt">, now: number) {
  const age = now - frame.capturedAt.getTime();
  return age > (frame.endedAt ? RECHECK_AFTER_MS : STALE_AFTER_MS);
}

function failureIsDue(at: Date, now: number) {
  return now - at.getTime() > RECHECK_AFTER_MS;
}

type Urls = Pick<typeof URL, "createObjectURL" | "revokeObjectURL">;

export type SnapshotQueueOptions = {
  cameras: readonly Camera[];
  cached?: ReadonlyMap<string, StoredFrame>;
  failures?: ReadonlyMap<string, Date>;
  capture: CaptureEffect;
  persist?: (cameraId: string, frame: StoredFrame) => void;
  persistFailure?: (cameraId: string, at: Date | null) => void;
  now?: () => number;
  urls?: Urls;
};

export interface SnapshotQueue {
  readonly snapshots: () => Snapshots;
  readonly subscribe: (listener: () => void) => () => void;
  readonly changes: Stream.Stream<Snapshots>;
  readonly prioritize: (order: readonly string[]) => Effect.Effect<void>;
  readonly refresh: (id: string) => Effect.Effect<void>;
  readonly refreshAll: Effect.Effect<void>;
  readonly refreshStale: Effect.Effect<void>;
}

export const makeSnapshotQueue = Effect.fnUntraced(function* ({
  cameras,
  cached = new Map(),
  failures = new Map(),
  capture,
  persist = () => {},
  persistFailure = () => {},
  now: nowOption,
  urls = URL,
}: SnapshotQueueOptions) {
  const scope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const now = nowOption ?? (() => clock.currentTimeMillisUnsafe());
  const byId = new Map(cameras.map((camera) => [camera.id, camera]));
  const toFrame = ({ blob, capturedAt, endedAt }: StoredFrame): Frame => ({
    url: urls.createObjectURL(blob),
    capturedAt,
    ...(endedAt ? { endedAt } : {}),
  });
  const revoke = (frame: Frame) => urls.revokeObjectURL(frame.url);
  const withPrevious = (frame: Frame | undefined) =>
    frame ? { previous: frame } : {};

  let snapshots: Snapshots = new Map(
    cameras.map((camera): [string, Snapshot] => {
      const stored = cached.get(camera.id);
      const frame =
        stored && !isExpired(stored.capturedAt, now())
          ? toFrame(stored)
          : undefined;
      if (frame && !frameIsDue(frame, now()))
        return [camera.id, { kind: "captured", frame }];
      const failedAt = failures.get(camera.id);
      if (failedAt && !failureIsDue(failedAt, now()))
        return [
          camera.id,
          { kind: "offline", ...withPrevious(frame), at: failedAt },
        ];
      return [camera.id, { kind: "pending", ...withPrevious(frame) }];
    }),
  );
  let rank = new Map(cameras.map((camera, index) => [camera.id, index]));
  let urgent: string[] = [];
  const inFlight = new Set<string>();
  const listeners = new Set<() => void>();
  let closed = false;

  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      closed = true;
      inFlight.clear();
      for (const id of snapshots.keys()) {
        const frame = frameOf(id);
        if (frame) revoke(frame);
      }
      listeners.clear();
    }),
  );

  function frameOf(id: string): Frame | undefined {
    const snapshot = snapshots.get(id);
    return snapshot?.kind === "captured" ? snapshot.frame : snapshot?.previous;
  }

  function update(id: string, snapshot: Snapshot) {
    snapshots = new Map(snapshots).set(id, snapshot);
    for (const listener of listeners) listener();
  }

  function enqueue(id: string) {
    const kind = snapshots.get(id)?.kind;
    if (kind === undefined || kind === "pending" || kind === "capturing")
      return;
    update(id, { kind: "pending", ...withPrevious(frameOf(id)) });
  }

  function expire(id: string) {
    const snapshot = snapshots.get(id);
    if (
      snapshot === undefined ||
      snapshot.kind === "captured" ||
      !snapshot.previous ||
      !isExpired(snapshot.previous.capturedAt, now())
    )
      return;
    revoke(snapshot.previous);
    const { previous: _expired, ...rest } = snapshot;
    update(id, rest);
  }

  function next(): string | undefined {
    const isPending = (id: string) => snapshots.get(id)?.kind === "pending";
    urgent = urgent.filter(isPending);
    if (urgent.length > 0) return urgent[0];
    let best: string | undefined;
    for (const [id, snapshot] of snapshots)
      if (
        snapshot.kind === "pending" &&
        (best === undefined || (rank.get(id) ?? 0) < (rank.get(best) ?? 0))
      )
        best = id;
    return best;
  }

  const finish = (id: string, exit: Exit.Exit<StoredFrame, unknown>) =>
    Effect.suspend(() => {
      inFlight.delete(id);
      if (closed) return Effect.void;
      const previous = frameOf(id);
      if (Exit.isSuccess(exit)) {
        persist(id, exit.value);
        persistFailure(id, null);
        if (previous) revoke(previous);
        update(id, { kind: "captured", frame: toFrame(exit.value) });
      } else {
        const at = new Date(now());
        const offline = exit.cause.reasons.some(
          (reason) =>
            reason._tag === "Fail" && reason.error instanceof CameraOffline,
        );
        if (offline) persistFailure(id, at);
        update(id, { kind: "offline", ...withPrevious(previous), at });
      }
      return pump;
    });

  const start = (id: string) =>
    Effect.suspend(() => {
      const camera = byId.get(id);
      if (!camera) return Effect.void;
      inFlight.add(id);
      update(id, { kind: "capturing", ...withPrevious(frameOf(id)) });
      return Effect.forkIn(
        capture(camera).pipe(
          Effect.exit,
          Effect.flatMap((exit) => finish(id, exit)),
        ),
        scope,
        { startImmediately: true },
      );
    });

  const pump: Effect.Effect<void> = Effect.suspend(() => {
    if (closed || inFlight.size >= MAX_CONCURRENT_CAPTURES) return Effect.void;
    const id = next();
    if (id === undefined) return Effect.void;
    return Effect.andThen(start(id), pump);
  });

  yield* pump;

  const changes = Stream.callback<Snapshots>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const push = () => Queue.offerUnsafe(queue, snapshots);
        listeners.add(push);
        push();
        return push;
      }),
      (push) => Effect.sync(() => listeners.delete(push)),
    ),
  );

  const queue: SnapshotQueue = {
    snapshots: () => snapshots,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changes,
    prioritize: (order) =>
      Effect.sync(() => {
        rank = new Map(order.map((id, index) => [id, index]));
        for (const id of byId.keys())
          if (!rank.has(id)) rank.set(id, rank.size);
      }),
    refresh: (id) =>
      Effect.suspend(() => {
        if (closed) return Effect.void;
        enqueue(id);
        if (snapshots.get(id)?.kind === "pending")
          urgent = [id, ...urgent.filter((u) => u !== id)];
        return pump;
      }),
    refreshAll: Effect.suspend(() => {
      if (closed) return Effect.void;
      for (const id of byId.keys()) enqueue(id);
      return pump;
    }),
    refreshStale: Effect.suspend(() => {
      if (closed) return Effect.void;
      for (const [id, snapshot] of snapshots)
        if (
          (snapshot.kind === "captured" && frameIsDue(snapshot.frame, now())) ||
          (snapshot.kind === "offline" && failureIsDue(snapshot.at, now()))
        )
          enqueue(id);
      for (const id of byId.keys()) expire(id);
      return pump;
    }),
  };
  return queue;
});

export function createSnapshotQueue({
  capture,
  ...options
}: Omit<SnapshotQueueOptions, "capture"> & { capture: CaptureFn }) {
  const scope = Effect.runSync(Scope.make());
  const queue = Effect.runSync(
    makeSnapshotQueue({
      ...options,
      capture: (camera) =>
        Effect.tryPromise({
          try: (signal) => capture(camera, signal),
          catch: (error) => error,
        }),
    }).pipe(Scope.provide(scope)),
  );
  return {
    getSnapshots: queue.snapshots,
    subscribe: queue.subscribe,
    prioritize: (order: readonly string[]) =>
      Effect.runSync(queue.prioritize(order)),
    refresh: (id: string) => Effect.runSync(queue.refresh(id)),
    refreshAll: () => Effect.runSync(queue.refreshAll),
    refreshStale: () => Effect.runSync(queue.refreshStale),
    dispose: () => {
      Effect.runFork(Scope.close(scope, Exit.void));
    },
  };
}

export function capturePriority(
  ids: readonly string[],
  pageSize: number,
  activePage: number,
): string[] {
  const start = activePage * pageSize;
  const earlier: string[] = [];
  for (let page = activePage - 1; page >= 0; page--)
    earlier.push(...ids.slice(page * pageSize, (page + 1) * pageSize));
  return [...ids.slice(start), ...earlier];
}
