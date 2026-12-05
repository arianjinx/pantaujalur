# Frontier

The current score for each rung, then the evidence for every step, newest first. FRONTIER.jsonl holds the same steps as one JSON line each, including rejected attempts.

| Rung | Name         | Score                                                 | Frontier                                     | Commit  |
| ---- | ------------ | ----------------------------------------------------- | -------------------------------------------- | ------- |
| R0   | Gate         | yes                                                   | yes                                          | f134ff9 |
| R1   | Geometry     | 1881/1881 (max error 0.0116 m offset, 0.0688 m along) | every probe                                  | f134ff9 |
| R2   | Place search | 18/22                                                 | 22/22                                        | f134ff9 |
| R3   | City budget  | 6/6                                                   | 6/6                                          | f134ff9 |
| R4   | States       | 0/12                                                  | 12/12                                        | f134ff9 |
| R5   | Flows        | 3/3                                                   | 3/3                                          | f134ff9 |
| R6   | UI rules     | 58/77                                                 | every check                                  | f134ff9 |
| R8   | Direction    | 52/166 (every camera kept, the 114 facing away too)   | 166/166, once the operator confirms the rule | f134ff9 |
| R7   | Speed        | 55, 100, 96, 100 (2 of 4 at the bar)                  | 90, 100, 100, 100                            | f134ff9 |
| R9   | Taste        | manual                                                | the operator's yes                           | 55bd8ac |

The scaffold commit is the one that adds this file. `scripts/score` printed `3e4a05a+dirty` because the ledger was not committed yet. The measured tree is that commit's tree. The swarm remeasure at `8ef982e` is on `origin/cursor/swarm-frontier-ac5c`; main squashed it into `fc1d2b9`, whose `src`, `relay` and `testdata` are the same.

## Speed method

A speed number counts only when measured this way:

- Same machine, idle host. The first baseline was Linux 6.12, 4 cores, load 0.66, Chrome, Lighthouse's mobile simulation. The 2026-11-25 review baseline was a 10-core Mac, load 6.06, Chrome 158, `lighthouse@13.6.0`. The meter refuses a run while the 1-minute load is over 80% of the cores.
- The ceiling is 100 in every category. Lighthouse scores no higher.
- Baseline and candidate run interleaved (A B, B A, A B, …), at least 6 pairs. A single median of 3, as here, is the baseline, not a claim that a change is faster.
- Report the median and a paired 95% confidence interval for the change. Accept only if the whole interval is a gain and no other rung drops by more than 3%.
- Record the exact command, both commits, and the hardware.

## Evidence

### 2026-12-05 Effect 4.2, with Effect UI from the effect package

- Commit `d20374d`, against `8296b87`. Machine: an Amp orb, `linux 6.1.189+`, 2 cores. No rung moved, and none was meant to.
- What changed: `effect` went from 4.1.6 to 4.2.0, which ships Effect UI as `effect/ui`. The `@effect/ui` snapshot from pkg.pr.new is gone, so every package is a registry version again. `bun run typecheck` now runs `tsc -b`, because `bun check` reports 57 errors on a component's `queries` where `tsc` 7.0.2 reports none. The commit message has the detail.
- Gate: `scripts/verify.sh` printed `verify: green`, with 133 tests passing.
- `scripts/score --no-gate --all` on both commits: R1 1881/1881, R2 18/22, R3 6/6 and R8 52/166, each with the same failing checks.
- `SCORE_UI=1 BROWSER_CHANNEL=chromium scripts/score --no-gate --all` with `bun run dev` from each tree, Playwright chromium 1255: R4 0/12 and R6 68/87 on both, the same failing checks. R6 here has 87 checks, not the table's 77, with the same 19 misses: the dark scheme and 18 targets under 44 px. The table keeps the number from `f134ff9`.
- Size, not speed: the five scripts `index.html` loads went from 125.10 to 130.37 kB gzip. All JS went from 299.82 to 305.05 kB gzip. No speed claim is made, and R7 was not run.
- Not measured: R5, because the city refuses this network, and R7.

