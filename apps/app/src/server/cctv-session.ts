import { Schema } from "effect";

const CCTV_ORIGIN = "https://cctv.malangkota.go.id";
const PORTAL_URL = `${CCTV_ORIGIN}/`;
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

export const CCTV_TIMEOUT_MS = 15_000;
const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000;
const DEFAULT_TOKEN_TTL_MS = 10 * 60 * 1000;
const EXPIRY_SKEW_MS = 30_000;
const MAX_STREAMS_PER_SESSION = 2;
const MAX_CACHED_GRANTS = 128;
const MAX_ERROR_BYTES = 512;

const SESSION_CLIENT_INFO = {
  webdriver: false,
  screen: { w: 1440, h: 900 },
  tz: "Asia/Jakarta",
  lang: "id-ID",
  platform: "MacIntel",
  fp_hash: "1440x900x24|id-ID|MacIntel|8|Asia/Jakarta",
};

const GATEWAY_PLAYLIST_PATH =
  /^\/(?:ant-media|teman|turan|arda)\/[A-Za-z0-9_-]{1,40}\/streams\/\d{1,40}(?:_[0-9p]{1,20})?\.m3u8$/;
const SHORT_PLAYLIST_PATH =
  /^\/s\/\d{1,40}\/(?:index|\d{1,40}(?:_[0-9p]{1,20})?)\.m3u8$/;

export type StreamTarget = {
  readonly node?: string;
  readonly streamServerId?: number;
  readonly streamServerCode?: string;
  readonly streamServerBaseUrl?: string;
  readonly streamServerHlsPattern?: string;
};

export type StreamGrant = {
  readonly cookie: string;
  readonly playlistPath: CctvStreamPath;
  readonly basePath: CctvStreamBasePath;
  expiresAt: number;
};

type PublicSession = {
  readonly cookie: string;
  readonly expiresAt: number;
  readonly streamIds: Set<string>;
};

type OpeningSession = {
  readonly promise: Promise<PublicSession>;
  readonly streamIds: Set<string>;
};

export type CctvStreamBasePath =
  | `/s/${string}/`
  | `/${"ant-media" | "teman" | "turan" | "arda"}/${string}/streams/`;

export type CctvStreamPath =
  `/s/${string}` | `/${"ant-media" | "teman" | "turan" | "arda"}/${string}`;

export type CctvPath =
  "/" | "/api/stream/session" | "/api/stream/token" | CctvStreamPath;

export const GRANT_REJECTED = Symbol("grant rejected");

export class CctvUnavailable extends Error {}
export class CctvTimeout extends CctvUnavailable {}

const SessionPayload = Schema.Struct({
  status: Schema.optional(Schema.Boolean),
  data: Schema.optional(
    Schema.Struct({
      expires_in: Schema.optional(Schema.Finite),
      expires_at: Schema.optional(Schema.Finite),
    }),
  ),
});

const TokenPayload = Schema.Struct({
  status: Schema.optional(Schema.Boolean),
  message: Schema.optional(Schema.String),
  data: Schema.optional(
    Schema.Struct({
      stream_url: Schema.optional(Schema.String),
      ttl_seconds: Schema.optional(Schema.Finite),
      ttl: Schema.optional(Schema.Finite),
      expires_at: Schema.optional(Schema.Finite),
      exp: Schema.optional(Schema.Finite),
    }),
  ),
});

const ErrorPayload = Schema.Struct({
  code: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
});

const decodeSession = Schema.decodeUnknownOption(SessionPayload);
const decodeToken = Schema.decodeUnknownOption(TokenPayload);
const decodeError = Schema.decodeUnknownOption(ErrorPayload);

let currentSession: PublicSession | null = null;
let openingSession: OpeningSession | null = null;
const grants = new Map<string, StreamGrant>();
const openingGrants = new Map<string, Promise<StreamGrant>>();
const cameraTargets = new Map<string, readonly StreamTarget[]>();

export function forgetCctvSessions() {
  currentSession = null;
  openingSession = null;
  grants.clear();
  openingGrants.clear();
  cameraTargets.clear();
}

