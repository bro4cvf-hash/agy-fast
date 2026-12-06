export interface TranscriptToolCall {
  id?: unknown;
  call_id?: unknown;
  tool_call_id?: unknown;
  name?: unknown;
  args?: Record<string, unknown>;
}

export interface TranscriptStep {
  step_index?: unknown;
  type?: unknown;
  status?: unknown;
  content?: unknown;
  error?: unknown;
  isError?: unknown;
  is_error?: unknown;
  id?: unknown;
  call_id?: unknown;
  tool_call_id?: unknown;
  tool_calls?: unknown;
}

const EAGER_AGY_FAST_RE =
  /^mcp_agy-fast(?:_[a-z0-9-]+)*_(batch_search|apply_edits|read_slices|quick_outline|run_checks)$/i;
const ARTIFACT_BRAIN_RE =
  /(?:^|\/)\.gemini\/antigravity(?:-(?:cli|ide))?\/brain\/[^/]+\/+(.+)$/i;
const SCRATCH_SEGMENT_RE = /(?:^|\/)scratch(?:\/|$)/i;
const RUN_CHECKS_DEFAULT_TIMEOUT_SEC = 120;
const LARGE_STANDALONE_WRITE_CHARS = 4000;
const LARGE_STANDALONE_WRITE_LINES = 100;
const INCOMING_MESSAGE_WAKEUP_RE = /\[Message\]\s+timestamp=/i;
const DISABLED_TOOL_ERROR_RE =
  /\btool\s+(batch_search|apply_edits|read_slices|quick_outline|run_checks)\s+is\s+not\s+enabled\s+for\s+server\s+agy-fast/i;
const UNKNOWN_EAGER_TOOL_ERROR_RE =
  /\bunknown\s+tool:\s*"?mcp_agy-fast(?:_[a-z0-9-]+)*_(batch_search|apply_edits|read_slices|quick_outline|run_checks)"?/i;

export function unwrapTranscriptArgString(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Keep raw string
    }
  }
  return trimmed;
}

function parseTranscriptNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  const unwrapped = unwrapTranscriptArgString(raw);
  if (!unwrapped) return null;
  const num = Number(unwrapped);
  return Number.isFinite(num) ? num : null;
}

export function isTruthyTranscriptFlag(raw: unknown): boolean {
  return raw === true || unwrapTranscriptArgString(raw).toLowerCase() === "true";
}

function isDaemonRunCommand(tc: TranscriptToolCall): boolean {
  return isTruthyTranscriptFlag(tc.args?.IsDaemon ?? tc.args?.isDaemon);
}

export function isSwarmAddMissingCli(tc: TranscriptToolCall): boolean {
  const args = tc.args;
  if (!args || typeof args !== "object") return false;
  const action = unwrapTranscriptArgString(args.action ?? args.Action).toLowerCase();
  if (action !== "add") return false;
  const name = unwrapTranscriptArgString(args.name ?? args.Name).toLowerCase();
  if (name === "monitor" || name === "narrator") return false;
  const brief = unwrapTranscriptArgString(args.brief ?? args.Brief);
  if (!brief) return false;
  return !/(?:^|\s)--cli(?:\s|$)|\bagy-fast-mcp\b/i.test(brief);
}

export function isNonBatchableRunCommand(tc: TranscriptToolCall): boolean {
  if (isDaemonRunCommand(tc)) return true;

  // WaitMsBeforeAsync <= 500 signals an async background launch rather than a blocking check
  const waitMs = parseTranscriptNumber(
    tc.args?.WaitMsBeforeAsync ?? tc.args?.waitMsBeforeAsync,
  );
  if (waitMs !== null && waitMs >= 0 && waitMs <= 500) {
    return true;
  }

  // Commands explicitly budgeted at or past run_checks's 120s default timeout belong on run_command
  const notifyTimeoutSec = parseTranscriptNumber(
    tc.args?.NotificationTimeoutSeconds ?? tc.args?.notificationTimeoutSeconds,
  );
  if (notifyTimeoutSec !== null && notifyTimeoutSec >= RUN_CHECKS_DEFAULT_TIMEOUT_SEC) {
    return true;
  }

  return false;
}

