import path from "node:path";
import { fileURLToPath } from "node:url";
import { readStdin, writeAndExit } from "./utils/hook-io.js";
import {
  evaluatePreToolUse,
  type PreToolUsePayload,
} from "./utils/pre-tool-guard.js";

async function main(): Promise<void> {
  try {
    const raw = (await readStdin(800)).trim();
    if (!raw) {
      writeAndExit({ decision: "allow" });
      return;
    }

    let payload: PreToolUsePayload;
    try {
      payload = JSON.parse(raw) as PreToolUsePayload;
    } catch {
      writeAndExit({ decision: "allow" });
      return;
    }

    const pluginDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    const decision = await evaluatePreToolUse(payload, { pluginDir });
    writeAndExit(decision);
  } catch {
    // Fail-open so hook issues never block user workflows
    writeAndExit({ decision: "allow" });
  }
}

void main();
