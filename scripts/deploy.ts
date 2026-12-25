import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const REQUEST_TIMEOUT_MS = 20_000;
const LIVE_RETRIES = 5;
const LIVE_BACKOFF_MS = 2_000;
const CAMERAS_TRIED = 8;

const REQUIRED_ENV = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "APP_DOMAIN",
  "RELAY_HOSTNAME",
  "RELAY_ZONE",
  "CCTV_RELAY_SECRET",
];

const USAGE = [
  "Usage: bun run deploy [--allow-destroy] [--upgrade-state-store] [--allow-branch]",
  "",
  "Deploys main to Cloudflare with Alchemy using environment secrets:",
  ...REQUIRED_ENV.map((name) => `  ${name}`),
].join("\n");

function fail(message: string): never {
  console.error(`deploy: ${message}`);
  process.exit(1);
}

function runSync(cmd: string[], inherit = true) {
  const proc = Bun.spawnSync(cmd, {
    cwd: ROOT,
    stdout: inherit ? "inherit" : "pipe",
    stderr: inherit ? "inherit" : "pipe",
  });
  return {
    code: proc.exitCode,
    out: inherit ? "" : (proc.stdout?.toString().trim() ?? ""),
    err: inherit ? "" : (proc.stderr?.toString().trim() ?? ""),
  };
}

function requireEnv() {
  const missing = REQUIRED_ENV.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    fail(
      `missing required environment variable(s): ${missing.join(", ")}. See Deploys in AGENTS.md.`,
    );
  }
  return {
    token: process.env.CLOUDFLARE_API_TOKEN?.trim() ?? "",
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "",
  };
}

function requireCleanMain(allowBranch: boolean) {
  const status = runSync(["git", "status", "--porcelain"], false);
  if (status.code !== 0) fail(`git status failed: ${status.err}`);
  if (status.out !== "") {
    fail(
      "working tree has uncommitted changes; commit or stash them before deploying.",
    );
  }
  if (allowBranch) return;
  const branch = runSync(["git", "rev-parse", "--abbrev-ref", "HEAD"], false);
  if (branch.code !== 0) fail(`git rev-parse failed: ${branch.err}`);
  if (branch.out !== "main") {
    fail(
      `refusing to deploy branch "${branch.out}"; switch to main or pass --allow-branch.`,
    );
  }
}

function runGate() {
  const gate = runSync(["bash", "scripts/verify.sh"], true);
  if (gate.code !== 0) fail("gate failed, so nothing deployed.");
}

async function checkStateStore(
  accountId: string,
  token: string,
  upgrade: boolean,
) {
  if (upgrade) {
    console.log(
      "deploy: skipping state store version check (--upgrade-state-store).",
    );
    return;
  }
  const apiPath = join(
    ROOT,
    "node_modules/@alchemy.run/cloudflare/src/StateStore/Api.ts",
  );
  const apiSource = readFileSync(apiPath, "utf8");
  const wantMatch = apiSource.match(
    /^export const STATE_STORE_VERSION = (\d+)/m,
  );
  if (!wantMatch) {
    fail("cannot read STATE_STORE_VERSION from @alchemy.run/cloudflare.");
  }
  const want = Number(wantMatch[1]);
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/alchemy-state-store/settings`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (res.status === 404) {
    console.log(
      `deploy: no state store yet; this deploy creates it at v${want}.`,
    );
    return;
  }
  if (!res.ok) {
    fail(`reading the state store returned HTTP ${res.status}.`);
  }
  const payload = (await res.json()) as {
    result?: { bindings?: { name?: string; text?: string }[] };
  };
  const binding = payload.result?.bindings?.find(
    (entry) => entry.name === "ALCHEMY_STATE_STORE_VERSION",
  );
  if (!binding?.text) {
    fail("state store has no ALCHEMY_STATE_STORE_VERSION binding.");
  }
  const have = Number(binding.text);
  if (Number.isNaN(have)) {
    fail(`state store version "${binding.text}" is not a number.`);
  }
  if (want < have) {
    fail(
      `this repo's Alchemy expects state store v${want}, but the account's store is v${have}. Pin the Alchemy and Effect versions your other stacks use.`,
    );
  }
  if (want > have) {
    fail(
      `this repo's Alchemy would move the account's state store from v${have} to v${want}, breaking older stacks. Move every stack first, then re-run with --upgrade-state-store.`,
    );
  }
  console.log(`deploy: state store v${have} matches this repo's Alchemy.`);
}

