import vinext from "vinext";
import { defineConfig } from "vite";
import hostingConfig from "./.openai/hosting.json" with { type: "json" };
import { sites } from "./build/sites-vite-plugin.ts";

const SITE_CREATOR_PLACEHOLDER_DATABASE_ID =
  "00000000-0000-4000-8000-000000000000";

const { d1, r2 } = hostingConfig;

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === "seatbelt";

export default defineConfig(async ({ command }) => {
  // Keep Wrangler and Miniflare state project-local. These are non-secret tool
  // settings; application environment belongs in ignored `.env*` files.
  process.env.WRANGLER_WRITE_LOGS ??= "false";
  process.env.WRANGLER_LOG_PATH ??= ".wrangler/logs";
  process.env.MINIFLARE_REGISTRY_PATH ??= ".wrangler/registry";

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const { cloudflare } = await import("@cloudflare/vite-plugin");
  const localBindingConfig = {
    main: "./worker/index.ts",
    compatibility_flags: ["nodejs_compat"],
    d1_databases: d1
      ? [
          {
            binding: d1,
            database_name: "site-creator-d1",
            database_id: SITE_CREATOR_PLACEHOLDER_DATABASE_ID,
          },
        ]
      : [],
    r2_buckets: r2
      ? [
          {
            binding: r2,
            bucket_name: "site-creator-r2",
          },
        ]
      : [],
    vars: {
      // A build without an explicit binding must never inherit development
      // enrollment, maintenance, or audit overrides. `vite serve` is the only
      // implicit development context.
      ENVIRONMENT: process.env.ENVIRONMENT ?? (command === "serve" ? "development" : "production"),
      ...(process.env.VISTA_FORCE_AUDIT === "0" || process.env.VISTA_FORCE_AUDIT === "1"
        ? { VISTA_FORCE_AUDIT: process.env.VISTA_FORCE_AUDIT }
        : {}),
      ...(process.env.VERICO_NODE_RELEASES_JSON
        ? { VERICO_NODE_RELEASES_JSON: process.env.VERICO_NODE_RELEASES_JSON }
        : {}),
      ...(process.env.VERICO_NODE_RELEASE_ROOT_JSON
        ? { VERICO_NODE_RELEASE_ROOT_JSON: process.env.VERICO_NODE_RELEASE_ROOT_JSON }
        : {}),
      ...(process.env.VERICO_NODE_RELEASE_INDEX_KEY
        ? { VERICO_NODE_RELEASE_INDEX_KEY: process.env.VERICO_NODE_RELEASE_INDEX_KEY }
        : {}),
      ...(process.env.VERICO_NODE_RELEASE_MINIMUM_INDEX_SEQUENCE
        ? { VERICO_NODE_RELEASE_MINIMUM_INDEX_SEQUENCE: process.env.VERICO_NODE_RELEASE_MINIMUM_INDEX_SEQUENCE }
        : {}),
    },
  };

  return {
    server: {
      host: "0.0.0.0",
      allowedHosts: ["terminal.local"],
      ...(isCodexSeatbeltSandbox
        ? { watch: { useFsEvents: false, usePolling: true } }
        : {}),
    },
    plugins: [
      vinext(),
      sites(),
      cloudflare({
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        persistState: { path: ".wrangler/state/v3" },
        inspectorPort: false,
        config: localBindingConfig,
      }),
    ],
  };
});