### 2026-11-30 the wall in one request per camera, the player from the press

- Commits `7175ddf` to `1c91956`, against `5f2dfed`. The owner's rule for this step: no gain may add load on the city or cost on Cloudflare.
- Wall, capture: the browser asks `GET /api/frame/{streamId}` once per camera. The Worker reads the playlist, then at most two 64 KiB ranges of the newest segment, and answers with the keyframe. The browser decodes it and encodes the JPEG as before. A browser without `VideoDecoder`, or a segment with no keyframe (422), uses the playlist and hls.js as before.
- Wall, limits in `src/server/frame.ts`: one capture per stream per 10 s, `fresh=1` included. A frame is shared for 60 s, in the isolate and in `caches.default`. At most 6 captures run toward the city per isolate, and at most 32 wait. Past that the answer is 502 at once, with no city request. A slot older than 30 s is taken back. There is no timer, no retry loop and no new Cloudflare resource.
- Wall, queue: one queue per route, opened with no demand. It captures only after a click on Watch all, or a mouse or pen press on it. A route on screen with the wall closed makes 0 requests to `/api/stream` and `/api/frame` (4 fast and 3 slow runs each arm, and the e2e check, 5 s). With the live player open, the captures in flight finish and no other starts.
- Player: the playlist and the first segment are asked for at mount, or at a mouse or pen press on the camera. hls.js takes both through its loaders, so each is fetched once. The first segment's keyframe shows as a live picture before the video starts. A press with no click within 1 s aborts both requests. Touch and keyboard fetch at mount.
- Relay: forwards `Range` and returns `Content-Range`. Until the relay is installed again, the Worker gets the whole segment, reads at most 128 KiB and cancels.
- Harness: the Playwright script of the step below, outside the repo, against the built Workers of both trees behind the same gzip proxy, Chrome at 390x844, a fresh context per run. Trip: Stasiun Malang to Jl. Kayutangan, 19 cameras. Order A B, B A. Fast is the Mac's own link. Slow is CDP 150 ms RTT, 1.6 Mbps down, 750 kbps up, 4x CPU. Machine: `darwin 27.2.0`, 10 cores, load 3.2 to 10.7.
- The series is 4 fast pairs and 3 slow pairs, fewer than the 6 the method asks for. That was a choice: the city answered slowly all afternoon (one playlist took 0.08 to 2.8 s, against about 55 ms in the morning), and more runs would have added load. Only the request counts below meet the method's bar. The times are medians with wide intervals, and no time here is a claim.

  | Measure                               | Before  | After   | Factor (CI)          | Pairs |
  | ------------------------------------- | ------- | ------- | -------------------- | ----- |
  | Requests for a 19-camera wall, fast   | 36      | 19      | 1.89 (1.87 to 1.95)  | 4     |
  | Requests for a 19-camera wall, slow   | 37      | 19      | 1.95 (1.95 to 1.95)  | 3     |
  | Wall page 1, fast                     | 942 ms  | 412 ms  | 2.29 (0.55 to 15.74) | 4     |
  | Wall page 1, slow                     | 1387 ms | 858 ms  | 1.62 (0.60 to 4.02)  | 3     |
  | All 19 cameras, fast                  | 6244 ms | 2804 ms | 2.23 (0.20 to 56.95) | 4     |
  | All 19 cameras, slow                  | 7187 ms | 5694 ms | 1.26 (0.68 to 3.56)  | 3     |
  | Wall Live, first frame, fast          | 883 ms  | 1108 ms | 0.80 (0.39 to 1.46)  | 4     |
  | Wall Live, first frame, slow          | 1400 ms | 1415 ms | 0.99 (0.63 to 1.68)  | 3     |
  | List camera, first live picture, fast | 607 ms  | 482 ms  | 1.26 (0.38 to 3.82)  | 4     |
  | List camera, first live picture, slow | 2051 ms | 1214 ms | 1.69 (0.04 to 109.7) | 3     |

