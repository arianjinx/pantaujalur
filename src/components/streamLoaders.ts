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

import { createKeyframeReader, type Keyframe } from "./keyframe";

export type EarlyPlaylist = {
  url: string;
  text: string;
  age: number | null;
  startedAt: number;
  firstByteAt: number;
  endedAt: number;
};

export type EarlyFragment = {
  url: string;
  response: Promise<Response>;
  controller: AbortController;
  startedAt: number;
};

export type StreamLoaderSource = {
  takePlaylist: (url: string) => EarlyPlaylist | null;
  takeFragment: (url: string) => EarlyFragment | null;
  onKeyframe: (keyframe: Keyframe) => void;
};

type DefaultLoader = new (config: HlsConfig) => Loader<LoaderContext>;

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

function joinChunks(chunks: Uint8Array[], length: number): ArrayBuffer {
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out.buffer;
}

abstract class DelegatingLoader<T extends LoaderContext> implements Loader<T> {
  stats = freshStats();
  protected inner: Loader<T> | null = null;
  protected own: T | null = null;
  protected callbacks: LoaderCallbacks<T> | null = null;
  protected response: Response | null = null;
  protected readonly hlsConfig: HlsConfig;

  constructor(config: HlsConfig) {
    this.hlsConfig = config;
  }

  get context(): T | null {
    return this.inner ? this.inner.context : this.own;
  }

  protected delegate(
    context: T,
    config: LoaderConfiguration,
    callbacks: LoaderCallbacks<T>,
  ) {
    const Default = this.hlsConfig.loader as DefaultLoader;
    const inner = new Default(this.hlsConfig) as unknown as Loader<T>;
    inner.stats = this.stats;
    this.inner = inner;
    inner.load(context, config, callbacks);
  }

  abstract load(
    context: T,
    config: LoaderConfiguration,
    callbacks: LoaderCallbacks<T>,
  ): void;

  protected abstract stop(): void;

  abort(): void {
    if (this.inner) return this.inner.abort();
    this.stop();
    const { callbacks, own } = this;
    if (callbacks?.onAbort && own)
      callbacks.onAbort(this.stats, own, this.response);
  }

  destroy(): void {
    if (this.inner) return this.inner.destroy();
    this.callbacks = null;
    this.stop();
    this.own = null;
  }

  getCacheAge(): number | null {
    if (this.inner) return this.inner.getCacheAge?.() ?? null;
    const age = this.response?.headers.get("age");
    return age ? Number.parseFloat(age) : null;
  }

  getResponseHeader(name: string): string | null {
    if (this.inner) return this.inner.getResponseHeader?.(name) ?? null;
    return this.response?.headers.get(name) ?? null;
  }
}

export function streamLoaders(source: StreamLoaderSource) {
  let firstFragmentTaken = false;

  class EarlyPlaylistLoader extends DelegatingLoader<PlaylistLoaderContext> {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private ageHeader: number | null = null;

    load(
      context: PlaylistLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<PlaylistLoaderContext>,
    ) {
      const early = source.takePlaylist(context.url);
      if (!early) return this.delegate(context, config, callbacks);
      this.own = context;
      this.callbacks = callbacks;
      const { stats } = this;
      stats.loading.start = early.startedAt;
      stats.loading.first = early.firstByteAt;
      stats.loading.end = early.endedAt;
      stats.loaded = stats.total = early.text.length;
      this.timer = setTimeout(() => {
        const { own } = this;
        this.callbacks?.onSuccess(
          { url: early.url, data: early.text, code: 200 },
          stats,
          own ?? context,
          null,
        );
      }, 0);
      this.ageHeader = early.age;
    }

    override getCacheAge(): number | null {
      return this.inner ? super.getCacheAge() : this.ageHeader;
    }

    protected stop() {
      clearTimeout(this.timer);
    }
  }

  class EarlyFragmentLoader extends DelegatingLoader<FragmentLoaderContext> {
    private controller: AbortController | null = null;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private done = false;

    load(
      context: FragmentLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<FragmentLoaderContext>,
    ) {
      if (firstFragmentTaken || context.rangeEnd)
        return this.delegate(context, config, callbacks);
      firstFragmentTaken = true;
      this.own = context;
      this.callbacks = callbacks;
      const early = source.takeFragment(context.url) ?? startFetch(context.url);
      this.controller = early.controller;
      this.stats.loading.start = early.startedAt;
      const { maxTimeToFirstByteMs, maxLoadTimeMs } = config.loadPolicy;
      const firstByteLimit =
        maxTimeToFirstByteMs && Number.isFinite(maxTimeToFirstByteMs)
          ? maxTimeToFirstByteMs
          : maxLoadTimeMs;
      this.arm(firstByteLimit);
      void this.read(early.response, maxLoadTimeMs);
    }

    private arm(ms: number) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.timedOut(), Math.max(0, ms));
    }

    private timedOut() {
      const { callbacks, own } = this;
      this.stop();
      if (callbacks && own) callbacks.onTimeout(this.stats, own, this.response);
    }

    private fail(code: number, text: string) {
      clearTimeout(this.timer);
      const { callbacks, own } = this;
      this.done = true;
      if (callbacks && own)
        callbacks.onError({ code, text }, own, this.response, this.stats);
    }

    private async read(pending: Promise<Response>, maxLoadTimeMs: number) {
      const { stats } = this;
      let response: Response;
      try {
        response = await pending;
      } catch (error) {
        if (!stats.aborted && !this.done) this.fail(0, String(error));
        return;
      }
      if (stats.aborted || this.done) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      this.response = response;
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return this.fail(
          response.status,
          response.statusText || "fetch, bad network response",
        );
      }
      stats.loading.first = Math.max(performance.now(), stats.loading.start);
      this.arm(maxLoadTimeMs - (stats.loading.first - stats.loading.start));
      stats.total = Number(response.headers.get("Content-Length")) || 0;
      const keyframes = createKeyframeReader();
      let searching = true;
      const chunks: Uint8Array[] = [];
      try {
        if (!response.body) throw new Error("The segment has no body");
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (stats.aborted || this.done) return;
          if (done) break;
          chunks.push(value);
          stats.loaded += value.length;
          stats.chunkCount++;
          if (searching) {
            try {
              const keyframe = keyframes.push(value);
              if (keyframe) {
                searching = false;
                source.onKeyframe(keyframe);
              }
            } catch {
              searching = false;
            }
          }
        }
      } catch (error) {
        if (!stats.aborted && !this.done) this.fail(0, String(error));
        return;
      }
      clearTimeout(this.timer);
      this.done = true;
      stats.loading.end = Math.max(performance.now(), stats.loading.first);
      stats.total = stats.loaded;
      const { callbacks, own } = this;
      if (callbacks && own)
        callbacks.onSuccess(
          {
            url: response.url,
            data: joinChunks(chunks, stats.loaded),
            code: response.status,
          },
          stats,
          own,
          response,
        );
    }

    protected stop() {
      clearTimeout(this.timer);
      if (this.controller && !this.done) {
        this.stats.aborted = true;
        this.controller.abort();
      }
      this.done = true;
    }
  }

  return { pLoader: EarlyPlaylistLoader, fLoader: EarlyFragmentLoader };
}

export function startFetch(url: string): EarlyFragment {
  const controller = new AbortController();
  return {
    url,
    controller,
    startedAt: performance.now(),
    response: fetch(url, { signal: controller.signal }),
  };
}
