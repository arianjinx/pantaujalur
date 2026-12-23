import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { checks } from "./gate";

const root = join(import.meta.dir, "..");
const SKIP = new Set<string>();
const CODE = /\.(tsx?|jsx?|mjs|css)$/;
const HASH = /(\.(sh|ya?ml|toml)$)|(^\.githooks\/)|(^\.agents\/setup$)/;
const EM_DASH = "\u2014";
const ALLOWED_MARKDOWN = new Set([
  "AGENTS.md",
  "README.md",
  "GOAL.md",
  "LAUNCH.md",
]);
const ALLOWED_DOCS = new Set(["docs/DEVIATIONS.md"]);
const DIRECTIVE =
  /^\s*(\/\/\/|\/\/\s*@(?:ts-|vite-|jsx)|\/\/\s*eslint-|\/\/\s*noinspection|\/\*\*?[\s*]*eslint-)/;
const LOCAL_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']*)/;
const ALCHEMY_INPUTS = new Set(
  checks.find((check) => check.name === "alchemy")?.inputs,
);
const TEST_FILE = /\.(test|spec)\.(tsx?|jsx?|mjs)$/;
const ALLOWED_TESTS = new Set([
  "apps/relay/server.test.ts",
  "apps/app/src/components/captureFrame.test.ts",
  "apps/app/src/components/snapshotQueue.test.ts",
  "apps/app/src/flow/route-flow.test.ts",
  "apps/app/src/gmaps/gmaps-link.test.ts",
  "apps/app/src/places/places-store.test.ts",
  "apps/app/src/recording/hls-recording.test.ts",
  "apps/app/src/server/cctv-session.test.ts",
  "apps/app/src/server/frame.test.ts",
]);

const files = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], {
  cwd: root,
})
  .stdout.toString()
  .split("\n")
  .filter((file) => file && !SKIP.has(file))
  .filter((file) => existsSync(join(root, file)));

const codeComment = (line: string) => {
  const text = line.trim();
  if (DIRECTIVE.test(text)) return false;
  if (/^(\/\/|\/\*|\*\/|\{\/\*|<!--)/.test(text)) return true;
  if (text.startsWith("* ") || text === "*") return true;
  const bare = text.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
  return /(^|[\s;,){}])\/\/(?!\/)/.test(bare) || /\/\*.*\*\//.test(bare);
};

const hashComment = (line: string, index: number) => {
  const text = line.trim();
  if (index === 0 && text.startsWith("#!")) return false;
  const bare = text.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
  return bare.startsWith("#") || /\s#\s/.test(bare);
};