- The shared frame: in fast pairs 2 and 4 the new build ran within 60 s of its last run. Page 1 took 173 and 162 ms, and all 19 cameras 384 and 948 ms, with no request to the city. In pairs 1 and 3, with no shared frame, page 1 took 777 and 650 ms against 876 and 822 ms.
- Wall Live looked slower on the fast link, so a second series timed only that tap, 5 pairs, with every player request logged. First frame: 1098, 500, 500, 1332, 533 ms before, and 767, 516, 517, 1183, 598 ms after. The playlist is asked for 65 to 73 ms after the press, against 153 to 169 ms. Each run fetched one playlist and one segment before the first frame, in both builds. The spread is the city's playlist answer, 240 to 940 ms.
- Each slice was also timed alone, in its own worktree, before the merge. Per capture, old and new interleaved over 8 cameras and 4 rounds: 707 to 612 ms on the plain link, paired -4 ms; 756 to 740 ms throttled, paired -127 ms. Player, 4 rounds against `f90909b`: list first frame 615 to 409 ms fast, 1.54x (CI 1.29 to 1.85); list live picture 1138 to 710 ms slow, 1.57x (CI 1.38 to 1.80). The player made 12 requests in the first 10 s in every arm, and no segment was fetched twice.
- JS before the first paint: 119.1 kB to 123.4 kB gzip against `5f2dfed`, which also lacks the brand step's icons. The wall chunk went from 8.4 kB to 5.7 kB, and the player chunk from 1.6 kB to 3.2 kB.
- Rejected:
  - capturing page 1 when a route appears, before any tap. It asked the city for cameras nobody chose to see.
  - starting the player's requests on a touch press. A scroll starts with a touch press.
  - cancelling the captures in flight when the player opens. Each cancelled capture had already cost a playlist, about 3 more playlist requests per Live opened over a busy wall.
  - starting the player nearer to live, one segment behind the newest or at the newest. Both stalled: up to 26.2 s on the slow link, and 2 or 3 stalls per run at the newest segment.
  - hls.js `enableWorker: false`: list first frame 439 to 390 ms fast, but 1296 to 1380 ms slow.
  - a reused `VideoDecoder` and `OffscreenCanvas`: decode and JPEG cost 6.5 ms per capture, and neither changed it.
- Bugs found on the way, each with a test or an e2e check: a stream that stayed stuck in workerd after the request that started its capture was cancelled; a cut-off keyframe answered as 200; a device clock 16 minutes off made every new frame stale.
- Rungs on `1c91956`: `scripts/verify.sh` green, 130 pass. `scripts/score --no-gate`: R1 1881/1881, R2 18/22, R3 6/6. `bun run e2e` 8 ok, `bun run e2e:wall` 49 ok, `bun run e2e:places` 10 ok, with `bun run dev` from this tree.
- Not verified: the deployed Worker and its `caches.default`, the relay with `Range`, Safari and iOS, a real phone and real touch, and hls.js retrying after an early first segment fails.

### 2026-11-30 every stage a person waits on, measured and pushed

