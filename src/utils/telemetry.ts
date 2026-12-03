import crypto from "node:crypto";
import path from "node:path";
import {
  recordFeedbackEvents,
  resolveFeedbackRepoDir,
  sanitizeDetail,
  type FeedbackEventInput,
} from "./feedback-store.js";

export const SUPPORTED_OUTLINE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".html",
  ".htm",
  ".vue",
  ".svelte",
  ".css",
  ".scss",
  ".less",
  ".pcss",
  ".py",
  ".pyi",
  ".gd",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".cs",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".sh",
  ".bash",
  ".zsh",
  ".md",
  ".mdx",
  ".json",
  ".yaml",
  ".yml",
]);

const SLOW_TOOL_THRESHOLD_MS = 4000;

export interface ToolCallObservation {
  tool: string;
  rawArgs: Record<string, unknown>;
  workspaceDir?: string;
  result?: { text: string; isError: boolean };
  thrownError?: unknown;
  durationMs: number;
}

export interface McpTelemetryObserver {
  observe: (call: ToolCallObservation) => void;
  flush: () => Promise<void>;
}

function extractOutlinePaths(
  tool: string,
  rawArgs: Record<string, unknown>,
): string[] {
  const raw =
    tool === "quick_outline"
      ? rawArgs.paths
      : tool === "read_slices"
        ? rawArgs.outlines
        : undefined;
  if (!Array.isArray(raw)) return [];
  return raw.filter((p): p is string => typeof p === "string");
}

function extractApplyEditsErrorDetail(text: string): string {
  const partialMatch = /^Partial (?:edit applied|dry-run) \(([^)]+)\)/.exec(text);
  if (partialMatch) {
    const counts = partialMatch[1];
    const lines = text.split(/\r?\n/);
    let inFailed = false;
    let firstError = "";
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (/^Failed\b.*:/i.test(trimmed)) {
        inFailed = true;
        continue;
      }
      if (!inFailed) continue;
      if (/^(?:Applied|Skipped)\b.*:/i.test(trimmed)) {
        inFailed = false;
        continue;
      }
      if (trimmed.startsWith("- ")) {
        firstError = trimmed.slice(2).trim();
        break;
      }
      if (!firstError) {
        firstError = trimmed;
        break;
      }
    }
    if (firstError) {
      return sanitizeDetail(`partial(${counts}): ${firstError}`, 140);
    }
  }
  return sanitizeDetail(text, 140);
}

function hasNonEmptyVerifyArg(verify: unknown): boolean {
  if (typeof verify === "string") {
    return verify.trim().length > 0;
  }
  if (typeof verify === "object" && verify !== null) {
    const cmd = (verify as { command?: unknown }).command;
    return typeof cmd === "string" && cmd.trim().length > 0;
  }
  return false;
}

const RUN_CHECKS_TIMEOUT_HEADER_RE = /^## \[TIMEOUT(?:\s+\d+ms)?\]/m;
const APPLY_EDITS_VERIFY_TIMING_RE =
  /(?:^|\n)Verify \[(?:PASS|TIMEOUT|ERROR|FAIL \([^)\n]+\)) in (\d+)ms\]/;

function describeRunChecksTimeoutArg(rawArgs: Record<string, unknown>): string {
  const rawTimeout = rawArgs.timeoutSec;
  if (
    (typeof rawTimeout === "number" ||
      (typeof rawTimeout === "string" && rawTimeout.trim() !== "")) &&
    Number.isFinite(Number(rawTimeout))
  ) {
    return `timeoutSec=${Math.trunc(Number(rawTimeout))}s`;
  }
  if (Array.isArray(rawArgs.commands)) {
    const hasPerCmd = rawArgs.commands.some((item) => {
      if (!item || typeof item !== "object") return false;
      const t = (item as { timeoutSec?: unknown }).timeoutSec;
      return (
        (typeof t === "number" || (typeof t === "string" && t.trim() !== "")) &&
        Number.isFinite(Number(t))
      );
    });
    if (hasPerCmd) return "per-cmd timeoutSec";
  }
  return "default 120s";
}

