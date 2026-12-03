import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeTranscriptLines } from "../src/utils/stop-analyzer.js";

function buildTurnTranscript(toolCalls: Array<Record<string, unknown>>): string {
  return [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "perform edits" }),
    ...toolCalls.map((tc, idx) =>
      JSON.stringify({
        step_index: idx + 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [tc],
      }),
    ),
  ].join("\n");
}

describe("analyzeTranscriptLines bypass:serial-edits artifact filtering", () => {
  it("does not trigger bypass:serial-edits for >=3 Antigravity artifact edits (paths and ArtifactMetadata)", () => {
    const raw = buildTurnTranscript([
      {
        name: "write_file",
        args: {
          Path: "C:\\Users\\PC\\.gemini\\antigravity\\brain\\conv-123\\design.html",
          ArtifactMetadata: { Summary: "Initial design", UserFacing: true, RequestFeedback: false },
        },
      },
      {
        name: "edit_file",
        args: {
          Path: JSON.stringify("C:\\Users\\PC\\.gemini\\antigravity\\brain\\conv-123\\design.html"),
        },
      },
      {
        name: "edit_file",
        args: {
          filePath: "/home/dev/.gemini/antigravity/brain/conv-123/design.html",
        },
      },
      {
        name: "write_file",
        args: {
          TargetFile: "/tmp/custom-artifact.md",
          artifactMetadata: { Summary: "Metadata-only detection", UserFacing: false, RequestFeedback: false },
        },
      },
    ]);

    const res = analyzeTranscriptLines(raw, {
      lastStepIndex: -1,
      sessionId: "conv-123",
      workspaceDir: "g:/AI/agy-fast",
    });

    assert.equal(
      res.events.some((e) => e.signature === "bypass:serial-edits"),
      false,
    );
  });

  it("triggers bypass:serial-edits for >=3 edits inside brain/<id>/scratch/", () => {
    const raw = buildTurnTranscript([
      {
        name: "write_file",
        args: {
          Path: "C:\\Users\\PC\\.gemini\\antigravity\\brain\\conv-123\\scratch\\helper.ts",
        },
      },
      {
        name: "edit_file",
        args: {
          Path: JSON.stringify("C:\\Users\\PC\\.gemini\\antigravity\\brain\\conv-123\\scratch\\helper.ts"),
        },
      },
      {
        name: "edit_file",
        args: {
          TargetFile: "/home/dev/.gemini/antigravity/brain/conv-123/scratch/helper.ts",
        },
      },
    ]);

    const res = analyzeTranscriptLines(raw, {
      lastStepIndex: -1,
      sessionId: "conv-123",
      workspaceDir: "g:/AI/agy-fast",
    });

    assert.deepEqual(
      res.events.map((e) => e.signature),
      ["bypass:serial-edits"],
    );
  });

  it("still triggers bypass:serial-edits for >=3 normal workspace edits without apply_edits", () => {
    const raw = buildTurnTranscript([
      {
        name: "edit_file",
        args: {
          Path: "g:\\AI\\agy-fast\\src\\a.ts",
        },
      },
      {
        name: "edit_file",
        args: {
          Path: JSON.stringify("g:\\AI\\agy-fast\\src\\b.ts"),
        },
      },
      {
        name: "write_file",
        args: {
          path: "g:/AI/agy-fast/src/c.ts",
        },
      },
    ]);

    const res = analyzeTranscriptLines(raw, {
      lastStepIndex: -1,
      sessionId: "conv-123",
      workspaceDir: "g:/AI/agy-fast",
    });

    assert.deepEqual(
      res.events.map((e) => e.signature),
      ["bypass:serial-edits"],
    );
  });

  it("does not count artifact edits toward the 3-edit threshold when mixed with <3 workspace edits", () => {
    const raw = buildTurnTranscript([
      {
        name: "edit_file",
        args: { Path: "g:\\AI\\agy-fast\\src\\a.ts" },
      },
      {
        name: "edit_file",
        args: { Path: "g:\\AI\\agy-fast\\src\\b.ts" },
      },
      {
        name: "write_file",
        args: {
          Path: "C:\\Users\\PC\\.gemini\\antigravity\\brain\\conv-123\\report.md",
        },
      },
      {
        name: "edit_file",
        args: {
          Path: "C:\\Users\\PC\\.gemini\\antigravity\\brain\\conv-123\\report.md",
        },
      },
    ]);

    const res = analyzeTranscriptLines(raw, {
      lastStepIndex: -1,
      sessionId: "conv-123",
      workspaceDir: "g:/AI/agy-fast",
    });

    assert.equal(
      res.events.some((e) => e.signature === "bypass:serial-edits"),
      false,
    );
  });

  it("does not trigger bypass:serial-edits on reactive edit->run_command->edit loops or failed/fallback edits", () => {
    const reactiveLoop = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "fix scratch scripts" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "write_file", args: { Path: "g:/repo/a.ts" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "node a.ts" } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "write_file", args: { Path: "g:/repo/b.ts" } }],
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "node b.ts" } }],
      }),
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "edit_file", args: { Path: "g:/repo/b.ts" } },
          { name: "run_command", args: { CommandLine: "node b.ts" } },
        ],
      }),
    ].join("\n");

    assert.equal(
      analyzeTranscriptLines(reactiveLoop, {
        lastStepIndex: -1,
        sessionId: "conv-reactive",
        workspaceDir: "g:/repo",
      }).events.some((e) => e.signature === "bypass:serial-edits"),
      false,
    );

    const retriedErrors = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        tool_calls: [{ name: "edit_file", args: { Path: "g:/repo/a.ts" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "CANCELED",
        tool_calls: [{ name: "edit_file", args: { Path: "g:/repo/a.ts" } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "edit_file", args: { Path: "g:/repo/a.ts" } }],
      }),
    ].join("\n");

    assert.equal(
      analyzeTranscriptLines(retriedErrors, {
        lastStepIndex: -1,
        sessionId: "conv-retry",
        workspaceDir: "g:/repo",
      }).events.some((e) => e.signature === "bypass:serial-edits"),
      false,
    );

    const failedApplyFallback = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        tool_calls: [{ name: "mcp_agy-fast_fast_apply_edits", args: { cwd: "g:/repo" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "edit_file", args: { Path: "g:/repo/a.ts" } },
          { name: "edit_file", args: { Path: "g:/repo/b.ts" } },
          { name: "write_file", args: { Path: "g:/repo/c.ts" } },
        ],
      }),
    ].join("\n");

    assert.equal(
      analyzeTranscriptLines(failedApplyFallback, {
        lastStepIndex: -1,
        sessionId: "conv-fallback",
        workspaceDir: "g:/repo",
      }).events.some((e) => e.signature === "bypass:serial-edits"),
      false,
    );
  });

  it("still treats string 'null'/'false' ArtifactMetadata as non-artifact and detects contiguous edit streaks", () => {
    const raw = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "edit_file", args: { Path: "g:/repo/a.ts", ArtifactMetadata: "null" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: "g:/repo/b.ts" } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "edit_file", args: { Path: "g:/repo/b.ts", artifactMetadata: "false" } },
          { name: "write_file", args: { Path: "g:/repo/c.ts" } },
        ],
      }),
    ].join("\n");

    const res = analyzeTranscriptLines(raw, {
      lastStepIndex: -1,
      sessionId: "conv-streak",
      workspaceDir: "g:/repo",
    });

    assert.deepEqual(
      res.events.map((e) => e.signature),
      ["bypass:serial-edits"],
    );
  });

  it("excludes CLI/IDE artifact brain paths and write_file Append: true from bypass:serial-edits", () => {
    const raw = buildTurnTranscript([
      {
        name: "write_file",
        args: {
          Path: "/home/dev/.gemini/antigravity-cli/brain/conv-cli/plan.md",
        },
      },
      {
        name: "edit_file",
        args: {
          Path: "/home/dev/.gemini/antigravity-ide/brain/conv-ide/walkthrough.md",
        },
      },
      {
        name: "write_file",
        args: {
          Path: "g:/repo/logs/run.log",
          Content: "line 1\n",
          Append: true,
        },
      },
      {
        name: "write_file",
        args: {
          Path: "g:/repo/logs/run.log",
          Content: "line 2\n",
          append: "true",
        },
      },
      {
        name: "write_file",
        args: {
          Path: "g:/repo/logs/run.log",
          Content: "line 3\n",
          Append: true,
        },
      },
    ]);

    const res = analyzeTranscriptLines(raw, {
      lastStepIndex: -1,
      sessionId: "conv-cli-ide-append",
      workspaceDir: "g:/repo",
    });

    assert.equal(
      res.events.some((e) => e.signature === "bypass:serial-edits"),
      false,
    );
  });
});

