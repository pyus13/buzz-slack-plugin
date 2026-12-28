// Builds the self-contained Buzz Desktop plugin folder (manifest.json + single-file plugin.js).
// Zero runtime imports: concatenates internal src/ modules in dependency order,
// strips internal import/export statements, and keeps only `export const inject` and `export function apply`.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outArg = process.argv[2];
const outDir = outArg ? resolve(outArg) : here;
mkdirSync(outDir, { recursive: true });

const MODULE_ORDER = [
  "emoji-data.js",
  "slack-api.js",
  "engine.js",
  "agent-bridge.js",
  "sync.js",
  "icons.js",
  "styles.js",
  "ui.js",
  "plugin.js",
];

function stripInternalModuleSyntax(code, isEntry) {
  let cleaned = code.replace(/^\s*import\s+[\s\S]*?from\s+["']\.\/[^"']+["'];?\s*$/gm, "");
  if (!isEntry) {
    cleaned = cleaned.replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, "");
  }
  return cleaned.trim();
}

const chunks = [
  "// Built single-file Buzz Desktop plugin (API v1, zero runtime imports).",
  "// Source: src/ — do not edit built plugin.js directly.",
];

for (const file of MODULE_ORDER) {
  const raw = readFileSync(join(here, "src", file), "utf8");
  const isEntry = file === "plugin.js";
  chunks.push(`\n// ── ${file} ─────────────────────────────────────────\n`);
  chunks.push(stripInternalModuleSyntax(raw, isEntry));
}

const bundled = `${chunks.join("\n")}\n`;

if (/^\s*import\s+/m.test(bundled)) {
  throw new Error("Bundled plugin.js still contains a runtime import statement!");
}
if (!/export\s+const\s+inject\s*=/.test(bundled) || !/export\s+function\s+apply\s*\(/.test(bundled)) {
  throw new Error("Bundled plugin.js must export `inject` and `apply(ctx)`!");
}

const pluginId = process.env.BUZZ_SLACK_PLUGIN_ID || "local.slack";
const description =
  "Private 1:1 Slack companion inside Buzz: real-time Needs you, Briefing, Channels & DMs, two-way reactions, thread replies, and private agent drafting.";

const validId = (id) => /^[a-z][a-z0-9.-]{0,79}$/.test(id) && !id.split(/[.-]/).some((x) => !x);
if (!validId(pluginId)) throw new Error(`Invalid plugin id: ${pluginId}`);
if (Buffer.byteLength(description) > 280) throw new Error("Description over 280 bytes");

const manifest = {
  id: pluginId,
  name: "Slack",
  apiVersion: 1,
  description,
  updates: { defaultEnabled: true },
  discovery: {
    category: "communication-and-collaboration",
    tags: ["slack", "inbox", "messages", "reactions", "agents", "productivity"],
  },
  host: {
    networkOrigins: ["https://slack.com", "https://files.slack.com"],
    commands: [
      {
        id: "keychain-read",
        program: "security",
        args: ["find-generic-password", "-s", "buzz.local.slack", "-a", "tokens", "-w"],
        maxOutputBytes: 4096,
      },
      {
        id: "keychain-write",
        program: "security",
        args: ["-i"],
        maxInputBytes: 4096,
        maxOutputBytes: 1024,
      },
      {
        id: "keychain-delete",
        program: "security",
        args: ["delete-generic-password", "-s", "buzz.local.slack", "-a", "tokens"],
        maxOutputBytes: 1024,
      },
      {
        id: "fetch-slack-file",
        program: "sh",
        args: [
          "-c",
          'IFS= read -r token; IFS= read -r url; case "$url" in https://files.slack.com/*) ;; *) exit 2 ;; esac; case "$token$url" in *\\"*|*\\\'*|*\\\\*|*[[:space:]]*) exit 2 ;; esac; t=$(mktemp "${TMPDIR:-/tmp}/sib-img.XXXXXX"); trap \'rm -f "$t"\' EXIT; printf \'url = "%s"\\nheader = "Authorization: Bearer %s"\\n\' "$url" "$token" | curl -fsSL --max-time 4 --max-filesize 750000 -K - -o "$t" && [ "$(wc -c < "$t")" -le 750000 ] && base64 < "$t" | tr -d "\\n"',
        ],
        maxInputBytes: 4096,
        maxOutputBytes: 1048576,
      },
    ],
    processes: [{ id: "open-url", program: "open" }],
  },
};

writeFileSync(join(outDir, "plugin.js"), bundled, "utf8");
writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
if (outArg) {
  if (existsSync(join(here, "README.md"))) {
    writeFileSync(join(outDir, "README.md"), readFileSync(join(here, "README.md"), "utf8"), "utf8");
  }
  if (existsSync(join(here, "icon.png"))) {
    writeFileSync(join(outDir, "icon.png"), readFileSync(join(here, "icon.png")));
  }
}

console.log(
  `Built ${outDir}: plugin.js (${Buffer.byteLength(bundled)} bytes), manifest.json (id=${manifest.id})`,
);