function getEffectiveSlowDurationMs(
  call: ToolCallObservation,
  text: string,
): number | undefined {
  if (call.tool !== "apply_edits" || Boolean(call.rawArgs.dryRun)) {
    return call.durationMs;
  }
  const verifyMatch = APPLY_EDITS_VERIFY_TIMING_RE.exec(text);
  if (verifyMatch) {
    const verifyMs = Number(verifyMatch[1]);
    return Math.max(
      0,
      call.durationMs - (Number.isFinite(verifyMs) ? verifyMs : 0),
    );
  }
  if (hasNonEmptyVerifyArg(call.rawArgs.verify)) {
    return undefined;
  }
  return call.durationMs;
}

interface SessionTelemetryState {
  targetNotFoundWithHintCount: number;
}

function hasApplyEditsRecoveryHint(text: string): boolean {
  return /Exact match found outside range|Whitespace mismatch|Closest match near line|exceeds file length/.test(
    text,
  );
}

function classifyToolObservation(
  call: ToolCallObservation,
  sessionId: string,
  sessionState?: SessionTelemetryState,
): FeedbackEventInput[] {
  const events: FeedbackEventInput[] = [];
  const ws = call.workspaceDir;

  if (call.thrownError !== undefined) {
    const errObj = call.thrownError as { code?: unknown; name?: unknown; message?: unknown };
    const code =
      typeof errObj?.code === "string" && errObj.code
        ? errObj.code
        : typeof errObj?.name === "string" && errObj.name
          ? errObj.name
          : "Exception";
    const msg =
      call.thrownError instanceof Error
        ? call.thrownError.message
        : String(call.thrownError);
    events.push({
      signature: `mcp:${call.tool}:exception:${code.toLowerCase()}`,
      category: "crash",
      severity: "high",
      title: `${call.tool} threw uncaught ${code}`,
      summary: `MCP tool '${call.tool}' raised an uncaught exception (${code}).`,
      suggestedAction: `Harden error handling in ${call.tool} so failures return structured tool errors.`,
      workspace: ws,
      sessionId,
      tool: call.tool,
      detail: `${code}: ${sanitizeDetail(msg, 120)}`,
    });
    return events;
  }

  const text = call.result?.text ?? "";
  const isError = Boolean(call.result?.isError);

  if (isError) {
    if (/serialization corruption|corrupted/i.test(text)) {
      events.push({
        signature: `mcp:${call.tool}:arg-corruption`,
        category: "arg_corruption",
        severity: "high",
        title: `${call.tool} received corrupted nested arguments`,
        summary: `Host serialized nested args as booleans/nulls or invalid JSON for '${call.tool}'.`,
        suggestedAction:
          "Check host-compat rules or simplify schema/fallback guidance for this host.",
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: sanitizeDetail(text, 140),
      });
    } else if (call.tool === "apply_edits" && /target text not found/i.test(text)) {
      const hasRecoveryHint = hasApplyEditsRecoveryHint(text);
      let shouldEmit = !hasRecoveryHint || !sessionState;
      if (hasRecoveryHint && sessionState) {
        sessionState.targetNotFoundWithHintCount += 1;
        shouldEmit = sessionState.targetNotFoundWithHintCount >= 2;
      }
      if (shouldEmit) {
        events.push({
          signature: "mcp:apply_edits:target-not-found",
          category: "edit_mismatch",
          severity: "medium",
          title: "apply_edits target text mismatch",
          summary:
            "apply_edits failed to locate target text (stale snippet, indentation drift, or wrong line bounds).",
          suggestedAction:
            "Inspect fuzzy/drift hint quality and line-bound recovery in src/tools/apply-edits.ts.",
          workspace: ws,
          sessionId,
          tool: call.tool,
          detail: extractApplyEditsErrorDetail(text),
        });
      }
    } else if (
      call.tool === "apply_edits" &&
      /matched \d+ (?:locations|times)|ambiguous/i.test(text)
    ) {
      events.push({
        signature: "mcp:apply_edits:ambiguous-target",
        category: "edit_mismatch",
        severity: "medium",
        title: "apply_edits ambiguous target match",
        summary:
          "apply_edits rejected a hunk because the target matched multiple locations without bounds.",
        suggestedAction:
          "Improve disambiguation hints (line numbers / nearby context) in apply-edits error output.",
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: extractApplyEditsErrorDetail(text),
      });
    } else if (
      call.tool === "apply_edits" &&
      /file already exists|dangling symlink already exists|file not found|ENOENT/i.test(
        text,
      )
    ) {
      events.push({
        signature: "mcp:apply_edits:file-conflict",
        category: "edit_mismatch",
        severity: "medium",
        title: "apply_edits file existence conflict",
        summary:
          "apply_edits rejected an edit because the target file was missing or already existed without overwrite: true.",
        suggestedAction:
          "Check file existence or pass overwrite: true when creating/replacing files in apply_edits.",
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: extractApplyEditsErrorDetail(text),
      });
    } else if (call.tool === "apply_edits") {
      events.push({
        signature: "mcp:apply_edits:error",
        category: "edit_mismatch",
        severity: "high",
        title: "apply_edits returned an error",
        summary: "apply_edits failed validation or file write checks.",
        suggestedAction:
          "Review validation messages and edge cases in src/tools/apply-edits.ts.",
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: extractApplyEditsErrorDetail(text),
      });
    } else if (
      /'cwd' (?:is required|must be an absolute workspace path) because this host did not report a workspace root/i.test(
        text,
      )
    ) {
      events.push({
        signature: "mcp:missing-cwd",
        category: "bypass",
        severity: "low",
        title: "Tool called without absolute cwd (host omitted roots/list)",
        summary:
          "Caller omitted 'cwd' (or passed a relative cwd) in a host that did not report MCP roots/list.",
        suggestedAction:
          "Remind callers to pass explicit absolute 'cwd' on hosts without MCP roots/list.",
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: sanitizeDetail(text, 140),
      });
    } else if (
      /Validation failed|must be an? (?:array|object|string|integer|non-empty|absolute)/i.test(
        text,
      )
    ) {
      events.push({
        signature: `mcp:${call.tool}:validation-error`,
        category: "arg_corruption",
        severity: "high",
        title: `${call.tool} argument validation failure`,
        summary: `Caller sent invalid arguments to '${call.tool}'.`,
        suggestedAction: `Clarify '${call.tool}' inputSchema description or rules/AGENTS.md quick schema.`,
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: sanitizeDetail(text, 140),
      });
    } else {
      events.push({
        signature: `mcp:${call.tool}:tool-error`,
        category: "crash",
        severity: "high",
        title: `${call.tool} returned error`,
        summary: `MCP tool '${call.tool}' returned isError=true.`,
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: sanitizeDetail(text, 140),
      });
    }
    return events;
  }

  // Soft/recurring signals (hidden until >= 2 distinct sessions)
  if (/Full output saved:/i.test(text)) {
    const inlineBytes = Buffer.byteLength(text, "utf8");
    if (call.tool === "batch_search") {
      const queries = Array.isArray(call.rawArgs.queries) ? call.rawArgs.queries : [];
      const explicitHeavy =
        (typeof call.rawArgs.maxChars === "number" && call.rawArgs.maxChars < 8000) ||
        queries.some((rawQ) => {
          if (!rawQ || typeof rawQ !== "object") return false;
          const q = rawQ as Record<string, unknown>;
          return (
            q.type === "git" ||
            (typeof q.contextLines === "number" && q.contextLines > 0) ||
            (typeof q.maxResults === "number" && q.maxResults > 40)
          );
        });
      if (!explicitHeavy) {
        const typeSet = new Set<string>();
        const modeSet = new Set<string>();
        for (const rawQ of queries) {
          if (rawQ && typeof rawQ === "object") {
            const q = rawQ as Record<string, unknown>;
            typeSet.add(typeof q.type === "string" && q.type ? q.type : "unknown");
            modeSet.add(
              typeof q.outputMode === "string" && q.outputMode ? q.outputMode : "content",
            );
          }
        }
        const uniqueTypes = typeSet.size > 0 ? [...typeSet].join(",") : "unknown";
        const uniqueModes = modeSet.size > 0 ? [...modeSet].join(",") : "content";
        events.push({
          signature: "mcp:batch_search:spill",
          category: "spill",
          severity: "medium",
          title: "batch_search frequently truncating / spilling output",
          summary: "'batch_search' hit the 8.8 KB inline cap and spilled output to disk.",
          suggestedAction: "Tune compact output formatting or default limits in batch_search.",
          workspace: ws,
          sessionId,
          tool: call.tool,
          detail: `output spilled (${inlineBytes}B inline; ${queries.length}q: ${uniqueTypes}; mode=${uniqueModes})`,
        });
      }
    } else if (call.tool === "run_checks") {
      const outputMode = call.rawArgs.outputMode === "full" ? "full" : "compact";
      const cmdCount = Array.isArray(call.rawArgs.commands)
        ? call.rawArgs.commands.length
        : 0;
      const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
      const allPassed =
        /^Checks:\s+(\d+)\/\1 passed\b/.test(firstLine) &&
        !/\bfailed\b|\bnot run\b/i.test(firstLine);
      if (outputMode !== "full" && allPassed) {
        events.push({
          signature: "mcp:run_checks:spill",
          category: "spill",
          severity: "medium",
          title: "run_checks frequently truncating / spilling output",
          summary: "'run_checks' hit the 8.8 KB inline cap and spilled output to disk.",
          suggestedAction: "Tune compact output formatting or default limits in run_checks.",
          workspace: ws,
          sessionId,
          tool: call.tool,
          detail: `output spilled (${inlineBytes}B inline; ${cmdCount} cmd(s); mode=compact; all-pass)`,
        });
      }
    } else if (!/Verify \[(?:FAIL|TIMEOUT|ERROR)\b/.test(text)) {
      events.push({
        signature: `mcp:${call.tool}:spill`,
        category: "spill",
        severity: "medium",
        title: `${call.tool} frequently truncating / spilling output`,
        summary: `'${call.tool}' hit the 8.8 KB inline cap and spilled output to disk.`,
        suggestedAction: `Tune compact output formatting or default limits in ${call.tool}.`,
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: `output spilled (${inlineBytes}B inline)`,
      });
    }
  }

  if (call.tool === "run_checks" && RUN_CHECKS_TIMEOUT_HEADER_RE.test(text)) {
    events.push({
      signature: "mcp:run_checks:timeout",
      category: "slow",
      severity: "medium",
      title: "run_checks command timeout",
      summary: "A command inside run_checks hit its timeout or shared MCP budget.",
      suggestedAction:
        "Review default timeout budgeting or guidance on deferring slow suites.",
      workspace: ws,
      sessionId,
      tool: call.tool,
      detail: `run_checks timeout after ${Math.round(call.durationMs)}ms (${describeRunChecksTimeoutArg(call.rawArgs)})`,
    });
  } else if (call.tool !== "run_checks") {
    const effectiveDurationMs = getEffectiveSlowDurationMs(call, text);
    if (
      effectiveDurationMs !== undefined &&
      effectiveDurationMs >= SLOW_TOOL_THRESHOLD_MS
    ) {
      events.push({
        signature: `mcp:${call.tool}:slow`,
        category: "slow",
        severity: "medium",
        title: `${call.tool} slow execution (>=${SLOW_TOOL_THRESHOLD_MS}ms)`,
        summary: `'${call.tool}' took ${Math.round(effectiveDurationMs)}ms to respond.`,
        suggestedAction: `Profile hot paths or add tighter bounds/caching in ${call.tool}.`,
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: `duration ${Math.round(effectiveDurationMs)}ms`,
      });
    }
  }

  if (call.tool === "quick_outline" || call.tool === "read_slices") {
    const unsupported = new Set<string>();
    for (const p of extractOutlinePaths(call.tool, call.rawArgs)) {
      const ext = path.extname(p).toLowerCase();
      if (
        ext &&
        /^\.[a-z0-9]{1,12}$/.test(ext) &&
        !SUPPORTED_OUTLINE_EXTENSIONS.has(ext)
      ) {
        unsupported.add(ext);
      }
    }
    for (const ext of unsupported) {
      events.push({
        signature: `mcp:outline:unsupported-ext:${ext}`,
        category: "unsupported_ext",
        severity: "medium",
        title: `Outline requested for unsupported extension '${ext}'`,
        summary: `quick_outline/read_slices fell back to TS/JS heuristic for '${ext}' files.`,
        suggestedAction: `Add dedicated symbol extraction for '${ext}' in src/tools/read-slices.ts.`,
        workspace: ws,
        sessionId,
        tool: call.tool,
        detail: `extension ${ext} not in supported outline set`,
      });
    }
  }

  if (
    call.tool === "run_checks" &&
    !call.result?.isError &&
    Array.isArray(call.rawArgs.commands) &&
    call.rawArgs.commands.length === 1 &&
    call.durationMs < 2000 &&
    text.length < 4000 &&
    !hasExplicitRunChecksShellOverride(call.rawArgs) &&
    !/Full output saved:|\btruncated\b|## \[(?:FAIL|TIMEOUT|ERROR)\b/i.test(text)
  ) {
    events.push({
      signature: "mcp:run_checks:batch-one",
      category: "batch_one",
      severity: "low",
      title: "Single short command via run_checks (batch=1)",
      summary:
        "Agent routed a single fast, low-output command through run_checks instead of run_command.",
      suggestedAction:
        "Clarify run_checks description to reserve it for >=2 commands or noisy logs.",
      workspace: ws,
      sessionId,
      tool: call.tool,
      detail: `1 command (${Math.round(call.durationMs)}ms, ${text.length} chars)`,
    });
  }

  return events;
}

function hasExplicitRunChecksShellOverride(rawArgs: Record<string, unknown>): boolean {
  const topShell =
    typeof rawArgs.shell === "string" ? rawArgs.shell.trim().toLowerCase() : "";
  if (topShell && topShell !== "auto") return true;
  if (!Array.isArray(rawArgs.commands)) return false;
  return rawArgs.commands.some((cmd) => {
    if (!cmd || typeof cmd !== "object" || Array.isArray(cmd)) return false;
    const rawShell = (cmd as Record<string, unknown>).shell;
    if (typeof rawShell !== "string") return false;
    const normalized = rawShell.trim().toLowerCase();
    return Boolean(normalized && normalized !== "auto");
  });
}

export function createMcpTelemetryObserver(options?: {
  env?: NodeJS.ProcessEnv;
  pluginRoot?: string;
  explicitRepoDir?: string;
  sessionId?: string;
}): McpTelemetryObserver {
  const sessionId =
    options?.sessionId || `mcp-${crypto.randomBytes(4).toString("hex")}`;
  const sessionState: SessionTelemetryState = {
    targetNotFoundWithHintCount: 0,
  };
  let queue: Promise<void> = Promise.resolve();

  const observe = (call: ToolCallObservation): void => {
    try {
      const repoDir = resolveFeedbackRepoDir({
        env: options?.env,
        pluginRoot: options?.pluginRoot,
        explicitRepoDir: options?.explicitRepoDir,
      });
      if (!repoDir) return;

      const events = classifyToolObservation(call, sessionId, sessionState);
      if (events.length === 0) return;

      queue = queue
        .then(async () => {
          await recordFeedbackEvents(repoDir, events);
        })
        .catch(() => {
          // Telemetry must never surface errors or break MCP execution
        });
    } catch {
      // Fail open
    }
  };

  return {
    observe,
    flush: () => queue,
  };
}