describe("analyzeTranscriptLines bypass:serial-commands non-batchable filtering", () => {
  it("excludes async WaitMsBeforeAsync<=500 and >150s NotificationTimeoutSeconds commands", () => {
    const asyncBg = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "run bg" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "npm run dev", WaitMsBeforeAsync: 500 } },
          { name: "run_command", args: { CommandLine: "npm run watch", WaitMsBeforeAsync: "500" } },
        ],
      }),
    ].join("\n");

    assert.equal(
      analyzeTranscriptLines(asyncBg, {
        lastStepIndex: -1,
        sessionId: "conv-async-bg",
        workspaceDir: "g:/repo",
      }).events.some((e) => e.signature === "bypass:serial-commands"),
      false,
    );

    const longMixed = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "run long and short" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: "./gradlew test", WaitMsBeforeAsync: 10000, NotificationTimeoutSeconds: 300 },
          },
          {
            name: "run_command",
            args: { CommandLine: "git status", WaitMsBeforeAsync: 10000 },
          },
        ],
      }),
    ].join("\n");

    assert.equal(
      analyzeTranscriptLines(longMixed, {
        lastStepIndex: -1,
        sessionId: "conv-long-mixed",
        workspaceDir: "g:/repo",
      }).events.some((e) => e.signature === "bypass:serial-commands"),
      false,
    );
  });

  it("triggers bypass:serial-commands when >=2 parallel blocking run_command calls are batchable", () => {
    const raw = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "verify" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: ".\\scripts\\visk-reload.ps1 -Action reload", WaitMsBeforeAsync: "10000" },
          },
          {
            name: "run_command",
            args: { CommandLine: ".\\scripts\\visk-reload.ps1 -Action input", WaitMsBeforeAsync: 10000, NotificationTimeoutSeconds: 60 },
          },
        ],
      }),
    ].join("\n");

    const res = analyzeTranscriptLines(raw, {
      lastStepIndex: -1,
      sessionId: "conv-parallel-ps",
      workspaceDir: "e:/repo",
    });

    assert.deepEqual(
      res.events.map((e) => e.signature),
      ["bypass:serial-commands"],
    );
  });

  it("ignores ERROR and CANCELED steps for bypass:serial-commands", () => {
    const failedSteps = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "run two" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "git status", WaitMsBeforeAsync: 5000 } },
          { name: "run_command", args: { CommandLine: "git diff", WaitMsBeforeAsync: 5000 } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "CANCELED",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "npm test", WaitMsBeforeAsync: 10000 } },
          { name: "run_command", args: { CommandLine: "npm run lint", WaitMsBeforeAsync: 10000 } },
        ],
      }),
    ].join("\n");

    const res = analyzeTranscriptLines(failedSteps, {
      lastStepIndex: -1,
      sessionId: "conv-failed-cmds",
      workspaceDir: "e:/repo",
    });

    assert.equal(
      res.events.some((e) => e.signature === "bypass:serial-commands"),
      false,
    );
  });

  it("excludes IsDaemon variants, stringified >150s timeouts, and sequential single-command steps", () => {
    const daemonAndLong = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "start services" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "npm run dev", IsDaemon: true } },
          { name: "run_command", args: { CommandLine: "npm run api", isDaemon: "true" } },
          { name: "run_command", args: { CommandLine: "git status", WaitMsBeforeAsync: 10000 } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: "ffmpeg -i in.mp4 out.mp4",
              WaitMsBeforeAsync: 10000,
              NotificationTimeoutSeconds: JSON.stringify("300"),
            },
          },
          { name: "run_command", args: { CommandLine: "git diff --stat", WaitMsBeforeAsync: 5000 } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "ls -la", WaitMsBeforeAsync: 5000 } }],
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "pwd", WaitMsBeforeAsync: 5000 } }],
      }),
    ].join("\n");

    const res = analyzeTranscriptLines(daemonAndLong, {
      lastStepIndex: -1,
      sessionId: "conv-daemon-seq",
      workspaceDir: "g:/repo",
    });

    assert.equal(
      res.events.some((e) => e.signature === "bypass:serial-commands"),
      false,
    );
  });
});

