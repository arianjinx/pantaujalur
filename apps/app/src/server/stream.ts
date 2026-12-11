import {
  CCTV_TIMEOUT_MS,
  cctvFetch,
  SESSION_REJECTED,
  timedOutAs,
  withCctvSession,
} from "./cctv-session";

export const STREAM_FILE = /^\d{1,40}(?:_[0-9p]{1,20})?\.(?:m3u8|ts)$/;

export async function streamFile(file: string): Promise<Response> {
  if (!STREAM_FILE.test(file)) {
    return new Response("Invalid stream file name", { status: 400 });
  }
  const startedAt = Date.now();
  const upstream = await withCctvSession(async (headers) => {
    const response = await cctvFetch(`/cctv-stream/streams/${file}`, {
      headers,
      signal: AbortSignal.timeout(CCTV_TIMEOUT_MS),
    });
    if (response.status !== 403) return response;
    await response.body?.cancel();
    return SESSION_REJECTED;
  }).catch(timedOutAs(`send ${file}`));
  if (!upstream.ok) {
    await upstream.body?.cancel();
    const reason =
      upstream.status === 404 ? "Stream is offline" : "Upstream stream error";
    return new Response(reason, {
      status: upstream.status,
      headers: { "Server-Timing": upstreamTiming(startedAt) },
    });
  }
  const isPlaylist = file.endsWith(".m3u8");
  const headers = new Headers({
    "Content-Type":
      upstream.headers.get("Content-Type") ??
      (isPlaylist ? "application/vnd.apple.mpegurl" : "video/mp2t"),
    "Cache-Control": isPlaylist ? "no-cache" : "public, max-age=60",
    "Server-Timing": upstreamTiming(startedAt),
  });

  const lastModified = upstream.headers.get("Last-Modified");
  if (lastModified) headers.set("Last-Modified", lastModified);
  return new Response(upstream.body, { headers });
}

function upstreamTiming(startedAt: number) {
  return `upstream;dur=${Date.now() - startedAt}`;
}
