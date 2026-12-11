import { Effect, Schema } from "effect";

import { API, NoRoute, Unavailable } from "../api/contract";

const ApiFailure = Schema.Union([Unavailable, NoRoute]);
const decodeFailure = Schema.decodeUnknownOption(ApiFailure);

const unavailable = (message: string) => new Unavailable({ message });

export const getJson = <
  S extends Schema.Top & { readonly DecodingServices: never },
>(
  schema: S,
  path: string,
  params: Record<string, string | number> = {},
) =>
  Effect.gen(function* () {
    const search = new URLSearchParams(
      Object.entries(params).map(([key, value]) => [key, String(value)]),
    ).toString();
    const url = search ? `${path}?${search}` : path;
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(url, { signal }),
      catch: () => unavailable("The server could not be reached."),
    });
    const body: unknown = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: () => unavailable(`HTTP ${response.status}`),
    });
    if (!response.ok) {
      const failure = decodeFailure(body);
      return yield* Effect.fail(
        failure._tag === "Some"
          ? failure.value
          : unavailable(`HTTP ${response.status}`),
      );
    }
    return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(() =>
        unavailable("The server sent an unexpected answer."),
      ),
    );
  });

export const retrying =
  (
    delaysMs: readonly number[],
    when: (error: Unavailable | NoRoute) => boolean = () => true,
  ) =>
  <A, R>(once: Effect.Effect<A, Unavailable | NoRoute, R>) =>
    Effect.gen(function* () {
      for (const delayMs of delaysMs) {
        const result = yield* Effect.result(once);
        if (result._tag === "Success") return result.success;
        if (!when(result.failure)) return yield* Effect.fail(result.failure);
        yield* Effect.sleep(delayMs);
      }
      return yield* once;
    });

export { API };
