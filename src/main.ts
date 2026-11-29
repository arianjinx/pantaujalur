import { BrowserHost } from "@effect/ui/html";
import { Effect, Layer } from "effect";

import { App } from "./app/App";

window.addEventListener("vite:preloadError", () => window.location.reload());

const root = document.getElementById("app");
if (root) Layer.launch(BrowserHost.mount(App, {}, root)).pipe(Effect.runFork);