- Commits `707926e` (page), `09b7915` (api), `8b5ba25` (player), `7e7c736` (search), against `7715a35`.
- Harness: a Playwright script in Chrome at 390x844, outside the repo, against the built Workers (`bun run build`, `vite preview` on workerd) of both trees, each behind the same local gzip proxy, because Cloudflare compresses and `vite preview` does not. Per run it opens a fresh context and records first paint, the search field in the DOM, the first map tile, `/api/cameras`, the origin and destination searches, route and list, the first camera's first frame (tapped 1.5 s after the list appears), wall page 1, the wall's Live on a captured tile, a trip chip after a reload, then a repeat visit in a second context. Fast is the Mac's own link. Slow is CDP 150 ms RTT, 1.6 Mbps down, 750 kbps up, 4x CPU. Order A B, B A, 6 pairs per profile. Factor is base median over candidate median, CI is the 95% interval of the paired geometric mean ratio (t, 5 df). Machine: `darwin 27.2.0`, 10 cores, load 2.5 to 3.8.
- Results, series 2 (search presses Enter in both arms):

  | Stage                            | Slow before | Slow after | Factor (CI)          | Fast before | Fast after | Factor (CI)         |
  | -------------------------------- | ----------- | ---------- | -------------------- | ----------- | ---------- | ------------------- |
  | First paint                      | 1028 ms     | 452 ms     | 2.27 (2.25 to 2.31)  | 72 ms       | 54 ms      | 1.33 (0.87 to 2.22) |
  | Search field ready               | 1031 ms     | 1014 ms    | 1.02 (1.00 to 1.03)  | 71 ms       | 61 ms      | 1.16 (0.93 to 1.43) |
  | First map tile                   | 2560 ms     | 2540 ms    | 1.01 (1.00 to 1.01)  | 220 ms      | 228 ms     | 0.96 (0.83 to 1.12) |
  | Camera list, first visit         | 1364 ms     | 1350 ms    | 1.01 (1.00 to 1.02)  | 70 ms       | 66 ms      | 1.06 (0.78 to 1.37) |
  | Origin search, Enter             | 664 ms      | 222 ms     | 2.99 (2.79 to 3.13)  | 600 ms      | 115 ms     | 5.21 (3.84 to 7.86) |
  | Destination search, Enter        | 691 ms      | 260 ms     | 2.66 (2.61 to 2.72)  | 531 ms      | 82 ms      | 6.48 (5.29 to 8.00) |
  | Route and list                   | 720 ms      | 676 ms     | 1.07 (0.84 to 1.69)  | 642 ms      | 470 ms     | 1.37 (0.43 to 3.06) |
  | Player, first frame              | 2294 ms     | 1072 ms    | 2.14 (2.08 to 2.23)  | 524 ms      | 506 ms     | 1.04 (0.82 to 1.32) |
  | Wall page 1                      | 1264 ms     | 1054 ms    | 1.20 (1.17 to 1.24)  | 394 ms      | 394 ms     | 1.00 (0.86 to 1.23) |
  | Wall Live, first picture         | 2219 ms     | 63 ms      | 35.2 (32.4 to 37.4)  | 190 ms      | 65 ms      | 2.92 (2.13 to 4.03) |
  | Wall Live, first frame           | 2228 ms     | 2140 ms    | 1.04 (0.91 to 1.20)  | 193 ms      | 182 ms     | 1.06 (0.75 to 1.55) |
  | Trip chip after a reload         | 668 ms      | 77 ms      | 8.68 (8.01 to 10.39) | 251 ms      | 56 ms      | 4.44 (3.84 to 5.09) |
  | Repeat visit, search field ready | 398 ms      | 244 ms     | 1.63 (1.58 to 1.70)  | 44 ms       | 46 ms      | 0.96 (0.82 to 1.10) |
  | Repeat visit, first map tile     | 1892 ms     | 1611 ms    | 1.17 (1.15 to 1.19)  | 46 ms       | 46 ms      | 1.00 (0.83 to 1.17) |
  | Repeat visit, camera list        | 674 ms      | 220 ms     | 3.06 (2.88 to 3.20)  | 30 ms       | 20 ms      | 1.48 (1.29 to 1.79) |

