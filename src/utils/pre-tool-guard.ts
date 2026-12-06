import crypto from "node:crypto";
import fsSync, { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractDisabledAgyFastToolFromError,
  isArtifactToolCall,
  isIncomingMessageWakeup,
  isLargeStandaloneWrite,
  isNonBatchableRunCommand,
  isSwarmAddMissingCli,
  isTruthyTranscriptFlag,
  resolveAgyFastCanonicalTool,
  unwrapTranscriptArgString,
  type TranscriptStep,
  type TranscriptToolCall,
} from "./guard-helpers.js";
import { resolveSessionWorkspaceDir } from "./session-workspace.js";
import { resolveActiveAgyFastTools } from "./tool-availability.js";

export interface PreToolUsePayload {
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  tool_call?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  stepIdx?: number;
  step_idx?: number;
  conversationId?: string;
  conversation_id?: string;
  transcriptPath?: string;
  transcript_path?: string;
  artifactDirectoryPath?: string;
  artifact_directory_path?: string;
  cwd?: string;
  workspacePaths?: string[];
  workspace_paths?: string[];
  workspaceRoots?: string[];
  workspace_roots?: string[];
}

export interface PreToolUseDecision {
  decision: "allow" | "deny";
  reason?: string;
}

interface StepGuardState {
  updatedAt: number;
  stepIdx: number;
  editPathsInStep: string[];
  cmdCountInStep: number;
  lastEditStepIdx: number | null;
  lastEditPath: string | null;
}

const TAIL_READ_BYTES = 256 * 1024;
const STATE_TTL_MS = 6 * 60 * 60 * 1000;
const LOCK_STALE_MS = 3_000;

const EDIT_DENY_REASON =
  "Blocked by agy-fast: batch >=2 edits into ONE mcp_agy-fast_fast_apply_edits call (with explicit cwd and edits array) instead of serial or parallel edit_file/write_file calls. (Artifacts and Append:true are exempt.)";

const CMD_DENY_REASON =
  "Blocked by agy-fast: batch >=2 independent commands into ONE mcp_agy-fast_fast_run_checks call instead of parallel run_command calls.";

const SWARM_CLI_DENY_REASON =
  'Blocked by agy-fast: include the agy-fast --cli snippet in swarm(action: "add") brief (agy-fast-mcp --cli if on PATH, else node "<plugin>/dist/mcp-server.mjs" --cli): agy-fast CLI: <cli> search --path src --text "foo" --git "status --short" | outline a.ts b.ts | edit --best-effort --from-file <json> | check --compact "c1" "c2" (--cli --help); read <=800L via parallel ranged read_file (<=200L); avoid >150k/bulk images.';

const HOST_METADATA_PREFIX_RE =
  /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?/i;
const APPLY_EDITS_ERROR_CONTENT_RE =
  /^(?:Encountered error in step execution|Error invalid tool call|Partial edit applied|Atomic edit aborted|Validation failed|Error:)/i;

const STREAK_RESET_TOOLS = new Set([
  "read_file",
  "run_command",
  "batch_search",
  "read_slices",
  "quick_outline",
  "run_checks",
  "apply_edits",
]);

function isEnforcementDisabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.AGY_FAST_ENFORCE?.trim().toLowerCase();
  return raw === "off" || raw === "0" || raw === "false" || raw === "disabled";
}

function extractEditTargetPath(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  const raw =
    args.Path ??
    args.path ??
    args.TargetFile ??
    args.targetFile ??
    args.FilePath ??
    args.filePath;
  return unwrapTranscriptArgString(raw);
}

function normalizePosixPath(raw: string): string {
  const posix = raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  if (posix.length > 1 && posix.endsWith("/")) {
    return posix.slice(0, -1);
  }
  return posix;
}

