import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as RateLimit from "@alchemy.run/cloudflare-runtime/core/bindings/rate-limit/RateLimit";
import cloudflare from "@alchemy.run/cloudflare-runtime/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";

import { LIMITS } from "./src/worker/limits";

const WORKER_MAIN = "src/worker/index.ts";
const API_FIRST = ["/api/*"];
const SPA_ASSETS = {
  notFoundHandling: "single-page-application" as const,
  runWorkerFirst: API_FIRST,
  headers: readFileSync(join(import.meta.dirname, "public/_headers"), "utf8"),
};

const SHARE_IMAGE = {
  path: "/og.png",
  width: "1200",
  height: "630",
  alt: "pantaujalur: the fastest route across Malang and the CCTV cameras along it",
};

const shareImage = (): Plugin => ({
  name: "pantaujalur:share-image",
  transformIndexHtml: () => {
    const domain = process.env.APP_DOMAIN || undefined;
    const url = `${domain ? `https://${domain}` : ""}${SHARE_IMAGE.path}`;
    const meta = (key: "name" | "property", name: string, content: string) => ({
      tag: "meta",
      attrs: { [key]: name, content },
      injectTo: "head" as const,
    });
    return [
      meta("property", "og:image", url),
      meta("property", "og:image:width", SHARE_IMAGE.width),
      meta("property", "og:image:height", SHARE_IMAGE.height),
      meta("property", "og:image:alt", SHARE_IMAGE.alt),
      meta("name", "twitter:image", url),
    ];
  },
});

export default defineConfig({
  root: import.meta.dirname,
  resolve: { tsconfigPaths: true },
  plugins: [
    tailwindcss(),
    shareImage(),
    process.env.ALCHEMY_CLOUDFLARE_VITE_INJECTED === "1"
      ? null
      : cloudflare({
          main: WORKER_MAIN,
          compatibilityDate: "2026-10-26",
          compatibilityFlags: ["nodejs_compat"],
          worker: {
            name: "pantaujalur",
            bindings: (["GEO_LIMIT", "CITY_LIMIT"] as const).map((binding) =>
              RateLimit.local({
                binding,
                namespaceId: LIMITS[binding].namespaceId,
                simple: LIMITS[binding].simple,
              }),
            ),
            assets: SPA_ASSETS,
          },
        }),
  ],
});
