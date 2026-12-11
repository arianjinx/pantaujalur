import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Place } from "../domain/types";
import { type MapsFetch, placeFromMapsLink } from "../server/gmaps";
import {
  mapsDirectionsUrl,
  mapsSearchUrl,
  mapsUrl,
  readMapsPaste,
  sharedText,
  withoutShared,
} from "./gmaps-link";

type Recording = {
  redirects: Record<string, string>;
  previews: Record<string, string>;
  links: { name: string; input: string; place: Place }[];
};

const recording = JSON.parse(
  readFileSync(
    join(import.meta.dir, "..", "..", "..", "..", "testdata", "gmaps.json"),
    "utf8",
  ),
) as Recording;

function replay(redirects: Record<string, string> = recording.redirects) {
  const asked: string[] = [];
  const get: MapsFetch = (url) => {
    asked.push(url);
    const preview = recording.previews[url];
    if (preview !== undefined) return Promise.resolve(new Response(preview));
    const location = redirects[url];
    if (location !== undefined)
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location } }),
      );
    return Promise.reject(new Error(`not recorded: ${url}`));
  };
  return { asked, get };
}

const STATION_PIN = { lat: -7.977503, lng: 112.6370561 };
const SHARE_LINK = recording.links[0].input;

describe("a Google Maps link, replayed from the recording", () => {
  for (const link of recording.links)
    test(link.name, async () => {
      expect(await placeFromMapsLink(link.input, replay().get)).toEqual(
        link.place,
      );
    });

  test("the pin in a place link wins over the map view, with no request", async () => {
    const { asked, get } = replay();
    const place = await placeFromMapsLink(
      "https://www.google.com/maps/place/Stasiun+Malang/@-7.9781,112.6349,17z/data=!3m1!4b1!4m6!3m5!1s0x2dd6283c23033f7b:0x87ddccf5aaaf9314!8m2!3d-7.977503!4d112.6370561",
      get,
    );
    expect(place).toEqual({
      label: "Stasiun Malang",
      position: STATION_PIN,
      source: "gmaps",
    });
    expect(asked).toEqual([]);
  });

  test("a redirect that leaves Google Maps is never followed", async () => {
    const { asked, get } = replay({
      [SHARE_LINK]: "https://example.com/maps/place/@-7.9,112.6,17z",
    });
    await expect(placeFromMapsLink(SHARE_LINK, get)).rejects.toThrow();
    expect(asked).toEqual([SHARE_LINK]);
  });

  test("a link that is not Google Maps is refused before any request", async () => {
    const { asked, get } = replay();
    for (const link of [
      "https://example.com/maps/place/x",
      "https://maps.app.goo.gl.example.com/abc",
      "https://www.google.com/search?q=stasiun",
      "https://goo.gl/abc",
      "https://maps.app.goo.gl:8443/abc",
      "https://someone@maps.app.goo.gl/abc",
    ]) {
      expect(mapsUrl(link)).toBeNull();
      await expect(placeFromMapsLink(link, get)).rejects.toThrow();
    }
    expect(asked).toEqual([]);
  });
});

describe("text pasted into the search box", () => {
  test("coordinates copied from Google Maps are a point", () => {
    expect(readMapsPaste("-7.96662, 112.63263")).toEqual({
      kind: "point",
      position: { lat: -7.96662, lng: 112.63263 },
      name: null,
    });
  });

  test("a dropped pin link is a point without a request", () => {
    expect(
      readMapsPaste("https://maps.google.com/?q=-7.966620,112.632632"),
    ).toEqual({
      kind: "point",
      position: { lat: -7.96662, lng: 112.632632 },
      name: null,
    });
  });

  test("shared text of a name and a short link is a link for the server", () => {
    expect(readMapsPaste(`Stasiun Malang\n${SHARE_LINK}`)).toEqual({
      kind: "link",
      url: SHARE_LINK,
    });
  });

  test("an ordinary search stays a search", () => {
    for (const text of ["Stasiun Malang", "Jl. Ijen 25", "5, 10", "-7.9, 112"])
      expect(readMapsPaste(text)).toBeNull();
  });
});

describe("the way out to Google Maps and the way back in", () => {
  test("the search link names the city once", () => {
    expect(mapsSearchUrl("warung bu sri")).toBe(
      "https://www.google.com/maps/search/?api=1&query=warung+bu+sri+Malang",
    );
    expect(mapsSearchUrl("Stasiun Malang")).toBe(
      "https://www.google.com/maps/search/?api=1&query=Stasiun+Malang",
    );
  });

  test("directions leave the origin to Google when it is the live position", () => {
    expect(mapsDirectionsUrl(null, STATION_PIN)).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=-7.977503%2C112.6370561&travelmode=driving",
    );
  });

  test("a share from the Google Maps app arrives in the page address", () => {
    const search = `?title=Stasiun+Malang&text=${encodeURIComponent(`Stasiun Malang\n${SHARE_LINK}`)}`;
    expect(readMapsPaste(sharedText(search))).toEqual({
      kind: "link",
      url: SHARE_LINK,
    });
    expect(
      withoutShared(`https://pantaujalur.test/${search}&fixture=wall`),
    ).toBe("/?fixture=wall");
  });
});