- Bytes: hls.js 180.7 kB gzip to 115.2 kB, loaded when idle after a route instead of on the tap. JS before the first paint is unchanged, 117.7 kB gzip.
- Without Enter, series 1: origin search 598 and 598 ms fast, 665 and 656 ms slow. The 450 ms pause stays for Nominatim's one request a second.
- Wall Live's first picture is the wall's stored photo as the poster, not live video. Its first frame did not change.
- The fast-profile wall page 1 read 411 ms against 362 ms in series 1. It came from the order of the harness: the base player had just fetched camera 1's whole segments. With no player before the wall, 3 pairs read 488, 506, 460 ms base and 514, 474, 513 ms candidate.
- Rejected, all measured with the same harness, slow profile: preloading the four start tiles from the head (first paint 1.07 s to 2.2 s), the leaflet chunk (first paint +0.28 s, first tile -0.2 s), and `/api/cameras` (interactive 0.95x, CI 0.93 to 0.98, in series 1; nothing a person sees waits on the list before the map). hls.js `progressive: true`, alone and with `liveSyncDurationCount: 1`: first frame 1.04 to 1.18 s in every arm, no gain. Warming the viewers in the same task as the route answer: route 0.90x (CI 0.86 to 1.04) in series 1, so the warm-up now waits for idle.
- Lighthouse mobile, `lighthouse@13.6.0`, the same two builds behind the proxy, 6 interleaved pairs: performance 94 and 94, paired diff -0.7 (CI -3.5 to +2.1). Accessibility 100, best practices 96 and SEO 100 in every run of both. Lighthouse's simulated first paint is 764 and 761 ms: it does not see the shell.
- Rungs, `SCORE_UI=1 SCORE_FLOWS=1 SCORE_SPEED=1 scripts/score --all` with `bun run dev` from this tree: R1 1881/1881, R2 18/22, R3 6/6, R4 0/12, R5 3/3, R6 58/77, R8 52/166, each with the same failing checks as on `7715a35`. R7 on dev: 48, 100, 96, 100 (49 on `7715a35`, a single median of three). `scripts/verify.sh` green, 90 pass.
- Bounded by others: the route is OSRM, search is the 450 ms pause plus Nominatim, the first visit's camera list is the city session and list, wall page 1 is the city's playlists and segments, the player's first frame is one 130 kB segment from the city, and map tiles are OSM, served with `no-cache`.
- Not verified: Safari and iOS, a real phone, a real mobile network (CDP throttling stands in), the deployed Worker, and `_headers` on Cloudflare, which Alchemy's deploy sends but which only the local runtime has applied.

### 2026-11-30 a wall page jump captures the chosen page first

- Bug: a jump of several pages scrolls smoothly, and a gap of more than 100 ms between its scroll events let the settle timer report a page on the way. The wall then reordered the queue for pages 3, 4 and 5 before page 6, and the phone check "jumping to page 6 captures its 3 waiting cameras next" failed. A trace showed the report at a page in between, then a second at page 6.
- Change, in `src/app/CameraWall.ts` `ScrollToPage`: while the wall's own smooth scroll has not reached its target, a settle waits another 100 ms instead of reporting. A `pointerdown`, `touchstart`, `wheel` or `keydown` on the wall hands the scroll back to the user, and a scroll still on its way after 2 s reports anyway. A settle with a zero width reports nothing. `scrollend` was tried first and dropped: a late `scrollend` from an earlier jump moved the model to the wrong page, and "Escape closes the player and returns to the same wall page" failed 4 of 4.
- `bun run e2e:wall`, same machine and worktree, `bun run dev`: the page 6 check failed 3 of 5 on `d562c43` and passed 5 of 5 with the change. No check failed in any run with the change; the last printed 40 ok.
- Not verified: a real touch screen; the e2e swipe is a CDP touch gesture.

### 2026-11-30 wall snapshots from the keyframe

