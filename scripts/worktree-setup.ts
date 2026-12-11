import { existsSync, lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const LINKED_FROM_MAIN = /^(\.env(\..+)?|\.dev\.vars|settings\.local\.json)$/;

const git = (...args: string[]) =>
  Bun.spawnSync(["git", ...args])
    .stdout.toString()
    .trim();
const here = git("rev-parse", "--show-toplevel");
const main = dirname(
  git("rev-parse", "--path-format=absolute", "--git-common-dir"),
);
if (here === main) process.exit(0);

const local = git(
  "-C",
  main,
  "ls-files",
  "--others",
  "--ignored",
  "--exclude-standard",
  "--directory",
)
  .split("\n")
  .map((path) => path.replace(/\/$/, ""))
  .filter((path) => LINKED_FROM_MAIN.test(basename(path)));
for (const path of local) {
  if (lstatSync(join(here, path), { throwIfNoEntry: false })) continue;
  mkdirSync(dirname(join(here, path)), { recursive: true });
  symlinkSync(join(main, path), join(here, path));
  console.log(`worktree-setup: linked ${path} from ${main}`);
}

if (!existsSync(join(here, "node_modules"))) {
  const install = Bun.spawnSync(["bun", "install", "--frozen-lockfile"], {
    cwd: here,
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (install.exitCode !== 0) {
    console.error(`worktree-setup: bun install failed, run it in ${here}`);
    process.exit(1);
  }
}
