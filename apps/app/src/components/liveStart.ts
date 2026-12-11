import { streamUrl } from "../api/contract";
import { loadHls } from "./loadHls";
import type { EarlyFragment, EarlyPlaylist } from "./streamLoaders";

const SEGMENTS_BEHIND_NEWEST = 2;
const CLICK_WITHIN_MS = 1_000;
const ADOPT_WITHIN_MS = 10_000;
export const PLAYLIST_FIRST_BYTE_MS = 8_000;
const UNSUPPORTED_TAGS = [
  "#EXT-X-ENDLIST",
  "#EXT-X-BYTERANGE",
  "#EXT-X-KEY",
  "#EXT-X-MAP",
];

export type LivePlan = {
  playlist: EarlyPlaylist;
  startPosition: number;
};

export type LiveStart = {
  playlistUrl: string;
  plan: Promise<LivePlan | { failedWith: number } | null>;
  takePlaylist: (url: string) => EarlyPlaylist | null;
  takeFragment: (url: string) => EarlyFragment | null;
  release: () => void;
};

export const canUseMediaSource = () =>
  typeof window !== "undefined" &&
  ("MediaSource" in window || "ManagedMediaSource" in window);

export function chooseStart(text: string, baseUrl: string) {
  if (UNSUPPORTED_TAGS.some((tag) => text.includes(tag))) return null;
  const segments: { duration: number; uri: string }[] = [];
  let duration: number | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#EXTINF:"))
      duration = Number.parseFloat(line.slice("#EXTINF:".length));
    else if (line && !line.startsWith("#") && duration !== null) {
      if (!Number.isFinite(duration)) return null;
      segments.push({ duration, uri: line });
      duration = null;
    }
  }
  if (segments.length === 0) return null;
  const index = Math.max(0, segments.length - 1 - SEGMENTS_BEHIND_NEWEST);
  const position = segments
    .slice(0, index)
    .reduce((sum, segment) => sum + segment.duration, 0);
  return { url: new URL(segments[index].uri, baseUrl).href, position };
}

const absolute = (url: string) => new URL(url, location.href).href;

function begin(streamId: string): LiveStart {
  const controller = new AbortController();
  const { signal } = controller;
  const playlistUrl = absolute(streamUrl(streamId));
  let playlist: EarlyPlaylist | null = null;
  let fragment: EarlyFragment | null = null;
  let adopted = false;
  const startedAt = performance.now();
  const plan = (async (): Promise<LivePlan | { failedWith: number } | null> => {
    const tooSlow = setTimeout(
      () => controller.abort(),
      PLAYLIST_FIRST_BYTE_MS,
    );
    const response = await fetch(playlistUrl, { signal }).finally(() =>
      clearTimeout(tooSlow),
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { failedWith: response.status };
    }
    const firstByteAt = performance.now();
    const text = await response.text();
    const age = response.headers.get("age");
    playlist = {
      url: response.url,
      text,
      age: age ? Number.parseFloat(age) : null,
      startedAt,
      firstByteAt,
      endedAt: performance.now(),
    };
    const start = chooseStart(text, response.url);
    if (!start) return { playlist, startPosition: -1 };
    fragment = {
      url: start.url,
      controller,
      startedAt: performance.now(),
      response: fetch(start.url, { signal }),
    };
    fragment.response.catch(() => {});
    return { playlist, startPosition: start.position };
  })().catch(() => null);
  return {
    playlistUrl,
    plan,
    takePlaylist(url) {
      const taken = absolute(url) === playlistUrl ? playlist : null;
      playlist = null;
      return taken;
    },
    takeFragment(url) {
      const taken = fragment?.url === absolute(url) ? fragment : null;
      fragment = null;
      adopted = taken !== null;
      if (!taken) controller.abort();
      return taken;
    },
    release() {
      playlist = null;
      fragment = null;
      if (!adopted) controller.abort();
    },
  };
}

type Pending = {
  streamId: string;
  start: LiveStart;
  dispose: () => void;
};

let pending: Pending | null = null;

function drop(entry: Pending) {
  entry.dispose();
  entry.start.release();
  if (pending === entry) pending = null;
}

export function prefetchLiveStart(
  streamId: string,
  { pointerType, x, y }: { pointerType: string; x: number; y: number },
) {
  void loadHls();
  if (pointerType !== "mouse" && pointerType !== "pen") return;
  if (!canUseMediaSource() || pending?.streamId === streamId) return;
  if (pending) drop(pending);
  const target = document.elementFromPoint(x, y)?.closest("button") ?? null;
  if (!target) return;
  const entry: Pending = {
    streamId,
    start: begin(streamId),
    dispose: () => {
      clearTimeout(timer);
      target.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("pointercancel", onLeave, true);
    },
  };
  const onLeave = () => drop(entry);
  const onClick = (event: MouseEvent) => {
    if (!(event.target instanceof Node && target.contains(event.target)))
      return drop(entry);
    entry.dispose();
    timer = setTimeout(() => drop(entry), ADOPT_WITHIN_MS);
  };
  let timer = setTimeout(onLeave, CLICK_WITHIN_MS);
  target.addEventListener("pointerleave", onLeave);
  window.addEventListener("click", onClick, true);
  window.addEventListener("pointercancel", onLeave, true);
  pending = entry;
}

export function claimLiveStart(streamId: string): LiveStart {
  const entry = pending;
  if (entry?.streamId === streamId) {
    entry.dispose();
    pending = null;
    return entry.start;
  }
  if (entry) drop(entry);
  return begin(streamId);
}
