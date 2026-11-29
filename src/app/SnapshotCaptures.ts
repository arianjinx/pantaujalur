import { Command, Subscription } from "@effect/ui";
import { Context, Effect, Layer, Schema, Stream } from "effect";

import { captureFrame } from "../components/captureFrame";
import {
  loadFailures,
  loadFrames,
  saveFailure,
  saveFrame,
} from "../components/frameStore";
import {
  makeSnapshotQueue,
  type Snapshot,
  type SnapshotQueue,
  type Snapshots,
} from "../components/snapshotQueue";
import type { Camera } from "../domain/types";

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

export class SnapshotCaptures extends Context.Service<
  SnapshotCaptures,
  {
    current: SnapshotQueue | null;
    priority: readonly string[] | null;
  }
>()("wall/SnapshotCaptures") {
  static readonly layer = Layer.sync(SnapshotCaptures, () => ({
    current: null,
    priority: null,
  }));
}

export const watchSnapshots = <Msg>(
  cameras: readonly Camera[],
  toMessage: (snapshots: TileSnapshots) => Msg,
) =>
  Subscription.make(
    "snapshots",
    cameras.map((camera) => camera.id).join(","),
    () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const captures = yield* SnapshotCaptures;
          const cached = yield* loadFrames(cameras.map((c) => c.id));
          const queue = yield* makeSnapshotQueue({
            cameras,
            cached,
            failures: loadFailures(),
            capture: captureFrame,
            persist: saveFrame,
            persistFailure: saveFailure,
          });
          captures.current = queue;
          if (captures.priority) yield* queue.prioritize(captures.priority);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (captures.current === queue) captures.current = null;
            }),
          );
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
      return ({ id }) => captures.current?.refresh(id) ?? Effect.void;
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
      return () => captures.current?.refreshAll ?? Effect.void;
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
      return () => captures.current?.refreshStale ?? Effect.void;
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
      return ({ order }) =>
        Effect.suspend(() => {
          captures.priority = order;
          return captures.current?.prioritize(order) ?? Effect.void;
        });
    }),
  );
}

export const SnapshotLayer = Layer.mergeAll(
  RefreshSnapshot.layer,
  RefreshAllSnapshots.layer,
  RefreshStaleSnapshots.layer,
  PrioritizeSnapshots.layer,
).pipe(Layer.provideMerge(SnapshotCaptures.layer));
