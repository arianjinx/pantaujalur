import { describe, expect, test } from "bun:test";

import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";

import type { Camera } from "#/domain/types";

import type { StoredFrame } from "./frameStore";
import {
  CameraOffline,
  type CaptureOptions,
  capturePriority,
  createSnapshotQueue,
  DEMAND_ALL,
  DEMAND_NONE,
  demandOf,
  FRAME_EXPIRES_AFTER_MS,
  makeSnapshotQueue,
  RECHECK_AFTER_MS,
  RETRY_DELAYS_MS,
  type SnapshotDemand,
  STALE_AFTER_MS,
} from "./snapshotQueue";

const MINUTE = 60_000;

function cameras(count: number): Camera[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `cam-${i + 1}`,
    name: `Camera ${i + 1}`,
    streamId: String(i + 1),
    address: "",
    district: "KLOJEN",
    position: { lat: -7.97, lng: 112.63 },
  }));
}

type Call = {
  id: string;
  signal: AbortSignal;
  fresh: boolean;
  done: boolean;
  succeed: (endedAt?: Date) => StoredFrame;
  fail: () => void;
  failOffline: () => void;
};

function fakeCapture(clock: () => number) {
  const calls: Call[] = [];
  let running = 0;
  let maxRunning = 0;
  const capture = (
    camera: Camera,
    signal: AbortSignal,
    options: CaptureOptions,
  ) =>
    new Promise<StoredFrame>((resolve, reject) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      const settle = () => {
        running--;
        call.done = true;
      };
      signal.addEventListener("abort", () => {
        settle();
        reject(signal.reason);
      });
      const call: Call = {
        id: camera.id,
        signal,
        fresh: options.fresh,
        done: false,
        succeed: (endedAt?: Date) => {
          settle();
          const frame = {
            blob: new Blob([camera.id]),
            capturedAt: new Date(clock()),
            endedAt,
          };
          resolve(frame);
          return frame;
        },
        fail: () => {
          settle();
          reject(new Error("HTTP 502"));
        },
        failOffline: () => {
          settle();
          reject(new CameraOffline("HTTP 404"));
        },
      };
      calls.push(call);
    });
  return {
    capture,
    calls,
    ids: () => calls.map((c) => c.id),
    maxRunning: () => maxRunning,

    call(id: string): Call {
      const call = calls.filter((c) => c.id === id).pop();
      if (!call) throw new Error(`${id} was never captured`);
      return call;
    },

    open: () => calls.find((c) => !c.done),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(
  count: number,
  cached: Record<string, StoredFrame> = {},
  start = 100 * MINUTE,
  failures: Record<string, Date> = {},
  demand?: SnapshotDemand,
) {
  let clock = start;
  const fake = fakeCapture(() => clock);
  const revoked: string[] = [];
  const persisted: { id: string; frame: StoredFrame }[] = [];
  const failuresPersisted: { id: string; at: Date | null }[] = [];
  let urls = 0;
  const queue = createSnapshotQueue({
    cameras: cameras(count),
    cached: new Map(Object.entries(cached)),
    failures: new Map(Object.entries(failures)),
    capture: fake.capture,
    retryDelaysMs: [],
    ...(demand ? { demand } : {}),
    persist: (id, frame) => persisted.push({ id, frame }),
    persistFailure: (id, at) => failuresPersisted.push({ id, at }),
    now: () => clock,
    urls: {
      createObjectURL: () => `blob:${++urls}`,
      revokeObjectURL: (url) => revoked.push(url),
    },
  });
  const snapshot = (id: string) => queue.getSnapshots().get(id);

  const shown = (id: string) => {
    const s = snapshot(id);
    return s?.kind === "captured" ? s.frame : s?.previous;
  };
  const mustShow = (id: string) => {
    const frame = shown(id);
    if (!frame) throw new Error(`${id} shows no frame`);
    return frame;
  };
  return {
    fake,
    revoked,
    persisted,
    failuresPersisted,
    queue,
    shown,
    mustShow,
    kind: (id: string) => snapshot(id)?.kind,
    advance: (ms: number) => (clock += ms),
  };
}

const frameAt = (ms: number): StoredFrame => ({
  blob: new Blob(["cached"]),
  capturedAt: new Date(ms),
});

async function completeAll(fake: ReturnType<typeof fakeCapture>) {
  for (let next = fake.open(); next; next = fake.open()) {
    next.succeed();
    await flush();
  }
}

describe("createSnapshotQueue", () => {
  test("opening captures the first three cameras and queues the rest", () => {
    const { fake, kind } = setup(5);
    expect(fake.ids()).toEqual(["cam-1", "cam-2", "cam-3"]);
    expect(kind("cam-1")).toBe("capturing");
    expect(kind("cam-4")).toBe("pending");
  });

  test("never runs more than three captures, and captures every camera once", async () => {
    const { fake, queue } = setup(10);
    await completeAll(fake);
    expect(fake.maxRunning()).toBe(3);
    expect(new Set(fake.ids())).toEqual(new Set(cameras(10).map((c) => c.id)));
    expect(
      [...queue.getSnapshots().values()].every((s) => s.kind === "captured"),
    ).toBe(true);
    await flush();
    expect(fake.calls).toHaveLength(10);
  });

  test("a finished capture shows its frame, is persisted, and frees a slot", async () => {
    const { fake, kind, shown, persisted } = setup(5);
    const frame = fake.call("cam-2").succeed();
    await flush();
    expect(kind("cam-2")).toBe("captured");
    expect(shown("cam-2")?.capturedAt).toEqual(frame.capturedAt);
    expect(persisted).toEqual([{ id: "cam-2", frame }]);
    expect(fake.ids()).toEqual(["cam-1", "cam-2", "cam-3", "cam-4"]);
  });

  test("a failed capture shows offline, persists nothing, and the queue moves on", async () => {
    const { fake, kind, shown, persisted } = setup(4);
    fake.call("cam-1").fail();
    await flush();
    expect(kind("cam-1")).toBe("offline");
    expect(shown("cam-1")).toBeUndefined();
    expect(persisted).toEqual([]);
    expect(fake.ids()).toContain("cam-4");
  });

  test("prioritize reorders the cameras still waiting", async () => {
    const { fake, queue } = setup(9);
    queue.prioritize(
      capturePriority(
        cameras(9).map((c) => c.id),
        3,
        2,
      ),
    );
    fake.call("cam-1").succeed();
    fake.call("cam-2").succeed();
    await flush();
    expect(fake.ids().slice(3)).toEqual(["cam-7", "cam-8"]);
  });

  test("a clicked camera jumps the queue", async () => {
    const { fake, queue, kind } = setup(9);
    queue.refresh("cam-8");
    expect(kind("cam-8")).toBe("pending");
    fake.call("cam-1").succeed();
    await flush();
    expect(fake.ids()[3]).toBe("cam-8");
  });

  test("refreshing keeps the old frame until the new one arrives, then revokes it", async () => {
    const { fake, queue, revoked, kind, shown, mustShow, advance } = setup(1);
    fake.call("cam-1").succeed();
    await flush();
    const first = mustShow("cam-1");
    queue.refresh("cam-1");
    expect(kind("cam-1")).toBe("capturing");
    expect(shown("cam-1")).toEqual(first);
    expect(revoked).toEqual([]);
    advance(1000);
    fake.call("cam-1").succeed();
    await flush();
    const second = mustShow("cam-1");
    expect(kind("cam-1")).toBe("captured");
    expect(second.url).not.toBe(first.url);
    expect(second.capturedAt.getTime()).toBeGreaterThan(
      first.capturedAt.getTime(),
    );
    expect(revoked).toEqual([first.url]);
  });

  test("a failed refresh keeps the last good frame", async () => {
    const { fake, queue, kind, shown } = setup(1);
    fake.call("cam-1").succeed();
    await flush();
    const first = shown("cam-1");
    queue.refresh("cam-1");
    fake.call("cam-1").fail();
    await flush();
    expect(kind("cam-1")).toBe("offline");
    expect(shown("cam-1")).toEqual(first);
  });

  test("never captures the same camera twice at once", async () => {
    const { fake, queue } = setup(5);
    queue.refresh("cam-1");
    queue.refresh("cam-1");
    queue.refreshAll();
    await flush();
    expect(fake.ids()).toEqual(["cam-1", "cam-2", "cam-3"]);
  });

  test("clicking a camera that is already capturing starts nothing new", async () => {
    const { fake, queue } = setup(1);
    queue.refresh("cam-1");
    queue.refreshAll();
    await flush();
    expect(fake.ids()).toEqual(["cam-1"]);
    fake.call("cam-1").succeed();
    await flush();
    expect(fake.ids()).toEqual(["cam-1"]);
  });

  test("refresh all captures every camera again through the same limit", async () => {
    const { fake, queue } = setup(5);
    await completeAll(fake);
    expect(fake.calls).toHaveLength(5);
    queue.refreshAll();
    expect(fake.calls).toHaveLength(8);
    await completeAll(fake);
    expect(fake.calls).toHaveLength(10);
    expect(fake.maxRunning()).toBe(3);
  });

  test("dispose aborts captures in flight, starts no more, and revokes every frame", async () => {
    const { fake, queue, revoked, mustShow, persisted } = setup(5);
    fake.call("cam-1").succeed();
    await flush();
    const kept = mustShow("cam-1");
    const late = fake.call("cam-2");
    queue.dispose();
    expect(fake.calls.filter((c) => c.signal.aborted).map((c) => c.id)).toEqual(
      ["cam-2", "cam-3", "cam-4"],
    );
    late.succeed();
    queue.refreshAll();
    queue.refreshStale();
    await flush();
    expect(fake.calls).toHaveLength(4);
    expect(revoked).toEqual([kept.url]);
    expect(persisted.map((p) => p.id)).toEqual(["cam-1"]);
  });
});

describe("staleness", () => {
  const now = 100 * MINUTE;
  const fresh = frameAt(now - 14 * MINUTE);
  const stale = frameAt(now - 16 * MINUTE);

  test("a fresh cached frame shows at once and is not captured", () => {
    const { fake, kind, shown } = setup(1, { "cam-1": fresh }, now);
    expect(kind("cam-1")).toBe("captured");
    expect(shown("cam-1")?.capturedAt).toEqual(fresh.capturedAt);
    expect(fake.calls).toHaveLength(0);
  });

  test("a stale cached frame shows while it is captured again; a missing one is captured", () => {
    const { fake, kind, shown } = setup(
      3,
      { "cam-1": fresh, "cam-2": stale },
      now,
    );
    expect(fake.ids()).toEqual(["cam-2", "cam-3"]);
    expect(kind("cam-2")).toBe("capturing");
    expect(shown("cam-2")?.capturedAt).toEqual(stale.capturedAt);
  });

  test("a click captures a fresh camera anyway", () => {
    const { fake, queue } = setup(1, { "cam-1": fresh }, now);
    queue.refresh("cam-1");
    expect(fake.ids()).toEqual(["cam-1"]);
  });

  test("refresh all captures fresh cameras too", () => {
    const { fake, queue } = setup(2, { "cam-1": fresh, "cam-2": fresh }, now);
    queue.refreshAll();
    expect(fake.ids()).toEqual(["cam-1", "cam-2"]);
  });

  test("refreshStale queues only the frames that crossed the threshold since", async () => {
    const { fake, queue, advance } = setup(2, { "cam-1": fresh }, now);
    fake.call("cam-2").succeed();
    await flush();
    queue.refreshStale();
    expect(fake.calls).toHaveLength(1);
    advance(STALE_AFTER_MS - 14 * MINUTE + 1);
    queue.refreshStale();
    expect(fake.ids()).toEqual(["cam-2", "cam-1"]);
    advance(14 * MINUTE);
    queue.refreshStale();
    expect(fake.ids()).toEqual(["cam-2", "cam-1", "cam-2"]);
  });

  test("a failed camera is asked again after 5 minutes", async () => {
    const { fake, queue, advance } = setup(1, {}, now);
    fake.call("cam-1").fail();
    await flush();
    advance(RECHECK_AFTER_MS);
    queue.refreshStale();
    expect(fake.calls).toHaveLength(1);
    advance(1);
    queue.refreshStale();
    expect(fake.calls).toHaveLength(2);
  });

  test("a camera whose stream had ended is asked again after 5 minutes, and shows its last picture meanwhile", async () => {
    const { fake, queue, advance, kind, shown } = setup(1, {}, now);
    const endedAt = new Date(now - 3 * MINUTE);
    fake.call("cam-1").succeed(endedAt);
    await flush();
    expect(kind("cam-1")).toBe("captured");
    expect(shown("cam-1")?.endedAt).toEqual(endedAt);
    advance(RECHECK_AFTER_MS);
    queue.refreshStale();
    expect(fake.calls).toHaveLength(1);
    advance(1);
    queue.refreshStale();
    expect(fake.calls).toHaveLength(2);
  });

  test("a new wall shows a recent ended-stream frame, and asks again once it is 5 minutes old", () => {
    const { fake, kind } = setup(
      2,
      {
        "cam-1": { ...frameAt(now - 4 * MINUTE), endedAt: new Date(0) },
        "cam-2": { ...frameAt(now - 6 * MINUTE), endedAt: new Date(0) },
      },
      now,
    );
    expect(kind("cam-1")).toBe("captured");
    expect(fake.ids()).toEqual(["cam-2"]);
  });

  test("a new wall waits out a remembered failure instead of asking the camera again", () => {
    const { fake, kind } = setup(2, {}, now, {
      "cam-1": new Date(now - 4 * MINUTE),
      "cam-2": new Date(now - RECHECK_AFTER_MS - 1),
    });
    expect(kind("cam-1")).toBe("offline");
    expect(fake.ids()).toEqual(["cam-2"]);
  });

  test("only an offline answer is remembered; a timeout or server error is not", async () => {
    const { fake, queue, failuresPersisted } = setup(1, {}, now);
    fake.call("cam-1").fail();
    await flush();
    expect(failuresPersisted).toEqual([]);
    queue.refresh("cam-1");
    fake.call("cam-1").failOffline();
    await flush();
    expect(failuresPersisted).toEqual([{ id: "cam-1", at: new Date(now) }]);
  });

  test("a failure is remembered, and a later frame forgets it", async () => {
    const { fake, queue, failuresPersisted } = setup(1, {}, now);
    fake.call("cam-1").failOffline();
    await flush();
    expect(failuresPersisted).toEqual([{ id: "cam-1", at: new Date(now) }]);
    queue.refresh("cam-1");
    fake.call("cam-1").succeed();
    await flush();
    expect(failuresPersisted.at(-1)).toEqual({ id: "cam-1", at: null });
  });
});

describe("demand", () => {
  const now = 100 * MINUTE;

  test("a page demand starts only the pending cameras on that page", async () => {
    const { fake, kind } = setup(
      6,
      { "cam-1": frameAt(now - MINUTE) },
      now,
      {},
      demandOf(["cam-1", "cam-2", "cam-3"]),
    );
    expect(fake.ids()).toEqual(["cam-2", "cam-3"]);
    expect(kind("cam-4")).toBe("pending");
    await completeAll(fake);
    expect(fake.ids()).toEqual(["cam-2", "cam-3"]);
  });

  test("no demand starts nothing, and demanding everything starts three", () => {
    const { fake, queue } = setup(6, {}, now, {}, DEMAND_NONE);
    expect(fake.calls).toHaveLength(0);
    queue.demand(DEMAND_ALL);
    expect(fake.ids()).toEqual(["cam-1", "cam-2", "cam-3"]);
  });

  test("a tapped camera starts outside the page demand", () => {
    const { fake, queue } = setup(6, {}, now, {}, demandOf(["cam-1"]));
    queue.refresh("cam-5");
    expect(fake.ids()).toEqual(["cam-1", "cam-5"]);
  });

  test("narrowing the demand lets the captures in flight finish and starts nothing else", async () => {
    const { fake, queue, kind, persisted } = setup(6, {}, now);
    queue.demand(demandOf(["cam-1"]));
    fake.call("cam-2").succeed();
    await flush();
    expect(kind("cam-2")).toBe("captured");
    expect(persisted.map((p) => p.id)).toEqual(["cam-2"]);
    expect(fake.ids()).toEqual(["cam-1", "cam-2", "cam-3"]);
  });
});

describe("no demand under the live player", () => {
  const now = 100 * MINUTE;

  test("dropping the demand lets the captures in flight finish and keeps their frames", async () => {
    const { fake, queue, kind, persisted } = setup(5, {}, now);
    const inFlight = fake.calls.slice();
    queue.demand(DEMAND_NONE);
    expect(["cam-1", "cam-2", "cam-3"].map(kind)).toEqual([
      "capturing",
      "capturing",
      "capturing",
    ]);
    expect(inFlight.some((c) => c.signal.aborted)).toBe(false);
    await completeAll(fake);
    expect(["cam-1", "cam-2", "cam-3"].map(kind)).toEqual([
      "captured",
      "captured",
      "captured",
    ]);
    expect(persisted.map((p) => p.id)).toEqual(["cam-1", "cam-2", "cam-3"]);
    expect(fake.calls).toHaveLength(3);
  });

  test("with no demand a tap, refresh all and a stale check start nothing", async () => {
    const { fake, queue, kind } = setup(4, {}, now, {}, DEMAND_NONE);
    queue.refresh("cam-2");
    queue.refreshAll();
    queue.refreshStale();
    await flush();
    expect(fake.calls).toHaveLength(0);
    expect(kind("cam-2")).toBe("pending");
  });

  test("the demand coming back asks each camera once, the tapped one first and fresh", async () => {
    const { fake, queue } = setup(5, {}, now);
    queue.demand(DEMAND_NONE);
    queue.refresh("cam-5");
    await completeAll(fake);
    queue.demand(DEMAND_ALL);
    await completeAll(fake);
    expect(fake.calls.map((c) => `${c.id} ${c.fresh}`)).toEqual([
      "cam-1 false",
      "cam-2 false",
      "cam-3 false",
      "cam-5 true",
      "cam-4 false",
    ]);
    expect(fake.maxRunning()).toBe(3);
  });
});

describe("fresh", () => {
  const now = 100 * MINUTE;

  test("a tap and refresh all ask for a fresh frame; a first capture and a stale recapture do not", async () => {
    const { fake, queue, advance } = setup(2, {}, now);
    await completeAll(fake);
    queue.refresh("cam-1");
    fake.call("cam-1").succeed();
    await flush();
    queue.refreshAll();
    await completeAll(fake);
    advance(STALE_AFTER_MS + 1);
    queue.refreshStale();
    expect(fake.calls.map((c) => `${c.id} ${c.fresh}`)).toEqual([
      "cam-1 false",
      "cam-2 false",
      "cam-1 true",
      "cam-1 true",
      "cam-2 true",
      "cam-1 false",
      "cam-2 false",
    ]);
  });
});

describe("capturePriority", () => {
  const ids = cameras(10).map((c) => c.id);

  test("on the first page, follows the route", () => {
    expect(capturePriority(ids, 3, 0)).toEqual(ids);
  });

  test("visible page first, then onward, then earlier pages nearest first", () => {
    expect(capturePriority(ids, 3, 2)).toEqual([
      "cam-7",
      "cam-8",
      "cam-9",
      "cam-10",
      "cam-4",
      "cam-5",
      "cam-6",
      "cam-1",
      "cam-2",
      "cam-3",
    ]);
  });
});

describe("makeSnapshotQueue on the Effect clock", () => {
  const urls = {
    createObjectURL: (blob: Blob) => `blob:${blob.size}`,
    revokeObjectURL: () => {},
  };
  const timed = <A, E>(
    program: Effect.Effect<A, E, import("effect").Scope.Scope>,
  ) =>
    Effect.runPromise(
      program.pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

  test("the frame expiry is one hour", () => {
    expect(FRAME_EXPIRES_AFTER_MS).toBe(60 * MINUTE);
  });

  test("a live frame is captured again once it is over 15 minutes old", () =>
    timed(
      Effect.gen(function* () {
        const started: number[] = [];
        const queue = yield* makeSnapshotQueue({
          cameras: cameras(1),
          urls,
          capture: () =>
            Effect.gen(function* () {
              const at = yield* Clock.currentTimeMillis;
              started.push(at);
              return { blob: new Blob(["x"]), capturedAt: new Date(at) };
            }),
        });
        expect(started).toEqual([0]);
        yield* TestClock.adjust(STALE_AFTER_MS);
        yield* queue.refreshStale;
        expect(started).toEqual([0]);
        yield* TestClock.adjust(1);
        yield* queue.refreshStale;
        expect(started).toEqual([0, STALE_AFTER_MS + 1]);
      }),
    ));

  test("a saved frame older than an hour is not shown, and the camera is captured", () =>
    timed(
      Effect.gen(function* () {
        yield* TestClock.setTime(10 * FRAME_EXPIRES_AFTER_MS);
        const now = yield* Clock.currentTimeMillis;
        const queue = yield* makeSnapshotQueue({
          cameras: cameras(2),
          urls,
          cached: new Map([
            ["cam-1", frameAt(now - FRAME_EXPIRES_AFTER_MS - 1)],
            ["cam-2", frameAt(now - FRAME_EXPIRES_AFTER_MS + 1)],
          ]),
          capture: () => Effect.never,
        });
        const snapshots = queue.snapshots();
        expect(snapshots.get("cam-1")).toEqual({ kind: "capturing" });
        expect(snapshots.get("cam-2")?.kind).toBe("capturing");
        const kept = snapshots.get("cam-2");
        expect(kept?.kind !== "captured" && kept?.previous).toBeTruthy();
      }),
    ));

  test("a camera that stays offline drops its last frame once it is an hour old", () =>
    timed(
      Effect.gen(function* () {
        let online = true;
        const queue = yield* makeSnapshotQueue({
          cameras: cameras(1),
          urls,
          capture: () =>
            Effect.gen(function* () {
              if (!online)
                return yield* Effect.fail(new CameraOffline("HTTP 404"));
              const at = yield* Clock.currentTimeMillis;
              return { blob: new Blob(["x"]), capturedAt: new Date(at) };
            }),
        });
        online = false;
        yield* queue.refresh("cam-1");
        const offline = queue.snapshots().get("cam-1");
        expect(offline?.kind).toBe("offline");
        expect(offline?.kind === "offline" && offline.previous).toBeTruthy();
        yield* TestClock.adjust(FRAME_EXPIRES_AFTER_MS);
        yield* queue.refreshStale;
        const waiting = queue.snapshots().get("cam-1");
        expect(waiting?.kind !== "captured" && waiting?.previous).toBeTruthy();
        yield* TestClock.adjust(1);
        yield* queue.refreshStale;
        const expired = queue.snapshots().get("cam-1");
        expect(expired?.kind).toBe("offline");
        expect(expired?.kind === "offline" && expired.previous).toBeUndefined();
      }),
    ));

  test("a failed try frees its slot while it waits 2 s, then 5 s, to try again", () =>
    timed(
      Effect.gen(function* () {
        const tries: { id: string; at: number; fresh: boolean }[] = [];
        let failing = true;
        const queue = yield* makeSnapshotQueue({
          cameras: cameras(4),
          urls,
          capture: (camera, { fresh }) =>
            Effect.gen(function* () {
              const at = yield* Clock.currentTimeMillis;
              tries.push({ id: camera.id, at, fresh });
              if (camera.id === "cam-1" && failing)
                return yield* Effect.fail(new Error("HTTP 502"));
              return { blob: new Blob(["x"]), capturedAt: new Date(at) };
            }),
        });
        expect(RETRY_DELAYS_MS).toEqual([2_000, 5_000]);
        const of = (id: string) => tries.filter((t) => t.id === id);
        expect(of("cam-4").map((t) => t.at)).toEqual([0]);
        expect(queue.snapshots().get("cam-1")?.kind).toBe("capturing");
        yield* TestClock.adjust(1_999);
        expect(of("cam-1").map((t) => t.at)).toEqual([0]);
        yield* TestClock.adjust(1);
        expect(of("cam-1").map((t) => t.at)).toEqual([0, 2_000]);
        failing = false;
        yield* TestClock.adjust(4_999);
        expect(of("cam-1").map((t) => t.at)).toEqual([0, 2_000]);
        yield* TestClock.adjust(1);
        expect(of("cam-1").map((t) => t.at)).toEqual([0, 2_000, 7_000]);
        expect(queue.snapshots().get("cam-1")?.kind).toBe("captured");
      }),
    ));

  test("after the third failed try a camera shows offline and is not tried again", () =>
    timed(
      Effect.gen(function* () {
        let tries = 0;
        const queue = yield* makeSnapshotQueue({
          cameras: cameras(1),
          urls,
          capture: () =>
            Effect.suspend(() => {
              tries++;
              return Effect.fail(new Error("HTTP 502"));
            }),
        });
        yield* TestClock.adjust(60_000);
        expect(tries).toBe(3);
        expect(queue.snapshots().get("cam-1")?.kind).toBe("offline");
      }),
    ));

  test("an offline answer is not tried again, and a retry keeps the click's fresh ask", () =>
    timed(
      Effect.gen(function* () {
        const tries: { id: string; fresh: boolean }[] = [];
        const queue = yield* makeSnapshotQueue({
          cameras: cameras(2),
          urls,
          demand: demandOf([]),
          capture: (camera, { fresh }) =>
            Effect.suspend(() => {
              tries.push({ id: camera.id, fresh });
              return Effect.fail(
                camera.id === "cam-1"
                  ? new CameraOffline("HTTP 404")
                  : new Error("HTTP 502"),
              );
            }),
        });
        yield* queue.refresh("cam-1");
        yield* queue.refresh("cam-2");
        yield* TestClock.adjust(60_000);
        expect(tries).toEqual([
          { id: "cam-1", fresh: true },
          { id: "cam-2", fresh: true },
          { id: "cam-2", fresh: true },
          { id: "cam-2", fresh: true },
        ]);
        expect(queue.snapshots().get("cam-1")?.kind).toBe("offline");
      }),
    ));

  test("closing the scope interrupts the captures in flight", async () => {
    let interrupted = 0;
    await timed(
      Effect.gen(function* () {
        yield* makeSnapshotQueue({
          cameras: cameras(5),
          urls,
          capture: () =>
            Effect.never.pipe(
              Effect.onInterrupt(() => Effect.sync(() => interrupted++)),
            ),
        });
      }),
    );
    expect(interrupted).toBe(3);
  });
});
