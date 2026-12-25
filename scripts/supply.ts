import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

process.chdir(join(import.meta.dir, ".."));

const COOLDOWN_SECONDS = 3 * 24 * 60 * 60;
const EXACT = /^\d+\.\d+\.\d+(-[\w.]+)?$/;
const WORKSPACE_SPEC = /^(catalog:|workspace:\*$)/;
const SHA = /^[0-9a-f]{40}$/;
const RUNNER =
  /\b(?:bunx|npx(?: -y)?|bun x)[ \t]+(?:--\S+[ \t]+)*"?([@\w./$-]+)/g;
const RUNNER_ARRAY = /\[\s*"(?:bunx|npx)",\s*(?:"-y",\s*)?"([^"]+)"/g;
const SPLIT_RUNNER = /"bunx",\s*\[\s*"([^"]+)"/g;
const SCANNED_FOLDERS = [
  "scripts",
  "scripts/frontier",
  "apps/relay",
  ".githooks",
];
const SCANNED_FILES = [".agents/setup"];
const WORKFLOWS = ".github/workflows";
const HELD_BACK: Record<string, string> = {};
const PACKAGE_FILES = [
  "package.json",
  ...readdirSync("apps")
    .map((name) => join("apps", name, "package.json"))
    .filter((file) => existsSync(file)),
  "scripts/package.json",
];

type Check = { name: string; failures: string[] };
type Specs = Record<string, unknown>;
type PackageJson = Record<string, unknown> & {
  workspaces?: { catalog?: Specs };
};

const read = (file: string) => readFileSync(file, "utf8");
const packages = PACKAGE_FILES.map((file) => ({
  file,
  json: JSON.parse(read(file)) as PackageJson,
}));
const pkg = packages[0]?.json ?? {};
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

function flatten(specs: Specs, prefix = ""): [string, string][] {
  return Object.entries(specs).flatMap(([name, spec]) =>
    typeof spec === "object" && spec
      ? flatten(spec as Specs, `${prefix}${name} > `)
      : [[`${prefix}${name}`, String(spec)] as [string, string]],
  );
}

function declared(): [string, string, string][] {
  return packages.flatMap(({ file, json }) =>
    [
      ...dependencyFields.map((field) => json[field]),
      json.workspaces?.catalog,
      json.overrides,
    ]
      .filter((group): group is Specs => typeof group === "object" && !!group)
      .flatMap((group) =>
        flatten(group).map(
          ([name, spec]) => [file, name, spec] as [string, string, string],
        ),
      ),
  );
}

function exactVersions(): Check {
  const failures = declared()
    .filter(([, , spec]) => !EXACT.test(spec) && !WORKSPACE_SPEC.test(spec))
    .map(([file, name, spec]) => `${file}: ${name} is "${spec}", not exact`);
  return { name: "exact versions in every package.json", failures };
}

function registryOnly(): Check {
  const lock = read("bun.lock");
  const start = lock.indexOf('"packages": {');
  const entries = lock
    .slice(start)
    .split("\n")
    .filter((line) => /^ {4}"[^"]+": \[/.test(line))
    .filter(
      (line) => !/^ {4}"[^"]+": \["[^"]+@workspace:[^"]+"\],?$/.test(line),
    );
  const failures = entries
    .filter((line) => !/"sha512-[\w+/=]+"\]?,?$/.test(line.trim()))
    .map((line) => line.trim().slice(0, 120));
  if (!entries.length) failures.push("bun.lock lists no packages");
  return { name: "every locked package comes from the registry", failures };
}

function bunfig(): Check {
  const text = read("bunfig.toml");
  const install = text.split(/^\[/m).find((s) => s.startsWith("install]"));
  const age = Number(install?.match(/^minimumReleaseAge\s*=\s*(\d+)/m)?.[1]);
  const failures: string[] = [];
  if (!(age >= COOLDOWN_SECONDS))
    failures.push(
      `bunfig.toml [install] minimumReleaseAge is ${Number.isNaN(age) ? "unset" : age}, want ${COOLDOWN_SECONDS} or more`,
    );
  if (!/^exact\s*=\s*true/m.test(install ?? ""))
    failures.push("bunfig.toml [install] exact is not true");
  return { name: "Bun waits out the cooldown and pins what it adds", failures };
}

function workflowFiles(): string[] {
  if (!existsSync(WORKFLOWS)) return [];
  return readdirSync(WORKFLOWS)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => join(WORKFLOWS, f));
}