describe("analyzeTranscriptLines bypass:parallel-duplicate:apply_edits cwd packing", () => {
  it("triggers for nested or same-workspace parallel apply_edits calls (eager and lazy)", () => {
    const nestedEager = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit services" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "mcp_agy-fast_fast_apply_edits",
            args: { cwd: JSON.stringify("g:\\AI\\KIPMC\\KipMc Discord Bot\\services\\advertising") },
          },
          {
            name: "mcp_agy-fast_fast_apply_edits",
            args: { cwd: JSON.stringify("g:\\AI\\KIPMC\\KipMc Discord Bot") },
          },
        ],
      }),
    ].join("\n");

    const nestedRes = analyzeTranscriptLines(nestedEager, {
      lastStepIndex: -1,
      sessionId: "conv-nested-apply",
      workspaceDir: "g:/AI/KIPMC/KipMc Discord Bot",
    });
    assert.deepEqual(
      nestedRes.events.map((e) => e.signature),
      ["bypass:parallel-duplicate:apply_edits"],
    );

    const lazySiblingSubdirs = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit packages" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "call_mcp_tool",
            args: {
              ServerName: '"agy-fast_fast"',
              ToolName: '"apply_edits"',
              Arguments: JSON.stringify({ cwd: "/repo/packages/a" }),
            },
          },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: '"agy-fast_fast"',
              ToolName: '"apply_edits"',
              Arguments: JSON.stringify({ cwd: "/repo/packages/b" }),
            },
          },
        ],
      }),
    ].join("\n");

    const lazyRes = analyzeTranscriptLines(lazySiblingSubdirs, {
      lastStepIndex: -1,
      sessionId: "conv-lazy-apply",
      workspaceDir: "/repo",
    });
    assert.deepEqual(
      lazyRes.events.map((e) => e.signature),
      ["bypass:parallel-duplicate:apply_edits"],
    );
  });

  it("does not trigger for genuinely disjoint external cwd roots in parallel apply_edits", () => {
    const disjointRoots = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit client and server" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "mcp_agy-fast_fast_apply_edits",
            args: { cwd: "E:\\Minecraft\\visk-26.3" },
          },
          {
            name: "mcp_agy-fast_fast_apply_edits",
            args: { cwd: "C:\\Users\\PC\\Downloads\\Server\\NEW" },
          },
        ],
      }),
    ].join("\n");

    const res = analyzeTranscriptLines(disjointRoots, {
      lastStepIndex: -1,
      sessionId: "conv-disjoint-apply",
      workspaceDir: "E:/Minecraft/visk-26.3",
    });

    assert.equal(
      res.events.some((e) => e.signature === "bypass:parallel-duplicate:apply_edits"),
      false,
    );
  });
});

