import { Command, Subscription } from "@effect/ui";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Schema,
  Scope,
  Stream,
} from "effect";

import type {
  Snapshot,
  SnapshotDemand,
  SnapshotQueue,
  Snapshots,
} from "../components/snapshotQueue";
import type { Camera } from "../domain/types";
import { currentPageSize } from "./wallLayout";

export const TileFrame = Schema.Struct({
  url: Schema.String,
  capturedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
});
export type TileFrame = typeof TileFrame.Type;

export const TileSnapshot = Schema.Struct({
  kind: Schema.Literals(["pending", "capturing", "captured", "offline"]),
  frame: Schema.NullOr(TileFrame),
});
export type TileSnapshot = typeof TileSnapshot.Type;

export const TileSnapshots = Schema.Record(Schema.String, TileSnapshot);
export type TileSnapshots = typeof TileSnapshots.Type;

function tile(snapshot: Snapshot): TileSnapshot {
  const frame =
    snapshot.kind === "captured" ? snapshot.frame : snapshot.previous;
  return {
    kind: snapshot.kind,
    frame: frame
      ? {
          url: frame.url,
          capturedAt: frame.capturedAt.getTime(),
          endedAt: frame.endedAt?.getTime() ?? null,
        }
      : null,
  };
}

export function tiles(snapshots: Snapshots): TileSnapshots {
  return Object.fromEntries(
    [...snapshots].map(([id, snapshot]) => [id, tile(snapshot)]),
  );
}

type Held = {
  key: string;
  holders: number;
  scope: Scope.Closeable;
  ready: Deferred.Deferred<SnapshotQueue>;
  queue: SnapshotQueue | null;
};

const NOTHING: SnapshotDemand = { kind: "none" };
const EVERYTHING: SnapshotDemand = { kind: "all" };

const keyOf = (cameras: readonly Camera[]) =>
  cameras.map((camera) => camera.id).join(",");

const loadOpener = () => import("./openSnapshotQueue");

function makeCaptures(layerScope: Scope.Scope) {
  let held: Held | null = null;
  let priority: readonly string[] | null = null;
  let prewarm: SnapshotDemand = NOTHING;
  let walls = 0;
  let players = 0;

  const effective = (): SnapshotDemand =>
    players > 0 ? NOTHING : walls > 0 ? EVERYTHING : prewarm;

  const queue = () => held?.queue ?? null;

  const apply = Effect.suspend(() => {
    const current = queue();
    if (!current) return Effect.void;
    return players > 0 ? current.pause : current.demand(effective());
  });

  const build = (entry: Held, cameras: readonly Camera[], old: Held | null) =>
    Effect.gen(function* () {
      if (old) yield* Scope.close(old.scope, Exit.void);
      const { openSnapshotQueue } = yield* Effect.promise(loadOpener);
      const opened = yield* openSnapshotQueue(
        cameras,
        () => (held === entry ? effective() : NOTHING),
        () => priority,
      ).pipe(Scope.provide(entry.scope));
      entry.queue = opened;
      yield* opened.refreshStale;
      yield* Deferred.succeed(entry.ready, opened);
    });

  const hold = (cameras: readonly Camera[]) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const key = keyOf(cameras);
        const entry = held?.key === key ? held : null;
        if (entry) {
          entry.holders++;
          return restore(Deferred.await(entry.ready));
        }
        const old = held;
        const fresh: Held = {
          key,
          holders: 1,
          scope: Scope.makeUnsafe(),
          ready: Deferred.makeUnsafe<SnapshotQueue>(),
          queue: null,
        };
        held = fresh;
        return Effect.forkIn(build(fresh, cameras, old), layerScope).pipe(
          Effect.andThen(restore(Deferred.await(fresh.ready))),
        );
      }),
    );

  const release = (key: string) =>
    Effect.suspend(() => {
      const entry = held;
      if (entry?.key !== key) return Effect.void;
      entry.holders--;
      if (entry.holders > 0) return Effect.void;
      held = null;
      return Scope.close(entry.scope, Exit.void);
    });

  const counted = (change: (delta: number) => void) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        change(1);
        return apply;
      }),
      () =>
        Effect.suspend(() => {
          change(-1);
          return apply;
        }),
    );

  const close = Effect.suspend(() => {
    const entry = held;
    held = null;
    return entry ? Scope.close(entry.scope, Exit.void) : Effect.void;
  });

  return {
    queue,
    close,
    hold,
    release,
    prioritize: (order: readonly string[]) =>
      Effect.suspend(() => {
        priority = order;
        return queue()?.prioritize(order) ?? Effect.void;
      }),
    prewarm: (ids: readonly string[] | null) =>
      Effect.suspend(() => {
        prewarm = ids ? { kind: "ids", ids } : NOTHING;
        return apply;
      }),
    wallOpen: counted((delta) => {
      walls += delta;
    }),
    playerOpen: counted((delta) => {
      players += delta;
    }),
  };
}

