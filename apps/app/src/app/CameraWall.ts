import { Effect, Schema, Stream } from "effect";
import * as Queue from "effect/Queue";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";

import { capturePriority, isStale } from "../components/snapshotQueue";
import { Camera, CameraOnRoute, Place, Route } from "../domain/types";
import { shortLabel } from "../places/places-store";
import { ActiveRecording, formatClipTime } from "../recording/hls-recording";
import { formatKm, kmNumber } from "./format";
import { FilmIcon, PlayIcon, RecordIcon, StopIcon } from "./icons";
import {
  PrioritizeSnapshots,
  RefreshAllSnapshots,
  RefreshSnapshot,
  RefreshStaleSnapshots,
  type TileFrame,
  type TileSnapshot,
  TileSnapshots,
  WallSnapshotLayer,
  watchSnapshots,
} from "./WallSnapshots";

type Layout = { cols: number; rows: number };

const LAYOUTS: { query: string; layout: Layout }[] = [
  { query: "(min-width: 1024px)", layout: { cols: 3, rows: 2 } },
  {
    query: "(min-width: 640px) and (max-height: 500px)",
    layout: { cols: 2, rows: 1 },
  },
  { query: "(min-width: 640px)", layout: { cols: 2, rows: 2 } },
  { query: "(min-height: 760px)", layout: { cols: 1, rows: 3 } },
  { query: "(min-height: 560px)", layout: { cols: 1, rows: 2 } },
  { query: "all", layout: { cols: 1, rows: 1 } },
];
const FALLBACK_LAYOUT: Layout = { cols: 1, rows: 1 };
const GAP_PX = 8;
const SCROLL_SETTLE_MS = 100;
const OWN_SCROLL_LIMIT_MS = 2_000;
const USER_SCROLL_INPUTS = [
  "pointerdown",
  "touchstart",
  "wheel",
  "keydown",
] as const;
const CLOCK_TICK = "15 seconds";

function currentLayoutIndex() {
  return LAYOUTS.findIndex(({ query }) => window.matchMedia(query).matches);
}

function layoutAt(index: number) {
  return LAYOUTS[index]?.layout ?? FALLBACK_LAYOUT;
}

const watchLayout = <Msg>(toMessage: (index: number) => Msg) =>
  Subscription.make(
    "layout",
    Stream.callback<Msg>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const lists = LAYOUTS.map(({ query }) => window.matchMedia(query));
          const onChange = () =>
            Queue.offerUnsafe(queue, toMessage(currentLayoutIndex()));
          for (const list of lists) list.addEventListener("change", onChange);
          return { lists, onChange };
        }),
        ({ lists, onChange }) =>
          Effect.sync(() => {
            for (const list of lists)
              list.removeEventListener("change", onChange);
          }),
      ),
    ),
  );

const watchFullscreen = <Msg>(toMessage: (on: boolean) => Msg) =>
  Subscription.make(
    "fullscreen",
    Stream.callback<Msg>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onChange = () =>
            Queue.offerUnsafe(
              queue,
              toMessage(document.fullscreenElement !== null),
            );
          document.addEventListener("fullscreenchange", onChange);
          return onChange;
        }),
        (onChange) =>
          Effect.sync(() => {
            document.removeEventListener("fullscreenchange", onChange);
            if (document.fullscreenElement) void document.exitFullscreen();
          }),
      ),
    ),
  );

const ToggleFullscreen = Command.make(
  "ToggleFullscreen",
  { args: { on: Schema.Boolean } },
  ({ on }) =>
    Effect.promise(() =>
      (on
        ? document.documentElement.requestFullscreen()
        : document.exitFullscreen()
      ).catch(() => undefined),
    ).pipe(Effect.as(Component.noop)),
);

