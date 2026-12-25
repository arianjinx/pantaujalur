import {
  CCTV_TIMEOUT_MS,
  cctvFetch,
  type CctvStreamPath,
  GRANT_REJECTED,
  markGrantNeedsRenew,
  timedOutAs,
  withStreamGrant,
} from "./cctv-session";

export const STREAM_FILE = /^\d{1,40}(?:_[0-9p]{1,20})?\.(?:m3u8|ts)$/;

function streamIdFrom(file: string): string {
  const separator = file.search(/[_.]/);
  return separator === -1 ? file : file.slice(0, separator);
}

export async function streamFile(file: string): Promise<Response> {
  if (!STREAM_FILE.test(file)) {
    return new Response("Invalid stream file name", { status: 400 });
  }
  const streamId = streamIdFrom(file);
  const isPlaylist = file.endsWith(".m3u8");
  const startedAt = Date.now();
  const upstream = await withStreamGrant(streamId, async (grant, headers) => {
    const path: CctvStreamPath = isPlaylist
      ? grant.playlistPath
      : (`${grant.basePath}${file}` as CctvStreamPath);
    const response = await cctvFetch(path, {
      headers,
      signal: AbortSignal.timeout(CCTV_TIMEOUT_MS),
    });
    if (response.headers.get("X-SG-Renew") === "1")
      markGrantNeedsRenew(streamId);
    if (response.status !== 401 && response.status !== 403) return response;
    await response.body?.cancel();
    return GRANT_REJECTED;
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
