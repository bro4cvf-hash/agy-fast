import { promises as fs } from "node:fs";
import type { FeedbackEventInput } from "./feedback-store.js";

interface TranscriptToolCall {
  name?: unknown;
  args?: Record<string, unknown>;
}

interface TranscriptStep {
  step_index?: unknown;
  type?: unknown;
  status?: unknown;
  content?: unknown;
  tool_calls?: unknown;
}

export interface ExtractedReflectionIdea {
  title: string;
  summary: string;
  action?: string;
}

const EAGER_AGY_FAST_RE =
  /^mcp_agy-fast(?:_[a-z0-9-]+)*_(batch_search|apply_edits|read_slices|quick_outline|run_checks)$/i;
const ARTIFACT_BRAIN_RE = /(?:^|\/)\.gemini\/antigravity\/brain\/[^/]+\/+(.+)$/i;
const SCRATCH_SEGMENT_RE = /(?:^|\/)scratch(?:\/|$)/i;

function unwrapTranscriptArgString(raw: unknown): string {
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

function isDaemonRunCommand(tc: TranscriptToolCall): boolean {
  return (
    tc.args?.IsDaemon === true ||
    tc.args?.isDaemon === true ||
    unwrapTranscriptArgString(tc.args?.IsDaemon ?? tc.args?.isDaemon).toLowerCase() ===
      "true"
  );
}

function isArtifactToolCall(tc: TranscriptToolCall): boolean {
  const args = tc.args;
  if (!args || typeof args !== "object") return false;

  const meta = args.ArtifactMetadata ?? args.artifactMetadata;
  if (meta) return true;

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

function resolveAgyFastCanonicalTool(tc: TranscriptToolCall): string | null {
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

export interface AnalyzeTranscriptOptions {
  lastStepIndex: number;
  sessionId: string;
  workspaceDir?: string;
}

export interface AnalyzeTranscriptResult {
  events: FeedbackEventInput[];
  maxStepIndex: number;
  agyFastCallCount: number;
  hadStepError: boolean;
  reflectionIdeas: ExtractedReflectionIdea[];
}

const REFLECTION_BLOCK_RE = /```agy-fast-idea\s*\r?\n([\s\S]*?)```/gi;

export function extractReflectionIdeasFromText(
  text: string,
): ExtractedReflectionIdea[] {
  const ideas: ExtractedReflectionIdea[] = [];
  if (!text || !text.includes("agy-fast-idea")) return ideas;

  REFLECTION_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REFLECTION_BLOCK_RE.exec(text)) !== null) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      continue;
    }
    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    for (const entry of candidates) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const title = typeof obj.title === "string" ? obj.title.trim() : "";
      const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
      const action =
        typeof obj.action === "string"
          ? obj.action.trim()
          : typeof obj.suggestedAction === "string"
            ? obj.suggestedAction.trim()
            : undefined;
      if (title && summary) {
        ideas.push({ title, summary, ...(action ? { action } : {}) });
        if (ideas.length >= 2) return ideas;
      }
    }
  }
  return ideas;
}

