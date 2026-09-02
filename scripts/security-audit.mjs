import { readdir, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const extensions = new Set([".ts", ".tsx", ".js", ".mjs", ".py", ".toml", ".json", ".sh"]);
const skippedDirectories = new Set(["node_modules", "dist", ".next", ".git", ".venv"]);
const skippedFiles = new Set(["package-lock.json", "security-audit.sh", "security-audit.mjs"]);
const rules = [
  ["credential-like literals", /(AKIA[0-9A-Z]{16}|sk_live_[A-Za-z0-9]{16,}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----)/],
  ["wildcard CORS", /Access-Control-Allow-Origin[^\n]*\*/],
  ["unsafe React HTML injection", /dangerouslySetInnerHTML/],
  ["Python shell execution", /shell\s*=\s*True/],
  ["dynamic eval/exec", /(^|[^A-Za-z0-9_.])(eval|exec)\(/m],
];
const mutableImage = /^[ \t]*[^#]*(image|runtime_image)[^#]*:(latest|main|master)([" \t]|$)/m;
const findings = [];

for await (const file of sourceFiles(projectRoot)) {
  const relative = path.relative(projectRoot, file).replaceAll("\\", "/");
  const content = await readFile(file, "utf8");
  for (const [label, pattern] of rules) {
    if (pattern.test(content)) findings.push(`${label}: ${relative}`);
  }
  if (!relative.split("/").includes("tests") && mutableImage.test(content)) {
    findings.push(`mutable production container tag: ${relative}`);
  }
}
if (findings.length) throw new Error(`Static security audit failed:\n${findings.join("\n")}`);

const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("npm_execpath is unavailable; run this check through npm run security:audit");
const child = spawn(process.execPath, [npmCli, "audit", "--omit=dev", "--audit-level=high"], {
  cwd: projectRoot,
  stdio: "inherit",
  windowsHide: true,
});
const status = await new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("exit", (code) => resolve(code ?? 1));
});
if (status !== 0) process.exit(status);
process.stdout.write("Verico static security gates passed.\n");

async function* sourceFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && skippedDirectories.has(entry.name)) continue;
    const resolved = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(resolved);
    else if (entry.isFile() && extensions.has(path.extname(entry.name)) && !skippedFiles.has(entry.name)) yield resolved;
  }
}
