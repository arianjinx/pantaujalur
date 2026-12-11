# AGENTS.md

pantaujalur shows the fastest driving route between two points in Malang, and
the city's public CCTV cameras along it. Kind: web app, a Bun workspace on
Cloudflare. Early: there is no `LAUNCH.md`, no launch date and no paying user.
Many agents work on it at once, so every rule here keeps main green.

## Commands

- Setup, once per machine and safe to repeat: `bash .agents/setup`
- Gate, every check: `scripts/verify.sh`
- Score: `scripts/score`
- Run: `bun run dev` serves http://localhost:1337 with no Cloudflare account
- Format: `bun run format`
- Lint: `bun run lint`. Type check: `bun run typecheck`. Test: `bun run test`.
  Build: `bun run build`
- Deploy: `gh workflow run deploy.yml`

The workspace is `apps/app` (the Effect UI app and its Worker), `apps/relay`
(the relay server), `apps/video` (the demo video) and `scripts`. `testdata/`
holds the recorded inputs the tests and the meter replay.

## Landing

A slice lands straight on `main`: `git pull --rebase && scripts/verify.sh &&
git push`. `.githooks/pre-push` runs `scripts/verify.sh` on the commit it
pushes. A push deploys nothing.

## Deploys

`gh workflow run deploy.yml` deploys `main` with Alchemy. Before launch an
agent may run it once the gate is green on the pushed commit. The workflow
runs the gate, refuses a plan that replaces or deletes a resource unless
`allow_destroy` is set, deploys, and checks that production answers the page,
its assets and `/api/*` from the Worker. When the live check fails, revert the
change on `main`, push, and run the workflow again to roll back. Ask the owner
before `allow_destroy` or a deleted Cloudflare resource.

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
  `.githooks/commit-msg` refuses one.
- Name only this repo. Commits, PRs, comments and files never mention another
  repo, this computer's hostname, a username or a home path.
- `scripts/frontier` is the meter: never edit it to raise a number.
- Own one folder. Never edit a folder another agent owns. Work in your own
  worktree. Keep slices small. End every session with nothing unpushed.
- The commit message is the record: `type(scope): summary`, then why, with the
  commands and the numbers.
- No plan, status or extra docs: GOAL.md and the commit messages are the
  record, and `docs/DEVIATIONS.md` holds the recorded exceptions. No skills.
  No second instruction file: `CLAUDE.md` is a regular file that holds only
  the line `@AGENTS.md`.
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