export function registerCameraTargets(
  entries: Iterable<readonly [string, readonly StreamTarget[]]>,
) {
  cameraTargets.clear();
  for (const [streamId, targets] of entries) {
    if (targets.length > 0) cameraTargets.set(streamId, targets);
  }
}

export function markGrantNeedsRenew(streamId: string) {
  const grant = grants.get(streamId);
  if (grant) grant.expiresAt = 0;
}

const isTimeout = (error: unknown) =>
  error instanceof DOMException && error.name === "TimeoutError";

export const timedOutAs =
  (what: string) =>
  (error: unknown): never => {
    if (!isTimeout(error)) throw error;
    throw new CctvTimeout(
      `The CCTV server did not ${what} in ${CCTV_TIMEOUT_MS / 1000} s`,
    );
  };

export function cctvUnavailableResponse(error: unknown): Response {
  if (!(error instanceof CctvUnavailable)) throw error;
  return new Response(error.message, { status: 502 });
}

export function portalHeaders(): Record<string, string> {
  return {
    "User-Agent": BROWSER_USER_AGENT,
    Referer: PORTAL_URL,
  };
}

export async function upstreamErrorSummary(
  response: Response,
): Promise<string> {
  const raw = await readBoundedText(response, MAX_ERROR_BYTES);
  const parsed = parseJson(raw);
  const payload = parsed === null ? null : decodeError(parsed);
  if (payload && payload._tag === "Some") {
    const detail = [payload.value.code, payload.value.message]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join(": ");
    if (detail) return `HTTP ${response.status} (${detail})`;
  }
  const server = response.headers.get("server");
  return server
    ? `HTTP ${response.status}, server ${server}`
    : `HTTP ${response.status}`;
}

async function readBoundedText(
  response: Response,
  limit: number,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const slice = value.subarray(0, limit - total);
      chunks.push(slice);
      total += slice.length;
    }
  } catch {
    return "";
  } finally {
    void reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(merged);
}

function parseJson(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function mergeCookies(base: string, setCookies: readonly string[]): string {
  const jar = new Map<string, string>();
  for (const pair of base.split(";")) {
    const trimmed = pair.trim();
    const eq = trimmed.indexOf("=");
    if (eq > 0) jar.set(trimmed.slice(0, eq), trimmed);
  }
  for (const header of setCookies) {
    const pair = header.split(";", 1)[0]?.trim() ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq), pair);
  }
  return [...jar.values()].join("; ");
}

function normalizePlaylistPath(
  streamId: string,
  rawUrl: string | undefined,
): CctvStreamPath {
  const candidate = rawUrl?.trim() || `/s/${streamId}/index.m3u8`;
  const path = candidate.startsWith(`${CCTV_ORIGIN}/`)
    ? candidate.slice(CCTV_ORIGIN.length)
    : candidate;
  if (GATEWAY_PLAYLIST_PATH.test(path) || SHORT_PLAYLIST_PATH.test(path))
    return path as CctvStreamPath;
  throw new CctvUnavailable(
    "CCTV token returned a stream URL outside the allowed paths",
  );
}

function expiryFrom(
  secondsToLive: number | undefined,
  unixSeconds: number | undefined,
  fallbackMs: number,
): number {
  const now = Date.now();
  if (secondsToLive !== undefined && secondsToLive > 0)
    return now + Math.max(60, secondsToLive) * 1000;
  if (unixSeconds !== undefined && unixSeconds * 1000 > now)
    return unixSeconds * 1000;
  return now + fallbackMs;
}

export async function cctvFetch(
  path: CctvPath,
  init: RequestInit = {},
): Promise<Response> {
  const relay = process.env.CCTV_UPSTREAM_URL;
  if (!relay) return fetch(`${CCTV_ORIGIN}${path}`, init);
  const secret = process.env.CCTV_RELAY_SECRET;
  if (!secret)
    throw new Error("CCTV_UPSTREAM_URL is set without CCTV_RELAY_SECRET");
  const headers = new Headers(init.headers);
  headers.set("x-relay-secret", secret);
  return fetch(new URL(path, relay), { ...init, headers });
}