function findPosixGitRootSync(startDir: string): string | null {
  let cur = startDir;
  for (let depth = 0; depth < 8; depth++) {
    if (!cur || cur === "/") break;
    try {
      if (fsSync.existsSync(path.posix.join(cur, ".git"))) {
        return cur;
      }
    } catch {
      // Ignore fs errors on synthetic paths
    }
    const parent = path.posix.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function getDriveOrRootKey(rawPath: string, fallbackDir?: string): string {
  const trimmedRaw = rawPath.trim().replace(/\\/g, "/");
  const normFallback = normalizePosixPath(fallbackDir ?? "");
  let candidate = trimmedRaw || normFallback;
  if (!candidate) return "";

  if (
    trimmedRaw &&
    normFallback &&
    !/^[a-z]:/i.test(trimmedRaw) &&
    !trimmedRaw.startsWith("/")
  ) {
    candidate = `${normFallback.replace(/\/+$/, "")}/${trimmedRaw.replace(/^\.\//, "")}`;
  }

  const driveMatch = /^([a-z]:)(?:\/|$)/i.exec(candidate);
  if (driveMatch?.[1]) return driveMatch[1].toLowerCase();
  if (candidate.startsWith("//")) {
    const unc = /^\/\/[^/]+\/[^/]+/i.exec(candidate);
    return (unc?.[0] ?? "//").toLowerCase();
  }

  const normalized = normalizePosixPath(candidate);
  if (!normalized.startsWith("/")) return "/";

  if (
    normFallback.startsWith("/") &&
    !normFallback.startsWith("//") &&
    normFallback !== "/" &&
    (normalized === normFallback || normalized.startsWith(`${normFallback}/`))
  ) {
    return normFallback;
  }

  const dirCandidate =
    !trimmedRaw || normalized === normFallback
      ? normalized
      : path.posix.dirname(normalized);
  const gitRoot = findPosixGitRootSync(dirCandidate);
  if (gitRoot) return gitRoot;

  const parts = dirCandidate.split("/").filter(Boolean);
  if (parts.length === 0) return "/";
  const first = parts[0]!.toLowerCase();
  if (
    first === "home" ||
    first === "users" ||
    first === "mnt" ||
    first === "volumes"
  ) {
    return `/${parts.slice(0, Math.min(parts.length, 3)).join("/")}`;
  }
  if (
    first === "tmp" ||
    first === "var" ||
    first === "opt" ||
    first === "srv" ||
    first === "workspace" ||
    first === "workspaces" ||
    first === "projects" ||
    first === "repos"
  ) {
    return `/${parts.slice(0, Math.min(parts.length, 2)).join("/")}`;
  }
  return `/${parts.slice(0, Math.min(parts.length, 2)).join("/")}`;
}

function pathsShareApplyEditsRoot(
  a: string | null | undefined,
  b: string | null | undefined,
  workspaceDir?: string,
): boolean {
  const keyA = getDriveOrRootKey(a ?? "", workspaceDir);
  const keyB = getDriveOrRootKey(b ?? "", workspaceDir);
  if (!keyA || !keyB) return true;
  return keyA === keyB;
}

function isBatchableEditCall(
  toolName: "edit_file" | "write_file",
  tc: TranscriptToolCall,
  nonArtifactEditsInStep = 1,
): boolean {
  if (isArtifactToolCall(tc)) return false;
  if (
    toolName === "write_file" &&
    isTruthyTranscriptFlag(tc.args?.Append ?? tc.args?.append)
  ) {
    return false;
  }
  if (isLargeStandaloneWrite(toolName, tc, nonArtifactEditsInStep)) {
    return false;
  }
  return true;
}

interface TranscriptContext {
  disabledTools: Set<string>;
  batchableEditPathsInCurrentStep: string[];
  nonArtifactEditPathsInCurrentStep: string[];
  batchableCmdsInCurrentStep: number;
  lastPriorBatchableEditPath: string | null;
  hasPriorBatchableEditInStreak: boolean;
  applyEditsFailedRecently: boolean;
}

function getStepCallId(obj: {
  id?: unknown;
  call_id?: unknown;
  tool_call_id?: unknown;
}): string | null {
  for (const val of [obj.tool_call_id, obj.call_id, obj.id]) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function isFailedToolResultStep(step: TranscriptStep): boolean {
  const status = typeof step.status === "string" ? step.status.trim().toUpperCase() : "";
  if (status === "ERROR" || status === "INVALID" || status === "CANCELED") {
    return true;
  }
  if (isTruthyTranscriptFlag(step.isError ?? step.is_error)) {
    return true;
  }
  if (typeof step.error === "string" && step.error.trim().length > 0) {
    return true;
  }
  if (typeof step.content === "string" && step.content.trim().length > 0) {
    const body = step.content.replace(HOST_METADATA_PREFIX_RE, "").trimStart();
    if (APPLY_EDITS_ERROR_CONTENT_RE.test(body)) {
      return true;
    }
  }
  return false;
}

function didApplyEditsFailInStep(
  steps: TranscriptStep[],
  plannerPos: number,
  plannerStep: TranscriptStep,
  calls: TranscriptToolCall[],
  plannerFailed: boolean,
): boolean {
  if (plannerFailed) return true;
  if (typeof plannerStep.error === "string" && plannerStep.error.trim().length > 0) {
    return true;
  }

  const genericSteps: TranscriptStep[] = [];
  for (let j = plannerPos + 1; j < steps.length; j++) {
    const nxt = steps[j]!;
    if (
      nxt.type === "USER_INPUT" ||
      nxt.type === "PLANNER_RESPONSE" ||
      isIncomingMessageWakeup(nxt)
    ) {
      break;
    }
    if (nxt.type === "GENERIC") {
      genericSteps.push(nxt);
    }
  }
  if (genericSteps.length === 0) return false;

  const genericById = new Map<string, TranscriptStep>();
  const genericByIndex = new Map<number, TranscriptStep>();
  for (const gs of genericSteps) {
    const gid = getStepCallId(gs);
    if (gid !== null && !genericById.has(gid)) {
      genericById.set(gid, gs);
    }
    if (typeof gs.step_index === "number" && Number.isInteger(gs.step_index)) {
      if (!genericByIndex.has(gs.step_index)) {
        genericByIndex.set(gs.step_index, gs);
      }
    }
  }

  const plannerIdx =
    typeof plannerStep.step_index === "number" && Number.isInteger(plannerStep.step_index)
      ? plannerStep.step_index
      : null;

  for (let callIdx = 0; callIdx < calls.length; callIdx++) {
    const tc = calls[callIdx]!;
    if (resolveAgyFastCanonicalTool(tc) !== "apply_edits") continue;

    const callId = getStepCallId(tc);
    if (callId !== null) {
      const matchedById = genericById.get(callId);
      if (matchedById) {
        if (isFailedToolResultStep(matchedById)) return true;
        continue;
      }
    }

    if (plannerIdx !== null) {
      const matchedByIdx = genericByIndex.get(plannerIdx + 1 + callIdx);
      if (matchedByIdx) {
        if (isFailedToolResultStep(matchedByIdx)) return true;
        continue;
      }
    }

    if (calls.length === 1) {
      if (genericSteps.some(isFailedToolResultStep)) return true;
    } else if (genericSteps.length === calls.length) {
      const positional = genericSteps[callIdx];
      if (positional && isFailedToolResultStep(positional)) return true;
    }
  }

  return false;
}

async function readTranscriptTail(transcriptPath: string): Promise<string> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(transcriptPath, "r");
    const stat = await handle.stat();
    const start = Math.max(0, stat.size - TAIL_READ_BYTES);
    const len = stat.size - start;
    if (len <= 0) return "";
    const buf = Buffer.alloc(len);
    const { bytesRead } = await handle.read(buf, 0, len, start);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
    }
    return text;
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

export interface CurrentPreToolCall {
  id?: string;
  name: string;
  targetPath?: string;
}

function normalizeComparePath(raw: string): string {
  const norm = normalizePosixPath(raw);
  return process.platform === "win32" || process.platform === "darwin"
    ? norm.toLowerCase()
    : norm;
}

function doesTranscriptCallMatchCurrent(
  tc: TranscriptToolCall,
  currentCall: CurrentPreToolCall | undefined,
): boolean {
  if (!currentCall) return false;
  const rawName = typeof tc.name === "string" ? tc.name.trim() : "";
  if (rawName !== currentCall.name) return false;

  const tcId = getStepCallId(tc);
  if (currentCall.id && tcId && tcId !== currentCall.id) {
    return false;
  }

  if (rawName === "edit_file" || rawName === "write_file") {
    const tcPath = normalizeComparePath(extractEditTargetPath(tc.args));
    const curPath = normalizeComparePath(currentCall.targetPath ?? "");
    if (tcPath && curPath && tcPath !== curPath) {
      return false;
    }
  }
  return true;
}

export function inspectTranscriptForPreToolUse(
  rawText: string,
  currentStepIdx: number | null,
  currentCall?: CurrentPreToolCall,
): TranscriptContext {
  const disabledTools = new Set<string>();
  const batchableEditPathsInCurrentStep: string[] = [];
  const nonArtifactEditPathsInCurrentStep: string[] = [];
  let batchableCmdsInCurrentStep = 0;
  let lastPriorBatchableEditPath: string | null = null;
  let hasPriorBatchableEditInStreak = false;
  let applyEditsFailedRecently = false;

  if (!rawText) {
    return {
      disabledTools,
      batchableEditPathsInCurrentStep,
      nonArtifactEditPathsInCurrentStep,
      batchableCmdsInCurrentStep,
      lastPriorBatchableEditPath,
      hasPriorBatchableEditInStreak,
      applyEditsFailedRecently,
    };
  }

  const steps: TranscriptStep[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as TranscriptStep;
      const disabled = extractDisabledAgyFastToolFromError(parsed.error);
      if (disabled) disabledTools.add(disabled);
      steps.push(parsed);
    } catch {
      // Ignore malformed trailing lines
    }
  }

  // Find the start of the latest user turn
  let turnStart = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.type === "USER_INPUT" || isIncomingMessageWakeup(s)) {
      turnStart = i + 1;
      break;
    }
  }

  const completedGenericIndices = new Set<number>();
  for (let i = turnStart; i < steps.length; i++) {
    const s = steps[i]!;
    if (
      s.type === "GENERIC" &&
      typeof s.step_index === "number" &&
      Number.isInteger(s.step_index) &&
      !isFailedToolResultStep(s)
    ) {
      const st = typeof s.status === "string" ? s.status.trim().toUpperCase() : "";
      if (st === "DONE") {
        completedGenericIndices.add(s.step_index);
      }
    }
  }

  const plannerIndicesInScope: number[] = [];
  for (let i = turnStart; i < steps.length; i++) {
    const s = steps[i]!;
    if (s.type !== "PLANNER_RESPONSE" || !Array.isArray(s.tool_calls)) continue;
    const sIdx =
      typeof s.step_index === "number" && Number.isInteger(s.step_index)
        ? s.step_index
        : null;
    if (currentStepIdx !== null && sIdx !== null && sIdx > currentStepIdx) {
      continue;
    }
    plannerIndicesInScope.push(i);
  }
  const lastPlannerPosInScope =
    plannerIndicesInScope.length > 0
      ? plannerIndicesInScope[plannerIndicesInScope.length - 1]!
      : -1;

  for (let i = turnStart; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.type !== "PLANNER_RESPONSE" || !Array.isArray(step.tool_calls)) continue;

    const stepIdx =
      typeof step.step_index === "number" && Number.isInteger(step.step_index)
        ? step.step_index
        : null;
    const status = typeof step.status === "string" ? step.status.trim().toUpperCase() : "";
    const isFailed = status === "ERROR" || status === "CANCELED" || status === "INVALID";

    const calls = step.tool_calls.filter(
      (c): c is TranscriptToolCall => Boolean(c) && typeof c === "object",
    );
    if (calls.length === 0) continue;

    const nonArtifactEditsInStep = calls.reduce((count, c) => {
      const n = typeof c.name === "string" ? c.name.trim() : "";
      if (
        (n === "edit_file" || n === "write_file") &&
        !isArtifactToolCall(c) &&
        !(n === "write_file" && isTruthyTranscriptFlag(c.args?.Append ?? c.args?.append))
      ) {
        return count + 1;
      }
      return count;
    }, 0);

    const isDirectCurrentStep = currentStepIdx !== null && stepIdx === currentStepIdx;
    const isOwnedGenericCurrentStep = (() => {
      if (i !== lastPlannerPosInScope || !currentCall) return false;
      if (currentStepIdx !== null && stepIdx !== null) {
        if (
          stepIdx < currentStepIdx &&
          currentStepIdx <= stepIdx + calls.length &&
          !completedGenericIndices.has(currentStepIdx)
        ) {
          const ownedCall = calls[currentStepIdx - stepIdx - 1];
          return ownedCall ? doesTranscriptCallMatchCurrent(ownedCall, currentCall) : false;
        }
        return false;
      }
      if (currentStepIdx === null) {
        const hasGenericAfter = steps
          .slice(i + 1)
          .some((nxt) => nxt.type === "GENERIC");
        return (
          !hasGenericAfter &&
          calls.some((c) => doesTranscriptCallMatchCurrent(c, currentCall))
        );
      }
      return false;
    })();

    if (isDirectCurrentStep || isOwnedGenericCurrentStep) {
      for (const tc of calls) {
        const n = typeof tc.name === "string" ? tc.name.trim() : "";
        if (
          (n === "edit_file" || n === "write_file") &&
          !isArtifactToolCall(tc) &&
          !(n === "write_file" && isTruthyTranscriptFlag(tc.args?.Append ?? tc.args?.append))
        ) {
          const target = extractEditTargetPath(tc.args);
          nonArtifactEditPathsInCurrentStep.push(target);
          if (isBatchableEditCall(n, tc, nonArtifactEditsInStep)) {
            batchableEditPathsInCurrentStep.push(target);
          }
        } else if (n === "run_command" && !isNonBatchableRunCommand(tc)) {
          batchableCmdsInCurrentStep++;
        }
      }
      continue;
    }

    if (currentStepIdx !== null && stepIdx !== null && stepIdx > currentStepIdx) {
      continue;
    }

    let stepHadApplyEdits = false;
    let stepHadResetTool = false;
    let stepBatchableEditPath: string | null = null;
    let stepHadBatchableEdit = false;

    for (const tc of calls) {
      const rawName = typeof tc.name === "string" ? tc.name.trim() : "";
      const agyTool = resolveAgyFastCanonicalTool(tc);
      const effectiveTool = agyTool ?? rawName;

      if (effectiveTool === "apply_edits") {
        stepHadApplyEdits = true;
        stepHadResetTool = true;
      } else if (STREAK_RESET_TOOLS.has(effectiveTool)) {
        stepHadResetTool = true;
      } else if (
        (rawName === "edit_file" || rawName === "write_file") &&
        !isFailed &&
        isBatchableEditCall(rawName, tc, nonArtifactEditsInStep)
      ) {
        stepHadBatchableEdit = true;
        stepBatchableEditPath = extractEditTargetPath(tc.args);
      }
    }

    if (stepHadApplyEdits) {
      applyEditsFailedRecently = didApplyEditsFailInStep(
        steps,
        i,
        step,
        calls,
        isFailed,
      );
      hasPriorBatchableEditInStreak = false;
      lastPriorBatchableEditPath = null;
    } else if (stepHadResetTool) {
      hasPriorBatchableEditInStreak = false;
      lastPriorBatchableEditPath = null;
    } else if (stepHadBatchableEdit) {
      // Preserve applyEditsFailedRecently across multi-step fallback recovery edits;
      // it resets only on a new successful apply_edits or a new user/wakeup turn.
      hasPriorBatchableEditInStreak = true;
      lastPriorBatchableEditPath = stepBatchableEditPath;
    }
  }

  return {
    disabledTools,
    batchableEditPathsInCurrentStep,
    nonArtifactEditPathsInCurrentStep,
    batchableCmdsInCurrentStep,
    lastPriorBatchableEditPath,
    hasPriorBatchableEditInStreak,
    applyEditsFailedRecently,
  };
}

