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
