import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  evaluatePreToolUse,
  inspectTranscriptForPreToolUse,
} from "../src/utils/pre-tool-guard.js";

const PRE_TOOL_SCRIPT = path.resolve(process.cwd(), "dist", "pre-tool-use.mjs");

function runHookSubprocess(
  commandOrScript: string,
  stdinObj: Record<string, unknown>,
  options: { cwd?: string; env?: NodeJS.ProcessEnv; shell?: boolean } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = options.shell
      ? spawn(commandOrScript, {
          cwd: options.cwd ?? process.cwd(),
          env: options.env ?? process.env,
          shell: true,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        })
      : spawn(process.execPath, [commandOrScript], {
          cwd: options.cwd ?? process.cwd(),
          env: options.env ?? process.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(stdinObj));
  });
}

describe("pre-tool-use enforcement hook", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("allows single edit_file and denies parallel edit_file in same stepIdx", async () => {
    const tmp = await makeTempDir("agy-pretool-parallel-");
    const stateDir = path.join(tmp, "state");
    const ws = path.join(tmp, "repo");
    await fs.mkdir(ws, { recursive: true });

    const first = await evaluatePreToolUse(
      {
        conversationId: "conv-par-1",
        stepIdx: 5,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "a.ts"), Target: "a", Replacement: "b" },
        },
      },
      { stateDir },
    );
    assert.equal(first.decision, "allow");

    const second = await evaluatePreToolUse(
      {
        conversationId: "conv-par-1",
        stepIdx: 5,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "b.ts"), Target: "c", Replacement: "d" },
        },
      },
      { stateDir },
    );
    assert.equal(second.decision, "deny");
    assert.match(second.reason ?? "", /apply_edits/);
  });

  it("denies serial edit_file across consecutive steps via transcript but resets on read_file", async () => {
    const tmp = await makeTempDir("agy-pretool-serial-");
    const stateDir = path.join(tmp, "state");
    const ws = path.join(tmp, "repo");
    await fs.mkdir(ws, { recursive: true });
    const transcriptPath = path.join(tmp, "transcript.jsonl");

    // Step 1 had edit_file(a.ts), step 2 tries edit_file(b.ts) immediately -> deny
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit files" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "edit_file", args: { Path: path.join(ws, "a.ts") } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const serialDeny = await evaluatePreToolUse(
      {
        conversationId: "conv-ser-1",
        stepIdx: 2,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "b.ts"), Target: "x", Replacement: "y" },
        },
      },
      { stateDir },
    );
    assert.equal(serialDeny.decision, "deny");
    assert.match(serialDeny.reason ?? "", /apply_edits/);

    // If read_file occurred between edit_file(a.ts) and edit_file(b.ts), allow
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: path.join(ws, "b.ts") } }],
      }) + "\n",
      "utf8",
    );

    const afterReadAllow = await evaluatePreToolUse(
      {
        conversationId: "conv-ser-1",
        stepIdx: 3,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "b.ts"), Target: "x", Replacement: "y" },
        },
      },
      { stateDir },
    );
    assert.equal(afterReadAllow.decision, "allow");
  });

  it("exempts artifacts, Append:true, large standalone writes, apply_edits failure fallback, and disabled tools", async () => {
    const tmp = await makeTempDir("agy-pretool-exempt-");
    const stateDir = path.join(tmp, "state");
    const ws = path.join(tmp, "repo");
    await fs.mkdir(ws, { recursive: true });
    const transcriptPath = path.join(tmp, "transcript.jsonl");

    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "work" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "edit_file", args: { Path: path.join(ws, "a.ts") } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const artifactRes = await evaluatePreToolUse(
      {
        conversationId: "conv-ex-1",
        stepIdx: 2,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "write_file",
          args: {
            Path: "/home/user/.gemini/antigravity/brain/abc/plan.md",
            ArtifactMetadata: { Summary: "plan", UserFacing: true, RequestFeedback: false },
          },
        },
      },
      { stateDir },
    );
    assert.equal(artifactRes.decision, "allow");

    const appendRes = await evaluatePreToolUse(
      {
        conversationId: "conv-ex-1",
        stepIdx: 2,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "write_file",
          args: { Path: path.join(ws, "log.txt"), Append: true, Content: "line\n" },
        },
      },
      { stateDir },
    );
    assert.equal(appendRes.decision, "allow");

    const largeWriteRes = await evaluatePreToolUse(
      {
        conversationId: "conv-ex-1",
        stepIdx: 2,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "write_file",
          args: { Path: path.join(ws, "big.ts"), Content: "x".repeat(4500) },
        },
      },
      { stateDir },
    );
    assert.equal(largeWriteRes.decision, "allow");

    // Disabled apply_edits via env allows serial edit_file
    const disabledRes = await evaluatePreToolUse(
      {
        conversationId: "conv-ex-1",
        stepIdx: 2,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "b.ts"), Target: "a", Replacement: "b" },
        },
      },
      { stateDir, env: { ...process.env, AGY_FAST_DISABLED_TOOLS: "apply_edits" } },
    );
    assert.equal(disabledRes.decision, "allow");

    // apply_edits error in current turn allows fallback edit_file
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        tool_calls: [{ name: "mcp_agy-fast_fast_apply_edits", args: {} }],
      }) + "\n",
      "utf8",
    );
    const fallbackRes = await evaluatePreToolUse(
      {
        conversationId: "conv-ex-1",
        stepIdx: 3,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "b.ts"), Target: "a", Replacement: "b" },
        },
      },
      { stateDir },
    );
    assert.equal(fallbackRes.decision, "allow");
  });

  it("allows single or sequential run_command, exempts daemons, and denies parallel run_command in same stepIdx", async () => {
    const tmp = await makeTempDir("agy-pretool-cmd-");
    const stateDir = path.join(tmp, "state");
    const ws = path.join(tmp, "repo");
    await fs.mkdir(ws, { recursive: true });

    const cmd1 = await evaluatePreToolUse(
      {
        conversationId: "conv-cmd-1",
        stepIdx: 10,
        workspacePaths: [ws],
        toolCall: {
          name: "run_command",
          args: { CommandLine: "git status", WaitMsBeforeAsync: 5000 },
        },
      },
      { stateDir },
    );
    assert.equal(cmd1.decision, "allow");

    // Parallel run_command in same stepIdx -> deny
    const cmd2Parallel = await evaluatePreToolUse(
      {
        conversationId: "conv-cmd-1",
        stepIdx: 10,
        workspacePaths: [ws],
        toolCall: {
          name: "run_command",
          args: { CommandLine: "npm test", WaitMsBeforeAsync: 5000 },
        },
      },
      { stateDir },
    );
    assert.equal(cmd2Parallel.decision, "deny");
    assert.match(cmd2Parallel.reason ?? "", /run_checks/);

    // Sequential run_command in next stepIdx -> allow
    const cmdNextStep = await evaluatePreToolUse(
      {
        conversationId: "conv-cmd-1",
        stepIdx: 11,
        workspacePaths: [ws],
        toolCall: {
          name: "run_command",
          args: { CommandLine: "npm test", WaitMsBeforeAsync: 5000 },
        },
      },
      { stateDir },
    );
    assert.equal(cmdNextStep.decision, "allow");

    // Daemon in same stepIdx -> allow
    const daemonCmd = await evaluatePreToolUse(
      {
        conversationId: "conv-cmd-1",
        stepIdx: 11,
        workspacePaths: [ws],
        toolCall: {
          name: "run_command",
          args: { CommandLine: "npm run dev", IsDaemon: true, WaitMsBeforeAsync: 500 },
        },
      },
      { stateDir },
    );
    assert.equal(daemonCmd.decision, "allow");
  });

  it("hooks.json PreToolUse command is cross-shell safe and executes bundled dist/pre-tool-use.mjs", async () => {
    const hooksConfig = JSON.parse(
      await fs.readFile(path.resolve(process.cwd(), "hooks.json"), "utf8"),
    ) as {
      "agy-fast-enforce": {
        PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
      };
    };
    const group = hooksConfig["agy-fast-enforce"].PreToolUse[0]!;
    assert.match(group.matcher, /^edit_file\|write_file\|run_command(?:\|swarm)?$/);
    const cmd = group.hooks[0]!.command;
    assert.doesNotMatch(cmd, /[$%!<>|&`\\]/);

    const tmp = await makeTempDir("agy-pretool-e2e-");
    const stateDir = path.join(tmp, "state");
    const ws = path.join(tmp, "ws");
    await fs.mkdir(ws, { recursive: true });
    const env = { ...process.env, AGY_FAST_HOOK_STATE_DIR: stateDir };

    const first = await runHookSubprocess(
      PRE_TOOL_SCRIPT,
      {
        conversationId: "conv-e2e",
        stepIdx: 1,
        workspacePaths: [ws],
        toolCall: { name: "edit_file", args: { Path: path.join(ws, "a.ts") } },
      },
      { cwd: ws, env },
    );
    assert.equal(first.code, 0);
    assert.equal(JSON.parse(first.stdout.trim()).decision, "allow");

    const second = await runHookSubprocess(
      cmd,
      {
        conversationId: "conv-e2e",
        stepIdx: 1,
        workspacePaths: [ws],
        toolCall: { name: "edit_file", args: { Path: path.join(ws, "b.ts") } },
      },
      { cwd: process.cwd(), env, shell: true },
    );
    assert.equal(second.code, 0);
    const parsedSecond = JSON.parse(second.stdout.trim()) as {
      decision: string;
      reason?: string;
    };
    assert.equal(parsedSecond.decision, "deny");
    assert.match(parsedSecond.reason ?? "", /apply_edits/);
  });

  it("blocks parallel large write_file calls in same stepIdx while allowing split steps", async () => {
    const tmp = await makeTempDir("agy-pretool-largewrite-");
    const stateDir = path.join(tmp, "state");
    const ws = path.join(tmp, "repo");
    await fs.mkdir(ws, { recursive: true });
    const largeContent = "x".repeat(4500);

    // 1st large write_file in step 20 -> allow (and track in step)
    const firstLarge = await evaluatePreToolUse(
      {
        conversationId: "conv-lw-1",
        stepIdx: 20,
        workspacePaths: [ws],
        toolCall: {
          name: "write_file",
          args: { Path: path.join(ws, "big1.ts"), Content: largeContent },
        },
      },
      { stateDir },
    );
    assert.equal(firstLarge.decision, "allow");

    // 2nd parallel large write_file in SAME step 20 -> deny!
    const secondLargeSameStep = await evaluatePreToolUse(
      {
        conversationId: "conv-lw-1",
        stepIdx: 20,
        workspacePaths: [ws],
        toolCall: {
          name: "write_file",
          args: { Path: path.join(ws, "big2.ts"), Content: largeContent },
        },
      },
      { stateDir },
    );
    assert.equal(secondLargeSameStep.decision, "deny");
    assert.match(secondLargeSameStep.reason ?? "", /apply_edits/);

    // Small edit_file in SAME step 20 after firstLarge -> deny!
    const smallAfterLargeSameStep = await evaluatePreToolUse(
      {
        conversationId: "conv-lw-1",
        stepIdx: 20,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "small.ts"), Target: "a", Replacement: "b" },
        },
      },
      { stateDir },
    );
    assert.equal(smallAfterLargeSameStep.decision, "deny");

    // Large write_file in NEXT step 21 (split across steps) -> allow!
    const splitNextStep = await evaluatePreToolUse(
      {
        conversationId: "conv-lw-1",
        stepIdx: 21,
        workspacePaths: [ws],
        toolCall: {
          name: "write_file",
          args: { Path: path.join(ws, "big3.ts"), Content: largeContent },
        },
      },
      { stateDir },
    );
    assert.equal(splitNextStep.decision, "allow");

    // Small edit_file followed by large write_file in SAME step 22 -> deny!
    const smallFirst = await evaluatePreToolUse(
      {
        conversationId: "conv-lw-2",
        stepIdx: 22,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "s.ts"), Target: "a", Replacement: "b" },
        },
      },
      { stateDir },
    );
    assert.equal(smallFirst.decision, "allow");

    const largeAfterSmallSameStep = await evaluatePreToolUse(
      {
        conversationId: "conv-lw-2",
        stepIdx: 22,
        workspacePaths: [ws],
        toolCall: {
          name: "write_file",
          args: { Path: path.join(ws, "big4.ts"), Content: largeContent },
        },
      },
      { stateDir },
    );
    assert.equal(largeAfterSmallSameStep.decision, "deny");

    // Transcript already containing 1 large write_file at step 30 -> 2nd edit at step 30 denied
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "create files" }),
        JSON.stringify({
          step_index: 30,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "write_file",
              args: { Path: path.join(ws, "t1.ts"), Content: largeContent },
            },
          ],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const secondViaTranscript = await evaluatePreToolUse(
      {
        conversationId: "conv-lw-3",
        stepIdx: 30,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "write_file",
          args: { Path: path.join(ws, "t2.ts"), Content: largeContent },
        },
      },
      { stateDir },
    );
    assert.equal(secondViaTranscript.decision, "deny");
  });

  it("detects DONE-status apply_edits errors via GENERIC steps and allows multi-step fallback recovery", async () => {
    const tmp = await makeTempDir("agy-pretool-fallback-");
    const stateDir = path.join(tmp, "state");
    const ws = path.join(tmp, "repo");
    await fs.mkdir(ws, { recursive: true });
    const transcriptPath = path.join(tmp, "transcript.jsonl");

    // PLANNER_RESPONSE status is DONE, but paired GENERIC step reports isError/Validation failed
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit files" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              id: "call-ae-1",
              name: "mcp_agy-fast_fast_apply_edits",
              args: { cwd: ws, edits: [] },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          tool_call_id: "call-ae-1",
          isError: true,
          content: "Validation failed (0 files modified): edits must be non-empty",
        }),
        // Fallback step 1 already executed
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "edit_file", args: { Path: path.join(ws, "a.ts") } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const ctx = inspectTranscriptForPreToolUse(
      await fs.readFile(transcriptPath, "utf8"),
      4,
    );
    assert.equal(ctx.applyEditsFailedRecently, true);

    // Step 4 (2nd consecutive fallback edit_file) -> MUST be allowed!
    const step4Fallback = await evaluatePreToolUse(
      {
        conversationId: "conv-fb-1",
        stepIdx: 4,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "b.ts"), Target: "x", Replacement: "y" },
        },
      },
      { stateDir },
    );
    assert.equal(step4Fallback.decision, "allow");

    // Append step 4 and check step 5 (3rd fallback write_file) -> still allowed!
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "edit_file", args: { Path: path.join(ws, "b.ts") } }],
      }) + "\n",
      "utf8",
    );
    const step5Fallback = await evaluatePreToolUse(
      {
        conversationId: "conv-fb-1",
        stepIdx: 5,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "write_file",
          args: { Path: path.join(ws, "c.ts"), Content: "export const c = 1;" },
        },
      },
      { stateDir },
    );
    assert.equal(step5Fallback.decision, "allow");

    // Once a NEW apply_edits succeeds, applyEditsFailedRecently resets
    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 6,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              id: "call-ae-2",
              name: "mcp_agy-fast_fast_apply_edits",
              args: { cwd: ws },
            },
          ],
        }),
        JSON.stringify({
          step_index: 7,
          type: "GENERIC",
          status: "DONE",
          tool_call_id: "call-ae-2",
          content: "Applied 1 edit to c.ts",
        }),
        JSON.stringify({
          step_index: 8,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "edit_file", args: { Path: path.join(ws, "d.ts") } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const afterRecoveryDeny = await evaluatePreToolUse(
      {
        conversationId: "conv-fb-1",
        stepIdx: 9,
        transcriptPath,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: path.join(ws, "e.ts"), Target: "x", Replacement: "y" },
        },
      },
      { stateDir },
    );
    assert.equal(afterRecoveryDeny.decision, "deny");
  });

  it("distinguishes cross-repo POSIX paths while still blocking same-repo POSIX edits", async () => {
    const tmp = await makeTempDir("agy-pretool-posix-");
    const stateDir = path.join(tmp, "state");

    // Different POSIX repos in same stepIdx -> allowed (not collapsed to "/")
    const repoA = await evaluatePreToolUse(
      {
        conversationId: "conv-posix-1",
        stepIdx: 5,
        workspacePaths: ["/home/alice/repoA"],
        toolCall: {
          name: "edit_file",
          args: { Path: "/home/alice/repoA/src/a.ts", Target: "a", Replacement: "b" },
        },
      },
      { stateDir },
    );
    assert.equal(repoA.decision, "allow");

    const repoB = await evaluatePreToolUse(
      {
        conversationId: "conv-posix-1",
        stepIdx: 5,
        workspacePaths: ["/home/alice/repoA"],
        toolCall: {
          name: "edit_file",
          args: { Path: "/home/alice/repoB/src/b.ts", Target: "c", Replacement: "d" },
        },
      },
      { stateDir },
    );
    assert.equal(repoB.decision, "allow");

    // Different /tmp dirs -> allowed
    const tmpB = await evaluatePreToolUse(
      {
        conversationId: "conv-posix-1",
        stepIdx: 5,
        workspacePaths: ["/home/alice/repoA"],
        toolCall: {
          name: "edit_file",
          args: { Path: "/tmp/other-proj/c.ts", Target: "e", Replacement: "f" },
        },
      },
      { stateDir },
    );
    assert.equal(tmpB.decision, "allow");

    // Same POSIX repo in same stepIdx -> denied
    const repoASecond = await evaluatePreToolUse(
      {
        conversationId: "conv-posix-1",
        stepIdx: 5,
        workspacePaths: ["/home/alice/repoA"],
        toolCall: {
          name: "edit_file",
          args: { Path: "/home/alice/repoA/test/a.test.ts", Target: "g", Replacement: "h" },
        },
      },
      { stateDir },
    );
    assert.equal(repoASecond.decision, "deny");
  });

  it("guards swarm(action='add') briefs missing --cli while exempting monitor/narrator and --cli briefs", async () => {
    const missing = await evaluatePreToolUse({
      toolCall: {
        name: "swarm",
        args: { action: "add", name: "worker-1", brief: "Edit src/foo.ts and run tests." },
      },
    });
    assert.equal(missing.decision, "deny");
    assert.match(missing.reason ?? "", /--cli/);

    const withCli = await evaluatePreToolUse({
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: "worker-1",
          brief: 'Own src/foo.ts. agy-fast CLI: agy-fast-mcp --cli search --path src --text "foo"',
        },
      },
    });
    assert.equal(withCli.decision, "allow");

    const monitor = await evaluatePreToolUse({
      toolCall: {
        name: "swarm",
        args: { action: "add", name: "monitor", brief: "Watch the board for stalls." },
      },
    });
    assert.equal(monitor.decision, "allow");

    const narrator = await evaluatePreToolUse({
      toolCall: {
        name: "swarm",
        args: { action: "add", name: "narrator", brief: "Summarize progress." },
      },
    });
    assert.equal(narrator.decision, "allow");

    const statusCall = await evaluatePreToolUse({
      toolCall: {
        name: "swarm",
        args: { action: "status" },
      },
    });
    assert.equal(statusCall.decision, "allow");
  });

  it("allows standalone or turn-separated 1-hunk edit_file when Antigravity passes GENERIC stepIdx = P + 1 (fb-f7eeb7, fb-5645c6)", async () => {
    const tmp = await makeTempDir("agy-pretool-owned-step-");
    const stateDir = path.join(tmp, "state");
    const ws = path.join(tmp, "repo");
    await fs.mkdir(ws, { recursive: true });
    const notesPath = path.join(ws, "NOTES.md");

    // 1. Standalone 1-hunk edit_file where PLANNER_RESPONSE (step_index: 92) is already written before PreToolUse runs at GENERIC stepIdx 93 (fb-f7eeb7)
    const standaloneTranscript = path.join(tmp, "standalone.jsonl");
    await fs.writeFile(
      standaloneTranscript,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "update notes" }),
        JSON.stringify({
          step_index: 90,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "mcp_agy-fast_fast_run_checks", args: { cwd: ws } }],
        }),
        JSON.stringify({
          step_index: 91,
          type: "GENERIC",
          status: "DONE",
          content: "Checks: 1/1 passed",
        }),
        JSON.stringify({
          step_index: 92,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "edit_file",
              args: { Path: JSON.stringify(notesPath), Target: "old", Replacement: "new" },
            },
          ],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const standaloneRes = await evaluatePreToolUse(
      {
        conversationId: "conv-owned-1",
        stepIdx: 93,
        transcriptPath: standaloneTranscript,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: notesPath, Target: "old", Replacement: "new" },
        },
      },
      { stateDir },
    );
    assert.equal(standaloneRes.decision, "allow");

    // 2. write_file earlier followed by read_file / run_checks, then single 1-hunk edit_file at step 22/23 (fb-5645c6)
    const afterWriteTranscript = path.join(tmp, "after-write.jsonl");
    await fs.writeFile(
      afterWriteTranscript,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "track notes" }),
        JSON.stringify({
          step_index: 9,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "write_file", args: { Path: JSON.stringify(notesPath), Content: "# Notes" } }],
        }),
        JSON.stringify({ step_index: 10, type: "GENERIC", status: "DONE", content: "OK" }),
        JSON.stringify({
          step_index: 20,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "mcp_agy-fast_fast_run_checks", args: { cwd: ws } }],
        }),
        JSON.stringify({ step_index: 21, type: "GENERIC", status: "DONE", content: "Checks: 1/1 passed" }),
        JSON.stringify({
          step_index: 22,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify(notesPath), Target: "old", Replacement: "new" } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const afterWriteRes = await evaluatePreToolUse(
      {
        conversationId: "conv-owned-2",
        stepIdx: 23,
        transcriptPath: afterWriteTranscript,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: notesPath, Target: "old", Replacement: "new" },
        },
      },
      { stateDir },
    );
    assert.equal(afterWriteRes.decision, "allow");

    // 3. Parallel edit_file calls in same PLANNER_RESPONSE (stepIdx 31 & 32 for step 30) MUST still be denied
    const parallelTranscript = path.join(tmp, "parallel.jsonl");
    await fs.writeFile(
      parallelTranscript,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit two" }),
        JSON.stringify({
          step_index: 30,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "edit_file", args: { Path: JSON.stringify(notesPath) } },
            { name: "edit_file", args: { Path: JSON.stringify(path.join(ws, "OTHER.md")) } },
          ],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const parallelFirst = await evaluatePreToolUse(
      {
        conversationId: "conv-owned-3",
        stepIdx: 31,
        transcriptPath: parallelTranscript,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: notesPath, Target: "a", Replacement: "b" },
        },
      },
      { stateDir },
    );
    assert.equal(parallelFirst.decision, "deny");

    // 4. Genuine back-to-back serial edit_file across separate PLANNER_RESPONSE steps with no reset MUST still be denied
    const serialTranscript = path.join(tmp, "serial.jsonl");
    await fs.writeFile(
      serialTranscript,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit serial" }),
        JSON.stringify({
          step_index: 40,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "write_file", args: { Path: JSON.stringify(path.join(ws, "A.md")) } }],
        }),
        JSON.stringify({ step_index: 41, type: "GENERIC", status: "DONE", content: "OK" }),
        JSON.stringify({
          step_index: 42,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify(notesPath) } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const serialDenied = await evaluatePreToolUse(
      {
        conversationId: "conv-owned-4",
        stepIdx: 43,
        transcriptPath: serialTranscript,
        workspacePaths: [ws],
        toolCall: {
          name: "edit_file",
          args: { Path: notesPath, Target: "a", Replacement: "b" },
        },
      },
      { stateDir },
    );
    assert.equal(serialDenied.decision, "deny");
  });
});
