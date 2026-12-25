import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import {
  extractInitialCameras,
  forgetCamerasCache,
  getCameras,
} from "./cctv-cameras";
import {
  cctvFetch,
  CctvTimeout,
  cctvUnavailableResponse,
  forgetCctvSessions,
  GRANT_REJECTED,
  withStreamGrant,
} from "./cctv-session";
import { streamFile } from "./stream";

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;

let sessionsOpened = 0;
let tokensIssued = 0;
let sessionBlocked = false;
let tokenRateLimitedOnce = false;
let tokensThrottled = false;
let stalledPath: string | null = null;
let portalHtml = "";
let portalStatus = 200;
let portalBody: string | null = null;
let renewOnNextStream = false;
const requests: Request[] = [];
const sessionStreamCounts = new Map<string, Set<string>>();

const neverAnswered = (signal: AbortSignal | null | undefined) =>
  new Promise<Response>((_, reject) =>
    signal?.addEventListener("abort", () => reject(signal.reason)),
  );

function buildPortalHtml(cameras: unknown[]): string {
  const payload = `a:{"initialCameras":${JSON.stringify(cameras)},"initialKecamatan":[]}\n`;
  const split = Math.floor(payload.length / 2);
  const first = JSON.stringify(payload.slice(0, split));
  const second = JSON.stringify(payload.slice(split));
  return `<!DOCTYPE html><html><body><script>self.__next_f.push([1,${first}])</script><script>self.__next_f.push([1,${second}])</script></body></html>`;
}

const sampleCameraRows = [
  {
    id: "cam-1",
    name: "Jl. Laksda Adi Sucipto Arah Timur",
    stream_id: "340493797437204668929658",
    address: "Jl. Laksda Adi Sucipto No.161",
    latitude: "-7.943790038499",
    longitude: "112.64836138797",
    nama_kecamatan: "BLIMBING",
    stream_server_id: 7,
    stream_server_code: "ANTMEDIA_PUBLIC",
    stream_server_base_url: "http://10.0.7.2/teman/WebRTCApp",
    stream_server_hls_pattern: "{base_url}/streams/{stream_id}.m3u8",
    hub_public_targets: [
      {
        stream_server_id: 9,
        priority_order: 2,
        server_code: "BACKUP_NODE",
        base_url: "http://10.0.9.2/turan/WebRTCApp",
        hls_pattern: "{base_url}/streams/{stream_id}.m3u8",
        is_active: 1,
      },
      {
        stream_server_id: 7,
        priority_order: 1,
        server_code: "ANTMEDIA_PUBLIC",
        base_url: "http://10.0.7.2/teman/WebRTCApp",
        hls_pattern: "{base_url}/streams/{stream_id}.m3u8",
        is_active: 1,
      },
    ],
    node: "$undefined",
  },
  {
    id: "cam-2",
    name: "Jl. Nusakambangan [Barat]",
    stream_id: "259213973885550105439889",
    address: "$undefined",
    latitude: -7.9865637188768,
    longitude: 112.62355612285,
    nama_kecamatan: "KLOJEN",
  },
];

