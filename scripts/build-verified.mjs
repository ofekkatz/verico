import { access } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";

import { validateArtifact } from "./validate-artifact.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const cli = path.join(projectRoot, "node_modules", "vinext", "dist", "cli.js");
await access(cli).catch(() => {
  throw new Error("vinext is unavailable. Run npm run install:ci before building.");
});

const timeoutMs = duration(process.env.SITES_BUILD_TIMEOUT ?? "3m");
const killAfterMs = duration(process.env.SITES_BUILD_KILL_AFTER ?? "10s");
const environment = {
  ...process.env,
  SITES_ENV_READY: "1",
  SITES_PROJECT_ROOT: projectRoot,
  WRANGLER_WRITE_LOGS: "false",
};

process.stdout.write("Running bounded vinext build...\n");
const child = spawn(process.execPath, [cli, "build"], {
  cwd: projectRoot,
  env: environment,
  stdio: "inherit",
  windowsHide: true,
});
let timedOut = false;
const timeout = setTimeout(() => {
  timedOut = true;
  child.kill("SIGTERM");
  setTimeout(() => child.kill("SIGKILL"), killAfterMs).unref();
}, timeoutMs);
const exitCode = await new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
});
clearTimeout(timeout);
if (timedOut) throw new Error(`vinext build exceeded ${timeoutMs}ms`);
if (exitCode !== 0) throw new Error(`vinext build exited with status ${exitCode}`);
await validateArtifact(projectRoot);

function duration(value) {
  const match = /^(\d+)(ms|s|m)?$/.exec(value.trim());
  if (!match) throw new Error(`Invalid duration: ${value}`);
  const scale = match[2] === "m" ? 60_000 : match[2] === "s" ? 1_000 : 1;
  return Number(match[1]) * scale;
}