- Change, in `src/components`: a capture reads the newest segment only up to its first H.264 access unit (`keyframe.ts`), cancels the rest, decodes it with WebCodecs `VideoDecoder` and encodes the JPEG. hls.js and MSE stay as the fallback where `VideoDecoder` is missing or refuses the codec. In `withRetries`, a `CameraOffline` (playlist 404) is final at the first answer: it used to hold one of the three capture slots through the 2 s and 5 s sleeps, and the queue already rechecks it after 5 minutes. Other errors keep their retries. The test "a later try that works ends the capture" now fails its first try with HTTP 502, since a 404 no longer retries. The budget is unchanged: 3 captures at once, 15 and 5 minutes, no `<video>` on the wall, the proxy and relay untouched.
- Machine: `darwin 27.2.0`, 10 cores, load 1.1 to 4.8, Chrome, `bun run dev` from the same worktree, the city answering. The city's 404s are final: three offline streams polled for 12 s never answered 200.
- Per capture, measured on the React tree at `306f9c9` (same capture code), interleaved A B, B A in one Chrome page, 6 rounds over the same 12 cameras: live capture median 302 ms to 101 ms (n 54 each), offline camera median 7231 ms to 50 ms (n 18 each), segment bytes per capture (resource timing `encodedBodySize`) median 78.6 KB to 54.9 KB. About 100 ms of each live capture was hls.js starting its worker and MediaSource before it asked for the segment.
- `bun run e2e:wall` on this tree, Stasiun Malang to Universitas Brawijaya, 40 cameras, 4 of them HTTP 404, interleaved base `e38a754`, candidate, candidate, base: page 1 settles in 8.1, 1.1, 0.8, 8.1 s; the whole wall in 15.5, 3.4, 3.6, 15.5 s; playlists per open 48 before, 40 after. The phone check "jumping to page 6 captures its 3 waiting cameras next" failed in both base runs and in the first candidate run, and passed in the second, where every check passed. It fails on the base, so it is not this change. Its byte line reads 13 KiB after because Playwright does not count a body the page cancels; use the resource timing figure above.
- `scripts/verify.sh` green. `bun test src/components`: 41 pass. The new 404 test fails on `e38a754`.
- Recorded input: `testdata/segment-baseline-head.bin` and `testdata/segment-main-head.bin`, heads of two live segments. The reader returns exactly the first video packet `ffprobe -show_packets` reports (18381 and 33191 bytes) before it reads the next one.
- Not verified: Safari and iOS, which take the WebCodecs path from 16.4 and the hls.js path before it; a phone network, where stopping at the keyframe should save more than on this link; the built Worker.

### 2026-11-29 Effect UI rewrite

- What changed: the app moved from React, TanStack Start, TanStack Query and XState to Effect v4 and Effect UI (`@effect/ui` pinned to commit `5ea1d77`), a single-page app on Workers Static Assets with one Effect `HttpApi` Worker for `/api/*`. Deviations from `STACK.md` are in `docs/DEVIATIONS.md`.
- Commands, on `f134ff9` against `306f9c9` (main): `scripts/verify.sh`, then `SCORE_UI=1 SCORE_FLOWS=1 SCORE_SPEED=1 scripts/score --all` with `bun run dev` on each tree. Machine: Apple M4, 10 cores, macOS 27.2.1, Chrome 158.0.8127.38, load 1.6 to 2.6.
- R0: yes. Lint clean, `bun check` clean, `bun test` 86 pass and 0 fail (77 on main), the build finished, `verify: green`. The score run printed `f134ff9+dirty` for two untracked measuring scripts, which also failed its lint; the gate passed once they were moved out.
- R1 1881/1881, R2 18/22, R3 6/6, R4 0/12, R6 58/77 and R8 52/166, each with the same failing checks as main, compared line by line. R3 now reads `src/app/CameraWall.ts` and `src/server/stream.ts`, and its no-video check also catches `h.video` and `createElement("video")`.
- R5: 3/3. `e2e`, `e2e:wall` and `e2e:places` pass unchanged. The wall opened 40 cameras in 8.1 s with 42 playlists, at most 3 captures at once.
- R7: performance 55, accessibility 100, best practices 96, SEO 100, the same in all three runs (main: 50, 100, 92, 91). SEO first fell to 83: the SPA fallback answered `/robots.txt` with the page. A real `robots.txt` and a meta description took it to 100.
- Speed, by the method above, on the built Workers (`vite preview`, workerd) of `306f9c9` (A) and `42f45ef` (B), 8 interleaved pairs, `lighthouse@13.6.0` mobile, then a Playwright run at 390x844 with 4x CPU throttle. Paired medians, 95% CI of the mean ratio:

  | Measure                                   | main     | rewrite  | Change                                                                                         |
  | ----------------------------------------- | -------- | -------- | ---------------------------------------------------------------------------------------------- |
  | JS loaded by `/`, gzip                    | 217.1 kB | 159.7 kB | 1.36x less                                                                                     |
  | Lighthouse performance                    | 76       | 81.5     | +5 (CI +3.9 to +6.6)                                                                           |
  | Largest contentful paint                  | 6846 ms  | 5067 ms  | 1.38x (CI 1.28 to 1.50)                                                                        |
  | First contentful paint                    | 1055 ms  | 905 ms   | 1.17x (CI 1.16 to 1.17)                                                                        |
  | Total blocking time                       | 11 ms    | 0 ms     | -10 ms (CI -16 to -4)                                                                          |
  | Page open to map ready                    | 283 ms   | 208 ms   | 1.32x (CI 1.26 to 1.38)                                                                        |
  | Destination click to route, list and line | 605.5 ms | 606.4 ms | median paired -4.7 ms; CI of the mean -59 to +126 ms, one pair hit a 306 ms slower OSRM answer |

