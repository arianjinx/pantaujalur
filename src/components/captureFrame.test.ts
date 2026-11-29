import { describe, expect, test } from "bun:test";

import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import {
  CaptureTimedOut,
  newestSegmentPlaylist,
  RETRY_DELAYS_MS,
  TIMEOUT_MS,
  withRetries,
} from "./captureFrame";
import { CameraOffline } from "./snapshotQueue";

const runTimed = <A, E>(program: Effect.Effect<A, E>) =>
  Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));

const BASE = "http://localhost:1337/api/stream/42.m3u8";

const live = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:28256
#EXTINF:2.000000,
42_0p28256.ts
#EXTINF:2.000000,
42_0p28257.ts
#EXTINF:0.280000,
42_0p28258.ts
`;

describe("newestSegmentPlaylist", () => {
  test("keeps only the newest whole segment, through the proxy, as an ended playlist", () => {
    expect(newestSegmentPlaylist(live, BASE)).toEqual({
      ended: false,
      playlist: [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:2",
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXTINF:2,",
        "http://localhost:1337/api/stream/42_0p28257.ts",
        "#EXT-X-ENDLIST",
        "",
      ].join("\n"),
    });
  });

  test("falls back to a short segment when it is the only one", () => {
    const short = "#EXTM3U\n#EXTINF:0.5,\n42_0p1.ts\n";
    expect(newestSegmentPlaylist(short, BASE).playlist).toContain(
      "/api/stream/42_0p1.ts",
    );
  });

  test("keeps the last segment of a stream that has ended, and says it ended", () => {
    const ended = newestSegmentPlaylist(`${live}#EXT-X-ENDLIST\n`, BASE);
    expect(ended.ended).toBe(true);
    expect(ended.playlist).toContain("/api/stream/42_0p28257.ts");
  });

  test("refuses a playlist with no segment as offline", () => {
    expect(() => newestSegmentPlaylist("#EXTM3U\n", BASE)).toThrow(
      CameraOffline,
    );
  });
});

describe("withRetries", () => {
  test("tries again after 2 s and then 5 s, and keeps the third failure", () =>
    runTimed(
      Effect.gen(function* () {
        expect(RETRY_DELAYS_MS).toEqual([2_000, 5_000]);
        const attempts: number[] = [];
        const once = Effect.gen(function* () {
          attempts.push(yield* Clock.currentTimeMillis);
          return yield* Effect.fail(new Error("HTTP 502"));
        });
        const fiber = yield* Effect.forkChild(withRetries(once));
        yield* TestClock.adjust(1_999);
        expect(attempts).toEqual([0]);
        yield* TestClock.adjust(1);
        expect(attempts).toEqual([0, 2_000]);
        yield* TestClock.adjust(4_999);
        expect(attempts).toEqual([0, 2_000]);
        yield* TestClock.adjust(1);
        expect(attempts).toEqual([0, 2_000, 7_000]);
        const exit = yield* Fiber.await(fiber);
        expect(exit._tag).toBe("Failure");
        yield* TestClock.adjust(TIMEOUT_MS);
        expect(attempts).toHaveLength(3);
      }),
    ));

  test("a later try that works ends the capture", () =>
    runTimed(
      Effect.gen(function* () {
        let tries = 0;
        const once = Effect.suspend(() =>
          ++tries < 2
            ? Effect.fail(new CameraOffline("HTTP 404"))
            : Effect.succeed("frame"),
        );
        const fiber = yield* Effect.forkChild(withRetries(once));
        yield* TestClock.adjust(2_000);
        expect(yield* Fiber.join(fiber)).toBe("frame");
        expect(tries).toBe(2);
      }),
    ));

  test("gives up at 60 s even while a try is still running", () =>
    runTimed(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(withRetries(Effect.never));
        yield* TestClock.adjust(TIMEOUT_MS - 1);
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        const exit = yield* Fiber.await(fiber);
        expect(
          exit._tag === "Failure" &&
            exit.cause.reasons.some(
              (reason) =>
                reason._tag === "Fail" &&
                reason.error instanceof CaptureTimedOut,
            ),
        ).toBe(true);
      }),
    ));
});
