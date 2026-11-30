import { Command, Subscription } from "@effect/ui";
import { Effect, Layer, Schema, Stream } from "effect";

import type { Snapshot, Snapshots } from "../components/snapshotQueue";
import type { Camera } from "../domain/types";
import { holding, keyOf, SnapshotCaptures } from "./SnapshotCaptures";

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

export const WallSnapshotLayer = Layer.mergeAll(
  RefreshSnapshot.layer,
  RefreshAllSnapshots.layer,
  RefreshStaleSnapshots.layer,
  PrioritizeSnapshots.layer,
);
