import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { createRelay, STREAM_FILE } from "./server";

const SECRET = "s".repeat(64);
const realFetch = globalThis.fetch;
let upstreamRequests: Request[] = [];

let upstreamStatus = 200;

const upstreamFetch = mock(
  async (input: string | URL | Request, init?: RequestInit) => {
    upstreamRequests.push(new Request(input, init));
    return new Response("upstream body", {
      status: upstreamStatus,
      headers: [
        ["Content-Type", "text/html"],
        ["Server", "nginx"],
        ["Last-Modified", "Wed, 18 Nov 2026 08:28:08 GMT"],
        ["Set-Cookie", "__Host-psid=s1; Path=/; HttpOnly; Secure"],
        ["Set-Cookie", "__Secure-sg=t1; Path=/; HttpOnly; Secure"],
        ["X-SG-Renew", "1"],
      ],
    });
  },
) as unknown as typeof fetch;
globalThis.fetch = upstreamFetch;

afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  upstreamRequests = [];
  upstreamStatus = 200;
  relay = createRelay(SECRET);
});

let relay = createRelay(SECRET);
const send = (path: string, init: RequestInit = {}, secret = SECRET) =>
  relay(
    new Request(`http://relay:8080${path}`, {
      ...init,
      headers: { ...init.headers, "x-relay-secret": secret },
    }),
  );

describe("one city session for every caller", () => {
  const open = () => send("/api/stream/session", { method: "POST" });

  test("shares one session between callers, cookies and body included", async () => {
    const answers = [...(await Promise.all([open(), open()])), await open()];
    expect(upstreamRequests).toHaveLength(1);
    for (const answer of answers) {
      expect(answer.headers.getSetCookie()[0]).toContain("__Host-psid=s1");
      expect(await answer.text()).toBe("upstream body");
    }
  });

  test("asks again after a refusal, and after the city rejects the session", async () => {
    upstreamStatus = 429;
    expect((await open()).status).toBe(429);
    upstreamStatus = 200;
    await open();
    expect(upstreamRequests).toHaveLength(2);
    upstreamStatus = 401;
    await send("/api/stream/token", { method: "POST" });
    upstreamStatus = 200;
    await open();
    expect(upstreamRequests).toHaveLength(4);
  });
});

describe("relay", () => {
  test("answers /healthz without the secret", async () => {
    const response = await relay(new Request("http://relay:8080/healthz"));
    expect(response.status).toBe(200);
  });

  test("refuses a request with a missing or wrong secret", async () => {
    const missing = await relay(new Request("http://relay:8080/"));
    const wrong = await send("/", {}, "x".repeat(64));
    expect([missing.status, wrong.status]).toEqual([401, 401]);
    expect(upstreamRequests).toHaveLength(0);
  });

  test.each([
    ["POST", "/"],
    ["GET", "/sebaran-cctv"],
    ["POST", "/api/v2/get-cameras"],
    ["GET", "/api/stream/session"],
    ["GET", "/api/stream/token"],
    ["GET", "/cctv-stream/streams/1234.m3u8"],
    ["GET", "/teman/WebRTCApp/streams/index.html"],
    ["GET", "/teman/WebRTCApp/streams/12/34.ts"],
    ["GET", "/teman/WebRTCApp/streams/../../etc/passwd"],
    ["GET", "/other/WebRTCApp/streams/1234.m3u8"],
    ["GET", "/s/abc/index.m3u8"],
    ["GET", "/s/1234/evil.html"],
  ])("answers 404 for %s %s", async (method, path) => {
    const response = await send(path, { method });
    expect(response.status).toBe(404);
    expect(upstreamRequests).toHaveLength(0);
  });

  test("forwards only the session headers and returns the status, type, date, renew flag and every cookie", async () => {
    const response = await send("/?x=1", {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Referer: "https://cctv.malangkota.go.id/",
        Origin: "https://cctv.malangkota.go.id",
        Accept: "text/html",
        Cookie: "a=b",
        Authorization: "Bearer leak",
      },
    });
    const [forwarded] = upstreamRequests;
    expect(forwarded?.url).toBe("https://cctv.malangkota.go.id/");
    expect([...(forwarded?.headers.keys() ?? [])].sort()).toEqual([
      "accept",
      "cookie",
      "origin",
      "referer",
      "user-agent",
    ]);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html");
    expect(response.headers.get("Last-Modified")).toBe(
      "Wed, 18 Nov 2026 08:28:08 GMT",
    );
    expect(response.headers.get("X-SG-Renew")).toBe("1");
    expect(response.headers.getSetCookie()).toEqual([
      "__Host-psid=s1; Path=/; HttpOnly; Secure",
      "__Secure-sg=t1; Path=/; HttpOnly; Secure",
    ]);
    expect(response.headers.get("Server")).toBeNull();
    expect(await response.text()).toBe("upstream body");
  });

  test("forwards the session and stream token JSON bodies with their content type", async () => {
    await send("/api/stream/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tz: "Asia/Jakarta" }),
    });
    await send("/api/stream/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: "__Host-psid=s1",
      },
      body: JSON.stringify({ stream_id: "1234" }),
    });
    expect(upstreamRequests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST https://cctv.malangkota.go.id/api/stream/session",
      "POST https://cctv.malangkota.go.id/api/stream/token",
    ]);
    expect(await upstreamRequests[0]?.json()).toEqual({ tz: "Asia/Jakarta" });
    expect(await upstreamRequests[1]?.json()).toEqual({ stream_id: "1234" });
  });

  test("forwards gateway and short-path playlists and segments", async () => {
    await send("/teman/WebRTCApp/streams/1234.m3u8");
    await send("/teman/WebRTCApp/streams/1234_0p0870.ts");
    await send("/ant-media/LiveApp/streams/1234.m3u8");
    await send("/s/1234/index.m3u8");
    await send("/s/1234/1234_0p0870.ts");
    expect(upstreamRequests.map((r) => r.url)).toEqual([
      "https://cctv.malangkota.go.id/teman/WebRTCApp/streams/1234.m3u8",
      "https://cctv.malangkota.go.id/teman/WebRTCApp/streams/1234_0p0870.ts",
      "https://cctv.malangkota.go.id/ant-media/LiveApp/streams/1234.m3u8",
      "https://cctv.malangkota.go.id/s/1234/index.m3u8",
      "https://cctv.malangkota.go.id/s/1234/1234_0p0870.ts",
    ]);
  });

  test("forwards a segment's byte range and returns the city's 206 with its Content-Range", async () => {
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        upstreamRequests.push(new Request(input, init));
        return new Response("partial", {
          status: 206,
          headers: {
            "Content-Type": "video/mp2t",
            "Content-Range": "bytes 0-65535/183488",
          },
        });
      },
    ) as unknown as typeof fetch;
    const response = await send("/teman/WebRTCApp/streams/1234_0p0870.ts", {
      headers: { Range: "bytes=0-65535" },
    });
    globalThis.fetch = upstreamFetch;
    expect(upstreamRequests[0]?.headers.get("Range")).toBe("bytes=0-65535");
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 0-65535/183488");
    expect(await response.text()).toBe("partial");
  });

  test("accepts the same stream names as the app's stream proxy", async () => {
    const route = await Bun.file(
      new URL("../app/src/server/stream.ts", import.meta.url),
    ).text();
    expect(route).toContain(`const STREAM_FILE = ${STREAM_FILE};`);
  });
});
