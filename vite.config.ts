import { readFileSync } from "node:fs";

import cloudflare from "@alchemy.run/cloudflare-runtime/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const WORKER_MAIN = "src/worker/index.ts";
const API_FIRST = ["/api/*"];
const SPA_ASSETS = {
  notFoundHandling: "single-page-application" as const,
  runWorkerFirst: API_FIRST,
  headers: readFileSync("public/_headers", "utf8"),
};

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    tailwindcss(),
    process.env.ALCHEMY_CLOUDFLARE_VITE_INJECTED === "1"
      ? null
      : cloudflare({
          main: WORKER_MAIN,
          compatibilityDate: "2026-10-26",
          compatibilityFlags: ["nodejs_compat"],
          worker: { name: "pantaujalur", bindings: [], assets: SPA_ASSETS },
        }),
  ],
});
