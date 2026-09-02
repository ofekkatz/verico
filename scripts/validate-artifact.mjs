import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";

export async function validateArtifact(projectRoot = path.resolve(import.meta.dirname, "..")) {
  const workerPath = path.join(projectRoot, "dist", "server", "index.js");
  const hostingPath = path.join(projectRoot, "dist", ".openai", "hosting.json");
  JSON.parse(await readFile(hostingPath, "utf8"));
  const workerUrl = pathToFileURL(workerPath);
  workerUrl.searchParams.set("sites-validation", `${process.pid}-${Date.now()}`);
  const worker = await import(workerUrl.href);
  if (!worker.default || typeof worker.default.fetch !== "function") {
    throw new Error("dist/server/index.js must have an ESM default export with fetch(request, env, ctx)");
  }
  process.stdout.write("Validated Sites artifact: ESM Worker default.fetch and hosting manifest are present.\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await validateArtifact();
}
