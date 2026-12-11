import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WHOLE_TREE = ".";
export type Check = {
  name: string;
  cmd: string[];
  inputs: typeof WHOLE_TREE | string[];
  timingSensitive?: boolean;
};

const BUILD_INPUTS = [
  "src",
  "relay",
  "scripts",
  "testdata",
  "public",
  "index.html",
  "vite.config.ts",
  "alchemy.run.ts",
  "tsconfig.json",
  "tsconfig.app.json",
  "tsconfig.node.json",
  "package.json",
  "bun.lock",
  "bunfig.toml",
];

export const checks: Check[] = [
  { name: "rules", cmd: ["bun", "scripts/rules.ts"], inputs: WHOLE_TREE },
  { name: "supply", cmd: ["bun", "run", "supply"], inputs: WHOLE_TREE },
  { name: "code", cmd: ["bun", "run", "lint:code"], inputs: WHOLE_TREE },
  {
    name: "fmt",
    cmd: ["bun", "fmt", "--no-script", "--check"],
    inputs: WHOLE_TREE,
  },
  { name: "test", cmd: ["bun", "run", "test"], inputs: BUILD_INPUTS },
  {
    name: "typecheck",
    cmd: ["bun", "run", "typecheck"],
    inputs: BUILD_INPUTS,
  },
  {
    name: "build",
    cmd: ["bun", "run", "build"],
    inputs: BUILD_INPUTS,
    timingSensitive: true,
  },
];

export const withoutHookGitEnv = (from: NodeJS.ProcessEnv) =>
  Object.fromEntries(
    Object.entries(from).filter(([name]) => !name.startsWith("GIT_")),
  );
const env = withoutHookGitEnv(process.env);

const git = (
  args: string[],
  extra?: Record<string, string>,
  stdin?: string,
) => {
  const proc = Bun.spawnSync(["git", ...args], {
    env: { ...env, ...extra },
    stdin: Buffer.from(stdin ?? ""),
  });
  if (proc.exitCode !== 0)
    throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
};

export const gateFiles = (...globs: string[]) => {
  const top = git(["rev-parse", "--show-toplevel"]);
  return git(["-C", top, "ls-files", "-co", "--exclude-standard", ...globs])
    .split("\n")
    .filter((file) => file && existsSync(join(top, file)));
};

export const gateDir = () =>
  join(
    git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    "gate",
  );

export function writeAtomic(path: string, content: string) {
  writeFileSync(`${path}.${process.pid}.tmp`, content);
  renameSync(`${path}.${process.pid}.tmp`, path);
}

export function cacheKeys(list: Check[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  try {
    const index = join(dir, "index");
    copyFileSync(
      git(["rev-parse", "--path-format=absolute", "--git-path", "index"]),
      index,
    );
    git(["add", "-A"], { GIT_INDEX_FILE: index });
    const tree = git(["write-tree"], { GIT_INDEX_FILE: index });
    const paths = [
      ...new Set(
        list.flatMap((c) => (c.inputs === WHOLE_TREE ? [] : c.inputs)),
      ),
    ];
    const objects = git(
      ["cat-file", "--batch-check=%(objectname)"],
      undefined,
      paths.map((p) => `${tree}:${p}\n`).join(""),
    ).split("\n");
    const hashOf = new Map(
      paths.map((p, i) => [
        p,
        objects[i].endsWith(" missing") ? null : objects[i],
      ]),
    );
    return list.map((c) =>
      createHash("sha256")
        .update(
          JSON.stringify([
            c.name,
            c.cmd,
            c.inputs === WHOLE_TREE
              ? [tree]
              : c.inputs.map((i) => hashOf.get(i)),
          ]),
        )
        .digest("hex"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Result = { ok: boolean; seconds: number; output: string };

async function run(cmd: string[]): Promise<Result> {
  const start = performance.now();
  try {
    const proc = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      ok: code === 0,
      seconds: (performance.now() - start) / 1000,
      output: out + err,
    };
  } catch (e) {
    return { ok: false, seconds: 0, output: String(e) };
  }
}

async function stream(cmd: string[]): Promise<Result> {
  const start = performance.now();
  const code = await Bun.spawn(cmd, {
    env,
    stdio: ["inherit", "inherit", "inherit"],
  }).exited;
  return {
    ok: code === 0,
    seconds: (performance.now() - start) / 1000,
    output: "",
  };
}

function installLockedDeps() {
  const install = Bun.spawnSync(
    ["bun", "install", "--frozen-lockfile", "--offline"],
    { env },
  );
  if (install.exitCode !== 0) {
    console.error(
      `gate: bun install --frozen-lockfile --offline failed. Run .agents/setup once online, then the gate again.\n${install.stdout}${install.stderr}`,
    );
    process.exit(1);
  }
}

const line = (name: string, r: Result | "cached") => {
  if (r === "cached") return `cached  ${name}`;
  const head = `${r.ok ? "pass" : "fail"}    ${name.padEnd(10)} ${r.seconds.toFixed(1)}s`;
  return r.ok || !r.output ? head : `${head}\n${r.output.trimEnd()}`;
};

if (import.meta.main) {
  process.chdir(git(["rev-parse", "--show-toplevel"]));
  const names = process.argv.slice(2);
  const unknown = names.filter((n) => !checks.some((c) => c.name === n));
  if (unknown.length) {
    console.error(
      `gate: unknown check ${unknown.join(", ")}; valid: ${checks.map((c) => c.name).join(", ")}`,
    );
    process.exit(1);
  }
  const selected = names.length
    ? checks.filter((c) => names.includes(c.name))
    : checks;
  installLockedDeps();
  const dir = gateDir();
  mkdirSync(dir, { recursive: true });
  const keys = cacheKeys(selected);
  const jobs = selected.map((check, i) => ({
    check,
    pass: join(dir, keys[i]),
  }));
  const unlessCached = (
    job: (typeof jobs)[number],
    go: () => Promise<Result>,
  ) => (existsSync(job.pass) ? ("cached" as const) : go());
  const finish = (job: (typeof jobs)[number], r: Result | "cached") => {
    console.log(line(job.check.name, r));
    if (r !== "cached" && r.ok) writeAtomic(job.pass, "");
    return r === "cached" || r.ok;
  };

  const parallel = jobs.filter((j) => !j.check.timingSensitive);
  const pending = parallel.map((j) => unlessCached(j, () => run(j.check.cmd)));
  let ok = true;
  for (const [i, job] of parallel.entries())
    ok = finish(job, await pending[i]) && ok;

  for (const job of jobs.filter((j) => j.check.timingSensitive))
    if (ok)
      ok = finish(job, await unlessCached(job, () => stream(job.check.cmd)));
  process.exit(ok ? 0 : 1);
}