export class SnapshotCaptures extends Context.Service<
  SnapshotCaptures,
  ReturnType<typeof makeCaptures>
>()("wall/SnapshotCaptures") {
  static readonly layer = Layer.effect(
    SnapshotCaptures,
    Effect.gen(function* () {
      const captures = makeCaptures(yield* Effect.scope);
      yield* Effect.addFinalizer(() => captures.close);
      return captures;
    }),
  );
}

const holding = (cameras: readonly Camera[]) =>
  Effect.gen(function* () {
    const captures = yield* SnapshotCaptures;
    const key = keyOf(cameras);
    return yield* Effect.acquireRelease(captures.hold(cameras), () =>
      captures.release(key),
    );
  });

function prewarmAllowed() {
  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean } }
  ).connection;
  return connection?.saveData !== true && document.visibilityState !== "hidden";
}

export const holdSnapshots = (
  cameras: readonly Camera[],
  whenIdle: Effect.Effect<void>,
) =>
  Subscription.make("hold-snapshots", keyOf(cameras), () =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* whenIdle;
        const captures = yield* SnapshotCaptures;
        const pageSize = currentPageSize();
        yield* Effect.acquireRelease(
          captures.prewarm(
            prewarmAllowed()
              ? cameras.slice(0, pageSize).map((camera) => camera.id)
              : null,
          ),
          () => captures.prewarm(null),
        );
        yield* holding(cameras);
        return Stream.never;
      }),
    ),
  );

export const pauseSnapshots = Subscription.make(
  "pause-snapshots",
  Stream.unwrap(
    Effect.gen(function* () {
      const captures = yield* SnapshotCaptures;
      yield* captures.playerOpen;
      return Stream.never;
    }),
  ),
);

export const watchSnapshots = <Msg>(
  cameras: readonly Camera[],
  toMessage: (snapshots: TileSnapshots) => Msg,
) =>
  Subscription.make("snapshots", keyOf(cameras), () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const captures = yield* SnapshotCaptures;
        yield* captures.wallOpen;
        const queue = yield* holding(cameras);
        yield* queue.refreshStale;
        return queue.changes.pipe(Stream.map((s) => toMessage(tiles(s))));
      }),
    ),
  );

export class RefreshSnapshot extends Command.Service<RefreshSnapshot>()(
  "wall/RefreshSnapshot",
  { args: { id: Schema.String }, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const captures = yield* SnapshotCaptures;
      return ({ id }) => captures.queue()?.refresh(id) ?? Effect.void;
    }),
  );
}

export class RefreshAllSnapshots extends Command.Service<RefreshAllSnapshots>()(
  "wall/RefreshAllSnapshots",
  { args: {}, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const captures = yield* SnapshotCaptures;
      return () => captures.queue()?.refreshAll ?? Effect.void;
    }),
  );
}

export class RefreshStaleSnapshots extends Command.Service<RefreshStaleSnapshots>()(
  "wall/RefreshStaleSnapshots",
  { args: {}, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const captures = yield* SnapshotCaptures;
      return () => captures.queue()?.refreshStale ?? Effect.void;
    }),
  );
}

export class PrioritizeSnapshots extends Command.Service<PrioritizeSnapshots>()(
  "wall/PrioritizeSnapshots",
  { args: { order: Schema.Array(Schema.String) }, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const captures = yield* SnapshotCaptures;
      return ({ order }) => captures.prioritize(order);
    }),
  );
}

export const SnapshotLayer = Layer.mergeAll(
  RefreshSnapshot.layer,
  RefreshAllSnapshots.layer,
  RefreshStaleSnapshots.layer,
  PrioritizeSnapshots.layer,
).pipe(Layer.provideMerge(SnapshotCaptures.layer));
