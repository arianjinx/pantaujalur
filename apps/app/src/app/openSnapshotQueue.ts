import { Effect } from "effect";

import { captureFrame } from "../components/captureFrame";
import {
  loadFailures,
  loadFrames,
  saveFailure,
  saveFrame,
} from "../components/frameStore";
import {
  makeSnapshotQueue,
  type SnapshotDemand,
} from "../components/snapshotQueue";
import type { Camera } from "../domain/types";

export const openSnapshotQueue = (
  cameras: readonly Camera[],
  demand: () => SnapshotDemand,
  order: () => readonly string[] | null,
) =>
  Effect.gen(function* () {
    const cached = yield* loadFrames(cameras.map((c) => c.id));
    const queue = yield* makeSnapshotQueue({
      cameras,
      cached,
      failures: loadFailures(),
      capture: captureFrame,
      demand: { kind: "none" },
      persist: saveFrame,
      persistFailure: saveFailure,
    });
    const priority = order();
    if (priority) yield* queue.prioritize(priority);
    yield* queue.demand(demand());
    return queue;
  });
