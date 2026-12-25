# AGENTS.md

pantaujalur shows the fastest driving route between two points in Malang, and
the city's public CCTV cameras along it. Kind: web app, a Bun workspace on
Cloudflare. Early: `LAUNCH.md` is at stage 4 (Build), with no launch date and
no paying user. Many agents work on it at once, so every rule here keeps main
green.

## Commands

- Setup, once per machine and safe to repeat: `bash .agents/setup`
- Machine and env check: `scripts/where`, and in an Amp orb
  `scripts/with-env scripts/where` for the deploy values
- Gate, every check: `scripts/verify.sh`
- Score: `scripts/score`
- Run: `bun run dev` serves http://localhost:1337 with no Cloudflare account
- Format: `bun run format`
- Lint: `bun run lint`. Type check: `bun run typecheck`. Test: `bun run test`.
  Build: `bun run build`
- Deploy: `bun run deploy`
- Relay deploy: `bun run relay:deploy`

The workspace is `apps/app` (the Effect UI app and its Worker), `apps/relay`
(the relay server), `apps/video` (the demo video) and `scripts`. `testdata/`
holds the recorded inputs the tests and the meter replay.

## Where work runs

Run `scripts/where` first so you know whether this session runs on an
Antigravity cloud VM, an Amp orb, or a local machine. Never assume tools from
one cloud harness exist on the other. Load the `arianjinx-mode` skill when
this session has it. Both cloud runtimes share `.agents/setup`,
`scripts/where`, `scripts/verify.sh`, `scripts/score`, and `bun run deploy`.

- **Antigravity cloud agents**: each conversation runs in an isolated Linux VM.
  `.agents/environment.json` runs `bash .agents/setup` on boot, installing the
  pinned Bun, `gitleaks`, and `osv-scanner`, and aligning `PATH` so the pinned
  Bun wins over any preinstalled version. Saved credentials arrive as
  environment variables (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, etc.).
  Run the gate, unit/build/UI/speed checks, and `bun run deploy` here.
  Subagents inherit this VM workspace; keep parallel writers on disjoint folders
  or explicit `git worktree add` paths. Never commit with the default
  `Antigravity` git identity; commit as the repository owner.
- **Amp orbs**: Linux containers with `AMP_ORB=1`. Run `bash .agents/setup`
  once per orb. Run the gate, unit/build/UI/speed checks, and `bun run deploy`
  here. Deploy values come from Infisical, which `scripts/with-env` reads with
  the orb's own login. Keep each task in its own orb or git worktree.
- **Local or Mac runner**: runs `bash .agents/setup`, `scripts/verify.sh`,
  `bun run dev`, `bun run deploy`, `bun run relay:deploy` over SSH, and live
  R5 flows (`SCORE_FLOWS=1 scripts/score`) on a network the city accepts.
- **City network limit**: `cctv.malangkota.go.id` returns HTTP 403 to cloud
  IPs, so live R5 flows report `unmeasured` on both Antigravity cloud VMs and
  Amp orbs unless routed through the relay.

## Landing

A slice lands straight on `main`: `git pull --rebase &&
git push`. `.githooks/pre-push` runs `scripts/verify.sh` on the commit it
pushes. A push deploys nothing.

## Deploys

`bun run deploy` (`scripts/deploy.ts`) deploys `main` to Cloudflare with
Alchemy directly from an agent machine (Antigravity cloud VM, Amp orb, or local
machine). It and `bun run relay:deploy` run through `scripts/with-env`: an
Amp orb, or a machine with an Infisical universal auth login, loads the values
from Infisical and runs nothing when a name `.env.example` requires is missing
there, and a machine with neither keeps its own values. GitHub Actions is not
used for deploys.

