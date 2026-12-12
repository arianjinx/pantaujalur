#!/usr/bin/env bun
export {};

const commands = process.argv.slice(2);
if (commands.length === 0) {
  console.error(
    "usage: bun scripts/together.ts <command>... runs each bash command at once, prints each one's output in the order given, and fails when any fails",
  );
  process.exit(2);
}

type Finished = {
  readonly command: string;
  readonly status: number;
  readonly output: string;
  readonly seconds: number;
};

async function run(command: string): Promise<Finished> {
  const since = performance.now();
  const child = Bun.spawn(
    ["bash", "-o", "pipefail", "-c", `{ ${command}\n} 2>&1`],
    {
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const [output, status] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  return {
    command,
    status,
    output,
    seconds: Math.round((performance.now() - since) / 100) / 10,
  };
}

const finished = await Promise.all(commands.map(run));
for (const each of finished) {
  console.log(
    `${each.status === 0 ? "ok  " : "FAIL"}  ${each.command}  (${each.seconds} s)`,
  );
  if (each.output.trim() !== "") console.log(each.output.trimEnd());
}
const failed = finished.filter((each) => each.status !== 0);
if (failed.length > 0) {
  console.error(
    `together: ${failed.length} of ${finished.length} failed: ${failed.map((each) => each.command).join("; ")}`,
  );
  process.exit(1);
}