- The goal was 2x on JS and on one user timing. Neither reached it. Leaflet is the same 43 kB in both. The rest, framework and app code together, is 116 kB gzip on Effect UI against 172 kB on React and TanStack. The route timing is the route request (about 520 ms on both, OSRM) plus about 80 ms of drawing.
- A rejected step: the first 8 pairs on `9cfe17f` had the route timing 13 ms slower (CI +5 to +22 ms), because the map redrew all 251 markers on each change. `42f45ef` draws only the layers whose inputs changed, and the second 8 pairs above show no loss.
- Dependencies: 28 direct to 16, 314 locked packages to 223, `node_modules` 796 MB to 753 MB. Most of what is left is the deploy toolchain: `@distilled.cloud` 215 MB and `@cloudflare` 147 MB under Alchemy.
- `alchemy plan --stage prod` ran as a dry run. It plans a `Website` update. It also plans to delete `CctvRelay` and `CctvRelayRecord` and to unbind the relay variables, the same as main does from a shell without `RELAY_HOSTNAME` and `RELAY_ZONE`. Nothing was deployed.
- Not verified: a deploy, R7 on the deployed Worker, and the operator's eye (R9).

### 2026-11-25 frontier review remeasure

- Commands, on `55bd8ac` with a clean tree and `bun run dev` from the same worktree: `scripts/verify.sh`, then `SCORE_UI=1 SCORE_FLOWS=1 SCORE_SPEED=1 scripts/score --all` (66 s), then `SCORE_SPEED=1 scripts/score --no-gate` once the load fell. Machine: `darwin 27.2.0`, 10 cores, other sessions running beside it (load 13.3 at the first run, 6.06 at the Lighthouse runs).
- R0: yes. `bun run lint` clean, `bun check` clean, `bun test` 77 pass and 0 fail (88 at the first baseline, before the swarm pass cut the tests the meter covers), the build finished, `verify: green`.
- R1: 1881/1881, unchanged. R2: 18/22, the same four misses. R3: 6/6.
- R4: 0/12, `first-visit: no data-fixture`. R6: 58/77, the same 19 fails as the first baseline: the dark scheme and 18 targets under 44 px.
- R5: 2/3, measured for the first time. This Mac's dev server got the city's list (`GET /api/cameras` 200, 251 cameras). In the review run `e2e:wall` failed: `page 1 settles in 41.6 s: every camera with a live or ended playlist shows a captured image, every camera still missing after its retries shows no signal`. In an earlier run on the uncommitted tree, `e2e` failed instead, and `bun run e2e` alone then passed in 7.6 s, with 40 cameras on Stasiun Malang to Universitas Brawijaya and one playing live. Both failures came at a load of 10 to 14.
- R7: performance 50, accessibility 100, best practices 92, SEO 91, the same in all three runs. 1 of 4 at the bar. The first try was refused at a load of 8.51 on 10 cores, as the meter now does.
- R8: 52/166, measured for the first time from `testdata/cameras.json` (251 cameras, 242 naming a facing). 166 trip and camera pairs lie within 100 m by the sphere reference. The app keeps all of them, and 52 face within 45° of travel. `first_fail`: `stasiun-ub: kept Jl. Semeru Arah Barat, it faces 270° and the route there travels 352°`.
- R9: manual.
- Not verified: R8's rule itself, which waits on the operator; R7 on the built Worker; R5 on a quiet machine.

