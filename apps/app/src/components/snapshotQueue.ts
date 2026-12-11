import { type Cause, Clock, Effect, Exit, Scope, Stream } from "effect";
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

export type CaptureOptions = { readonly fresh: boolean };

export type CaptureFn = (
  camera: Camera,
  signal: AbortSignal,
  options: CaptureOptions,
) => Promise<StoredFrame>;

export type CaptureEffect = (
  camera: Camera,
  options: CaptureOptions,
) => Effect.Effect<StoredFrame, unknown>;

export type SnapshotDemand =
  | { readonly kind: "none" }
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | { readonly kind: "all" };

export const DEMAND_NONE: SnapshotDemand = { kind: "none" };

export const DEMAND_ALL: SnapshotDemand = { kind: "all" };

export function demandOf(ids: readonly string[]): SnapshotDemand {
  return { kind: "ids", ids };
}

export class CameraOffline extends Error {}

export const MAX_CONCURRENT_CAPTURES = 3;

export const RETRY_DELAYS_MS = [2_000, 5_000] as const;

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
  demand?: SnapshotDemand;
  persist?: (cameraId: string, frame: StoredFrame) => void;
  persistFailure?: (cameraId: string, at: Date | null) => void;
  now?: () => number;
  urls?: Urls;
  retryDelaysMs?: readonly number[];
};

export interface SnapshotQueue {
  readonly snapshots: () => Snapshots;
  readonly subscribe: (listener: () => void) => () => void;
  readonly changes: Stream.Stream<Snapshots>;
  readonly prioritize: (order: readonly string[]) => Effect.Effect<void>;
  readonly refresh: (id: string) => Effect.Effect<void>;
  readonly refreshAll: Effect.Effect<void>;
  readonly refreshStale: Effect.Effect<void>;
  readonly demand: (demand: SnapshotDemand) => Effect.Effect<void>;
}

export const makeSnapshotQueue = Effect.fnUntraced(function* ({
  cameras,
  cached = new Map(),
  failures = new Map(),
  capture,
  demand: initialDemand = DEMAND_ALL,
  persist = () => {},
  persistFailure = () => {},
  now: nowOption,
  urls = URL,
  retryDelaysMs = RETRY_DELAYS_MS,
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
  let demand = initialDemand;
  let demanded = demandedSet(demand);
  const asked = new Set<string>();
  const inFlight = new Set<string>();
  const failedTries = new Map<string, { count: number; fresh: boolean }>();
  const retryReady: string[] = [];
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
    const retry = retryReady.shift();
    if (retry !== undefined) return retry;
    if (demand.kind === "none") return undefined;
    const isPending = (id: string) => snapshots.get(id)?.kind === "pending";
    urgent = urgent.filter(isPending);
    if (urgent.length > 0) return urgent[0];
    let best: string | undefined;
    for (const [id, snapshot] of snapshots)
      if (
        snapshot.kind === "pending" &&
        (demanded === null || demanded.has(id)) &&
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
      const tries = failedTries.get(id) ?? { count: 0, fresh: false };
      failedTries.delete(id);
      const delayMs = retryDelaysMs[tries.count];
      if (
        Exit.isFailure(exit) &&
        delayMs !== undefined &&
        !isOffline(exit.cause)
      ) {
        failedTries.set(id, { ...tries, count: tries.count + 1 });
        return Effect.andThen(
          Effect.forkIn(
            Effect.sleep(delayMs).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  retryReady.push(id);
                  return pump;
                }),
              ),
            ),
            scope,
            { startImmediately: true },
          ),
          pump,
        );
      }
      if (Exit.isSuccess(exit)) {
        persist(id, exit.value);
        persistFailure(id, null);
        if (previous) revoke(previous);
        update(id, { kind: "captured", frame: toFrame(exit.value) });
      } else {
        const at = new Date(now());
        if (isOffline(exit.cause)) persistFailure(id, at);
        update(id, { kind: "offline", ...withPrevious(previous), at });
      }
      return pump;
    });

  const start = (id: string) =>
    Effect.suspend(() => {
      const camera = byId.get(id);
      if (!camera) return Effect.void;
      inFlight.add(id);
      const retrying = failedTries.get(id);
      const fresh = retrying ? retrying.fresh : asked.delete(id);
      if (!retrying) failedTries.set(id, { count: 0, fresh });
      update(id, { kind: "capturing", ...withPrevious(frameOf(id)) });
      return Effect.forkIn(
        capture(camera, { fresh }).pipe(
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
        if (snapshots.get(id)?.kind === "pending") {
          asked.add(id);
          urgent = [id, ...urgent.filter((u) => u !== id)];
        }
        return pump;
      }),
    refreshAll: Effect.suspend(() => {
      if (closed) return Effect.void;
      for (const id of byId.keys()) {
        enqueue(id);
        if (snapshots.get(id)?.kind === "pending") asked.add(id);
      }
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
    demand: (next) =>
      Effect.suspend(() => {
        demand = next;
        demanded = demandedSet(next);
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
      capture: (camera, captureOptions) =>
        Effect.tryPromise({
          try: (signal) => capture(camera, signal, captureOptions),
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
    demand: (demand: SnapshotDemand) => Effect.runSync(queue.demand(demand)),
    dispose: () => {
      Effect.runFork(Scope.close(scope, Exit.void));
    },
  };
}

function isOffline(cause: Cause.Cause<unknown>) {
  return cause.reasons.some(
    (reason) => reason._tag === "Fail" && reason.error instanceof CameraOffline,
  );
}

function demandedSet(demand: SnapshotDemand): ReadonlySet<string> | null {
  return demand.kind === "ids" ? new Set(demand.ids) : null;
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