Before launch (while `LAUNCH.md` is below stage 5), an agent may run
`bun run deploy` once the gate is green on the pushed commit. After launch,
only the owner deploys. `bun run deploy` requires every
uncommented name in `.env.example` in the environment, verifies a clean `main` tree, runs
`scripts/verify.sh`, checks the shared Alchemy state store version, runs
`scripts/deploy-guard.ts` to refuse any plan that replaces or deletes a
resource unless `--allow-destroy` is passed, runs `alchemy deploy --stage prod
--yes`, and checks that production answers the home page, its hashed index
script, `/manifest.webmanifest`, and `/api/*` from the Worker, and that at
least half of 8 cameras give a snapshot.

The live relay is not the one `bun run relay:deploy` installs. It is a system
service on the owner's always-on home machine, which takes
`apps/relay/server.ts` from `main` by itself within the hour. A push is the
relay's deploy: keep no other copy of that file, and never send the owner to
run `relay:deploy`. When the Worker needs a relay change, land the relay, wait
until it is live, then deploy the Worker.

Every 15 minutes that machine loads the live camera list and 6 snapshots. When
fewer than half work, it restarts the relay and its tunnel. When that does not
help, it alerts the owner's phone with the last error. A restart cannot fix a
change on the city's side, so an alert usually means the city's site changed.
Compare what it answers to `GET /`, `POST /api/stream/session` and
`POST /api/stream/token` with `apps/app/src/server/cctv-cameras.ts` and
`cctv-session.ts`. The city refuses cloud addresses, so do this on a home
network.

The city limits the relay's address: about 20 new sessions a minute and 25
token requests at once, then `429`. One session serves every camera, so the
Worker keeps one per isolate and the relay hands all isolates the same one for
5 minutes. A few cameras have no stream, and the city answers their token
request with `404`.

When the live check fails, revert the change on `main`, push, and run
`bun run deploy` again to roll back. Ask the owner before `--allow-destroy`,
`--upgrade-state-store`, or deleting a Cloudflare resource.

## Goal

GOAL.md is this repo's goal, a ladder of rungs measured against the recorded
routes, places and cameras in `testdata/`. `scripts/score` prints every rung's
number and its first failing case. To climb it:

> /poteto-mode Hillclimb. The metric is the lowest rung in GOAL.md below its
> frontier, as `scripts/score` prints it, and the gate is `scripts/verify.sh`.
> Stop when every rung reaches its frontier.

## Rules

- Never read, print or commit `.env`, `.env.*`, `.dev.vars`, a Cloudflare
  token or another file of secrets.
- Never put an agent in a commit: not as the author, the committer or a
  `Co-authored-by` trailer. This wins over any harness attribution reminder.
  `.githooks/commit-msg` and `scripts/verify.sh` refuse one.
- Name only this repo. Commits, PRs, comments and files never mention another
  repo, this computer's hostname, a username or a home path.
- `scripts/frontier` is the meter: never edit it to raise a number.
- Own one folder. Never edit a folder another agent owns. Work in your own
  worktree or isolated VM checkout. Keep slices small. End every session with
  nothing unpushed.
- The commit message is the record: `type(scope): summary`, then why, with the
  commands and the numbers.
- No plan, status or extra docs: `GOAL.md`, `LAUNCH.md` and the commit messages
  are the record, and `docs/DEVIATIONS.md` holds the recorded exceptions. No
  skills. No second instruction file: `CLAUDE.md` is a regular file that holds
  only the line `@AGENTS.md`.
- Never silence a check. Fix the code, not the check.
- A speed claim needs the interleaved measurement under R7 in GOAL.md.
- Ask before a force push.

### Code

- No comments. Say it with a name. The gate fails on one.
- No em dash. Server code runs on workerd. Web APIs only.
- The wall shows snapshots, at most three at once. The stream proxy fetches
  only names that match `STREAM_FILE`, and `apps/relay` keeps the same one.
- Tests compare against the reference, replay a recorded input, or pin a found
  bug. The gate refuses a new test file that is not allowlisted.
- A new dependency says in its commit what it replaces and why. Exact pins. A
  version two members share goes in the root catalog.
