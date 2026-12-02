import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addQualitativeIdea,
  isSameDirectory,
  readStopCursors,
  recordFeedbackEvents,
  resolveFeedbackRepoDir,
  writeStopCursors,
} from "./utils/feedback-store.js";
import { resolveSessionWorkspaceDir } from "./utils/session-workspace.js";
import { analyzeTranscriptFile } from "./utils/stop-analyzer.js";

interface StopHookPayload {
  conversationId?: string;
  conversation_id?: string;
  transcriptPath?: string;
  transcript_path?: string;
  cwd?: string;
  workspacePaths?: string[];
  workspace_paths?: string[];
  workspaceRoots?: string[];
  workspace_roots?: string[];
  continuationActive?: boolean;
  continuation_active?: boolean;
  fullyIdle?: boolean;
  fully_idle?: boolean;
  terminationReason?: string;
  termination_reason?: string;
}

const MIN_AGY_FAST_CALLS_FOR_REFLECTION = 4;

const REFLECTION_PROMPT = [
  "[agy-fast 1-shot hands-on reflection]",
  "You actively used agy-fast in this session.",
  "Speaking STRICTLY from concrete friction, workarounds, missing capabilities, or speed bottlenecks you directly experienced here (never generic or speculative fluff):",
  "Is there 1 genuinely valuable feature addition, tool option, or bug fix for agy-fast that would have made this work noticeably faster?",
  "If YES, reply with ONLY a fenced ```agy-fast-idea JSON block (no tool calls): {\"title\":\"short specific title\",\"summary\":\"what happened in this session and why it cost time\",\"action\":\"concrete change in agy-fast\"}.",
  "If NO (everything worked smoothly or nothing truly high-signal), reply with just: No agy-fast feedback.",
].join(" ");

const MAX_STDIN_BYTES = 256 * 1024;

async function readStdin(timeoutMs = 1200): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const endsWithCloseBrace = (buf: Buffer): boolean => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i]!;
        if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
        return b === 0x7d;
      }
      return false;
    };

    const hasCompleteJsonObject = (): boolean => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text) as unknown;
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = MAX_STDIN_BYTES - totalBytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        finish();
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
        if (endsWithCloseBrace(buf) && hasCompleteJsonObject()) {
          finish();
        }
      }
    };

    const onEnd = () => finish();
    const onError = () => finish();
    const ignoreLateError = () => {};

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
      process.stdin.off("error", onError);
      process.stdin.on("error", ignoreLateError);
      process.stdin.pause();
      if (typeof (process.stdin as { unref?: () => void }).unref === "function") {
        (process.stdin as { unref: () => void }).unref();
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref();

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onEnd);
    process.stdin.on("error", onError);
  });
}