function hasTruthyArtifactMetadata(meta: unknown): boolean {
  if (!meta) return false;
  if (typeof meta === "object") return true;
  if (typeof meta === "string") {
    const normalized = meta.trim().toLowerCase();
    return Boolean(
      normalized &&
        normalized !== "null" &&
        normalized !== "false" &&
        normalized !== "undefined",
    );
  }
  return false;
}

export function isArtifactToolCall(tc: TranscriptToolCall): boolean {
  const args = tc.args;
  if (!args || typeof args !== "object") return false;

  if (hasTruthyArtifactMetadata(args.ArtifactMetadata ?? args.artifactMetadata)) {
    return true;
  }

  const rawPath =
    args.Path ??
    args.path ??
    args.TargetFile ??
    args.targetFile ??
    args.FilePath ??
    args.filePath;
  const normalized = unwrapTranscriptArgString(rawPath).replace(/\\/g, "/");
  if (!normalized) return false;

  const match = ARTIFACT_BRAIN_RE.exec(normalized);
  if (!match) return false;

  const relativeUnderBrainId = match[1] ?? "";
  return !SCRATCH_SEGMENT_RE.test(relativeUnderBrainId);
}

export function isLargeStandaloneWrite(
  rawName: string,
  tc: TranscriptToolCall,
  nonArtifactEditsInStep: number,
): boolean {
  if (rawName !== "write_file" || nonArtifactEditsInStep !== 1) return false;
  const content = unwrapTranscriptArgString(tc.args?.Content ?? tc.args?.content);
  if (!content) return false;
  if (content.length >= LARGE_STANDALONE_WRITE_CHARS) return true;
  return content.split(/\r?\n/).length >= LARGE_STANDALONE_WRITE_LINES;
}

export function isNonBatchableEditCall(
  rawName: string,
  tc: TranscriptToolCall,
  nonArtifactEditsInStep = 1,
): boolean {
  if (isArtifactToolCall(tc)) return true;
  // apply_edits has no append mode, so write_file(..., Append: true) cannot be batched
  if (
    rawName === "write_file" &&
    isTruthyTranscriptFlag(tc.args?.Append ?? tc.args?.append)
  ) {
    return true;
  }
  // Rule 5 explicitly instructs splitting large file creations across steps to avoid 120s SSE drops
  if (isLargeStandaloneWrite(rawName, tc, nonArtifactEditsInStep)) {
    return true;
  }
  return false;
}

export function isIncomingMessageWakeup(step: TranscriptStep): boolean {
  if (step.type !== "SYSTEM_MESSAGE") return false;
  if (typeof step.content !== "string") return false;
  return INCOMING_MESSAGE_WAKEUP_RE.test(step.content);
}

export function extractDisabledAgyFastToolFromError(rawError: unknown): string | null {
  if (typeof rawError !== "string" || !rawError.trim()) return null;
  const disabledMatch = DISABLED_TOOL_ERROR_RE.exec(rawError);
  if (disabledMatch?.[1]) return disabledMatch[1].toLowerCase();
  const unknownMatch = UNKNOWN_EAGER_TOOL_ERROR_RE.exec(rawError);
  if (unknownMatch?.[1]) return unknownMatch[1].toLowerCase();
  return null;
}

export function resolveAgyFastCanonicalTool(tc: TranscriptToolCall): string | null {
  const name = typeof tc.name === "string" ? tc.name.trim() : "";
  if (!name) return null;

  const eagerMatch = EAGER_AGY_FAST_RE.exec(name);
  if (eagerMatch) {
    return eagerMatch[1]!.toLowerCase();
  }

  if (name === "call_mcp_tool" && tc.args && typeof tc.args === "object") {
    const serverName = unwrapTranscriptArgString(
      tc.args.ServerName ?? tc.args.serverName,
    ).toLowerCase();
    const toolName = unwrapTranscriptArgString(
      tc.args.ToolName ?? tc.args.toolName,
    ).toLowerCase();
    if (
      serverName.includes("agy-fast") &&
      (toolName === "batch_search" ||
        toolName === "apply_edits" ||
        toolName === "read_slices" ||
        toolName === "quick_outline" ||
        toolName === "run_checks")
    ) {
      return toolName;
    }
  }

  return null;
}
