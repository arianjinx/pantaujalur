import type { Html } from "@effect/ui/html";

type Shape =
  | { readonly tag: "path"; readonly d: string }
  | { readonly tag: "polygon"; readonly points: string };

const STROKE = {
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "2",
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
};

const STAR_POINTS =
  "12 2.8 14.8 8.8 21.4 9.6 16.5 14.1 17.8 20.6 12 17.4 6.2 20.6 7.5 14.1 2.6 9.6 9.2 8.8";

const draw = <M>(
  h: Html.H<M>,
  className: string,
  shapes: ReadonlyArray<Shape>,
  paint: Record<string, string> = STROKE,
) =>
  h
    .el("svg")
    .attrs({
      viewBox: "0 0 24 24",
      "aria-hidden": "true",
      focusable: "false",
      class: `shrink-0 ${className}`,
      ...paint,
    })
    .children(
      ...shapes.map((shape) =>
        shape.tag === "path"
          ? h.el("path").attr("d", shape.d)
          : h.el("polygon").attr("points", shape.points),
      ),
    );

export const CloseIcon = <M>(h: Html.H<M>, className = "size-4") =>
  draw(h, className, [{ tag: "path", d: "M6 6l12 12M18 6L6 18" }]);

export const StarIcon = <M>(
  h: Html.H<M>,
  filled: boolean,
  className = "size-5",
) =>
  draw(
    h,
    className,
    [{ tag: "polygon", points: STAR_POINTS }],
    filled ? { ...STROKE, fill: "currentColor" } : STROKE,
  );

export const RecentIcon = <M>(h: Html.H<M>, className = "size-4") =>
  draw(h, className, [
    { tag: "path", d: "M3 12a9 9 0 1 0 2.6-6.4L3 8" },
    { tag: "path", d: "M3 3v5h5" },
    { tag: "path", d: "M12 7.5V12l3 2" },
  ]);

export const PlayIcon = <M>(h: Html.H<M>, className = "size-3") =>
  draw(h, className, [{ tag: "polygon", points: "7 4.5 19.5 12 7 19.5" }], {
    ...STROKE,
    fill: "currentColor",
  });

export const BrandMark = <M>(h: Html.H<M>, className = "size-8") =>
  h.img
    .attrs({ src: "/favicon.svg", alt: "", width: "32", height: "32" })
    .class(`shrink-0 ${className}`);