function writeAndExit(payload: Record<string, unknown> = {}): void {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  const failsafe = setTimeout(done, 150);
  failsafe.unref();
  process.stdout.on("error", done);
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`, done);
  } catch {
    done();
  }
}

async function main(): Promise<void> {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit();
      return;
    }

    let payload: StopHookPayload;
    try {
      payload = JSON.parse(raw) as StopHookPayload;
    } catch {
      writeAndExit();
      return;
    }

    const pluginDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    const repoDir = resolveFeedbackRepoDir({
      env: process.env,
      pluginRoot: pluginDir,
    });
    if (!repoDir) {
      writeAndExit();
      return;
    }

    const transcriptPath =
      typeof payload.transcriptPath === "string"
        ? payload.transcriptPath
        : typeof payload.transcript_path === "string"
          ? payload.transcript_path
          : "";
    if (!transcriptPath.trim()) {
      writeAndExit();
      return;
    }

    const conversationId =
      (typeof payload.conversationId === "string" && payload.conversationId.trim()) ||
      (typeof payload.conversation_id === "string" && payload.conversation_id.trim()) ||
      `stop-${path.basename(path.dirname(transcriptPath))}`;

    const workspaceDir =
      (await resolveSessionWorkspaceDir(payload, pluginDir, process.env)) ||
      payload.cwd ||
      undefined;

    const cursors = await readStopCursors(repoDir);
    const prev = cursors[conversationId];
    const lastStepIndex = prev?.lastStepIndex ?? -1;

    const {
      events,
      maxStepIndex,
      agyFastCallCount,
      hadStepError,
      reflectionIdeas,
    } = await analyzeTranscriptFile(transcriptPath, {
      lastStepIndex,
      sessionId: conversationId,
      workspaceDir,
    });

    const totalAgyFastCalls = (prev?.agyFastCalls ?? 0) + agyFastCallCount;
    const hadFriction =
      Boolean(prev?.hadFriction) || events.length > 0 || (agyFastCallCount > 0 && hadStepError);
    let reflectionState = prev?.reflectionState ?? "idle";

    if (events.length > 0) {
      await recordFeedbackEvents(repoDir, events).catch(() => {});
    }

    // If a 1-shot reflection was pending, harvest any ```agy-fast-idea``` block and close it out
    if (reflectionState === "pending") {
      reflectionState = "done";
      cursors[conversationId] = {
        lastStepIndex: Math.max(lastStepIndex, maxStepIndex),
        agyFastCalls: totalAgyFastCalls,
        hadFriction,
        reflectionState,
        updatedAt: new Date().toISOString(),
      };
      await writeStopCursors(repoDir, cursors).catch(() => {});

      for (const idea of reflectionIdeas) {
        await addQualitativeIdea(repoDir, {
          title: idea.title,
          summary: idea.summary,
          suggestedAction: idea.action,
          workspace: workspaceDir,
          sessionId: conversationId,
        }).catch(() => {});
      }
      writeAndExit({});
      return;
    }

    // Check whether to trigger a 1-shot hands-on reflection on this conversation
    const reflectEnv = process.env.AGY_FAST_FEEDBACK_REFLECT?.trim().toLowerCase();
    const reflectionEnabled =
      reflectEnv !== "off" && reflectEnv !== "0" && reflectEnv !== "false";
    const continuationActive = Boolean(
      payload.continuationActive ?? payload.continuation_active ?? false,
    );
    const fullyIdle =
      (payload.fullyIdle ?? payload.fully_idle) !== false;
    const terminationReason =
      typeof payload.terminationReason === "string"
        ? payload.terminationReason
        : typeof payload.termination_reason === "string"
          ? payload.termination_reason
          : "";
    const inFeedbackRepo =
      Boolean(workspaceDir) && isSameDirectory(repoDir, workspaceDir!);
    const experiencedEnough =
      totalAgyFastCalls >= MIN_AGY_FAST_CALLS_FOR_REFLECTION ||
      (totalAgyFastCalls >= 1 && hadFriction);

    const shouldReflect =
      reflectionEnabled &&
      reflectionState === "idle" &&
      !continuationActive &&
      fullyIdle &&
      terminationReason === "NO_TOOL_CALL" &&
      !inFeedbackRepo &&
      experiencedEnough;

    if (shouldReflect) {
      cursors[conversationId] = {
        lastStepIndex: Math.max(lastStepIndex, maxStepIndex),
        agyFastCalls: totalAgyFastCalls,
        hadFriction,
        reflectionState: "pending",
        updatedAt: new Date().toISOString(),
      };
      await writeStopCursors(repoDir, cursors).catch(() => {});
      writeAndExit({
        decision: "continue",
        reason: REFLECTION_PROMPT,
      });
      return;
    }

    if (maxStepIndex > lastStepIndex) {
      cursors[conversationId] = {
        lastStepIndex: maxStepIndex,
        agyFastCalls: totalAgyFastCalls,
        hadFriction,
        reflectionState,
        updatedAt: new Date().toISOString(),
      };
      await writeStopCursors(repoDir, cursors).catch(() => {});
    }
  } catch {
    // Always fail open and never block or force continuation
  }
  writeAndExit({});
}

void main();
