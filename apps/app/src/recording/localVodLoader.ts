import type {
  FragmentLoaderContext,
  HlsConfig,
  Loader,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderContext,
  LoaderStats,
  PlaylistLoaderContext,
} from "hls.js";

import { buildVodPlaylist, type RecordedSegment } from "./hls-recording";

export const LOCAL_VOD_URL = "https://recording.local/clip/index.m3u8";

const SEGMENT_PATH = /seg-(\d+)\.ts$/;

const freshStats = (): LoaderStats => ({
  aborted: false,
  loaded: 0,
  retry: 0,
  total: 0,
  chunkCount: 0,
  bwEstimate: 0,
  loading: { start: 0, first: 0, end: 0 },
  parsing: { start: 0, end: 0 },
  buffering: { start: 0, first: 0, end: 0 },
});

abstract class LocalLoader<T extends LoaderContext> implements Loader<T> {
  stats = freshStats();
  context: T | null = null;
  protected callbacks: LoaderCallbacks<T> | null = null;
  protected timer: ReturnType<typeof setTimeout> | undefined;

  constructor(_config: HlsConfig) {}

  abstract load(
    context: T,
    config: LoaderConfiguration,
    callbacks: LoaderCallbacks<T>,
  ): void;

  protected clear(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  abort(): void {
    this.clear();
    this.stats.aborted = true;
    const { callbacks, context } = this;
    if (callbacks?.onAbort && context)
      callbacks.onAbort(this.stats, context, null);
  }

  destroy(): void {
    this.clear();
    this.callbacks = null;
    this.context = null;
  }

  getCacheAge(): number | null {
    return null;
  }

  getResponseHeader(_name: string): string | null {
    return null;
  }
}

export function createLocalVodLoaders(segments: readonly RecordedSegment[]) {
  const playlist = buildVodPlaylist(segments);

  class LocalPlaylistLoader extends LocalLoader<PlaylistLoaderContext> {
    load(
      context: PlaylistLoaderContext,
      _config: LoaderConfiguration,
      callbacks: LoaderCallbacks<PlaylistLoaderContext>,
    ): void {
      this.clear();
      this.context = context;
      this.callbacks = callbacks;
      const now = performance.now();
      this.stats = freshStats();
      this.stats.loading.start = now;

      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (this.stats.aborted || !this.callbacks || !this.context) return;
        if (!context.url.endsWith("index.m3u8")) {
          this.callbacks.onError(
            { code: 404, text: "Playlist not found" },
            this.context,
            null,
            this.stats,
          );
          return;
        }
        const done = Math.max(performance.now(), now);
        this.stats.loading.first = done;
        this.stats.loading.end = done;
        this.stats.loaded = playlist.length;
        this.stats.total = playlist.length;
        this.stats.chunkCount = 1;
        this.callbacks.onSuccess(
          { url: context.url, data: playlist, code: 200 },
          this.stats,
          this.context,
          null,
        );
      }, 0);
    }
  }

  class LocalFragmentLoader extends LocalLoader<FragmentLoaderContext> {
    load(
      context: FragmentLoaderContext,
      _config: LoaderConfiguration,
      callbacks: LoaderCallbacks<FragmentLoaderContext>,
    ): void {
      this.clear();
      this.context = context;
      this.callbacks = callbacks;
      const now = performance.now();
      this.stats = freshStats();
      this.stats.loading.start = now;

      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (this.stats.aborted || !this.callbacks || !this.context) return;
        const match = context.url.match(SEGMENT_PATH);
        const index = match ? Number.parseInt(match[1], 10) : -1;
        const segment =
          index >= 0 && index < segments.length ? segments[index] : undefined;
        if (!segment) {
          this.callbacks.onError(
            { code: 404, text: "Segment not found" },
            this.context,
            null,
            this.stats,
          );
          return;
        }
        const buffer = segment.bytes.slice().buffer;
        const done = Math.max(performance.now(), now);
        this.stats.loading.first = done;
        this.stats.loading.end = done;
        this.stats.loaded = buffer.byteLength;
        this.stats.total = buffer.byteLength;
        this.stats.chunkCount = 1;
        this.callbacks.onSuccess(
          { url: context.url, data: buffer, code: 200 },
          this.stats,
          this.context,
          null,
        );
      }, 0);
    }
  }

  return { pLoader: LocalPlaylistLoader, fLoader: LocalFragmentLoader };
}