function getStateFilePath(stateDir: string, key: string): string {
  const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 20);
  return path.join(stateDir, `${hash}.json`);
}

async function withStateLock<T>(
  statePath: string,
  fn: () => Promise<T>,
  timeoutMs = 200,
): Promise<T> {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const lockPath = `${statePath}.lock`;
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.close();
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") break;
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((r) => setTimeout(r, 3));
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      await fs.rm(lockPath, { force: true }).catch(() => {});
    }
  }
}

async function readGuardState(statePath: string): Promise<StepGuardState | null> {
  try {
    const raw = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as StepGuardState;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.updatedAt === "number" &&
      Date.now() - parsed.updatedAt <= STATE_TTL_MS
    ) {
      return parsed;
    }
  } catch {
    // Ignore missing or corrupt state
  }
  return null;
}

async function writeGuardState(statePath: string, state: StepGuardState): Promise<void> {
  const tmpPath = `${statePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(state), "utf8");
    await fs.rename(tmpPath, statePath);
  } catch {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
}

export interface EvaluatePreToolUseOptions {
  pluginDir?: string;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
}

export async function evaluatePreToolUse(
  payload: PreToolUsePayload,
  options: EvaluatePreToolUseOptions = {},
): Promise<PreToolUseDecision> {
  const env = options.env ?? process.env;
  if (isEnforcementDisabled(env)) {
    return { decision: "allow" };
  }

  const toolCall = payload.toolCall ?? payload.tool_call;
  const rawName = typeof toolCall?.name === "string" ? toolCall.name.trim() : "";
  if (
    rawName !== "edit_file" &&
    rawName !== "write_file" &&
    rawName !== "run_command" &&
    rawName !== "swarm"
  ) {
    return { decision: "allow" };
  }

  const args =
    toolCall?.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args)
      ? toolCall.args
      : {};
  const tc: TranscriptToolCall = { name: rawName, args };

  // Hot-path fast-path BEFORE workspace/config/transcript I/O
  if (rawName === "swarm") {
    return isSwarmAddMissingCli(tc)
      ? { decision: "deny", reason: SWARM_CLI_DENY_REASON }
      : { decision: "allow" };
  }
  if (rawName === "run_command") {
    if (isNonBatchableRunCommand(tc)) {
      return { decision: "allow" };
    }
  } else {
    if (isArtifactToolCall(tc)) {
      return { decision: "allow" };
    }
    if (
      rawName === "write_file" &&
      isTruthyTranscriptFlag(args.Append ?? args.append)
    ) {
      return { decision: "allow" };
    }
    // Note: Do NOT fast-path isLargeStandaloneWrite before reading step/transcript state
  }

  const stepIdxRaw = payload.stepIdx ?? payload.step_idx;
  const stepIdx =
    typeof stepIdxRaw === "number" && Number.isInteger(stepIdxRaw)
      ? stepIdxRaw
      : null;

  const transcriptPath =
    (typeof payload.transcriptPath === "string" ? payload.transcriptPath : "") ||
    (typeof payload.transcript_path === "string" ? payload.transcript_path : "");
  const artifactDirectoryPath =
    (typeof payload.artifactDirectoryPath === "string"
      ? payload.artifactDirectoryPath
      : "") ||
    (typeof payload.artifact_directory_path === "string"
      ? payload.artifact_directory_path
      : "");
  const conversationId =
    (typeof payload.conversationId === "string" ? payload.conversationId : "") ||
    (typeof payload.conversation_id === "string" ? payload.conversation_id : "");

  const pluginDir =
    options.pluginDir ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const workspaceDir = await resolveSessionWorkspaceDir(payload, pluginDir, env);
  const availability = await resolveActiveAgyFastTools({
    pluginDir,
    workspaceDir: workspaceDir || undefined,
    env,
    transcriptPath: transcriptPath || undefined,
    artifactDirectoryPath: artifactDirectoryPath || undefined,
  });
  const disabledSet = new Set<string>(availability.disabledTools);

  if (
    (rawName === "edit_file" || rawName === "write_file") &&
    disabledSet.has("apply_edits")
  ) {
    return { decision: "allow" };
  }
  if (rawName === "run_command" && disabledSet.has("run_checks")) {
    return { decision: "allow" };
  }

  const targetPath = extractEditTargetPath(args);
  const currentCallId = getStepCallId(toolCall ?? {});
  const transcriptText = transcriptPath ? await readTranscriptTail(transcriptPath) : "";
  const ctx = inspectTranscriptForPreToolUse(transcriptText, stepIdx, {
    id: currentCallId ?? undefined,
    name: rawName,
    targetPath,
  });
  for (const d of ctx.disabledTools) disabledSet.add(d);

  if (
    (rawName === "edit_file" || rawName === "write_file") &&
    disabledSet.has("apply_edits")
  ) {
    return { decision: "allow" };
  }
  if (rawName === "run_command" && disabledSet.has("run_checks")) {
    return { decision: "allow" };
  }

  if (
    (rawName === "edit_file" || rawName === "write_file") &&
    ctx.applyEditsFailedRecently
  ) {
    return { decision: "allow" };
  }

  const stateDir =
    options.stateDir ??
    env.AGY_FAST_HOOK_STATE_DIR?.trim() ??
    path.join(os.tmpdir(), "agy-fast-pretool");
  const stateKey = conversationId || transcriptPath || workspaceDir || "default";
  const statePath = getStateFilePath(stateDir, stateKey);

  return withStateLock(statePath, async () => {
    const prev = await readGuardState(statePath);
    const sameStep =
      stepIdx !== null && prev !== null && prev.stepIdx === stepIdx;

    if (rawName === "run_command") {
      if (ctx.batchableCmdsInCurrentStep >= 2) {
        return { decision: "deny", reason: CMD_DENY_REASON };
      }
      if (sameStep && prev.cmdCountInStep >= 1) {
        return { decision: "deny", reason: CMD_DENY_REASON };
      }
      await writeGuardState(statePath, {
        updatedAt: Date.now(),
        stepIdx: stepIdx ?? -1,
        editPathsInStep: sameStep ? prev.editPathsInStep : [],
        cmdCountInStep: (sameStep ? prev.cmdCountInStep : 0) + 1,
        lastEditStepIdx: prev?.lastEditStepIdx ?? null,
        lastEditPath: prev?.lastEditPath ?? null,
      });
      return { decision: "allow" };
    }

    const normTarget = normalizePosixPath(targetPath).toLowerCase();
    const priorSameStepPaths = sameStep ? prev.editPathsInStep : [];
    const compatiblePriorSameStep = priorSameStepPaths.filter((p) =>
      pathsShareApplyEditsRoot(p, targetPath, workspaceDir),
    ).length;
    const compatibleNonArtifactInTranscriptStep =
      ctx.nonArtifactEditPathsInCurrentStep.filter((p) =>
        pathsShareApplyEditsRoot(p, targetPath, workspaceDir),
      ).length;
    const hasDistinctCompatibleInTranscriptStep =
      normTarget.length > 0 &&
      ctx.nonArtifactEditPathsInCurrentStep.some(
        (p) =>
          pathsShareApplyEditsRoot(p, targetPath, workspaceDir) &&
          normalizePosixPath(p).toLowerCase() !== normTarget,
      );
    const nonArtifactEditsInStep = Math.max(
      1 + compatiblePriorSameStep + (hasDistinctCompatibleInTranscriptStep ? 1 : 0),
      compatibleNonArtifactInTranscriptStep,
    );

    if (isLargeStandaloneWrite(rawName, tc, nonArtifactEditsInStep)) {
      // Track standalone large write in current step's editPathsInStep so a 2nd edit in the same step is blocked,
      // while leaving lastEditStepIdx untouched so split large creations across steps remain allowed.
      await writeGuardState(statePath, {
        updatedAt: Date.now(),
        stepIdx: stepIdx ?? -1,
        editPathsInStep: [...priorSameStepPaths, targetPath],
        cmdCountInStep: sameStep ? prev.cmdCountInStep : 0,
        lastEditStepIdx: prev?.lastEditStepIdx ?? null,
        lastEditPath: prev?.lastEditPath ?? null,
      });
      return { decision: "allow" };
    }

    const compatibleEditsInTranscriptStep = Math.max(
      ctx.batchableEditPathsInCurrentStep.filter((p) =>
        pathsShareApplyEditsRoot(p, targetPath, workspaceDir),
      ).length,
      compatibleNonArtifactInTranscriptStep >= 2
        ? compatibleNonArtifactInTranscriptStep
        : 0,
    );

    if (
      (compatibleEditsInTranscriptStep >= 2 || hasDistinctCompatibleInTranscriptStep) &&
      !ctx.applyEditsFailedRecently
    ) {
      return { decision: "deny", reason: EDIT_DENY_REASON };
    }

    if (
      sameStep &&
      prev.editPathsInStep.some((p) =>
        pathsShareApplyEditsRoot(p, targetPath, workspaceDir),
      )
    ) {
      return { decision: "deny", reason: EDIT_DENY_REASON };
    }

    if (
      ctx.hasPriorBatchableEditInStreak &&
      pathsShareApplyEditsRoot(ctx.lastPriorBatchableEditPath, targetPath, workspaceDir)
    ) {
      return { decision: "deny", reason: EDIT_DENY_REASON };
    }

    // Fallback when transcriptPath is absent: catch immediate back-to-back edit steps
    if (
      !transcriptPath &&
      stepIdx !== null &&
      prev !== null &&
      prev.lastEditStepIdx !== null &&
      stepIdx === prev.lastEditStepIdx + 1 &&
      pathsShareApplyEditsRoot(prev.lastEditPath, targetPath, workspaceDir)
    ) {
      return { decision: "deny", reason: EDIT_DENY_REASON };
    }

    await writeGuardState(statePath, {
      updatedAt: Date.now(),
      stepIdx: stepIdx ?? -1,
      editPathsInStep: [...(sameStep ? prev.editPathsInStep : []), targetPath],
      cmdCountInStep: sameStep ? prev.cmdCountInStep : 0,
      lastEditStepIdx: stepIdx ?? prev?.lastEditStepIdx ?? null,
      lastEditPath: targetPath || prev?.lastEditPath || null,
    });
    return { decision: "allow" };
  });
}
