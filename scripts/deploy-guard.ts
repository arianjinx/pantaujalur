const SAFE = new Set(["noop", "create", "update", "adopted", "run"]);

export function unsafeChanges(output: string): string[] | undefined {
  const text = Bun.stripANSI(output);
  const start = text.search(/\bPlan:/);
  if (start === -1) return undefined;
  const plan = text.slice(start);
  const rows = [...plan.matchAll(/\[([^\]]+)\] ([a-z]+)/g)];
  if (rows.length === 0) return undefined;
  const unsafe = rows
    .filter(([, , action]) => !SAFE.has(action))
    .map(([, resource, action]) => `${resource} ${action}`);
  const summary =
    plan.split("\n", 1)[0].match(/\d+ to (replace|delete|orphaned)/g) ?? [];
  return unsafe.length || !summary.length
    ? unsafe
    : summary.map((s) => `plan summary ${s}`);
}

if (import.meta.main) {
  const yes = process.argv.includes("--yes") ? ["--yes"] : [];
  const plan = Bun.spawnSync(
    [
      "bunx",
      "alchemy",
      "deploy",
      "--dry-run",
      ...yes,
      "--stage",
      "prod",
      "--no-input",
    ],
    { env: { ...process.env, NO_COLOR: "1" } },
  );
  const output = plan.stdout.toString() + plan.stderr.toString();
  console.log(output);
  const unsafe = plan.exitCode === 0 ? unsafeChanges(output) : undefined;
  if (unsafe === undefined) {
    console.error(
      `deploy-guard: the dry run exited ${plan.exitCode} or printed no plan, so nothing deploys.`,
    );
    process.exit(1);
  }
  if (unsafe.length && !process.argv.includes("--allow-destroy")) {
    console.error(
      `deploy-guard: the plan would ${unsafe.join(", ")}, which a push never deploys. ` +
        "Agents: stop and ask the operator in the thread. Only the operator applies such a plan.",
    );
    process.exit(1);
  }
  console.log(
    unsafe.length
      ? `deploy-guard: allowed by hand: ${unsafe.join(", ")}`
      : "deploy-guard: nothing replaced, deleted or unbound.",
  );
}