describe("analyzeTranscriptLines swarm and custom subagent MCP/CLI guards", () => {
  it("flags swarm add missing --cli and ignores monitor/narrator or briefed workers", () => {
    const raw = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "run swarm" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "swarm",
            args: { action: "add", name: "monitor", brief: "watch the board" },
          },
          {
            name: "swarm",
            args: {
              action: "add",
              name: "worker-ok",
              brief: "Own src/foo.ts. Use agy-fast-mcp --cli search --path src --text foo",
            },
          },
          {
            name: "swarm",
            args: {
              action: "add",
              name: "worker-miss",
              brief: "Own src/bar.ts and edit it.",
            },
          },
        ],
      }),
    ].join("\n");

    const res = analyzeTranscriptLines(raw, {
      lastStepIndex: -1,
      sessionId: "conv-swarm-brief",
      workspaceDir: "g:/AI/agy-fast",
    });
    assert.equal(
      res.events.some((e) => e.signature === "bypass:swarm-missing-cli"),
      true,
    );

    const okOnly = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "run swarm" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "swarm",
            args: {
              action: "add",
              name: "worker-cli",
              brief: 'Use node "dist/mcp-server.mjs" --cli check --compact "npm test"',
            },
          },
        ],
      }),
    ].join("\n");
    const okRes = analyzeTranscriptLines(okOnly, {
      lastStepIndex: -1,
      sessionId: "conv-swarm-ok",
    });
    assert.equal(
      okRes.events.some((e) => e.signature === "bypass:swarm-missing-cli"),
      false,
    );
  });

  it("flags define_subagent when EnableMCPTools is omitted or false", () => {
    const raw = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "define subagent" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "define_subagent",
            args: { Name: "auditor", EnableMCPTools: false },
          },
          {
            name: "define_subagent",
            args: { Name: "fixer", EnableMCPTools: true },
          },
        ],
      }),
    ].join("\n");

    const res = analyzeTranscriptLines(raw, {
      lastStepIndex: -1,
      sessionId: "conv-define-subagent",
    });
    assert.equal(
      res.events.some((e) => e.signature === "bypass:subagent-missing-mcp"),
      true,
    );
  });
});
