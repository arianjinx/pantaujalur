<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-dark.svg">
    <img src="brand/logo.svg" alt="The pantaujalur logo: a route with a camera on it, next to the name" width="340">
  </picture>
</p>

# pantaujalur

Web app for Malang, Indonesia, that shows the fastest driving route and the public CCTV cameras along it.

The project is in use and has one owner. There is no public instance. Run it from a clone with `bun run dev`, or [deploy your own copy](#deploy) to your own Cloudflare account.

<img src=".github/route.jpg" alt="The route from Stasiun Malang to Jl. Kayutangan, with the 19 cameras along it" width="49%">
<img src=".github/wall.jpg" alt="The camera wall: one photo per camera, ordered along the route" width="49%">

See traffic before you leave. pantaujalur is an unofficial client of the city's public CCTV map at <https://cctv.malangkota.go.id/sebaran-cctv>. Maps come from OpenStreetMap, routes from OSRM, and place search from Nominatim. It needs no API key and no account.

## Quick start

You need [Bun](https://bun.sh) 1.5.0.

```sh
git clone https://github.com/arianjinx/pantaujalur.git
cd pantaujalur
bun install
bun run dev
```

Open <http://localhost:1337> and search for a start and a destination. You should see the fastest route on the map and the cameras along it in a list.

## Requirements

You need:

- [Bun](https://bun.sh) 1.5.0, the version that `package.json` pins in `packageManager`.
- a network the city answers. The city refuses some networks with `HTTP 403`. It refused Cloudflare's servers and a cloud Linux machine.
- Google Chrome, for the browser tests and the browser rungs of `scripts/score`.
- to deploy, a Cloudflare account and a machine with Docker that you reach over ssh and that the city accepts. See [Deploy](#deploy).

## Usage

On your first visit, **Try an example** offers one trip, **Example Stasiun Malang → Universitas Brawijaya**. Tap it to see a route and its cameras without typing. It goes away after your first trip of your own.

1. Set the start under **From**. The app asks for your location and uses it. You can also type in **Search origin…**, or select **Pick on map** and tap the map.
2. Set the destination under **To** in the same way.
3. Read the route summary and the camera list. From Stasiun Malang to Universitas Brawijaya, the summary is `6.8 km · 9 min by car`, and the list is **Cameras along the route (40)**.
4. Change **within** to 50, 100 or 200 m to set how far from the route a camera can be. It starts at 100 m.
5. Select a camera in the list or on the map to watch it live. The player shows a still picture from the stream first, then the video.
6. Select **Watch all cameras on this route (40)** to open the wall: one photo per camera, ordered from your start to your destination. **Live** on a tile plays that camera.

The wall shows photos, not video. For each camera, the app asks its own server for one frame. The server reads the camera's playlist, then the start of the newest segment, at most 128 KiB. It sends back the first full frame, and your browser turns that frame into the photo. A wall costs the city one playlist and the start of one short segment per camera, not a stream per tile.

The wall keeps the load on the city low in four ways:

- it starts when you select **Watch all cameras**, not before. A route on screen asks the city for no photo.
- your browser captures at most three photos at once, the visible page first.
- the server shares each frame for 60 seconds. A second person who opens the same cameras gets those frames with no new request to the city.
- each server instance asks the city for the same camera at most once in 10 seconds, and runs at most six captures at once.

How long a wall takes depends mostly on the city's server. We timed the 19-camera trip from Stasiun Malang to Jl. Kayutangan on 30 November 2026, on a Mac with a fast connection, while the city answered slowly:

| What we timed          | No shared frames   | Frames shared in the last 60 seconds |
| ---------------------- | ------------------ | ------------------------------------ |
| The first page         | 0.7 to 0.8 s       | under 0.2 s                          |
| All 19 cameras         | 5 to 10 s          | under 1 s                            |
| Requests from the page | 19, one per camera | 19, and none reach the city          |

The browser decodes the frame with WebCodecs `VideoDecoder`. A browser without it, or one that cannot decode the stream's codec, reads the playlist itself and uses hls.js instead, which is slower.

The live player asks for the playlist and the first segment as soon as it opens. With a mouse or a pen, it asks at the press, before the click. It shows the segment's first frame as a still picture while the video starts. The video runs 6 to 7 seconds behind the camera. While a camera plays live over the wall, the photos already being captured finish, and no other starts.

Photos stay in your browser's IndexedDB, so the wall shows them again at once after a reload. A photo is captured again when it is 15 minutes old, or when you tap it. A stream that has stopped shows its last photo under **Last seen**. A camera with no stream shows **No signal** as soon as the city says so, and the wall asks again after 5 minutes.

The app keeps your last eight trips under **Your trips**. You can save a place as Home, Work, School or a name of your own. Trips and saved places stay in your browser's `localStorage`.

When search misses a place, use Google Maps to find it:

1. Select **Can't find it? Search in Google Maps** at the end of the results. Google Maps opens with what you typed.
2. In Google Maps, open the place, tap **Share**, then **Copy link**.
3. Come back and select **Paste link**. The place is set, with the note **From Google Maps**.

You can also paste a Google Maps link, or coordinates such as `-7.96662, 112.63263`, into either search box. On Android, install the app from the browser menu, and it appears in the Google Maps share sheet. A share sets the destination. **Navigate in Google Maps** under the route summary hands the trip to Google Maps for turn-by-turn directions.

`bun run e2e` drives the same trip in Chrome. Here is its output on 30 November 2026, with the screenshot lines and the player's details cut:

```text
ok - map rendered on the client
   origin: Stasiun Malang Bangunan Baru, Jalan Panglima Besar Sudirman, RW 07 KEL. KESATRIAN, KOTA MALANG
   destination: Universitas Brawijaya, Jalan Bunga Andong Barat, Jatimulyo, Kota Malang
ok - route found: 6.8 km · 9 min by car
ok - route polyline drawn on the map
ok - 40 cameras listed along the route
ok - 40 on-route cameras highlighted on the map
ok - camera #1 "Jl. Sudirman Arah Utara" plays: ...
ok - at least one camera on the route streamed live video
ok - no uncaught page errors
```

## Known limits

Know these limits before you rely on the app:

- the city's endpoints are undocumented and can change without notice. Please keep the load low. The wall's photo design exists for that.
- many cameras are offline at any given time. That is on the city's side.
- OSRM (`router.project-osrm.org`) and Nominatim (`nominatim.openstreetmap.org`) are public demo servers with rate limits. Search waits for a 450 ms pause in your typing, because Nominatim allows one request a second. Press Enter to search at once.
- search can put the wrong place first. For "Stasiun Malang", the first result is Jalan Stasiun Blimbing, about 4 km from the station.
- a short Google Maps link holds no coordinates. The server follows it, on Google Maps hosts only, and asks an undocumented Google address for the place. If Google changes that address, a short link stops working. Coordinates pasted from Google Maps always work.
- Google Maps may route **Navigate in Google Maps** along a different road than the one the cameras were chosen for.
- cameras are matched by position, not by your direction of travel. A camera named "Arah Barat" (facing west) stays on the list for a road that runs north.
- the app is tested in Chrome. Safari and iOS are not tested.
- the shared frames and the capture limits hold per server instance, and Cloudflare can run several. We measured them on a local server, not on a deployed Worker.
- the server keeps the camera list for 10 minutes, the city session for 50 minutes and a camera's frame for 60 seconds, in memory. Your browser keeps the camera list for 10 minutes, and uses it for up to a day while it fetches a new one. It keeps routes, searches and map labels for a day.

## Configuration

`bun run dev` needs no configuration. The Worker reads these variables only for the relay and the deploy:

| Variable                | Default | Required  | Meaning                                                                                             |
| ----------------------- | ------- | --------- | --------------------------------------------------------------------------------------------------- |
| `CCTV_UPSTREAM_URL`     | unset   | No        | The relay's URL. When it is unset, the server calls the city directly                               |
| `CCTV_RELAY_SECRET`     | unset   | To deploy | The secret the server sends to the relay in `x-relay-secret`. The relay needs 32 characters or more |
| `RELAY_HOSTNAME`        | unset   | To deploy | Deploy only. The relay's public hostname, such as `cctv-relay.example.com`                          |
| `RELAY_ZONE`            | unset   | To deploy | Deploy only. The Cloudflare zone of that hostname, such as `example.com`                            |
| `APP_DOMAIN`            | unset   | To deploy | Deploy only. A custom domain for the app, and the host of its link preview image                    |
| `CLOUDFLARE_API_TOKEN`  | unset   | To deploy | A Cloudflare API token. [Deploy](#deploy) lists its permissions                                     |
| `CLOUDFLARE_ACCOUNT_ID` | unset   | To deploy | The Cloudflare account ID                                                                           |

In the prod deploy, the Worker gets `CCTV_UPSTREAM_URL` from `RELAY_HOSTNAME`.

<details>
<summary>Variables for the test and score scripts</summary>

| Variable            | Default                 | Meaning                                                                  |
| ------------------- | ----------------------- | ------------------------------------------------------------------------ |
| `BASE_URL`          | `http://localhost:1337` | The app the browser tests and the score drive                            |
| `BROWSER_CHANNEL`   | `chrome`                | The Playwright browser channel. `chromium` uses Playwright's own browser |
| `ORIGIN_QUERY`      | `Stasiun Malang`        | The start that `e2e` and `e2e:wall` search for                           |
| `DESTINATION_QUERY` | `Universitas Brawijaya` | The destination that `e2e` and `e2e:wall` search for                     |
| `SCORE_UI`          | unset                   | `1` scores the states (R4) and the UI rules (R6)                         |
| `SCORE_FLOWS`       | unset                   | `1` scores the three e2e flows (R5)                                      |
| `SCORE_SPEED`       | unset                   | `1` scores Lighthouse speed (R7)                                         |
| `CHROME_PATH`       | the platform's Chrome   | The Chrome that Lighthouse uses                                          |

</details>

## Development

`bun install` also points git at the hooks in `.githooks`. The pre-commit hook formats the staged files. The pre-push hook runs `scripts/verify.sh`.

| Command               | What it does                                                                                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun run dev`         | Serves the app on <http://localhost:1337>, with the server code on workerd, the same runtime as production                                                                                                                           |
| `bun run test`        | Runs the unit tests in `src`, `scripts` and `relay`                                                                                                                                                                                  |
| `bun run typecheck`   | Runs `bun check -b`                                                                                                                                                                                                                  |
| `bun run lint`        | Runs `bun lint` and the format check. `bun run format` fixes what it can                                                                                                                                                             |
| `bun run build`       | Builds the Worker into `dist/server` and the static files into `dist/client`                                                                                                                                                         |
| `bun run e2e`         | Drives the app in headless Chrome from a search to a playing camera                                                                                                                                                                  |
| `bun run e2e:wall`    | Drives the camera wall at desktop and phone sizes                                                                                                                                                                                    |
| `bun run e2e:places`  | Drives saved places and trips at phone size                                                                                                                                                                                          |
| `bun run supply`      | Checks the supply chain: exact pins, no install scripts, and only pinned packages run with `bunx`. `bun scripts/supply.ts --advisories` runs only osv-scanner on each lockfile that differs from `origin/main`; it needs api.osv.dev |
| `bash .agents/setup`  | Installs pinned Bun, `gitleaks`, `osv-scanner`, dependencies and git hooks. Safe to run twice                                                                                                                                        |
| `scripts/where`       | Reports the machine, its size, whether Xcode is there, and the names in `.env.example` that are not set                                                                                                                              |
| `scripts/verify.sh`   | The gate: ship and supply checks, repository rules, lint, typecheck, test and build, then secret scans and osv-scanner on each lockfile that differs from `origin/main`. It ends with `verify: green`                                |
| `scripts/score`       | Prints the score of each rung in `GOAL.md` as one JSON line. `--all` lists every failing case                                                                                                                                        |
| `bun run deploy`      | Runs the gate, checks the shared Alchemy state store version, runs `deploy-guard`, deploys `main` to Cloudflare with Alchemy, and checks the live site                                                                               |
| `bun run demo:record` | Records a walkthrough of the running app and edits it into a video with Remotion, in `apps/video/`                                                                                                                                   |
| `bun run brand`       | Renders the icons, favicons and share images in `apps/app/public/` and `brand/` from the SVGs in `brand/`                                                                                                                            |

The three e2e scripts need `bun run dev` running and a network the city accepts.

## Deploy

Every deploy is your own: your Cloudflare account, your relay and your secrets. The repository names no hosted instance, and a push deploys nothing.

The app runs on a Cloudflare Worker, deployed with [Alchemy](https://alchemy.run) directly from your machine or cloud agent (Antigravity cloud VM or Amp orb):

```sh
bun run deploy
```

`bun run deploy` checks that the working tree is clean on `main`, runs `scripts/verify.sh`, checks the account's Alchemy state store version, runs `scripts/deploy-guard.ts` to refuse replacing or deleting resources without `--allow-destroy`, runs `alchemy deploy --stage prod --yes`, and verifies the live page, its JS bundle, `/manifest.webmanifest`, and `/api/*`.

The city answers `403` to Cloudflare, so the Worker cannot reach it directly. It goes through `apps/relay/`, a small Bun server on a machine the city accepts, behind a Cloudflare Tunnel:

```text
Worker ──HTTPS──► relay hostname ──Cloudflare Tunnel──► cloudflared ──► relay:8080 ──► cctv.malangkota.go.id
```

The relay answers only requests that carry the shared secret, and forwards only the three city calls the app makes. It passes `Range` on to the city, so the Worker downloads only the start of a segment for a wall photo. `GET /healthz` needs no secret.

To set it up:

1. Make a Cloudflare API token. On the account, it needs Workers Scripts: Edit, Secrets Store: Edit and Cloudflare Tunnel: Edit. On the relay's zone, it needs Zone: Read and DNS: Edit.
2. Make a relay secret with `openssl rand -hex 32`.
3. Export these environment variables (or save them in Antigravity saved credentials): `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CCTV_RELAY_SECRET`, `RELAY_HOSTNAME`, `RELAY_ZONE` and `APP_DOMAIN`. `bun run deploy` stops when one is missing. [Configuration](#configuration) says what each holds. In an Amp orb, or on a machine with an Infisical login (`INFISICAL_UNIVERSAL_AUTH_CLIENT_ID` and `INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET`, or the file `~/.config/infisical/universal-auth`), `scripts/with-env` ignores these and loads them from the Infisical projects it names, so your own copy needs its own ids in `scripts/with-env` and `.infisical.json`. A machine with neither keeps its own values.
4. Run `bun run deploy`. The first deploy creates the Worker, the tunnel and the relay's DNS record.
5. Install the relay on your machine, with the same secret:

   ```sh
   RELAY_SSH_HOST=relay-box CCTV_RELAY_SECRET=<the relay secret> \
     CLOUDFLARE_API_TOKEN=<the token> CLOUDFLARE_ACCOUNT_ID=<the account ID> \
     bun run relay:deploy
   ```

   It copies `apps/relay/` to `~/pantaujalur-relay` on the machine, writes its `.env` with mode 600, and starts the Compose project `pantaujalur-relay` with the `relay` and `cloudflared` services. Run it again after any change to `apps/relay/`.

6. Open `https://<your app>/api/cameras`. It should list the cameras. A `502` answer says what failed. `HTTP 401` means the Worker's secret and the relay's secret differ.

## Troubleshooting

To check that your machine can reach the city, open <http://localhost:1337/api/cameras>. It returns a JSON list of about 251 cameras. If it answers `502` with `HTTP 403`, the city refuses your network.

When the camera list fails, the app shows **Could not load the city camera list.**, the reason, and a **Try again** button. The server gives up on the city after 15 seconds. Each tap on **Try again** asks the city once.

## Project structure

The page is a static single-page app on Workers Static Assets. It asks the `/api` Worker for the cameras and the route. The server calls the city, OSRM and Nominatim. The map tiles come straight from OpenStreetMap:

```text
browser ──► /api Worker (Effect HttpApi) ──► cctv.malangkota.go.id   camera list, HLS streams, wall frames
   │                                    ──► OSRM, Nominatim          route, place search
   └──► OpenStreetMap tiles
```

| Path                      | What it holds                                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/app/src/domain`     | `camerasAlongRoute`, which keeps the cameras near the route and orders them from the start                                              |
| `apps/app/src/flow`       | The route flow: a tagged-union state and the events that move it                                                                        |
| `apps/app/src/places`     | Recent trips and saved places, in `localStorage`                                                                                        |
| `apps/app/src/gmaps`      | Reads a pasted or shared Google Maps link or coordinates, and builds the links out to Google Maps                                       |
| `apps/app/src/server`     | The city session, the camera list, the stream proxy, the frame capture, OSRM, Nominatim and the Google Maps link reader                 |
| `apps/app/src/app`        | The Effect UI screens: home, the map mount, the camera list, the live player, the wall and the icons                                    |
| `apps/app/src/queries`    | The Effect UI queries for cameras, routes, place search, point labels and Google Maps links                                             |
| `apps/app/src/api`        | The HttpApi contract the Worker serves and the browser calls, and the playlist reader both use                                          |
| `apps/app/src/client`     | The browser's `fetch` client for that contract                                                                                          |
| `apps/app/src/worker`     | The Worker for `/api/*`: `GET /api/cameras`, the stream proxy `GET /api/stream/{file}` and the wall's frame `GET /api/frame/{streamId}` |
| `apps/app/src/components` | The wall's photo queue, frame capture, keyframe reader and frame store, and the live player's early loading                             |
| `relay`                   | The relay for a deployed Worker                                                                                                         |
| `scripts`                 | The e2e scripts, the gate, the relay installer, and the meter in `scripts/frontier`                                                     |
| `testdata`                | Recorded routes, place searches, cameras, states, segment heads and Maps links the score and tests replay                               |
| `video`                   | The Remotion project for `bun run demo:record`                                                                                          |
| `brand`                   | The logo, the app mark and the share images. See [Brand](#brand)                                                                        |
| `docs`                    | [DEVIATIONS.md](docs/DEVIATIONS.md): where this stack departs from the owner's standards, and why                                       |

## Brand

The logo, the app mark and the share images are in `brand/` and `apps/app/public/`. The SVGs are the source. After you change one, run `bun run brand` with Chrome installed to render the PNGs again.

The mark is a route on a dark tile: green for the start, an orange camera on the way, and red for the destination. These are the map's colors. The wordmark is "pantaujalur" in lowercase, in Inter at weight 750. It is outlined in the SVG, so it needs no font. "pantau" means watch, and "jalur" means route. Keep the wordmark's two colors, and leave clear space of half the mark's height around the logo.

<details>
<summary>The brand files and colors</summary>

| File                                   | Use                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------- |
| `brand/mark.svg`                       | The app mark on its rounded tile. `apps/app/public/favicon.svg` is a copy |
| `brand/mark-maskable.svg`              | The mark full bleed, for Android maskable icons and the Apple icon        |
| `brand/logo.svg`                       | The mark and the wordmark, for light backgrounds                          |
| `brand/logo-dark.svg`                  | The same for dark backgrounds                                             |
| `brand/logo.png`                       | `logo.svg` at 580 × 128, for places that take no SVG                      |
| `brand/logo-dark.png`                  | `logo-dark.svg` at 580 × 128                                              |
| `brand/social-preview.png`             | The repository's social preview, 1280 × 640                               |
| `apps/app/public/og.png`               | The link preview for the app, 1200 × 630                                  |
| `apps/app/public/favicon.ico`          | 16, 32 and 48 px, for browsers that ask for `/favicon.ico`                |
| `apps/app/public/apple-touch-icon.png` | 180 px, for the iOS home screen                                           |
| `apps/app/public/icon-*.png`           | The install icons that `manifest.webmanifest` lists                       |

| Color       | Hex       | Where                                     |
| ----------- | --------- | ----------------------------------------- |
| Ink         | `#0f172a` | The tile, text, `theme_color`             |
| Route       | `#2563eb` | The route on the map, "jalur" in the logo |
| Route, dark | `#60a5fa` | "jalur" on dark backgrounds               |
| Camera      | `#f97316` | Camera markers                            |
| Start       | `#16a34a` | The start marker                          |
| Destination | `#dc2626` | The destination marker                    |

</details>

Link previews need an absolute image URL. When you set `APP_DOMAIN` for the build, it writes `og:image` as `https://<APP_DOMAIN>/og.png`. Without it, the URL stays relative, and some sites show no image. The share card takes its photo from `.github/route.jpg`.

To give your fork the social preview, open its **Settings**, then **Social preview**, and upload `brand/social-preview.png`.

## Contributing

Report bugs and ask questions in [GitHub issues](https://github.com/arianjinx/pantaujalur/issues). Coding agents work in it by the rules in [AGENTS.md](AGENTS.md). Several agents work in it at the same time, so know these rules first:

- work on one folder, in your own worktree, and push to `main`.
- end each change with `git pull --rebase && git push`. `scripts/verify.sh` is the gate, and the pre-push hook runs it.
- write commit messages as `type(scope): summary`, then why, with the commands and the numbers.
- ask the owner before a deleted Cloudflare resource or a force push. AGENTS.md says who deploys and how.

Work climbs the ladder in [GOAL.md](GOAL.md) with pstack's Hillclimb, and `scripts/score` prints the current scores.

## License

[MIT](LICENSE), copyright 2026 pantaujalur contributors.