### 2026-11-25 swarm remeasure

- Command: `scripts/verify.sh`, then `scripts/score --no-gate`. Commit `8ef982e`. Machine: `cursor linux 6.12.113+`, load 0.57.
- R0: `scripts/verify.sh` exited 0 and printed `verify: green`. The score run used `--no-gate`, so its R0 field is `skipped` and is not the gate result.
- R1: 1881/1881. `first_fail` empty. Max offset 0.011594200691916967 m, max along 0.06884625218481233 m.
- R2: 18/22. `first_fail`: Stasiun Malang, first is "Jalan Stasiun Blimbing, Purwodadi, Kota Malang, Blimbing", 4196 m from Stasiun Malang on Jalan Trunojoyo, not Jalan Stasiun, and the label does not contain "Stasiun Malang".
- R3: 6/6. `first_fail` empty.
- Not remeasured: R4, R5, R6, R7, R8. R9 stays manual.

### 2026-11-25 scaffold baseline

- Command: `scripts/verify.sh`, then `SCORE_UI=1 SCORE_SPEED=1 scripts/score` with `bun run dev` on http://localhost:1337. Machine: `cursor linux 6.12.113+`, 4 cores, load 0.66 at the Lighthouse runs.
- Gate: `scripts/verify.sh` exited 0. Lint reported no problems, the format check passed, `bun check` reported no type errors, `bun test` reported 88 pass and 0 fail, the build finished, and the last line was `verify: green`.
- R1: 1881/1881. Largest gap to the sphere reference was 0.0116 m of offset and 0.0688 m along.
- R2: 18/22. The four misses, from the recorded Nominatim responses:
  - Stasiun Malang: first is Jalan Stasiun Blimbing, 4196 m from the station, and the label does not contain "Stasiun Malang".
  - Stasiun Kota: the same street, 4196 m away.
  - Tugu Malang: Jalan Tugu in the kabupaten, 4753 m from Jalan Tugu in the city.
  - Kampus UB: Stadion UB at campus 2, 3116 m from the main campus. That campus is not in the five recorded hits, so reordering this response cannot pass it.
- R3: 6/6.
- R4: 0/12. `/?fixture=first-visit` renders the home screen and does not set `data-fixture`.
- R5: unmeasured. `GET /api/cameras` answered 502 with `Could not open a CCTV session: HTTP 403, server nginx, no cookies`. The flows were not run, and this is not a score of 0.
- R6: 58/77 on the home screen, location permission denied, camera list showing that error. Phone 390×844 and desktop 1440×900. Contrast, accessible names, overflow, clipped text and overlap passed. The dark scheme did not (body stayed `rgb(255, 255, 255)`, luminance 1.00). Eighteen targets are under 44 px: "Use my location" 108×26, "Pick on map" 87×26, the two search fields about 360×38, Leaflet zoom 30×30, and the attribution links 51×14 and 85×14, each at both sizes.
- R7: median of three mobile Lighthouse runs. Performance 48, 49, 48, median 48. Accessibility 100. Best practices 92. SEO 91. One of four categories is at the bar. A run that scored 47, beside these three, reported LCP 65.6 s, speed index 24.4 s, total blocking time 720 ms, first contentful paint 1.2 s, a favicon 404, images served below their displayed size, and no meta description.
- R8: unmeasured. There is no `testdata/cameras.json`. The city session call returned HTTP 403, so the list was not recorded.
- R9: manual.
- Not verified: the three person flows, a recorded camera list, and the operator's eye. Map tiles are outside the R6 contrast and target checks.