const ScrollToPage = Mount.makeStream(
  "ScrollToPage",
  { args: { page: Schema.Number, pageSize: Schema.Number } },
  (scroller: HTMLElement, _args, changes) =>
    Stream.callback<number>((queue) =>
      Effect.gen(function* () {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let ownScroll: { left: number; startedAt: number } | null = null;
        const settle = () => {
          if (scroller.clientWidth === 0) return;
          if (ownScroll) {
            const arrived = Math.abs(scroller.scrollLeft - ownScroll.left) < 2;
            const overdue =
              performance.now() - ownScroll.startedAt > OWN_SCROLL_LIMIT_MS;
            if (!arrived && !overdue) {
              timer = setTimeout(settle, SCROLL_SETTLE_MS);
              return;
            }
            ownScroll = null;
          }
          Queue.offerUnsafe(
            queue,
            Math.round(scroller.scrollLeft / scroller.clientWidth),
          );
        };
        const onScroll = () => {
          clearTimeout(timer);
          timer = setTimeout(settle, SCROLL_SETTLE_MS);
        };
        const onUserInput = () => {
          ownScroll = null;
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            scroller.addEventListener("scroll", onScroll);
            for (const type of USER_SCROLL_INPUTS)
              scroller.addEventListener(type, onUserInput, { passive: true });
          }),
          () =>
            Effect.sync(() => {
              clearTimeout(timer);
              scroller.removeEventListener("scroll", onScroll);
              for (const type of USER_SCROLL_INPUTS)
                scroller.removeEventListener(type, onUserInput);
            }),
        );
        let scrolledPageSize: number | null = null;
        yield* Stream.runForEach(changes, ({ page, pageSize }) =>
          Effect.sync(() => {
            const left = page * scroller.clientWidth;
            if (scrolledPageSize === null) scrolledPageSize = pageSize;
            else if (scrolledPageSize !== pageSize) {
              scrolledPageSize = pageSize;
              scroller.scrollLeft = left;
            } else if (Math.abs(scroller.scrollLeft - left) >= 1) {
              ownScroll = { left, startedAt: performance.now() };
              scroller.scrollTo({ left, behavior: "smooth" });
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export const CameraWallProps = Schema.Struct({
  camerasOnRoute: Schema.Array(CameraOnRoute),
  origin: Place,
  destination: Place,
  route: Route,
  interactive: Schema.Boolean,
  activeRecordings: Schema.Array(ActiveRecording),
  clipCount: Schema.Number,
});
type CameraWallProps = typeof CameraWallProps.Type;

export const CameraWallModel = Schema.Struct({
  layoutIndex: Schema.Number,
  firstIndex: Schema.Number,
  snapshots: TileSnapshots,
  now: Schema.Number,
  fullscreen: Schema.Boolean,
  fullscreenEnabled: Schema.Boolean,
});
type CameraWallModel = typeof CameraWallModel.Type;

export const CameraWallMessage = UiSchema.TaggedEnum({
  ChangedSnapshots: { snapshots: TileSnapshots },
  ChangedLayout: { index: Schema.Number },
  ChangedFullscreen: { on: Schema.Boolean },
  Ticked: { now: Schema.Number },
  ScrolledToPage: { page: Schema.Number },
  PressedWallKey: { key: Schema.String },
  ClickedRefreshAll: {},
  ClickedPreviousPage: {},
  ClickedNextPage: {},
  ClickedPage: { page: Schema.Number },
  ClickedFullscreen: {},
  ClickedClose: {},
  ClickedTile: { id: Schema.String },
  ClickedLive: { camera: Camera },
  ClickedRecord: { camera: Camera },
  ClickedOpenRecordings: {},
});

export const CameraWallEvents = UiSchema.TaggedEnum({
  RequestedLive: { camera: Camera },
  RequestedToggleRecord: { camera: Camera },
  RequestedOpenRecordings: {},
  RequestedClose: {},
});

const Msg = CameraWallMessage;
const Events = CameraWallEvents;

type WallEntry = CameraOnRoute & { order: number };

function pagesOf(camerasOnRoute: readonly CameraOnRoute[], pageSize: number) {
  const entries = camerasOnRoute.map((c, index) => ({
    ...c,
    order: index + 1,
  }));
  const pages: WallEntry[][] = [];
  for (let i = 0; i < entries.length; i += pageSize)
    pages.push(entries.slice(i, i + pageSize));
  return pages;
}

function paging(props: CameraWallProps, model: CameraWallModel) {
  const { cols, rows } = layoutAt(model.layoutIndex);
  const pageSize = cols * rows;
  const pageCount = Math.ceil(props.camerasOnRoute.length / pageSize);
  const activePage = Math.min(
    Math.floor(model.firstIndex / pageSize),
    pageCount - 1,
  );
  return { cols, rows, pageSize, pageCount, activePage };
}

function prioritize(props: CameraWallProps, model: CameraWallModel) {
  const { pageSize, activePage } = paging(props, model);
  return PrioritizeSnapshots.make({
    order: capturePriority(
      props.camerasOnRoute.map((c) => c.camera.id),
      pageSize,
      activePage,
    ),
  }).pipe(Command.asNoop);
}

const PENDING: TileSnapshot = { kind: "pending", frame: null };

function queued(snapshot: TileSnapshot): TileSnapshot {
  return snapshot.kind === "captured" || snapshot.kind === "offline"
    ? { kind: "pending", frame: snapshot.frame }
    : snapshot;
}

const STALE_BADGE = { text: "Stale", className: "bg-slate-500 text-slate-200" };
const LAST_SEEN_BADGE = {
  text: "Last seen",
  className: "bg-slate-500 text-slate-100",
};
const BADGES: Record<
  TileSnapshot["kind"],
  { text: string; className: string }
> = {
  pending: { text: "Updating", className: "bg-amber-400 text-slate-950" },
  capturing: { text: "Updating", className: "bg-amber-400 text-slate-950" },
  captured: { text: "Snapshot", className: "bg-sky-600 text-white" },
  offline: { text: "No signal", className: "bg-slate-600 text-slate-100" },
};

function frameTime({ capturedAt, endedAt }: TileFrame, now: number) {
  const takenAt = new Date(endedAt ?? capturedAt);
  const clock = [takenAt.getHours(), takenAt.getMinutes(), takenAt.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  const minutes = Math.floor((now - takenAt.getTime()) / 60_000);
  const ago =
    minutes < 1
      ? "just now"
      : minutes < 60
        ? `${minutes} min ago`
        : `${Math.floor(minutes / 60)} h ago`;
  return `${clock} · ${ago}`;
}

function pageIndicator(first: WallEntry, last: WallEntry, total: number) {
  const cameras =
    first === last
      ? `Camera ${first.order}`
      : `Cameras ${first.order}–${last.order}`;
  const [fromKm, toKm] = [kmNumber(first.alongM), kmNumber(last.alongM)];
  return `${cameras} of ${total} · km ${fromKm === toKm ? fromKm : `${fromKm}–${toKm}`}`;
}

const WALL_KEYS = new Set(["Escape", "ArrowLeft", "ArrowRight", "Home", "End"]);

const CameraWallDef = Html.component({
  name: "CameraWall",
  props: CameraWallProps,
  model: CameraWallModel,
  message: CameraWallMessage,
  events: CameraWallEvents,
});

type H = Html.H<typeof CameraWallMessage.Type>;

function goToPage(
  $: { props: CameraWallProps; model: CameraWallModel },
  page: number,
) {
  const { pageSize, pageCount, activePage } = paging($.props, $.model);
  const target = Math.max(0, Math.min(page, pageCount - 1));
  return target === activePage ? null : target * pageSize;
}

function Tile(
  h: H,
  entry: WallEntry,
  snapshot: TileSnapshot,
  now: number,
  activeRec: ActiveRecording | undefined,
) {
  const { camera, alongM, order } = entry;
  const frame = snapshot.frame;
  const badge =
    snapshot.kind === "pending" &&
    frame &&
    isStale(new Date(frame.capturedAt), now)
      ? STALE_BADGE
      : snapshot.kind === "captured" && frame?.endedAt
        ? LAST_SEEN_BADGE
        : BADGES[snapshot.kind];
  const busy = snapshot.kind === "pending" || snapshot.kind === "capturing";
  return h.div
    .key(camera.id)
    .attrs({
      "data-testid": "wall-tile",
      "data-order": String(order),
      "data-along-m": alongM.toFixed(1),
      "data-stream-id": camera.streamId,
      "data-snapshot": snapshot.kind,
      "data-captured-at": frame
        ? new Date(frame.capturedAt).toISOString()
        : undefined,
    })
    .class(
      `relative aspect-video overflow-hidden rounded-md bg-slate-900 ${
        activeRec ? "ring-2 ring-red-500" : "ring-1 ring-white/10"
      } focus-within:ring-2 focus-within:ring-orange-400 hover:ring-2 hover:ring-orange-400`,
    )
    .children(
      h.button
        .attrs({
          type: "button",
          "aria-label": `Refresh the snapshot of camera ${order}: ${camera.name}`,
        })
        .class("absolute inset-0 focus-visible:outline-none")
        .on("click", Msg.ClickedTile({ id: camera.id }))
        .children(
          frame &&
            h.img
              .attrs({
                src: frame.url,
                alt: "",
                "data-testid": "wall-snapshot",
              })
              .class(
                `h-full w-full object-cover ${snapshot.kind === "offline" ? "opacity-70" : ""}`,
              ),
        ),
      busy &&
        h.span
          .class(
            "pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-950/40 text-xs text-slate-200",
          )
          .children(
            h.span
              .class(
                "h-6 w-6 animate-spin rounded-full border-2 border-white/30 border-t-white",
              )
              .attr("aria-hidden", "true"),
            !frame && (snapshot.kind === "pending" ? "Queued" : "Capturing…"),
          ),
      snapshot.kind === "offline" &&
        !frame &&
        h.span
          .class(
            "pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center text-xs text-slate-200",
          )
          .children(
            h.span.class("font-semibold").children("No signal right now"),
            h.span
              .class("text-slate-400")
              .children("Retries on its own · tap to try now"),
          ),
      h.span
        .class(
          "pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 bg-gradient-to-b from-black/70 to-transparent p-2",
        )
        .children(
          h.span.class("flex flex-wrap items-center gap-1.5").children(
            h.span
              .class(
                "flex h-6 min-w-6 items-center justify-center rounded-full bg-orange-500 px-1 text-xs font-bold text-white",
              )
              .children(String(order)),
            h.span
              .class(
                "rounded bg-black/60 px-1.5 py-0.5 text-[11px] font-medium tabular-nums",
              )
              .children(`km ${kmNumber(alongM)}`),
            activeRec &&
              h.span
                .attr("data-testid", "wall-tile-rec")
                .class(
                  "inline-flex items-center gap-1 rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-white uppercase tabular-nums",
                )
                .children(
                  h.span
                    .attr("aria-hidden", "true")
                    .class("h-1.5 w-1.5 animate-pulse rounded-full bg-white"),
                  `REC ${formatClipTime(activeRec.durationS)}`,
                ),
          ),
          h.span
            .class("flex items-center gap-1.5")
            .children(
              frame &&
                h.span
                  .class(
                    "rounded bg-black/60 px-1.5 py-0.5 text-[11px] tabular-nums",
                  )
                  .attr("data-testid", "wall-tile-time")
                  .children(frameTime(frame, now)),
              h.span
                .class(
                  `rounded px-1.5 py-0.5 text-[10px] font-bold tracking-wide uppercase ${badge.className}`,
                )
                .attr("data-testid", "wall-tile-status")
                .children(badge.text),
            ),
        ),
      h.span
        .class(
          "pointer-events-none absolute inset-x-0 bottom-0 flex items-end gap-2 bg-gradient-to-t from-black/85 to-transparent p-2 pt-6",
        )
        .children(
          h.span
            .class("min-w-0 flex-1")
            .children(
              h.span
                .class("block truncate text-sm leading-tight font-semibold")
                .children(camera.name),
              h.span
                .class("block truncate text-[11px] text-slate-300")
                .children(camera.district),
            ),
          h.span.class("flex shrink-0 items-center gap-1.5").children(
            h.button
              .attrs({
                type: "button",
                "data-testid": "wall-record-btn",
                "aria-pressed": activeRec ? "true" : "false",
                "aria-label": activeRec
                  ? `Stop recording camera ${order}: ${camera.name}`
                  : `Record camera ${order}: ${camera.name}`,
              })
              .class(
                activeRec
                  ? "pointer-events-auto inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded bg-white px-2 py-1 text-[11px] font-bold tracking-wide text-red-700 uppercase shadow hover:bg-red-50 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
                  : "pointer-events-auto inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded bg-slate-900/85 px-2 py-1 text-[11px] font-bold tracking-wide text-white uppercase ring-1 ring-white/25 hover:bg-slate-800 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none",
              )
              .on("click", Msg.ClickedRecord({ camera }))
              .children(
                activeRec
                  ? StopIcon(h, "size-2.5 text-red-600")
                  : RecordIcon(h, "size-2.5 text-red-400"),
                activeRec ? "Stop" : "Rec",
              ),
            h.button
              .attrs({
                type: "button",
                "aria-label": `Watch camera ${order} live: ${camera.name}`,
              })
              .class(
                "pointer-events-auto inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded bg-red-600 px-2 py-1 text-[11px] font-bold tracking-wide text-white uppercase hover:bg-red-500 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none",
              )
              .on("click", Msg.ClickedLive({ camera }))
              .on(
                "pointerdown",
                (pointer) =>
                  void import("../components/liveStart").then((module) =>
                    module.prefetchLiveStart(camera.streamId, pointer),
                  ),
              )
              .children(PlayIcon(h, "size-2.5"), "Live"),
          ),
        ),
    );
}

function WallButton(
  h: H,
  label: string,
  disabled: boolean,
  message: typeof CameraWallMessage.Type,
  text: string,
) {
  return h.button
    .attrs({ type: "button", "aria-label": label, title: label })
    .disabled(disabled)
    .on("click", message)
    .class("wall-btn w-11 text-base leading-none")
    .children(text);
}

export const CameraWallNoDeps = CameraWallDef.make({
  init: ($) => {
    const model: CameraWallModel = {
      layoutIndex: currentLayoutIndex(),
      firstIndex: 0,
      snapshots: {},
      now: Date.now(),
      fullscreen: document.fullscreenElement !== null,
      fullscreenEnabled: document.fullscreenEnabled,
    };
    return $.set(model).run(prioritize($.props, model));
  },
  update: {
    ChangedSnapshots: ($, { snapshots }) => $.evolve({ snapshots }),
    ChangedLayout: ($, { index }) => {
      const next = { ...$.model, layoutIndex: index };
      return $.evolve({ layoutIndex: index }).run(prioritize($.props, next));
    },
    ChangedFullscreen: ($, { on }) => $.evolve({ fullscreen: on }),
    Ticked: ($, { now }) =>
      $.evolve({ now }).run(
        RefreshStaleSnapshots.make({}).pipe(Command.asNoop),
      ),
    ScrolledToPage: ($, { page }) => {
      const { pageSize, activePage } = paging($.props, $.model);
      if (page * pageSize === $.model.firstIndex) return $.model;
      const next = { ...$.model, firstIndex: page * pageSize };
      const changed = paging($.props, next).activePage !== activePage;
      const step = $.evolve({ firstIndex: next.firstIndex });
      return changed ? step.run(prioritize($.props, next)) : step;
    },
    PressedWallKey: ($, { key }) => {
      if (key === "Escape") return $.emit(Events.RequestedClose());
      const { activePage, pageCount } = paging($.props, $.model);
      const page =
        key === "ArrowLeft"
          ? activePage - 1
          : key === "ArrowRight"
            ? activePage + 1
            : key === "Home"
              ? 0
              : pageCount - 1;
      const firstIndex = goToPage($, page);
      return firstIndex === null
        ? $.model
        : $.evolve({ firstIndex }).run(
            prioritize($.props, { ...$.model, firstIndex }),
          );
    },
    ClickedPreviousPage: ($) => {
      const firstIndex = goToPage($, paging($.props, $.model).activePage - 1);
      return firstIndex === null
        ? $.model
        : $.evolve({ firstIndex }).run(
            prioritize($.props, { ...$.model, firstIndex }),
          );
    },
    ClickedNextPage: ($) => {
      const firstIndex = goToPage($, paging($.props, $.model).activePage + 1);
      return firstIndex === null
        ? $.model
        : $.evolve({ firstIndex }).run(
            prioritize($.props, { ...$.model, firstIndex }),
          );
    },
    ClickedPage: ($, { page }) => {
      const firstIndex = goToPage($, page);
      return firstIndex === null
        ? $.model
        : $.evolve({ firstIndex }).run(
            prioritize($.props, { ...$.model, firstIndex }),
          );
    },
    ClickedRefreshAll: ($) =>
      $.evolve({
        snapshots: (snapshots) =>
          Object.fromEntries(
            Object.entries(snapshots).map(([id, snapshot]) => [
              id,
              queued(snapshot),
            ]),
          ),
      }).run(RefreshAllSnapshots.make({}).pipe(Command.asNoop)),
    ClickedFullscreen: ($) =>
      $.run(ToggleFullscreen.make({ on: !$.model.fullscreen })),
    ClickedClose: ($) => $.emit(Events.RequestedClose()),
    ClickedTile: ($, { id }) => {
      const snapshot = $.model.snapshots[id];
      return (
        snapshot
          ? $.evolve({
              snapshots: (snapshots) => ({
                ...snapshots,
                [id]: queued(snapshot),
              }),
            })
          : $
      ).run(RefreshSnapshot.make({ id }).pipe(Command.asNoop));
    },
    ClickedLive: ($, { camera }) => $.emit(Events.RequestedLive({ camera })),
    ClickedRecord: ($, { camera }) =>
      $.emit(Events.RequestedToggleRecord({ camera })),
    ClickedOpenRecordings: ($) => $.emit(Events.RequestedOpenRecordings()),
  },
  subscriptions: ({ props }) => [
    watchSnapshots(
      props.camerasOnRoute.map((c) => c.camera),
      (snapshots) => Msg.ChangedSnapshots({ snapshots }),
    ),
    watchLayout((index) => Msg.ChangedLayout({ index })),
    watchFullscreen((on) => Msg.ChangedFullscreen({ on })),
    Subscription.make(
      "clock",
      Stream.tick(CLOCK_TICK).pipe(
        Stream.drop(1),
        Stream.mapEffect(() =>
          Effect.clockWith((clock) => clock.currentTimeMillis),
        ),
        Stream.map((now) => Msg.Ticked({ now })),
      ),
    ),
    props.interactive &&
      HtmlSubscription.onDocument(
        "keydown",
        ({ key }) =>
          WALL_KEYS.has(key) ? Msg.PressedWallKey({ key }) : undefined,
        { preventDefault: true },
      ),
  ],
  view: (h, model) => {
    const {
      camerasOnRoute,
      origin,
      destination,
      route,
      activeRecordings,
      clipCount,
    } = h.props;
    const activeByCamera = new Map(
      activeRecordings.map((rec) => [rec.cameraId, rec]),
    );
    const { cols, rows, pageSize, pageCount, activePage } = paging(
      h.props,
      model,
    );
    const pages = pagesOf(camerasOnRoute, pageSize);
    let settled = 0;
    let capturing = 0;
    for (const { camera } of camerasOnRoute) {
      const kind = model.snapshots[camera.id]?.kind;
      if (kind === "captured" || kind === "offline") settled++;
      if (kind === "capturing") capturing++;
    }
    const page = pages[activePage] ?? [];
    const first = page[0];
    const last = page[page.length - 1];
    const gridWidth = `min(100cqw, calc((100cqh - ${(rows - 1) * GAP_PX}px) * 16 / 9 * ${cols} / ${rows} + ${(cols - 1) * GAP_PX}px))`;

    return h.div
      .attrs({
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "All cameras on the route",
        "data-testid": "camera-wall",
        "data-captures-in-flight": String(capturing),
      })
      .class(
        "fixed inset-0 z-[1500] flex flex-col bg-slate-950 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] text-slate-100",
      )
      .children(
        h.header
          .class(
            "flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-white/10 px-3 py-2",
          )
          .children(
            h.div.class("min-w-0 flex-1 basis-full lg:basis-0").children(
              h.p
                .class("truncate text-sm font-semibold")
                .attr("title", `${origin.label} → ${destination.label}`)
                .children(
                  `${shortLabel(origin.label)} → ${shortLabel(destination.label)}`,
                ),
              h.p
                .class("text-xs text-slate-400")
                .children(
                  `${formatKm(route.distanceM)} · ${Math.round(route.durationS / 60)} min · ${camerasOnRoute.length} cameras · `,
                  h.span
                    .class("tabular-nums")
                    .attr("data-testid", "wall-snapshot-progress")
                    .children(`Snapshots ${settled}/${camerasOnRoute.length}`),
                ),
            ),
            first &&
              last &&
              h.p
                .class("text-xs text-slate-300 tabular-nums")
                .attr("data-testid", "wall-page-indicator")
                .children(pageIndicator(first, last, camerasOnRoute.length)),
            h.div.class("flex flex-wrap items-center gap-1").children(
              (activeRecordings.length > 0 || clipCount > 0) &&
                h.button
                  .attrs({
                    type: "button",
                    "data-testid": "wall-recordings-btn",
                  })
                  .class(
                    "wall-btn mr-1 inline-flex items-center gap-1.5 px-3 tabular-nums",
                  )
                  .on("click", Msg.ClickedOpenRecordings())
                  .children(
                    activeRecordings.length > 0
                      ? h.span
                          .attr("aria-hidden", "true")
                          .class(
                            "h-2 w-2 animate-pulse rounded-full bg-red-500",
                          )
                      : FilmIcon(h, "size-3.5"),
                    activeRecordings.length > 0
                      ? clipCount > 0
                        ? `REC ${activeRecordings.length} · Recordings (${clipCount})`
                        : `REC ${activeRecordings.length} · Recordings`
                      : `Recordings (${clipCount})`,
                  ),
              h.button
                .attr("type", "button")
                .class("wall-btn mr-1 px-3")
                .on("click", Msg.ClickedRefreshAll())
                .children("Refresh all"),
              WallButton(
                h,
                "Previous page",
                activePage === 0,
                Msg.ClickedPreviousPage(),
                "‹",
              ),
              WallButton(
                h,
                "Next page",
                activePage >= pageCount - 1,
                Msg.ClickedNextPage(),
                "›",
              ),
              model.fullscreenEnabled &&
                h.button
                  .attr("type", "button")
                  .class("wall-btn px-3")
                  .on("click", Msg.ClickedFullscreen())
                  .children(
                    model.fullscreen ? "Exit full screen" : "Full screen",
                  ),
              h.button
                .attr("type", "button")
                .class("wall-btn ml-1 px-3")
                .on("click", Msg.ClickedClose())
                .children("Close"),
            ),
          ),
        h.div
          .attr("data-testid", "wall-scroller")
          .class(
            "flex min-h-0 flex-1 snap-x snap-mandatory [scrollbar-width:none] overflow-x-auto overflow-y-hidden",
          )
          .onMount(
            ScrollToPage({ page: activePage, pageSize }).pipe(
              Mount.map((scrolled) => Msg.ScrolledToPage({ page: scrolled })),
            ),
          )
          .children(
            pages.map((entries, index) =>
              h.section
                .key(String(index))
                .attrs({
                  "aria-label": `Page ${index + 1} of ${pages.length}`,
                  "data-testid": "wall-page",
                  "data-active": String(index === activePage),
                })
                .class(
                  "[container-type:size] flex h-full w-full shrink-0 snap-start snap-always items-center justify-center p-2",
                )
                .children(
                  h.div
                    .class("grid")
                    .style({
                      gap: `${GAP_PX}px`,
                      gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                      width: gridWidth,
                    })
                    .children(
                      entries.map((entry) =>
                        Tile(
                          h,
                          entry,
                          model.snapshots[entry.camera.id] ?? PENDING,
                          model.now,
                          activeByCamera.get(entry.camera.id),
                        ),
                      ),
                      Array.from(
                        { length: pageSize - entries.length },
                        (_, filler) =>
                          h.div
                            .key(`filler-${filler}`)
                            .attr("aria-hidden", "true")
                            .class("aspect-video"),
                      ),
                    ),
                ),
            ),
          ),
        h.nav
          .attr("aria-label", "Wall pages")
          .class("flex items-center gap-1 px-3")
          .children(
            h.span
              .class(
                "shrink-0 text-[10px] tracking-wide text-slate-500 uppercase",
              )
              .children("Start"),
            pages.map((entries, index) =>
              h.button
                .key(String(index))
                .attrs({
                  type: "button",
                  "aria-label": `Page ${index + 1}: cameras ${entries[0]?.order}–${entries[entries.length - 1]?.order}`,
                  "aria-current": index === activePage ? "page" : undefined,
                })
                .on("click", Msg.ClickedPage({ page: index }))
                .class("group flex h-11 min-w-0 flex-1 items-center")
                .children(
                  h.span.class(
                    `h-1 w-full rounded-full ${
                      index === activePage
                        ? "bg-orange-400"
                        : "bg-white/20 group-hover:bg-white/40"
                    }`,
                  ),
                ),
            ),
            h.span
              .class(
                "shrink-0 text-[10px] tracking-wide text-slate-500 uppercase",
              )
              .children("Destination"),
          ),
      );
  },
});

export const CameraWall = CameraWallNoDeps.pipe(
  Component.provide(WallSnapshotLayer),
);