function workflows(): Check[] {
  const frozen: string[] = [];
  const pinned: string[] = [];
  for (const file of workflowFiles()) {
    for (const [n, line] of read(file).split("\n").entries()) {
      const at = `${file}:${n + 1}`;
      if (/\b(bun|npm|pnpm|yarn) (install|i|ci)\b/.test(line)) {
        if (!/bun install --frozen-lockfile/.test(line))
          frozen.push(`${at} installs without --frozen-lockfile`);
      }
      const uses = line.match(/^\s*-?\s*uses:\s*([^\s#]+)/)?.[1];
      if (uses && !uses.startsWith("./")) {
        const ref = uses.split("@")[1] ?? "";
        if (!SHA.test(ref)) pinned.push(`${at} uses ${uses}, not a commit SHA`);
      }
      if (/bun-version:\s*(latest|canary)/.test(line))
        pinned.push(`${at} sets up Bun ${line.trim()}`);
    }
  }
  return [
    { name: "CI installs from the frozen lockfile", failures: frozen },
    { name: "every action is pinned by commit SHA", failures: pinned },
  ];
}

function installScripts(): Check {
  const trusted = pkg.trustedDependencies;
  const failures = !Array.isArray(trusted)
    ? ["trustedDependencies is not a list, so Bun's default list may run"]
    : trusted.length
      ? [`trustedDependencies lets ${trusted.join(", ")} run install scripts`]
      : [];
  return { name: "no dependency runs an install script", failures };
}

function runnerSources(): string[] {
  const files = SCANNED_FOLDERS.filter((folder) => existsSync(folder)).flatMap(
    (folder) =>
      readdirSync(folder)
        .map((f) => join(folder, f))
        .filter((f) => statSync(f).isFile() && !f.endsWith("supply.ts")),
  );
  return [
    ...PACKAGE_FILES,
    ...files,
    ...SCANNED_FILES.filter((file) => existsSync(file)),
    ...workflowFiles(),
  ];
}

function runnerTarget(name: string): string | undefined {
  if (name.startsWith("-") || name.startsWith("$")) return undefined;
  const at = name.lastIndexOf("@");
  return at > 0 ? name.slice(at + 1) : "";
}

function pinnedRunners(): Check {
  const installed = new Set(declared().map(([, name]) => name));
  const failures: string[] = [];
  for (const file of runnerSources()) {
    const text = read(file);
    const names = [
      ...text.matchAll(RUNNER),
      ...text.matchAll(RUNNER_ARRAY),
      ...text.matchAll(SPLIT_RUNNER),
    ].map((m) => m[1] ?? "");
    for (const name of new Set(names)) {
      const version = runnerTarget(name);
      if (version === undefined) continue;
      if (version && (EXACT.test(version) || version.startsWith("$"))) continue;
      if (!version && installed.has(name)) continue;
      failures.push(
        `${file} runs ${name}, which is neither installed nor an exact version`,
      );
    }
  }
  return { name: "bunx and npx run only pinned packages", failures };
}

function bunVersion(): Check {
  const manager = String(pkg.packageManager ?? "");
  const version = manager.match(/^bun@(.+)$/)?.[1] ?? "";
  return {
    name: "Bun itself is an exact version",
    failures: EXACT.test(version)
      ? []
      : [`packageManager is "${manager}", not bun@<exact>`],
  };
}

function bunOutput(args: string[]) {
  const run = Bun.spawnSync({ cmd: ["bun", ...args], stderr: "pipe" });
  return run.stdout.toString();
}

function fresh(): Check {
  const out = bunOutput(["outdated", "--recursive"]);
  const failures: string[] = [];
  for (const line of out.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const [name = "", current = "", , latest = "", workspace = ""] =
      cells.slice(1);
    const newest = latest.replace(/\s*\*$/, "");
    if (!name || name === "Package" || !/^\d/.test(current)) continue;
    const id = `${name.replace(/ \(dev\)$/, "")} in ${workspace}`;
    if (newest !== current && !HELD_BACK[id])
      failures.push(`${id} is ${current}, ${newest} is out`);
  }
  if (!out.includes("bun outdated"))
    failures.push("bun outdated printed nothing: offline?");
  return {
    name: "every dependency is on its newest release past the cooldown",
    failures,
  };
}

const OSV_LOCKFILES = new Set([
  "bun.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "deno.lock",
  "Cargo.lock",
  "Package.resolved",
  "Podfile.lock",
  "pubspec.lock",
  "go.mod",
  "Gemfile.lock",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
  "composer.lock",
  "gradle.lockfile",
]);

type OsvReport = {
  results?: {
    source?: { path: string };
    packages?: {
      package: { name: string; version: string };
      vulnerabilities?: { id: string; summary?: string }[];
    }[];
  }[];
};

function lockfiles() {
  const tracked = Bun.spawnSync({ cmd: ["git", "ls-files", "-z"] });
  return tracked.stdout
    .toString()
    .split("\0")
    .filter((file) => OSV_LOCKFILES.has(file.split("/").at(-1) ?? ""));
}

function changedLockfiles(): string[] {
  const every =
    process.env.ADVISORIES === "all" || !process.argv.includes("--advisories");
  const landed = every
    ? ""
    : Bun.spawnSync(["git", "merge-base", "HEAD", "refs/remotes/origin/main"])
        .stdout.toString()
        .trim();
  return lockfiles().filter((file) => {
    if (!landed) return true;
    const toml = join(file, "..", "osv-scanner.toml");
    const diff = ["git", "--literal-pathspecs", "diff", "--quiet", landed];
    return Bun.spawnSync([...diff, "--", file, toml]).exitCode !== 0;
  });
}

function advisories(): Check {
  const name = "no locked package has a known advisory in OSV";
  const locks = changedLockfiles();
  if (!locks.length) return { name, failures: [] };
  const setupHint = "Install it with bash .agents/setup; it needs api.osv.dev";
  let run;
  try {
    run = Bun.spawnSync({
      cmd: [
        "osv-scanner",
        "scan",
        "source",
        "--format",
        "json",
        ...locks.flatMap((file) => ["-L", file]),
      ],
      stderr: "pipe",
    });
  } catch {
    return { name, failures: [`osv-scanner is not on PATH. ${setupHint}`] };
  }
  if (run.exitCode !== 0 && run.exitCode !== 1) {
    const why = run.stderr.toString().trim().split("\n").at(-1) ?? "";
    return {
      name,
      failures: [`osv-scanner exited ${run.exitCode}: ${why}. ${setupHint}`],
    };
  }
  try {
    const report = JSON.parse(run.stdout.toString()) as OsvReport;
    const failures = (report.results ?? []).flatMap(({ source, packages }) =>
      (packages ?? []).flatMap(({ package: p, vulnerabilities = [] }) =>
        vulnerabilities.map(
          (v) =>
            `${source?.path.replace(`${process.cwd()}/`, "") ?? ""}: ${p.name}@${p.version}, ${v.id}, ${v.summary ?? ""}`,
        ),
      ),
    );
    return { name, failures };
  } catch {
    return {
      name,
      failures: [
        `osv-scanner printed no JSON: ${run.stdout.toString().slice(0, 80)}`,
      ],
    };
  }
}

export function runSupply(online = false) {
  const checks = [
    ...(online ? [fresh(), advisories()] : []),
    exactVersions(),
    registryOnly(),
    bunfig(),
    ...workflows(),
    installScripts(),
    pinnedRunners(),
    bunVersion(),
  ];
  return report(checks);
}

function report(checks: Check[]) {
  const failed = checks.filter((c) => c.failures.length);
  return {
    pass: checks.length - failed.length,
    total: checks.length,
    first_fail: failed[0] ? `${failed[0].name}: ${failed[0].failures[0]}` : "",
    checks,
  };
}

if (import.meta.main) {
  const result = process.argv.includes("--advisories")
    ? report([advisories()])
    : runSupply(process.argv.includes("--online"));
  if (process.argv.includes("--json")) {
    const { checks, ...score } = result;
    console.log(JSON.stringify(score));
    process.exit(0);
  }
  for (const { name, failures } of result.checks) {
    console.log(`${failures.length ? "fail" : "pass"}  ${name}`);
    for (const failure of failures) console.log(`      ${failure}`);
  }
  process.exit(result.pass === result.total ? 0 : 1);
}
