import { Command, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlCommand } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";

import { Place } from "../domain/types";
import { PlaceField } from "../flow/route-flow";
import {
  PlacesState,
  placeSuggestions,
  QUICK_NAMES,
  savedPlaceAt,
  shortLabel,
} from "../places/places-store";
import { GetPointLabel } from "../queries/GetPointLabel";
import { SearchPlaces } from "../queries/SearchPlaces";

export const SEARCH_DEBOUNCE_MS = 450;
export const MIN_SEARCH_LENGTH = 3;
const SEARCH_KEYS = new Set(["Escape", "Enter"]);

const SearchInput = Html.ref("SearchInput", "input");

export const PlaceInputProps = Schema.Struct({
  field: PlaceField,
  title: Schema.String,
  place: Schema.NullOr(Place),
  status: Schema.String,
  picking: Schema.Boolean,
  withLocate: Schema.Boolean,
  places: PlacesState,
});

export const PlaceInputModel = Schema.Struct({
  text: Schema.String,
  query: Schema.String,
  focused: Schema.Boolean,
  saving: Schema.Boolean,
  name: Schema.String,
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
});

export const PlaceInputEvents = UiSchema.TaggedEnum({
  Chose: { place: Place },
  Cleared: {},
  RequestedPick: {},
  CancelledPick: {},
  RequestedLocate: {},
  Saved: { name: Schema.String, place: Place },
});

const Msg = PlaceInputMessage;
const Events = PlaceInputEvents;

const blurSearch = HtmlCommand.Blur.make({ ref: SearchInput }).pipe(
  Command.asNoop,
);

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
        model.query.length >= MIN_SEARCH_LENGTH
          ? { text: model.query }
          : undefined,
    },
    label: {
      query: GetPointLabel,
      args: ({ props }) =>
        props.place && props.place.source !== "search"
          ? { lat: props.place.position.lat, lng: props.place.position.lng }
          : undefined,
    },
  },
});

const SOURCE_NOTE = { gps: "My location", map: "Picked on map", search: null };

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
    const showResults =
      trimmed.length >= MIN_SEARCH_LENGTH && model.query === trimmed;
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
                h.div.class("flex shrink-0 items-center gap-3").children(
                  h.button
                    .attr("type", "button")
                    .class(
                      savedName !== undefined
                        ? "text-lg leading-none text-amber-500"
                        : "text-lg leading-none text-slate-400 hover:text-amber-500",
                    )
                    .attrs({
                      "aria-label":
                        savedName !== undefined
                          ? `Rename ${savedName}`
                          : `Save ${field} as…`,
                      "aria-expanded": String(model.saving),
                    })
                    .on("click", Msg.ClickedStar())
                    .children(savedName !== undefined ? "★" : "☆"),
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
                              "min-w-0 flex-1 rounded-md border border-slate-300 px-2 py-1.5 text-sm outline-none focus:border-blue-500",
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
                    .class("text-slate-400 hover:text-slate-700")
                    .attr("aria-label", `Clear ${field}`)
                    .on("click", Msg.ClickedClear())
                    .children("✕"),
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
              "w-full rounded-md border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500",
            )
            .on("input", ({ value }) => Msg.UpdatedSearch({ value }))
            .on("focus", Msg.FocusedSearch())
            .on("blur", Msg.BlurredSearch())
            .on("keydown", ({ key }) =>
              SEARCH_KEYS.has(key) ? Msg.PressedSearchKey({ key }) : undefined,
            ),
          (suggestions.length > 0 || showResults) &&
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
                                "flex w-full items-baseline gap-2 px-3 py-2 text-left text-sm hover:bg-slate-100",
                              )
                              .on(
                                "click",
                                Msg.ClickedPlace({ place: suggested }),
                              )
                              .children(
                                h.span
                                  .attr("aria-hidden", "true")
                                  .class("text-slate-400")
                                  .children(name ? "★" : "↺"),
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
                                "w-full px-3 py-2 text-left text-sm hover:bg-slate-100",
                              )
                              .on("click", Msg.ClickedPlace({ place: result }))
                              .children(result.label),
                          ),
                      ),
                    ),
              ),
        ),
      );
  },
});
