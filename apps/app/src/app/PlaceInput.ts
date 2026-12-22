import { Effect, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { Place } from "../domain/types";
import { PlaceField } from "../flow/route-flow";
import {
  type MapsPaste,
  mapsPlace,
  mapsSearchUrl,
  readMapsPaste,
} from "../gmaps/gmaps-link";
import {
  PlacesState,
  placeSuggestions,
  QUICK_NAMES,
  savedPlaceAt,
  shortLabel,
} from "../places/places-store";
import { GetPointLabel } from "../queries/GetPointLabel";
import { SearchPlaces } from "../queries/SearchPlaces";
import { CloseIcon, RecentIcon, StarIcon } from "./icons";

export const SEARCH_DEBOUNCE_MS = 450;
export const MIN_SEARCH_LENGTH = 3;
const SEARCH_KEYS = new Set(["Escape", "Enter"]);

const SearchInput = Html.ref("SearchInput", "input");

export const LinkStatus = Schema.Literals(["idle", "reading", "failed"]);
export type LinkStatus = typeof LinkStatus.Type;

const NOT_A_MAPS_LINK =
  "That is not a Google Maps link. In Google Maps, tap Share, then Copy link.";
const NO_CLIPBOARD =
  "Could not read the clipboard. Paste the link into the search box instead.";
const LINK_NOTE: Record<LinkStatus, string> = {
  idle: "",
  reading: "Reading the Google Maps link…",
  failed:
    "Could not read that link. In Google Maps, press and hold the place, copy its coordinates and paste them here, or pick on the map.",
};

export const PlaceInputProps = Schema.Struct({
  field: PlaceField,
  title: Schema.String,
  place: Schema.NullOr(Place),
  status: Schema.String,
  picking: Schema.Boolean,
  withLocate: Schema.Boolean,
  places: PlacesState,
  link: LinkStatus,
});

export const PlaceInputModel = Schema.Struct({
  text: Schema.String,
  query: Schema.String,
  focused: Schema.Boolean,
  saving: Schema.Boolean,
  name: Schema.String,
  awayFrom: Schema.NullOr(Schema.String),
  pasteError: Schema.String,
});

export const PlaceInputMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { value: Schema.String },
  SettledSearch: { text: Schema.String },
  FocusedSearch: {},
  BlurredSearch: {},
  PressedSearchKey: { key: Schema.String },
  ClickedPlace: { place: Place },
  ClickedClear: {},
  ClickedPick: {},
  ClickedCancelPick: {},
  ClickedLocate: {},
  ClickedStar: {},
  ClickedQuickName: { name: Schema.String },
  UpdatedName: { value: Schema.String },
  SubmittedSaveForm: {},
  ClickedCancelSave: {},
  ClickedOpenMaps: {},
  ClickedDismissMaps: {},
  ClickedPasteLink: {},
  PastedClipboard: { text: Schema.String },
  FailedPasteClipboard: {},
  ClickedPasted: {},
});

export const PlaceInputEvents = UiSchema.TaggedEnum({
  Chose: { place: Place },
  Cleared: {},
  RequestedPick: {},
  CancelledPick: {},
  RequestedLocate: {},
  Saved: { name: Schema.String, place: Place },
  RequestedLink: { url: Schema.String },
});

const Msg = PlaceInputMessage;
const Events = PlaceInputEvents;

const blurSearch = HtmlCommand.Blur.make({ ref: SearchInput }).pipe(
  Command.asNoop,
);

const focusSearch = HtmlCommand.Focus.make({ ref: SearchInput }).pipe(
  Command.asNoop,
);

const ReadClipboard = Command.make("ReadClipboard", { args: {} }, () =>
  Effect.tryPromise(() => navigator.clipboard.readText()).pipe(
    Effect.map((text) => Msg.PastedClipboard({ text })),
    Effect.catch(() => Effect.succeed(Msg.FailedPasteClipboard())),
  ),
);