const broken: string[] = [];
for (const file of files) {
  if (TEST_FILE.test(file) && !ALLOWED_TESTS.has(file))
    broken.push(
      `${file}: a new test file; keep it only when it compares to a reference, replays a recording, or pins a found bug`,
    );
  if (file.startsWith("docs/") && !ALLOWED_DOCS.has(file))
    broken.push(`${file}: no docs; the commit message is the record`);
  const claudeImport = /(^|\/)CLAUDE\.md$/.test(file);
  if (
    claudeImport &&
    (lstatSync(join(root, file)).isSymbolicLink() ||
      readFileSync(join(root, file), "utf8") !== "@AGENTS.md\n" ||
      !existsSync(join(root, file.replace(/CLAUDE\.md$/, "AGENTS.md"))))
  )
    broken.push(
      `${file}: CLAUDE.md is a regular file beside an AGENTS.md that holds only the line @AGENTS.md`,
    );
  if (
    file.endsWith(".md") &&
    !claudeImport &&
    !ALLOWED_MARKDOWN.has(file) &&
    !ALLOWED_DOCS.has(file)
  )
    broken.push(`${file}: no docs; the commit message is the record`);
  if (/(^|\/)SKILL\.md$/.test(file)) broken.push(`${file}: no skills`);
  if (
    file.startsWith(".agents/skills/") ||
    file.startsWith(".cursor/skills/") ||
    file.startsWith(".claude/skills/")
  )
    broken.push(`${file}: no skills`);
  const code = CODE.test(file);
  const hash = HASH.test(file);
  if (!code && !hash && !file.endsWith(".md")) continue;
  const lines = readFileSync(join(root, file), "utf8").split("\n");
  lines.forEach((line, index) => {
    if (line.includes(EM_DASH))
      broken.push(`${file}:${index + 1}: em dash; use a period or a comma`);
    if (code && codeComment(line))
      broken.push(`${file}:${index + 1}: comment; say it with a name`);
    if (hash && hashComment(line, index))
      broken.push(`${file}:${index + 1}: comment; say it with a name`);
    const use = line.match(/^\s*-?\s*uses:\s*(\S+)\s*$/);
    if (
      file.startsWith(".github/workflows/") &&
      use &&
      !use[1].startsWith("./") &&
      !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(use[1])
    )
      broken.push(`${file}:${index + 1}: pin the action to a full commit SHA`);
    const local = file === "alchemy.run.ts" && line.match(LOCAL_IMPORT);
    if (local && !ALCHEMY_INPUTS.has(join(local[1]) + ".ts"))
      broken.push(
        `${file}:${index + 1}: imports a local file, which the cached alchemy check in scripts/gate.ts does not see; add the file to that check's inputs, then allow it here`,
      );
  });
}

const EXACT_VERSION =
  /^(?:\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?|https:\/\/pkg\.pr\.new\/[\w./@-]+@[0-9a-f]{40})$/;
const WORKSPACE_SPEC = /^(catalog:|workspace:\*)$/;
const DEP_KEYS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

for (const file of files.filter(
  (name) => name.endsWith("/package.json") || name === "package.json",
)) {
  const pkg = JSON.parse(readFileSync(join(root, file), "utf8")) as {
    trustedDependencies?: unknown;
  } & Record<string, Record<string, string> | undefined>;
  if (!Array.isArray(pkg.trustedDependencies))
    broken.push(
      `${file}: trustedDependencies must name only packages whose install script is required`,
    );
  if (
    file !== "package.json" &&
    files.includes(file.replace(/package\.json$/, "bun.lock"))
  )
    broken.push(`${file}: the workspace has one bun.lock, at the root`);
  const catalog = (pkg.workspaces as { catalog?: Record<string, string> })
    ?.catalog;
  for (const deps of [...DEP_KEYS.map((key) => pkg[key]), catalog]) {
    if (!deps) continue;
    for (const [name, version] of Object.entries(deps)) {
      if (
        typeof version !== "string" ||
        !(EXACT_VERSION.test(version) || WORKSPACE_SPEC.test(version))
      )
        broken.push(`${file}: ${name}@${version} is not an exact version`);
    }
  }
}
if (!existsSync(join(root, "bun.lock")))
  broken.push("bun.lock: the lockfile stays committed");

const read = (path: string) => readFileSync(join(root, path), "utf8");
const agentInstall = JSON.parse(read(".agents/environment.json")).install;
if (agentInstall !== "bash .agents/setup")
  broken.push(".agents/environment.json: install must stay bash .agents/setup");
const cursorInstall = JSON.parse(read(".cursor/environment.json")).install;
if (cursorInstall !== "bash .agents/setup")
  broken.push(".cursor/environment.json: install must stay bash .agents/setup");
const sessionStart = JSON.parse(read(".claude/settings.json")).hooks
  .SessionStart as { hooks: { command: string }[] }[];
if (
  !sessionStart.some(({ hooks }) =>
    hooks.some(({ command }) => command.includes("/.agents/setup")),
  )
)
  broken.push(".claude/settings.json: SessionStart must run .agents/setup");

if (broken.length > 0) {
  console.log(broken.join("\n"));
  process.exit(1);
}