function runDeployGuard(allowDestroy: boolean) {
  const args = ["bun", "scripts/deploy-guard.ts", "--yes"];
  if (allowDestroy) args.push("--allow-destroy");
  const guard = runSync(args, true);
  if (guard.code !== 0) fail("deploy-guard blocked this deploy.");
}

async function collectAndStream(
  stream: ReadableStream<Uint8Array>,
  target: NodeJS.WriteStream,
) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let collected = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    collected += chunk;
    target.write(chunk);
  }
  collected += decoder.decode();
  return collected;
}

async function runAlchemyDeploy() {
  const proc = Bun.spawn(
    ["bunx", "alchemy", "deploy", "--stage", "prod", "--yes"],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    collectAndStream(proc.stdout, process.stdout),
    collectAndStream(proc.stderr, process.stderr),
    proc.exited,
  ]);
  if (code !== 0) fail(`alchemy deploy exited ${code}.`);
  const text = Bun.stripANSI(`${out}\n${err}`);
  const urls = [...text.matchAll(/url:\s*'(https:[^']+)'/g)].map((m) => m[1]);
  const url = urls.at(-1);
  if (!url) fail("the deploy printed no url.");
  return url.replace(/\/+$/, "");
}

async function fetchWithRetry(url: string) {
  let lastError = "no response";
  for (let attempt = 1; attempt <= LIVE_RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) return res;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < LIVE_RETRIES) await Bun.sleep(LIVE_BACKOFF_MS);
  }
  fail(
    `live check failed for ${url} after ${LIVE_RETRIES} tries (${lastError}).`,
  );
}

async function verifyCameras(url: string) {
  const list = (await (await fetchWithRetry(`${url}/api/cameras`)).json()) as {
    streamId: string;
  }[];
  if (list.length === 0) fail(`${url}/api/cameras lists no camera.`);
  const step = Math.max(1, Math.floor(list.length / CAMERAS_TRIED));
  const tried = list
    .filter((_, index) => index % step === 0)
    .slice(0, CAMERAS_TRIED);
  const answers = await Promise.all(
    tried.map(async ({ streamId }) => {
      try {
        const res = await fetch(`${url}/api/frame/${streamId}?fresh=1`, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        await res.body?.cancel();
        return res.status;
      } catch {
        return 0;
      }
    }),
  );
  const shown = answers.filter((status) => status === 200).length;
  if (shown * 2 < tried.length) {
    fail(
      `only ${shown} of ${tried.length} cameras gave a snapshot (HTTP ${answers.join(", ")}).`,
    );
  }
  console.log(
    `deploy: ${list.length} cameras listed, ${shown} of ${tried.length} tried gave a snapshot.`,
  );
}

async function verifyLive(url: string) {
  const home = await fetchWithRetry(`${url}/`);
  const html = await home.text();
  if (!html.includes("<title>")) fail(`${url}/ has no <title>.`);
  const asset = html.match(/\/assets\/index-[A-Za-z0-9_-]+\.js/)?.[0];
  if (!asset) fail(`${url}/ names no index script.`);
  const assetRes = await fetch(`${url}${asset}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!assetRes.ok) fail(`${url}${asset} returned HTTP ${assetRes.status}.`);
  const manifestRes = await fetch(`${url}/manifest.webmanifest`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!manifestRes.ok) {
    fail(`${url}/manifest.webmanifest returned HTTP ${manifestRes.status}.`);
  }
  const apiRes = await fetch(`${url}/api/no-such-route`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const apiType = apiRes.headers.get("content-type") ?? "";
  if (apiType.startsWith("text/html")) {
    fail("/api/* answered with HTML, so the Worker did not run first.");
  }
  console.log(
    `deploy: production answers ${url}/, ${asset}, /manifest.webmanifest, and /api/* from the Worker (${apiType || "no content-type"}).`,
  );
}

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const upgradeStateStore =
    args.has("--upgrade-state-store") ||
    process.env.UPGRADE_STATE_STORE === "1";
  const allowDestroy =
    args.has("--allow-destroy") || process.env.ALLOW_DESTROY === "1";
  const allowBranch = args.has("--allow-branch");

  const { token, accountId } = requireEnv();
  requireCleanMain(allowBranch);
  runGate();
  await checkStateStore(accountId, token, upgradeStateStore);
  runDeployGuard(allowDestroy);
  const url = await runAlchemyDeploy();
  await verifyLive(url);
  await verifyCameras(url);
}
