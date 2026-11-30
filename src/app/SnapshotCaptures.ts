import { Command, Subscription } from "@effect/ui";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";

import type {
  SnapshotDemand,
  SnapshotQueue,
} from "../components/snapshotQueue";
import type { Camera } from "../domain/types";

type Held = {
  key: string;
  ids: readonly string[];
  holders: number;
  scope: Scope.Closeable;
  ready: Deferred.Deferred<SnapshotQueue>;
  queue: SnapshotQueue | null;
};

const NOTHING: SnapshotDemand = { kind: "none" };
const EVERYTHING: SnapshotDemand = { kind: "all" };

export const keyOf = (cameras: readonly Camera[]) =>
  cameras.map((camera) => camera.id).join(",");

const INTENT_LASTS_MS = 500;

const OPENER_RETRY_MS = 1000;

const opener = Effect.tryPromise(() => import("./openSnapshotQueue")).pipe(
  Effect.retry({ times: 2, schedule: Schedule.spaced(OPENER_RETRY_MS) }),
);

function makeCaptures(layerScope: Scope.Scope) {
  let held: Held | null = null;
  let priority: readonly string[] | null = null;
  let intent = 0;
  let walls = 0;
  let players = 0;

  const effective = (): SnapshotDemand =>
    players > 0 ? NOTHING : walls > 0 || intent > 0 ? EVERYTHING : NOTHING;

  const queue = () => held?.queue ?? null;

  const apply = Effect.suspend(
    () => queue()?.demand(effective()) ?? Effect.void,
  );

  const build = (entry: Held, cameras: readonly Camera[], old: Held | null) =>
    Effect.gen(function* () {
      if (old) yield* Scope.close(old.scope, Exit.void);
      const { openSnapshotQueue } = yield* opener;
      const opened = yield* openSnapshotQueue(
        cameras,
        () => (held === entry ? effective() : NOTHING),
        () => priority,
      ).pipe(Scope.provide(entry.scope));
      entry.queue = opened;
      yield* opened.refreshStale;
      yield* Deferred.succeed(entry.ready, opened);
    }).pipe(
      Effect.catch(() =>
        Effect.suspend(() => {
          if (held === entry) held = null;
          return Scope.close(entry.scope, Exit.void);
        }),
      ),
    );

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
          ids: cameras.map((camera) => camera.id),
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
    intend: Effect.suspend(() => {
      if (walls > 0) return Effect.void;
      const mine = ++intent;
      const expire = Effect.sleep(INTENT_LASTS_MS).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (intent !== mine) return Effect.void;
            intent = 0;
            return apply;
          }),
        ),
      );
      const current = queue();
      priority = held ? held.ids : priority;
      return (
        current && held ? current.prioritize(held.ids) : Effect.void
      ).pipe(
        Effect.andThen(apply),
        Effect.andThen(Effect.forkIn(expire, layerScope)),
        Effect.asVoid,
      );
    }),
    wallOpen: counted((delta) => {
      walls += delta;
      intent = 0;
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

export const holding = (cameras: readonly Camera[]) =>
  Effect.gen(function* () {
    const captures = yield* SnapshotCaptures;
    const key = keyOf(cameras);
    return yield* Effect.acquireRelease(captures.hold(cameras), () =>
      captures.release(key),
    );
  });

export const holdSnapshots = (
  cameras: readonly Camera[],
  whenIdle: Effect.Effect<void>,
) =>
  Subscription.make("hold-snapshots", keyOf(cameras), () =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* whenIdle;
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

export class StartWallCaptures extends Command.Service<StartWallCaptures>()(
  "wall/StartWallCaptures",
  { args: {}, success: Schema.Void },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const captures = yield* SnapshotCaptures;
      return () => captures.intend;
    }),
  );
}

export const SnapshotLayer = StartWallCaptures.layer.pipe(
  Layer.provideMerge(SnapshotCaptures.layer),
);
