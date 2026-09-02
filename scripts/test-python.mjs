import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const configured = process.env.VERICO_TEST_PYTHON;
const candidates = process.platform === "win32"
  ? [configured, path.join(projectRoot, "worker-agent", ".venv", "Scripts", "python.exe"), path.join(projectRoot, ".venv", "Scripts", "python.exe"), "python"]
  : [configured, path.join(projectRoot, "worker-agent", ".venv", "bin", "python"), path.join(projectRoot, ".venv", "bin", "python"), "python3", "python"];
const python = candidates.find((candidate) => candidate && (!path.isAbsolute(candidate) || existsSync(candidate)));
if (!python) throw new Error("No Python interpreter is available; set VERICO_TEST_PYTHON to an absolute executable path.");

const environment = {
  ...process.env,
  PYTHONPATH: path.join(projectRoot, "worker-agent", "src"),
};
run(["-m", "unittest", "discover", "-s", "worker-agent/tests", "-v"]);
run(["-m", "unittest", "tests/test_financial_invariants.py", "-v"]);
run(["-m", "compileall", "-q", "worker-agent/src"]);

function run(arguments_) {
  const result = spawnSync(python, arguments_, {
    cwd: projectRoot,
    env: environment,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