async function openPublicSession(
  initialStreamIds: Set<string>,
): Promise<PublicSession> {
  const response = await cctvFetch("/api/stream/session", {
    method: "POST",
    headers: {
      ...portalHeaders(),
      Origin: CCTV_ORIGIN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(SESSION_CLIENT_INFO),
    signal: AbortSignal.timeout(CCTV_TIMEOUT_MS),
  }).catch((error: unknown) => {
    if (isTimeout(error)) timedOutAs("open a stream session")(error);
    throw new CctvUnavailable(
      `Could not reach the CCTV server: ${String(error)}`,
    );
  });
  const cookie = mergeCookies("", response.headers.getSetCookie());
  if (!response.ok) {
    throw new CctvUnavailable(
      `Could not open a CCTV session: ${await upstreamErrorSummary(response)}`,
    );
  }
  const parsed = decodeSession(parseJson(await response.text()));
  if (!cookie.includes("__Host-psid")) {
    throw new CctvUnavailable(
      `Could not open a CCTV session: HTTP ${response.status}, ${cookie === "" ? "no cookies" : "no __Host-psid cookie"}`,
    );
  }
  const data = parsed._tag === "Some" ? parsed.value.data : undefined;
  const expiresAt = expiryFrom(
    data?.expires_in,
    data?.expires_at,
    DEFAULT_SESSION_TTL_MS,
  );
  return { cookie, expiresAt, streamIds: initialStreamIds };
}

function acquirePublicSession(
  streamId: string,
  forceNew: boolean,
): Promise<PublicSession> {
  const now = Date.now();
  if (
    !forceNew &&
    currentSession !== null &&
    now < currentSession.expiresAt - EXPIRY_SKEW_MS &&
    (currentSession.streamIds.has(streamId) ||
      currentSession.streamIds.size < MAX_STREAMS_PER_SESSION)
  ) {
    currentSession.streamIds.add(streamId);
    return Promise.resolve(currentSession);
  }
  if (
    !forceNew &&
    openingSession !== null &&
    (openingSession.streamIds.has(streamId) ||
      openingSession.streamIds.size < MAX_STREAMS_PER_SESSION)
  ) {
    openingSession.streamIds.add(streamId);
    return openingSession.promise;
  }
  const streamIds = new Set([streamId]);
  const slot: OpeningSession = {
    streamIds,
    promise: openPublicSession(streamIds)
      .then((session) => {
        currentSession = session;
        return session;
      })
      .finally(() => {
        if (openingSession === slot) openingSession = null;
      }),
  };
  openingSession = slot;
  return slot.promise;
}

function tokenBodyFor(streamId: string, target: StreamTarget | undefined) {
  if (!target) return { stream_id: streamId };
  return {
    stream_id: streamId,
    ...(target.node ? { node: target.node } : {}),
    ...(target.streamServerId !== undefined
      ? { stream_server_id: target.streamServerId }
      : {}),
    ...(target.streamServerCode
      ? { stream_server_code: target.streamServerCode }
      : {}),
    ...(target.streamServerBaseUrl
      ? { stream_server_base_url: target.streamServerBaseUrl }
      : {}),
    ...(target.streamServerHlsPattern
      ? { stream_server_hls_pattern: target.streamServerHlsPattern }
      : {}),
  };
}

async function askToken(
  streamId: string,
  target: StreamTarget | undefined,
  session: PublicSession,
): Promise<
  | { readonly kind: "grant"; readonly grant: StreamGrant }
  | { readonly kind: "retry"; readonly summary: string }
> {
  const response = await cctvFetch("/api/stream/token", {
    method: "POST",
    headers: {
      ...portalHeaders(),
      Origin: CCTV_ORIGIN,
      "Content-Type": "application/json",
      Cookie: session.cookie,
    },
    body: JSON.stringify(tokenBodyFor(streamId, target)),
    signal: AbortSignal.timeout(CCTV_TIMEOUT_MS),
  }).catch((error: unknown) => {
    if (isTimeout(error)) timedOutAs("issue a stream token")(error);
    throw new CctvUnavailable(
      `Could not reach the CCTV token server: ${String(error)}`,
    );
  });
  if (response.status === 401 || response.status === 429) {
    return { kind: "retry", summary: await upstreamErrorSummary(response) };
  }
  if (!response.ok) {
    throw new CctvUnavailable(
      `Could not get a stream token: ${await upstreamErrorSummary(response)}`,
    );
  }
  const cookie = mergeCookies(session.cookie, response.headers.getSetCookie());
  const parsed = decodeToken(parseJson(await response.text()));
  const body = parsed._tag === "Some" ? parsed.value : null;
  if (!body || body.status === false) {
    throw new CctvUnavailable(
      `Could not get a stream token: ${body?.message ?? "unexpected token response"}`,
    );
  }
  const playlistPath = normalizePlaylistPath(streamId, body.data?.stream_url);
  const basePath = playlistPath.slice(
    0,
    playlistPath.lastIndexOf("/") + 1,
  ) as CctvStreamBasePath;
  const expiresAt = Math.min(
    session.expiresAt,
    expiryFrom(
      body.data?.ttl_seconds ?? body.data?.ttl,
      body.data?.expires_at ?? body.data?.exp,
      DEFAULT_TOKEN_TTL_MS,
    ),
  );
  return {
    kind: "grant",
    grant: { cookie, playlistPath, basePath, expiresAt },
  };
}

function storeGrant(streamId: string, grant: StreamGrant) {
  grants.delete(streamId);
  grants.set(streamId, grant);
  while (grants.size > MAX_CACHED_GRANTS) {
    const oldest = grants.keys().next().value;
    if (oldest === undefined) break;
    grants.delete(oldest);
  }
}

async function openStreamGrant(streamId: string): Promise<StreamGrant> {
  const targets = cameraTargets.get(streamId);
  const candidates: readonly (StreamTarget | undefined)[] =
    targets && targets.length > 0 ? targets : [undefined];
  let lastError: unknown = null;
  for (const target of candidates) {
    try {
      const firstSession = await acquirePublicSession(streamId, false);
      const first = await askToken(streamId, target, firstSession);
      if (first.kind === "grant") return first.grant;
      if (currentSession === firstSession) currentSession = null;
      const freshSession = await acquirePublicSession(streamId, true);
      const retried = await askToken(streamId, target, freshSession);
      if (retried.kind === "grant") return retried.grant;
      throw new CctvUnavailable(
        `Could not get a stream token: ${retried.summary}`,
      );
    } catch (error) {
      if (error instanceof CctvTimeout) throw error;
      lastError = error;
    }
  }
  throw lastError instanceof CctvUnavailable
    ? lastError
    : new CctvUnavailable(
        `Could not get a stream token: ${String(lastError ?? "unknown error")}`,
      );
}

function grantReplacing(
  streamId: string,
  stale: StreamGrant | null,
): Promise<StreamGrant> {
  const cached = grants.get(streamId);
  if (
    cached !== undefined &&
    cached !== stale &&
    Date.now() < cached.expiresAt - EXPIRY_SKEW_MS
  ) {
    return Promise.resolve(cached);
  }
  const existing = openingGrants.get(streamId);
  if (existing) return existing;
  const pending = openStreamGrant(streamId)
    .then((grant) => {
      storeGrant(streamId, grant);
      return grant;
    })
    .finally(() => {
      if (openingGrants.get(streamId) === pending)
        openingGrants.delete(streamId);
    });
  openingGrants.set(streamId, pending);
  return pending;
}

function headersForGrant(grant: StreamGrant): Record<string, string> {
  return {
    Cookie: grant.cookie,
    ...portalHeaders(),
  };
}

export async function withStreamGrant<T>(
  streamId: string,
  attempt: (
    grant: StreamGrant,
    headers: Record<string, string>,
  ) => Promise<T | typeof GRANT_REJECTED>,
): Promise<T> {
  const first = await grantReplacing(streamId, null);
  const result = await attempt(first, headersForGrant(first));
  if (result !== GRANT_REJECTED) return result;

  if (grants.get(streamId) === first) grants.delete(streamId);
  const fresh = await grantReplacing(streamId, first);
  const retried = await attempt(fresh, headersForGrant(fresh));
  if (retried === GRANT_REJECTED)
    throw new CctvUnavailable("CCTV upstream rejected a fresh stream token");
  return retried;
}