function pasted(paste: MapsPaste) {
  return paste.kind === "point"
    ? Events.Chose({ place: mapsPlace(paste.position, paste.name) })
    : Events.RequestedLink({ url: paste.url });
}

function placeKey(place: Place | null) {
  return place ? `${place.position.lat},${place.position.lng}` : "";
}

const PlaceInputDef = Html.component({
  name: "PlaceInput",
  props: PlaceInputProps,
  model: PlaceInputModel,
  message: PlaceInputMessage,
  events: PlaceInputEvents,
  queries: {
    results: {
      query: SearchPlaces,
      args: ({ model }) =>
        model.query.length >= MIN_SEARCH_LENGTH &&
        readMapsPaste(model.query) === null
          ? { text: model.query }
          : undefined,
    },
    label: {
      query: GetPointLabel,
      args: ({ props }) =>
        props.place &&
        props.place.source !== "search" &&
        props.place.source !== "gmaps"
          ? { lat: props.place.position.lat, lng: props.place.position.lng }
          : undefined,
    },
  },
});

const SOURCE_NOTE = {
  gps: "My location",
  map: "Picked on map",
  search: null,
  gmaps: "From Google Maps",
};

function savedAs(place: Place | null, name: string) {
  const trimmed = name.trim();
  return place && trimmed ? Events.Saved({ name: trimmed, place }) : null;
}