globalThis.fetch = mock(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    const path = new URL(request.url).pathname;
    if (stalledPath !== null && path === stalledPath)
      return neverAnswered(init?.signal);
    if (path === "/") {
      if (portalBody !== null) {
        return new Response(portalBody, {
          status: portalStatus,
          headers: { "Content-Type": "application/json", Server: "nginx" },
        });
      }
      return new Response(portalHtml || buildPortalHtml(sampleCameraRows), {
        status: portalStatus,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    if (path === "/api/stream/session") {
      if (sessionBlocked) {
        return new Response(
          JSON.stringify({
            success: false,
            message:
              "Akses Ditolak: IP Anda diblokir oleh Sistem Keamanan Firewall Kota Malang",
            code: "IP_FORBIDDEN",
          }),
          {
            status: 403,
            headers: { "Content-Type": "application/json", Server: "nginx" },
          },
        );
      }
      sessionsOpened += 1;
      const psid = `s${sessionsOpened}`;
      sessionStreamCounts.set(psid, new Set());
      return new Response(
        JSON.stringify({
          status: true,
          data: { expires_in: 900 },
        }),
        {
          headers: [
            ["Content-Type", "application/json"],
            ["Set-Cookie", `__Host-psid=${psid}; Path=/; HttpOnly; Secure`],
          ],
        },
      );
    }
    if (path === "/api/stream/token" && tokensThrottled)
      return new Response("<html>429 Too Many Requests</html>", {
        status: 429,
        headers: { "Content-Type": "text/html", Server: "nginx" },
      });
    if (path === "/api/stream/token") {
      const body = (await request.clone().json()) as {
        stream_id?: string;
        node?: string;
      };
      const streamId = body.stream_id ?? "0";
      const psid = request.headers
        .get("Cookie")
        ?.match(/__Host-psid=([^;]+)/)?.[1];
      if (!psid || !sessionStreamCounts.has(psid)) {
        return new Response(
          JSON.stringify({ status: false, message: "Sesi tidak valid" }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      const streams = sessionStreamCounts.get(psid) ?? new Set<string>();
      if (tokenRateLimitedOnce) {
        tokenRateLimitedOnce = false;
        return new Response(
          JSON.stringify({
            status: false,
            message: "Batas pemutaran tercapai (maksimal 2 kamera aktif)",
          }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        );
      }
      if (!streams.has(streamId) && streams.size >= 2) {
        return new Response(
          JSON.stringify({
            status: false,
            message: "Batas pemutaran tercapai (maksimal 2 kamera aktif)",
          }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        );
      }
      streams.add(streamId);
      tokensIssued += 1;
      return new Response(
        JSON.stringify({
          status: true,
          data: {
            stream_id: streamId,
            ttl_seconds: 600,
            stream_url: `/teman/WebRTCApp/streams/${streamId}.m3u8`,
          },
        }),
        {
          headers: [
            ["Content-Type", "application/json"],
            [
              "Set-Cookie",
              `__Secure-sg=t${tokensIssued}; Path=/; HttpOnly; Secure`,
            ],
          ],
        },
      );
    }
    const headers = new Headers({
      "Content-Type": path.endsWith(".m3u8")
        ? "application/x-mpegURL"
        : "video/mp2t",
    });
    if (renewOnNextStream) {
      renewOnNextStream = false;
      headers.set("X-SG-Renew", "1");
    }
    return new Response("#EXTM3U\n", { headers });
  },
) as unknown as typeof fetch;

beforeEach(() => {
  sessionsOpened = 0;
  tokensIssued = 0;
  sessionBlocked = false;
  tokenRateLimitedOnce = false;
  tokensThrottled = false;
  stalledPath = null;
  portalHtml = "";
  portalStatus = 200;
  portalBody = null;
  renewOnNextStream = false;
  requests.length = 0;
  sessionStreamCounts.clear();
  forgetCctvSessions();
  forgetCamerasCache();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  AbortSignal.timeout = realTimeout;
});

function acceptOnly(token: string) {
  return async (_grant: unknown, headers: Record<string, string>) =>
    headers.Cookie.includes(`__Secure-sg=${token}`) ? headers : GRANT_REJECTED;
}

describe("getCameras and extractInitialCameras", () => {
  test("extracts cameras from split Next.js flight chunks and sends portal targets to token requests", async () => {
    const cameras = await getCameras();
    expect(cameras).toHaveLength(2);
    expect(cameras[0]).toEqual({
      id: "cam-1",
      name: "Jl. Laksda Adi Sucipto Arah Timur",
      streamId: "340493797437204668929658",
      address: "Jl. Laksda Adi Sucipto No.161",
      district: "BLIMBING",
      position: { lat: -7.943790038499, lng: 112.64836138797 },
    });
    expect(cameras[1]?.address).toBe("");

    await streamFile("340493797437204668929658.m3u8");
    const tokenReq = requests.find((r) => r.url.endsWith("/api/stream/token"));
    expect(await tokenReq?.json()).toEqual({
      stream_id: "340493797437204668929658",
      node: "ANTMEDIA_PUBLIC",
      stream_server_id: 7,
      stream_server_code: "ANTMEDIA_PUBLIC",
      stream_server_base_url: "http://10.0.7.2/teman/WebRTCApp",
      stream_server_hls_pattern: "{base_url}/streams/{stream_id}.m3u8",
    });
  });

  test("a cold isolate sends portal targets with its first tokens and loads the list once", async () => {
    await Promise.all([
      streamFile("340493797437204668929658.m3u8"),
      streamFile("259213973885550105439889.m3u8"),
    ]);
    const paths = requests.map((r) => new URL(r.url).pathname);
    expect(paths.filter((path) => path === "/")).toHaveLength(1);
    const bodies = await Promise.all(
      requests
        .filter((r) => r.url.endsWith("/api/stream/token"))
        .map((r) => r.json()),
    );
    expect(bodies).toContainEqual(
      expect.objectContaining({
        stream_id: "340493797437204668929658",
        node: "ANTMEDIA_PUBLIC",
      }),
    );
  });

  test("surfaces the Malang firewall JSON error instead of hiding the body", async () => {
    portalStatus = 403;
    portalBody = JSON.stringify({
      success: false,
      message: "Akses Ditolak: IP Anda diblokir",
      code: "IP_FORBIDDEN",
    });
    await expect(getCameras()).rejects.toThrow(
      "HTTP 403 (IP_FORBIDDEN: Akses Ditolak: IP Anda diblokir)",
    );
  });

  test("rejects HTML that lacks initialCameras", () => {
    expect(() => extractInitialCameras("<html></html>")).toThrow(
      "did not include initialCameras",
    );
  });
});

describe("withStreamGrant", () => {
  test("sends __Host-psid and __Secure-sg cookies with a Safari User-Agent and root Referer", async () => {
    const headers = await withStreamGrant("101", acceptOnly("t1"));
    expect(headers.Cookie).toBe("__Host-psid=s1; __Secure-sg=t1");
    expect(headers["User-Agent"]).toContain("Safari/");
    expect(headers["User-Agent"]).not.toContain("Chrome/");
    expect(headers.Referer).toBe("https://cctv.malangkota.go.id/");
  });

  test("reuses one grant across requests for the same stream", async () => {
    await withStreamGrant("101", acceptOnly("t1"));
    await withStreamGrant("101", acceptOnly("t1"));
    expect(sessionsOpened).toBe(1);
    expect(tokensIssued).toBe(1);
  });

  test("opens a fresh public session past two streams to respect the 2-camera session quota", async () => {
    const results = await Promise.all(
      ["101", "102", "103", "104"].map((id) =>
        withStreamGrant(id, async (grant) => grant.cookie),
      ),
    );
    expect(sessionsOpened).toBe(2);
    expect(tokensIssued).toBe(4);
    expect(results[0]).toContain("__Host-psid=s1");
    expect(results[2]).toContain("__Host-psid=s2");
  });

  test("rotates to a fresh session on 429 and retries the token request once", async () => {
    tokenRateLimitedOnce = true;
    const headers = await withStreamGrant("101", async (_g, h) => h);
    expect(sessionsOpened).toBe(2);
    expect(headers.Cookie).toBe("__Host-psid=s2; __Secure-sg=t1");
  });

  test("opens no second session when the city throttles the relay's address", async () => {
    tokensThrottled = true;
    await expect(withStreamGrant("101", async (_g, h) => h)).rejects.toThrow(
      "HTTP 429",
    );
    expect(sessionsOpened).toBe(1);
  });

  test("opens a new grant and retries once when upstream rejects the current stream token", async () => {
    await withStreamGrant("101", acceptOnly("t1"));
    const headers = await withStreamGrant("101", acceptOnly("t2"));
    expect(headers.Cookie).toContain("__Secure-sg=t2");
    expect(tokensIssued).toBe(2);
  });

  test("concurrent rejections for one stream share one new grant", async () => {
    await withStreamGrant("101", acceptOnly("t1"));
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        withStreamGrant("101", async (_g, h) =>
          h.Cookie.includes("__Secure-sg=t1") ? GRANT_REJECTED : h,
        ),
      ),
    );
    expect(results.some((h) => h.Cookie.includes("__Secure-sg=t1"))).toBe(
      false,
    );
    expect(tokensIssued).toBe(2);
  });

  test("renews the cached grant on the next request after X-SG-Renew: 1", async () => {
    renewOnNextStream = true;
    await streamFile("101.m3u8");
    expect(tokensIssued).toBe(1);
    await streamFile("101_0p001.ts");
    expect(tokensIssued).toBe(2);
  });

  test("fails when upstream also rejects the fresh token", async () => {
    await expect(
      withStreamGrant("101", async () => GRANT_REJECTED),
    ).rejects.toThrow("rejected a fresh stream token");
  });

  test("answers 502 naming the firewall code when /api/stream/session refuses a new session", async () => {
    sessionBlocked = true;
    const response = await withStreamGrant(
      "101",
      async () => GRANT_REJECTED,
    ).then(() => new Response("unexpected success"), cctvUnavailableResponse);
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("HTTP 403 (IP_FORBIDDEN:");
  });
});

describe("a city that takes a request and never answers", () => {
  const waitedMs: number[] = [];
  beforeEach(() => {
    waitedMs.length = 0;
    AbortSignal.timeout = (ms: number) => {
      waitedMs.push(ms);
      return realTimeout(5);
    };
  });
  afterEach(() => {
    stalledPath = null;
    AbortSignal.timeout = realTimeout;
  });

  test("gives up after 15 s with a CctvTimeout when the city stalls on the camera list page", async () => {
    stalledPath = "/";
    const failure = await getCameras().then(
      () => new Error("unexpected success"),
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(CctvTimeout);
    expect(waitedMs.at(-1)).toBe(15_000);
  });

  test("gives up on a playlist after 15 s with a CctvTimeout", async () => {
    stalledPath = "/teman/WebRTCApp/streams/1234.m3u8";
    const failure = await streamFile("1234.m3u8").then(
      () => new Error("unexpected success"),
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(CctvTimeout);
    expect(waitedMs.at(-1)).toBe(15_000);
  });
});

describe("cctvFetch", () => {
  afterEach(() => {
    delete process.env.CCTV_UPSTREAM_URL;
    delete process.env.CCTV_RELAY_SECRET;
  });

  test("calls the city directly with no relay secret when no relay is configured", async () => {
    process.env.CCTV_RELAY_SECRET = "relay-key";
    await cctvFetch("/teman/WebRTCApp/streams/1234.m3u8", {
      headers: { Referer: "https://cctv.malangkota.go.id/" },
    });
    const [request] = requests;
    expect(request?.url).toBe(
      "https://cctv.malangkota.go.id/teman/WebRTCApp/streams/1234.m3u8",
    );
    expect(request?.headers.get("x-relay-secret")).toBeNull();
  });

  test("calls the relay with its secret and keeps the caller's headers and body", async () => {
    process.env.CCTV_UPSTREAM_URL = "https://relay.example";
    process.env.CCTV_RELAY_SECRET = "relay-key";
    await cctvFetch("/api/stream/token", {
      method: "POST",
      headers: {
        Cookie: "__Host-psid=s1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ stream_id: "1234" }),
    });
    const [request] = requests;
    expect(request?.url).toBe("https://relay.example/api/stream/token");
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("x-relay-secret")).toBe("relay-key");
    expect(request?.headers.get("Cookie")).toBe("__Host-psid=s1");
    expect(await request?.json()).toEqual({ stream_id: "1234" });
  });

  test("refuses a relay without a secret", async () => {
    process.env.CCTV_UPSTREAM_URL = "https://relay.example";
    await expect(cctvFetch("/")).rejects.toThrow(
      "CCTV_UPSTREAM_URL is set without CCTV_RELAY_SECRET",
    );
    expect(requests).toHaveLength(0);
  });
});
