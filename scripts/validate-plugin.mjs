// CI: validate the plugin strictly, except for warnings crew has chosen to accept.
// Claude Code loads plugins with a bin/ folder (crew's CLI and hook live there), but claude.ai
// refuses to publish them. crew is installed from its own marketplace, never claude.ai, so that one
// warning is accepted. Every other warning or error still fails, as --strict did.
import { execFileSync } from "node:child_process";

const ACCEPTED = [(w) => w.path === "bin" && /bin\/ folder/.test(w.message)];

export function problems(report) {
  const out = [];
  for (const part of [report.manifest, ...(report.contents || [])].filter(Boolean)) {
    for (const e of part.errors || []) out.push(`error ${part.file}: ${e.path ?? ""} ${e.message}`);
    for (const w of part.warnings || []) {
      if (!ACCEPTED.some((ok) => ok(w))) out.push(`warning ${part.file}: ${w.path ?? ""} ${w.message}`);
    }
  }
  if (report.success === false && !out.length) out.push("validator reported failure with no listed error");
  return out;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("validate-plugin.mjs")) {
  let raw;
  try {
    raw = execFileSync("npx", ["-y", "@anthropic-ai/claude-code", "plugin", "validate", "--json", "."], {
      encoding: "utf8",
      shell: process.platform === "win32",
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (e) {
    raw = e.stdout || "";
    if (!raw.trim()) {
      console.error(e.stderr || e.message);
      process.exit(1);
    }
  }
  const found = problems(JSON.parse(raw));
  if (found.length) {
    console.error(found.join("\n"));
    process.exit(1);
  }
  console.log("plugin valid (accepted: bin/ folder warning)");
}