export const PlaceInput = PlaceInputDef.make({
  init: () => ({
    text: "",
    query: "",
    focused: false,
    saving: false,
    name: "",
    awayFrom: null,
    pasteError: "",
  }),
  update: {
    UpdatedSearch: ($, { value }) => $.evolve({ text: value }),
    SettledSearch: ($, { text }) => $.evolve({ query: text }),
    FocusedSearch: ($) => $.evolve({ focused: true }),
    BlurredSearch: ($) => $.evolve({ focused: false }),
    PressedSearchKey: ($, { key }) => {
      if (key === "Escape") return $.run(blurSearch);
      const text = $.model.text.trim();
      return key === "Enter" && text.length >= MIN_SEARCH_LENGTH
        ? $.evolve({ query: text })
        : $.model;
    },
    ClickedPlace: ($, { place }) =>
      $.evolve({ text: "" }).run(blurSearch).emit(Events.Chose({ place })),
    ClickedClear: ($) => $.emit(Events.Cleared()),
    ClickedPick: ($) => $.emit(Events.RequestedPick()),
    ClickedCancelPick: ($) => $.emit(Events.CancelledPick()),
    ClickedLocate: ($) => $.emit(Events.RequestedLocate()),
    ClickedStar: ($) => $.evolve({ saving: (saving) => !saving }),
    ClickedQuickName: ($, { name }) => {
      const saved = savedAs($.props.place, name);
      return saved
        ? $.evolve({ saving: false, name: "" }).emit(saved)
        : $.model;
    },
    UpdatedName: ($, { value }) => $.evolve({ name: value }),
    SubmittedSaveForm: ($) => {
      const saved = savedAs($.props.place, $.model.name);
      return saved
        ? $.evolve({ saving: false, name: "" }).emit(saved)
        : $.model;
    },
    ClickedCancelSave: ($) => $.evolve({ saving: false }),
    ClickedOpenMaps: ($) =>
      $.evolve({ awayFrom: placeKey($.props.place), pasteError: "" }),
    ClickedDismissMaps: ($) => $.evolve({ awayFrom: null, pasteError: "" }),
    ClickedPasteLink: ($) => $.run(ReadClipboard.make({})),
    PastedClipboard: ($, { text }) => {
      const paste = readMapsPaste(text);
      return paste
        ? $.evolve({ text: "", query: "", awayFrom: null, pasteError: "" })
            .run(blurSearch)
            .emit(pasted(paste))
        : $.evolve({ pasteError: NOT_A_MAPS_LINK });
    },
    FailedPasteClipboard: ($) =>
      $.evolve({ pasteError: NO_CLIPBOARD }).run(focusSearch),
    ClickedPasted: ($) => {
      const paste = readMapsPaste($.model.text);
      return paste
        ? $.evolve({ text: "", query: "", awayFrom: null, pasteError: "" })
            .run(blurSearch)
            .emit(pasted(paste))
        : $.model;
    },
  },
  subscriptions: ({ model }) => [
    model.text.trim() !== model.query &&
      Subscription.make("settle-search", model.text.trim(), (text) =>
        Stream.fromEffect(
          Effect.as(
            Effect.sleep(SEARCH_DEBOUNCE_MS),
            Msg.SettledSearch({ text }),
          ),
        ),
      ),
  ],
  view: (h, model) => {
    const { field, title, place, status, picking, places } = h.props;
    const savedName = place ? savedPlaceAt(places, place)?.name : undefined;
    const suggestions = model.focused
      ? placeSuggestions(places, model.text)
      : [];
    const trimmed = model.text.trim();
    const paste = readMapsPaste(model.text);
    const showResults =
      paste === null &&
      trimmed.length >= MIN_SEARCH_LENGTH &&
      model.query === trimmed;
    const away = model.awayFrom !== null && model.awayFrom === placeKey(place);
    const results = h.queries.results;
    const found = AsyncResult.isSuccess(results) ? results.value : undefined;
    const described = h.queries.label;
    const label =
      (AsyncResult.isSuccess(described) ? described.value : null) ??
      place?.label;

    return h.section
      .class("space-y-2")
      .attr("aria-label", title)
      .children(
        h.div.class("flex items-center justify-between gap-2").children(
          h.h2
            .class(
              "text-xs font-semibold tracking-wide text-slate-500 uppercase",
            )
            .children(title),
          h.div.class("flex gap-1").children(
            h.props.withLocate &&
              h.button
                .attr("type", "button")
                .class("btn")
                .on("click", Msg.ClickedLocate())
                .children("Use my location"),
            h.button
              .attr("type", "button")
              .class(picking ? "btn btn-active" : "btn")
              .on(
                "click",
                picking ? Msg.ClickedCancelPick() : Msg.ClickedPick(),
              )
              .children(picking ? "Cancel pick" : "Pick on map"),
          ),
        ),
        place
          ? h.div
              .class(
                "relative flex items-start justify-between gap-2 rounded-md bg-slate-100 px-3 py-2",
              )
              .children(
                h.div.class("min-w-0 text-sm").children(
                  savedName !== undefined &&
                    h.p
                      .class("font-semibold text-blue-700")
                      .attr("data-testid", "saved-name")
                      .children(savedName),
                  h.p
                    .class(
                      savedName !== undefined
                        ? "truncate text-xs text-slate-600"
                        : "truncate font-medium text-slate-900",
                    )
                    .attr("data-testid", "place-label")
                    .children(label ?? ""),
                  SOURCE_NOTE[place.source] !== null &&
                    h.p
                      .class("text-xs text-slate-500")
                      .children(SOURCE_NOTE[place.source] ?? ""),
                ),
                h.div.class("-my-2 -mr-3 flex shrink-0 items-center").children(
                  h.button
                    .attr("type", "button")
                    .class(
                      `flex size-11 items-center justify-center ${
                        savedName !== undefined
                          ? "text-amber-500"
                          : "text-slate-400 hover:text-amber-500"
                      }`,
                    )
                    .attrs({
                      "aria-label":
                        savedName !== undefined
                          ? `Rename ${savedName}`
                          : `Save ${field} as…`,
                      "aria-expanded": `${model.saving}`,
                    })
                    .on("click", Msg.ClickedStar())
                    .children(StarIcon(h, savedName !== undefined)),
                  model.saving &&
                    h.form
                      .attr("aria-label", `Save ${field}`)
                      .class(
                        "absolute inset-x-0 top-full z-[1001] mt-1 space-y-2 rounded-md border border-slate-200 bg-white p-3 shadow-lg",
                      )
                      .on("submit", Msg.SubmittedSaveForm(), {
                        preventDefault: true,
                      })
                      .children(
                        h.p
                          .class("text-xs font-semibold text-slate-500")
                          .children("Save as"),
                        h.div.class("flex flex-wrap gap-2").children(
                          QUICK_NAMES.map((quick) =>
                            h.button
                              .key(quick)
                              .attr("type", "button")
                              .class("btn px-3 py-1.5 text-sm")
                              .on(
                                "click",
                                Msg.ClickedQuickName({ name: quick }),
                              )
                              .children(quick),
                          ),
                        ),
                        h.div.class("flex gap-2").children(
                          h.input
                            .value(model.name)
                            .attrs({
                              placeholder: "Other name, e.g. Gym",
                              "aria-label": `Name for ${field}`,
                            })
                            .class(
                              "min-h-11 min-w-0 flex-1 rounded-md border border-slate-300 px-2 py-1.5 text-base outline-none focus:border-blue-500",
                            )
                            .on("input", ({ value }) =>
                              Msg.UpdatedName({ value }),
                            ),
                          h.button
                            .attr("type", "submit")
                            .class("btn px-3 py-1.5 text-sm")
                            .disabled(!model.name.trim())
                            .children("Save"),
                          h.button
                            .attr("type", "button")
                            .class("btn px-3 py-1.5 text-sm")
                            .on("click", Msg.ClickedCancelSave())
                            .children("Cancel"),
                        ),
                      ),
                  h.button
                    .attr("type", "button")
                    .class(
                      "flex size-11 items-center justify-center text-slate-400 hover:text-slate-700",
                    )
                    .attr("aria-label", `Clear ${field}`)
                    .on("click", Msg.ClickedClear())
                    .children(CloseIcon(h)),
                ),
              )
          : status !== "" &&
              h.div
                .class(
                  "rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-600",
                )
                .children(status),
        picking &&
          h.p
            .class("text-sm text-blue-700")
            .children(`Click the map to set the ${field}.`),
        h.props.link !== "idle" &&
          h.p
            .attr("role", "status")
            .class(
              h.props.link === "failed"
                ? "text-sm text-red-600"
                : "text-sm text-slate-600",
            )
            .children(LINK_NOTE[h.props.link]),
        away &&
          h.div
            .class(
              "space-y-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-slate-800",
            )
            .attr("data-testid", "maps-return")
            .children(
              h.p.children(
                "In Google Maps, open the place, tap Share, then Copy link. Come back and paste it here.",
              ),
              model.pasteError !== "" &&
                h.p
                  .attr("role", "alert")
                  .class("text-red-700")
                  .children(model.pasteError),
              h.div
                .class("flex gap-2")
                .children(
                  h.button
                    .attr("type", "button")
                    .class("btn min-h-11 px-3 text-sm")
                    .on("click", Msg.ClickedPasteLink())
                    .children("Paste link"),
                  h.button
                    .attr("type", "button")
                    .class("btn min-h-11 px-3 text-sm")
                    .on("click", Msg.ClickedDismissMaps())
                    .children("Not now"),
                ),
            ),
        h.div.class("relative").children(
          h.input
            .ref(SearchInput)
            .attrs({
              type: "search",
              placeholder: `Search ${field}…`,
              "aria-label": `Search ${field}`,
            })
            .value(model.text)
            .class(
              "min-h-11 w-full rounded-md border border-slate-300 px-3 py-2 text-base outline-none focus:border-blue-500",
            )
            .on("input", ({ value }) => Msg.UpdatedSearch({ value }))
            .on("focus", Msg.FocusedSearch())
            .on("blur", Msg.BlurredSearch())
            .on("keydown", ({ key }) =>
              SEARCH_KEYS.has(key) ? Msg.PressedSearchKey({ key }) : undefined,
            ),
          (suggestions.length > 0 || showResults || paste !== null) &&
            h.div
              .class(
                "absolute inset-x-0 top-full z-[1000] mt-1 overflow-hidden rounded-md border border-slate-200 bg-white shadow-lg",
              )
              .on("mousedown", () => undefined, { preventDefault: "always" })
              .children(
                suggestions.length > 0 &&
                  h.ul
                    .attrs({
                      role: "listbox",
                      "aria-label": `${field} suggestions`,
                    })
                    .class(showResults ? "border-b border-slate-200" : "")
                    .children(
                      suggestions.map(({ place: suggested, name }) =>
                        h.li
                          .key(
                            `${suggested.position.lat},${suggested.position.lng}`,
                          )
                          .children(
                            h.button
                              .attrs({
                                type: "button",
                                role: "option",
                                "aria-selected": "false",
                              })
                              .class(
                                "flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-slate-100",
                              )
                              .on(
                                "click",
                                Msg.ClickedPlace({ place: suggested }),
                              )
                              .children(
                                h.span
                                  .attr("aria-hidden", "true")
                                  .class("self-center text-slate-400")
                                  .children(
                                    name
                                      ? StarIcon(h, true, "size-3.5")
                                      : RecentIcon(h, "size-3.5"),
                                  ),
                                h.span
                                  .class("min-w-0 truncate")
                                  .children(
                                    name
                                      ? [
                                          h.span
                                            .class("font-medium")
                                            .children(name),
                                          " ",
                                          h.span
                                            .class("text-slate-500")
                                            .children(
                                              shortLabel(suggested.label),
                                            ),
                                        ]
                                      : suggested.label,
                                  ),
                              ),
                          ),
                      ),
                    ),
                paste !== null &&
                  h.button
                    .attr("type", "button")
                    .class(
                      "flex min-h-11 w-full flex-col justify-center px-3 py-2 text-left text-sm hover:bg-slate-100",
                    )
                    .on("click", Msg.ClickedPasted())
                    .children(
                      h.span
                        .class("font-medium text-blue-700")
                        .children(
                          paste.kind === "link" || paste.name !== null
                            ? "Use this Google Maps place"
                            : "Use these coordinates",
                        ),
                      h.span
                        .class("truncate text-xs text-slate-600")
                        .children(
                          paste.kind === "link"
                            ? paste.url
                            : (paste.name ??
                                `${paste.position.lat}, ${paste.position.lng}`),
                        ),
                    ),
                showResults &&
                  results.waiting &&
                  h.p
                    .class("px-3 py-2 text-sm text-slate-500")
                    .children("Searching…"),
                showResults &&
                  AsyncResult.isFailure(results) &&
                  h.p
                    .class("px-3 py-2 text-sm text-red-600")
                    .children("Search failed. Try again."),
                showResults &&
                  found?.length === 0 &&
                  h.p
                    .class("px-3 py-2 text-sm text-slate-500")
                    .children("No places found."),
                showResults &&
                  h.ul
                    .attrs({
                      role: "listbox",
                      "aria-label": `${field} results`,
                    })
                    .children(
                      (found ?? []).map((result) =>
                        h.li
                          .key(`${result.position.lat},${result.position.lng}`)
                          .children(
                            h.button
                              .attrs({
                                type: "button",
                                role: "option",
                                "aria-selected": "false",
                              })
                              .class(
                                "min-h-11 w-full px-3 py-2 text-left text-sm hover:bg-slate-100",
                              )
                              .on("click", Msg.ClickedPlace({ place: result }))
                              .children(result.label),
                          ),
                      ),
                    ),
                showResults &&
                  h.a
                    .attrs({
                      href: mapsSearchUrl(trimmed),
                      target: "_blank",
                      rel: "noopener",
                    })
                    .class(
                      "flex min-h-11 items-center justify-between gap-2 border-t border-slate-200 px-3 py-2 text-sm font-medium text-blue-700 hover:bg-slate-100",
                    )
                    .on("click", Msg.ClickedOpenMaps())
                    .children(
                      "Can't find it? Search in Google Maps",
                      h.span.attr("aria-hidden", "true").children("↗"),
                    ),
              ),
        ),
      );
  },
});