export function analyzeTranscriptLines(
  rawText: string,
  options: AnalyzeTranscriptOptions,
): AnalyzeTranscriptResult {
  const lines = rawText.split(/\r?\n/);
  let maxStepIndex = options.lastStepIndex;
  let agyFastCallCount = 0;
  let hadStepError = false;
  const reflectionIdeas: ExtractedReflectionIdea[] = [];

  // Group newly scanned PLANNER_RESPONSE steps by turn (delimited by USER_INPUT)
  const turns: Array<Array<TranscriptToolCall[]>> = [[]];

  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: TranscriptStep;
    try {
      parsed = JSON.parse(line) as TranscriptStep;
    } catch {
      continue;
    }
    const idx =
      typeof parsed.step_index === "number" && Number.isInteger(parsed.step_index)
        ? parsed.step_index
        : -1;
    if (idx <= options.lastStepIndex) continue;
    if (idx > maxStepIndex) maxStepIndex = idx;

    if (parsed.status === "ERROR") {
      hadStepError = true;
    }

    if (parsed.type === "USER_INPUT") {
      if (turns[turns.length - 1]!.length > 0) {
        turns.push([]);
      }
      continue;
    }

    if (parsed.type === "PLANNER_RESPONSE") {
      if (typeof parsed.content === "string" && parsed.content.includes("agy-fast-idea")) {
        for (const idea of extractReflectionIdeasFromText(parsed.content)) {
          if (reflectionIdeas.length < 2) reflectionIdeas.push(idea);
        }
      }
      if (Array.isArray(parsed.tool_calls)) {
        const calls = parsed.tool_calls.filter(
          (c): c is TranscriptToolCall => Boolean(c) && typeof c === "object",
        );
        if (calls.length > 0) {
          turns[turns.length - 1]!.push(calls);
        }
      }
    }
  }

  const events: FeedbackEventInput[] = [];
  const emittedInDelta = new Set<string>();

  const pushOnce = (ev: FeedbackEventInput) => {
    if (emittedInDelta.has(ev.signature)) return;
    emittedInDelta.add(ev.signature);
    events.push(ev);
  };

  for (const turnSteps of turns) {
    if (turnSteps.length === 0) continue;
    let serialEdits = 0;
    let applyEditsUsed = 0;
    let runChecksUsed = 0;
    let maxParallelCommandsInStep = 0;

    for (const stepCalls of turnSteps) {
      const parallelToolCounts = new Map<string, number>();
      let stepCommands = 0;

      for (const tc of stepCalls) {
        const rawName = typeof tc.name === "string" ? tc.name.trim() : "";
        if (rawName === "edit_file" || rawName === "write_file") {
          if (!isArtifactToolCall(tc)) {
            serialEdits++;
          }
        } else if (rawName === "run_command" && !isDaemonRunCommand(tc)) {
          stepCommands++;
        }

        const agyTool = resolveAgyFastCanonicalTool(tc);
        if (agyTool) {
          agyFastCallCount++;
          if (agyTool === "apply_edits") {
            applyEditsUsed++;
          }
          if (agyTool === "run_checks") {
            runChecksUsed++;
          }
          parallelToolCounts.set(
            agyTool,
            (parallelToolCounts.get(agyTool) ?? 0) + 1,
          );
        }
      }

      if (stepCommands > maxParallelCommandsInStep) {
        maxParallelCommandsInStep = stepCommands;
      }

      for (const [agyTool, count] of parallelToolCounts.entries()) {
        if (count >= 2) {
          pushOnce({
            signature: `bypass:parallel-duplicate:${agyTool}`,
            category: "bypass",
            severity: "medium",
            title: `Parallel duplicate ${agyTool} calls in one turn`,
            summary: `Agent issued ${count} parallel calls to '${agyTool}' in a single step instead of packing them into 1 call.`,
            suggestedAction: `Reinforce single-call batching for '${agyTool}' in rules/AGENTS.md or tool description.`,
            workspace: options.workspaceDir,
            sessionId: options.sessionId,
            tool: agyTool,
            detail: `${count} parallel ${agyTool} calls in one step`,
          });
        }
      }
    }

    if (serialEdits >= 3 && applyEditsUsed === 0) {
      pushOnce({
        signature: "bypass:serial-edits",
        category: "bypass",
        severity: "medium",
        title: "Serial edit_file/write_file calls bypassed apply_edits",
        summary:
          "Agent made >=3 edit_file/write_file calls in a single turn without using apply_edits.",
        suggestedAction:
          "Inspect why apply_edits was skipped (schema friction, error recovery, or AGENTS.md rule clarity).",
        workspace: options.workspaceDir,
        sessionId: options.sessionId,
        tool: "apply_edits",
        detail: `${serialEdits} serial edit_file/write_file calls in 1 turn`,
      });
    }

    if (runChecksUsed === 0 && maxParallelCommandsInStep >= 2) {
      pushOnce({
        signature: "bypass:serial-commands",
        category: "bypass",
        severity: "medium",
        title: "Parallel run_command calls bypassed run_checks",
        summary:
          "Agent made >=2 parallel run_command calls in a single step without batching via run_checks.",
        suggestedAction:
          "Clarify run_checks routing rule or investigate command-batching ergonomics.",
        workspace: options.workspaceDir,
        sessionId: options.sessionId,
        tool: "run_checks",
        detail: `${maxParallelCommandsInStep} parallel run_command calls in 1 step`,
      });
    }
  }

  return {
    events,
    maxStepIndex,
    agyFastCallCount,
    hadStepError,
    reflectionIdeas,
  };
}

const MAX_TRANSCRIPT_READ_BYTES = 12 * 1024 * 1024;

export async function analyzeTranscriptFile(
  transcriptPath: string,
  options: AnalyzeTranscriptOptions,
): Promise<AnalyzeTranscriptResult> {
  try {
    const stat = await fs.stat(transcriptPath);
    if (!stat.isFile() || stat.size === 0) {
      return {
        events: [],
        maxStepIndex: options.lastStepIndex,
        agyFastCallCount: 0,
        hadStepError: false,
        reflectionIdeas: [],
      };
    }
    let raw: string;
    if (stat.size <= MAX_TRANSCRIPT_READ_BYTES) {
      raw = await fs.readFile(transcriptPath, "utf8");
    } else {
      // Read the tail chunk for very large transcripts so Stop hook stays fast
      const fh = await fs.open(transcriptPath, "r");
      try {
        const buf = Buffer.allocUnsafe(MAX_TRANSCRIPT_READ_BYTES);
        const startPos = stat.size - MAX_TRANSCRIPT_READ_BYTES;
        const { bytesRead } = await fh.read(buf, 0, MAX_TRANSCRIPT_READ_BYTES, startPos);
        const chunk = buf.subarray(0, bytesRead).toString("utf8");
        const firstNewline = chunk.indexOf("\n");
        raw = firstNewline >= 0 ? chunk.slice(firstNewline + 1) : chunk;
      } finally {
        await fh.close().catch(() => {});
      }
    }
    return analyzeTranscriptLines(raw, options);
  } catch {
    return {
      events: [],
      maxStepIndex: options.lastStepIndex,
      agyFastCallCount: 0,
      hadStepError: false,
      reflectionIdeas: [],
    };
  }
}
