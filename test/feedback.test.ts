import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runAgyFastCli } from "../src/cli-runner.js";
import { runFeedbackCli } from "../src/utils/feedback-cli.js";
import {
  addQualitativeIdea,
  dismissFeedbackItem,
  formatSessionStartFeedbackDigest,
  getFeedbackMarkdownPath,
  getFeedbackStorePath,
  isSurfacedItem,
  listFeedbackItems,
  readFeedbackStore,
  recordFeedbackEvents,
  resolveFeedbackItem,
  sanitizeDetail,
} from "../src/utils/feedback-store.js";
import { analyzeTranscriptLines } from "../src/utils/stop-analyzer.js";
import { createMcpTelemetryObserver } from "../src/utils/telemetry.js";

const STOP_HOOK_SCRIPT = path.resolve(process.cwd(), "dist", "session-stop.mjs");

function makeCaptureStream(): { stream: Writable; output: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      cb();
    },
  });
  return { stream, output: () => chunks.join("") };
}

function runStopHook(
  stdinPayload: Record<string, unknown>,
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STOP_HOOK_SCRIPT], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(stdinPayload));
  });
}

describe("agy-fast evolution feedback system", () => {
  let tmpRepo = "";

  beforeEach(async () => {
    tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-feedback-test-"));
  });

  afterEach(async () => {
    if (tmpRepo) {
      await fs.rm(tmpRepo, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("enforces immediate vs recurring thresholds, dismissed memory, and regression auto-reopen", async () => {
    // 1. Soft friction on session 1 stays hidden (watching)
    await recordFeedbackEvents(tmpRepo, [
      {
        signature: "mcp:batch_search:spill",
        category: "spill",
        severity: "medium",
        title: "batch_search frequently spilling",
        summary: "Hit 8.8 KB cap",
        workspace: "/work/my-app",
        sessionId: "sess-1",
        tool: "batch_search",
        detail: "spilled 14KB",
        at: "2026-01-01T10:00:00.000Z",
      },
    ]);

    let listed = await listFeedbackItems(tmpRepo, { includeAll: true });
    assert.equal(listed.surfaced.length, 0);
    assert.equal(listed.watching.length, 1);

    // 2. Same session again still stays hidden (sessionCount === 1)
    await recordFeedbackEvents(tmpRepo, [
      {
        signature: "mcp:batch_search:spill",
        category: "spill",
        severity: "medium",
        title: "batch_search frequently spilling",
        summary: "Hit 8.8 KB cap",
        workspace: "/work/my-app",
        sessionId: "sess-1",
        tool: "batch_search",
        detail: "spilled 18KB",
        at: "2026-01-01T10:05:00.000Z",
      },
    ]);
    listed = await listFeedbackItems(tmpRepo, { includeAll: true });
    assert.equal(listed.surfaced.length, 0);
    assert.equal(listed.watching[0]!.count, 2);
    assert.equal(listed.watching[0]!.sessionCount, 1);

    // 3. Second distinct session crosses threshold and surfaces into feedback.md
    await recordFeedbackEvents(tmpRepo, [
      {
        signature: "mcp:batch_search:spill",
        category: "spill",
        severity: "medium",
        title: "batch_search frequently spilling",
        summary: "Hit 8.8 KB cap",
        workspace: "/work/other-repo",
        sessionId: "sess-2",
        tool: "batch_search",
        detail: "spilled 22KB",
        at: "2026-01-02T10:00:00.000Z",
      },
    ]);
    listed = await listFeedbackItems(tmpRepo, { includeAll: true });
    assert.equal(listed.surfaced.length, 1);
    const spillId = listed.surfaced[0]!.id;
    let md = await fs.readFile(getFeedbackMarkdownPath(tmpRepo), "utf8");
    assert.match(md, /## Recurring Friction/);
    assert.match(md, new RegExp(spillId));

    // 4. Dismissed item is permanently silenced on future hits
    const dis = await dismissFeedbackItem(tmpRepo, spillId, "expected on huge logs");
    assert.equal(dis.ok, true);
    const recAfterDismiss = await recordFeedbackEvents(tmpRepo, [
      {
        signature: "mcp:batch_search:spill",
        category: "spill",
        severity: "medium",
        title: "batch_search frequently spilling",
        summary: "Hit 8.8 KB cap",
        workspace: "/work/third-repo",
        sessionId: "sess-3",
        tool: "batch_search",
        detail: "spilled 30KB",
        at: "2026-01-03T10:00:00.000Z",
      },
    ]);
    assert.equal(recAfterDismiss.ignoredDismissed, 1);
    assert.equal(recAfterDismiss.recorded, 0);
    listed = await listFeedbackItems(tmpRepo, { includeAll: true });
    assert.equal(listed.surfaced.length, 0);
    assert.equal(listed.dismissed.length, 1);

    // 5. High-severity item surfaces immediately, resolves, and auto-reopens on regression
    await recordFeedbackEvents(tmpRepo, [
      {
        signature: "mcp:apply_edits:target-not-found",
        category: "edit_mismatch",
        severity: "high",
        title: "apply_edits target text mismatch",
        summary: "target text not found",
        workspace: "C:\\Users\\dev\\secret-app",
        sessionId: "sess-4",
        tool: "apply_edits",
        detail: "Failed in C:\\Users\\dev\\secret-app\\src\\a.ts with Bearer tok12345",
        at: "2026-01-04T10:00:00.000Z",
      },
    ]);
    listed = await listFeedbackItems(tmpRepo, { includeAll: true });
    assert.equal(listed.surfaced.length, 1);
    const editItem = listed.surfaced[0]!;
    assert.equal(isSurfacedItem(editItem), true);
    assert.doesNotMatch(editItem.evidence[0]!.detail, /Users\\dev/);
    assert.doesNotMatch(editItem.evidence[0]!.detail, /tok12345/);

    const resolved = await resolveFeedbackItem(tmpRepo, editItem.id, "abc1234");
    assert.equal(resolved.ok, true);
    listed = await listFeedbackItems(tmpRepo, { includeAll: true });
    assert.equal(listed.surfaced.length, 0);
    assert.equal(listed.resolved.length, 1);

    // Trigger again after resolvedAt -> auto-reopens as REGRESSION
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const reopened = await recordFeedbackEvents(tmpRepo, [
      {
        signature: "mcp:apply_edits:target-not-found",
        category: "edit_mismatch",
        severity: "high",
        title: "apply_edits target text mismatch",
        summary: "target text not found",
        workspace: "app-two",
        sessionId: "sess-5",
        tool: "apply_edits",
        detail: "recurred",
        at: futureIso,
      },
    ]);
    assert.equal(reopened.reopened, 1);
    md = await fs.readFile(getFeedbackMarkdownPath(tmpRepo), "utf8");
    assert.match(md, /## Regressions/);
    assert.match(md, /abc1234/);
  });

  it("sanitizes paths and secrets in details", () => {
    const cleaned = sanitizeDetail(
      "Error at C:\\Users\\alice\\repo\\secret.ts with sk-abcdefghijklmnop and Bearer xyz123",
    );
    assert.doesNotMatch(cleaned, /alice/);
    assert.doesNotMatch(cleaned, /sk-abcdefgh/);
    assert.doesNotMatch(cleaned, /xyz123/);
    assert.match(cleaned, /<path\/\*\.ts>/);
    assert.match(cleaned, /<redacted>/);
  });

  it("observes MCP tool calls with zero disk writes on clean calls and captures real friction", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "mcp-sess-1",
    });

    // Clean call -> no store file created
    observer.observe({
      tool: "batch_search",
      rawArgs: {
        queries: [
          { type: "text", pattern: "foo" },
          { type: "text", pattern: "bar" },
        ],
      },
      workspaceDir: "/work/clean-app",
      result: { text: "ok", isError: false },
      durationMs: 42,
    });
    await observer.flush();
    await assert.rejects(fs.stat(getFeedbackStorePath(tmpRepo)));

    // Unsupported outline extension (.prisma) + apply_edits mismatch
    observer.observe({
      tool: "quick_outline",
      rawArgs: { paths: ["prisma/schema.prisma", "src/index.ts"] },
      workspaceDir: "/work/clean-app",
      result: { text: "# prisma/schema.prisma", isError: false },
      durationMs: 12,
    });
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [] },
      workspaceDir: "/work/clean-app",
      result: { text: "src/a.ts hunk #1: target text not found.", isError: true },
      durationMs: 15,
    });
    await observer.flush();

    const store = await readFeedbackStore(tmpRepo);
    assert.ok(store.items["mcp:outline:unsupported-ext:.prisma"]);
    assert.ok(store.items["mcp:apply_edits:target-not-found"]);
    assert.equal(isSurfacedItem(store.items["mcp:outline:unsupported-ext:.prisma"]!), false);
    assert.equal(store.items["mcp:apply_edits:target-not-found"]!.severity, "medium");
    assert.equal(isSurfacedItem(store.items["mcp:apply_edits:target-not-found"]!), false);
  });

  it("keeps apply_edits target-not-found in watching on 1 session and surfaces after 2nd session", async () => {
    const observer1 = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "edit-mismatch-sess-1",
    });
    observer1.observe({
      tool: "apply_edits",
      rawArgs: { edits: [] },
      workspaceDir: "/work/app-a",
      result: { text: "src/a.ts hunk #1: target text not found.", isError: true },
      durationMs: 12,
    });
    await observer1.flush();

    let store = await readFeedbackStore(tmpRepo);
    let item = store.items["mcp:apply_edits:target-not-found"];
    assert.ok(item);
    assert.equal(item.severity, "medium");
    assert.equal(isSurfacedItem(item), false);

    const observer2 = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "edit-mismatch-sess-2",
    });
    observer2.observe({
      tool: "apply_edits",
      rawArgs: { edits: [] },
      workspaceDir: "/work/app-b",
      result: { text: "src/b.ts hunk #1: target text not found.", isError: true },
      durationMs: 14,
    });
    await observer2.flush();

    store = await readFeedbackStore(tmpRepo);
    item = store.items["mcp:apply_edits:target-not-found"];
    assert.ok(item);
    assert.equal(item.sessionCount, 2);
    assert.equal(isSurfacedItem(item), true);
  });

  it("does not emit mcp:batch_search:batch-one for single-query batch_search", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "batch-search-single-1",
    });
    observer.observe({
      tool: "batch_search",
      rawArgs: { queries: [{ type: "text", pattern: "foo" }] },
      workspaceDir: "/work/clean-app",
      result: { text: "ok", isError: false },
      durationMs: 25,
    });
    await observer.flush();

    await assert.rejects(fs.stat(getFeedbackStorePath(tmpRepo)));
  });

  it("suppresses mcp:run_checks:batch-one for explicit shell overrides or failures", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "run-checks-single-override-1",
    });
    observer.observe({
      tool: "run_checks",
      rawArgs: {
        shell: "powershell",
        commands: [{ command: "Write-Output ok" }],
      },
      workspaceDir: "/work/clean-app",
      result: { text: "Checks: 1/1 passed (wall: 45ms)\n- [PASS 40ms] check", isError: false },
      durationMs: 50,
    });
    observer.observe({
      tool: "run_checks",
      rawArgs: {
        commands: [{ command: "npm test" }],
      },
      workspaceDir: "/work/clean-app",
      result: { text: "Checks: 0/1 passed, 1 failed (wall: 200ms)\n\n## [FAIL (exit 1) 195ms] test", isError: false },
      durationMs: 210,
    });
    await observer.flush();

    await assert.rejects(fs.stat(getFeedbackStorePath(tmpRepo)));
  });

  it("classifies missing/relative cwd host guard errors as low-severity mcp:missing-cwd bypass", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "mcp-missing-cwd-1",
    });

    observer.observe({
      tool: "batch_search",
      rawArgs: { queries: [{ type: "text", pattern: "foo" }] },
      workspaceDir: "/work/clean-app",
      result: {
        text: "'cwd' is required because this host did not report a workspace root via MCP roots/list.",
        isError: true,
      },
      durationMs: 5,
    });
    await observer.flush();

    const store = await readFeedbackStore(tmpRepo);
    const item = store.items["mcp:missing-cwd"];
    assert.ok(item, "Expected mcp:missing-cwd item in store");
    assert.equal(store.items["mcp:batch_search:tool-error"], undefined);
    assert.equal(item.category, "bypass");
    assert.equal(item.severity, "low");
    assert.equal(isSurfacedItem(item), false);
  });

  it("triggers bypass:serial-commands only for >=2 parallel non-daemon run_command calls in 1 step", () => {
    // 1. 3 run_command calls interleaved with edit_file steps -> does NOT trigger
    const interleaved = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "fix and test" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] }),
      JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
    ].join("\n");
    const interleavedRes = analyzeTranscriptLines(interleaved, {
      lastStepIndex: -1,
      sessionId: "conv-interleaved",
      workspaceDir: "/work/demo",
    });
    assert.equal(
      interleavedRes.events.some((e) => e.signature === "bypass:serial-commands"),
      false,
    );

    // 2. Parallel run_command calls with IsDaemon: true -> does NOT trigger
    const daemons = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "start daemons" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "run_command", args: { IsDaemon: true } },
          { name: "run_command", args: { IsDaemon: true } },
        ],
      }),
    ].join("\n");
    const daemonsRes = analyzeTranscriptLines(daemons, {
      lastStepIndex: -1,
      sessionId: "conv-daemons",
      workspaceDir: "/work/demo",
    });
    assert.equal(
      daemonsRes.events.some((e) => e.signature === "bypass:serial-commands"),
      false,
    );

    // 3. 2 parallel non-daemon run_command calls in 1 step -> DOES trigger
    const parallel = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "run checks" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command" }, { name: "run_command" }],
      }),
    ].join("\n");
    const parallelRes = analyzeTranscriptLines(parallel, {
      lastStepIndex: -1,
      sessionId: "conv-parallel",
      workspaceDir: "/work/demo",
    });
    const parallelEvent = parallelRes.events.find(
      (e) => e.signature === "bypass:serial-commands",
    );
    assert.ok(parallelEvent, "Expected bypass:serial-commands for 2 parallel calls");
    assert.equal(parallelEvent.title, "Parallel run_command calls bypassed run_checks");
    assert.equal(parallelEvent.detail, "2 parallel run_command calls in 1 step");

    // 4. 5 sequential 1-per-step run_command calls across separate steps -> does NOT trigger
    const sequential = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "debug step by step" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
      JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
    ].join("\n");
    const sequentialRes = analyzeTranscriptLines(sequential, {
      lastStepIndex: -1,
      sessionId: "conv-sequential",
      workspaceDir: "/work/demo",
    });
    assert.equal(
      sequentialRes.events.some((e) => e.signature === "bypass:serial-commands"),
      false,
    );
  });

  it("detects transcript bypasses incrementally via Stop hook without double-counting", async () => {
    // 1. Verify hooks.json Stop command has no forbidden cross-shell metacharacters
    const hooksConfig = JSON.parse(
      await fs.readFile(path.resolve(process.cwd(), "hooks.json"), "utf8"),
    ) as {
      "agy-fast-feedback": { Stop: Array<{ command: string }> };
    };
    const stopCmd = hooksConfig["agy-fast-feedback"].Stop[0]!.command;
    assert.doesNotMatch(stopCmd, /[$%!<>|&`\\]/);

    // 2. Unit test analyzeTranscriptLines
    const transcriptLines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit files" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "edit_file" }, { name: "edit_file" }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "write_file" }],
      }),
      JSON.stringify({ step_index: 3, type: "USER_INPUT", content: "search" }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "mcp_agy-fast_fast_batch_search" },
          {
            name: "call_mcp_tool",
            args: { ServerName: '"agy-fast_fast"', ToolName: '"batch_search"' },
          },
        ],
      }),
    ].join("\n");

    const parsed = analyzeTranscriptLines(transcriptLines, {
      lastStepIndex: -1,
      sessionId: "conv-1",
      workspaceDir: "/work/demo",
    });
    assert.equal(parsed.maxStepIndex, 4);
    assert.deepEqual(
      parsed.events.map((e) => e.signature).sort(),
      ["bypass:parallel-duplicate:batch_search", "bypass:serial-edits"],
    );

    // 3. End-to-end bundled dist/session-stop.mjs test across two sessions
    const transcriptFile = path.join(tmpRepo, "transcript.jsonl");
    await fs.writeFile(transcriptFile, `${transcriptLines}\n`, "utf8");

    const hookEnv = {
      AGY_FAST_FEEDBACK: "on",
      AGY_FAST_FEEDBACK_REPO: tmpRepo,
    };

    const run1 = await runStopHook(
      {
        conversationId: "conv-1",
        transcriptPath: transcriptFile,
        cwd: "/work/demo-a",
      },
      hookEnv,
    );
    assert.equal(run1.code, 0);
    assert.equal(run1.stdout.trim(), "{}");

    // Re-running on same conversationId with no new steps does not double-count
    const run1Repeat = await runStopHook(
      {
        conversationId: "conv-1",
        transcriptPath: transcriptFile,
        cwd: "/work/demo-a",
      },
      hookEnv,
    );
    assert.equal(run1Repeat.code, 0);
    let store = await readFeedbackStore(tmpRepo);
    assert.equal(store.items["bypass:serial-edits"]?.count, 1);
    assert.equal(store.items["bypass:serial-edits"]?.sessionCount, 1);

    // Second conversation surfaces the recurring bypass
    const run2 = await runStopHook(
      {
        conversationId: "conv-2",
        transcriptPath: transcriptFile,
        cwd: "/work/demo-b",
      },
      hookEnv,
    );
    assert.equal(run2.code, 0);
    store = await readFeedbackStore(tmpRepo);
    assert.equal(store.items["bypass:serial-edits"]?.sessionCount, 2);
    assert.equal(isSurfacedItem(store.items["bypass:serial-edits"]!), true);
  });

  it("injects SessionStart evolution digest only inside feedback repo and only when surfaced items exist", async () => {
    const otherWs = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-other-ws-"));
    try {
      // 0 surfaced items -> null even inside repo
      assert.equal(await formatSessionStartFeedbackDigest(tmpRepo, tmpRepo), null);

      await addQualitativeIdea(tmpRepo, {
        title: "Add TOML outline support",
        summary: "Cargo.toml and pyproject.toml benefit from section outlines",
        suggestedAction: "Add .toml parser in read-slices.ts",
        workspace: "rust-service",
      });

      // Silent in other workspaces
      assert.equal(await formatSessionStartFeedbackDigest(tmpRepo, otherWs), null);

      // Active inside feedback repo
      const digest = await formatSessionStartFeedbackDigest(tmpRepo, tmpRepo);
      assert.ok(digest);
      assert.match(digest, /\[agy-fast evolution\] 1 surfaced item/);
      assert.match(digest, /run \/evolve/);
    } finally {
      await fs.rm(otherWs, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("supports --cli feedback add/list/status/dismiss/resolve/render", async () => {
    const runCli = async (args: string[]) => {
      const out = makeCaptureStream();
      const err = makeCaptureStream();
      const prevFlag = process.env.AGY_FAST_FEEDBACK;
      const prevRepo = process.env.AGY_FAST_FEEDBACK_REPO;
      process.env.AGY_FAST_FEEDBACK = "on";
      process.env.AGY_FAST_FEEDBACK_REPO = tmpRepo;
      try {
        const code = await runAgyFastCli(["feedback", ...args], {
          stdout: out.stream,
          stderr: err.stream,
          cwd: tmpRepo,
        });
        return { code, stdout: out.output(), stderr: err.output() };
      } finally {
        if (prevFlag === undefined) delete process.env.AGY_FAST_FEEDBACK;
        else process.env.AGY_FAST_FEEDBACK = prevFlag;
        if (prevRepo === undefined) delete process.env.AGY_FAST_FEEDBACK_REPO;
        else process.env.AGY_FAST_FEEDBACK_REPO = prevRepo;
      }
    };

    const addRes = await runCli([
      "add",
      "--title",
      "Support Kotlin property outlines",
      "--summary",
      "Top-level val/var declarations were skipped",
      "--action",
      "Extend extractCLikeSymbols for Kotlin val/var",
    ]);
    assert.equal(addRes.code, 0, addRes.stderr);
    assert.match(addRes.stdout, /Added idea fb-/);

    const listRes = await runCli(["list"]);
    assert.equal(listRes.code, 0);
    assert.match(listRes.stdout, /Support Kotlin property outlines/);

    const idMatch = /(fb-[a-f0-9]{6})/.exec(addRes.stdout);
    assert.ok(idMatch);
    const id = idMatch[1]!;

    const statusRes = await runCli(["status"]);
    assert.equal(statusRes.code, 0);
    assert.match(statusRes.stdout, /Surfaced open : 1/);

    const dismissRes = await runCli([
      "dismiss",
      id,
      "--reason",
      "not needed right now",
    ]);
    assert.equal(dismissRes.code, 0);
    assert.match(dismissRes.stdout, /Dismissed/);

    // Re-adding same title respects dismissed memory
    const reAddRes = await runCli([
      "add",
      "--title",
      "Support Kotlin property outlines",
      "--summary",
      "Trying again",
    ]);
    assert.equal(reAddRes.code, 0);
    assert.match(reAddRes.stdout, /Skipped/);

    const renderRes = await runCli(["render"]);
    assert.equal(renderRes.code, 0);
    assert.match(renderRes.stdout, /0 surfaced item/);
  });

  it("runs a 1-shot hands-on reflection on heavy sessions, captures agy-fast-idea blocks, and never loops", async () => {
    const hookEnv = {
      AGY_FAST_FEEDBACK: "on",
      AGY_FAST_FEEDBACK_REPO: tmpRepo,
    };
    const otherWs = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-reflect-ws-"));
    try {
      const transcriptFile = path.join(otherWs, "transcript.jsonl");

      // 1. Light session (1 call, no friction) -> stays silent
      const lightLines = [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "quick check" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "mcp_agy-fast_fast_batch_search" }],
        }),
      ].join("\n");
      await fs.writeFile(transcriptFile, `${lightLines}\n`, "utf8");
      const lightRun = await runStopHook(
        {
          conversationId: "conv-light",
          transcriptPath: transcriptFile,
          cwd: otherWs,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: false,
        },
        hookEnv,
      );
      assert.equal(lightRun.code, 0);
      assert.equal(lightRun.stdout.trim(), "{}");

      // 2. Heavy session (>=4 agy-fast calls) inside feedback repo itself -> stays silent
      const heavyLines = [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "big refactor" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "mcp_agy-fast_fast_batch_search" }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "mcp_agy-fast_fast_quick_outline" }],
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "mcp_agy-fast_fast_apply_edits" }],
        }),
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "mcp_agy-fast_fast_run_checks" }],
        }),
      ].join("\n");
      await fs.writeFile(transcriptFile, `${heavyLines}\n`, "utf8");

      const selfRepoRun = await runStopHook(
        {
          conversationId: "conv-self-repo",
          transcriptPath: transcriptFile,
          cwd: tmpRepo,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: false,
        },
        hookEnv,
      );
      assert.equal(selfRepoRun.stdout.trim(), "{}");

      // 3. Heavy session in another workspace -> returns decision: "continue" ONCE
      const reflectAsk = await runStopHook(
        {
          conversationId: "conv-heavy",
          transcriptPath: transcriptFile,
          cwd: otherWs,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: false,
        },
        hookEnv,
      );
      assert.equal(reflectAsk.code, 0);
      const parsedAsk = JSON.parse(reflectAsk.stdout) as { decision?: string; reason?: string };
      assert.equal(parsedAsk.decision, "continue");
      assert.match(parsedAsk.reason ?? "", /agy-fast-idea/);

      // 4. Agent responds with ```agy-fast-idea``` block -> Stop harvests it and stops cleanly
      const ideaReply = JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        content: [
          "```agy-fast-idea",
          JSON.stringify({
            title: "Add excludeGlob to batch_search",
            summary: "Had to manually filter generated dist/ files across 4 search queries.",
            action: "Add optional excludeGlob parameter to batch_search queries.",
          }),
          "```",
        ].join("\n"),
      });
      await fs.appendFile(transcriptFile, `${ideaReply}\n`, "utf8");

      const reflectHarvest = await runStopHook(
        {
          conversationId: "conv-heavy",
          transcriptPath: transcriptFile,
          cwd: otherWs,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: true,
        },
        hookEnv,
      );
      assert.equal(reflectHarvest.code, 0);
      assert.equal(reflectHarvest.stdout.trim(), "{}");

      const store = await readFeedbackStore(tmpRepo);
      const idea = store.items["idea:add-excludeglob-to-batch-search"];
      assert.ok(idea, "Expected harvested creative idea in store");
      assert.equal(isSurfacedItem(idea), true);
      assert.match(idea.suggestedAction ?? "", /excludeGlob/);

      const md = await fs.readFile(getFeedbackMarkdownPath(tmpRepo), "utf8");
      assert.match(md, /Add excludeGlob to batch_search/);

      // 5. Subsequent turn in the same conversation NEVER asks to reflect a second time
      await fs.appendFile(
        transcriptFile,
        `${JSON.stringify({ step_index: 6, type: "USER_INPUT", content: "thanks" })}\n`,
        "utf8",
      );
      const noRepeat = await runStopHook(
        {
          conversationId: "conv-heavy",
          transcriptPath: transcriptFile,
          cwd: otherWs,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: false,
        },
        hookEnv,
      );
      assert.equal(noRepeat.stdout.trim(), "{}");
    } finally {
      await fs.rm(otherWs, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("classifies apply_edits 'matched N times' as medium ambiguous-target instead of high error", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "ambig-times-1",
    });

    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [] },
      workspaceDir: "/work/demo",
      result: {
        text: "src/app.ts hunk #1: target matched 3 times (lines 10, 42, 88). Narrow with startLine/endLine.",
        isError: true,
      },
      durationMs: 12,
    });
    await observer.flush();

    const store = await readFeedbackStore(tmpRepo);
    const item = store.items["mcp:apply_edits:ambiguous-target"];
    assert.ok(item, "Expected mcp:apply_edits:ambiguous-target");
    assert.equal(item.severity, "medium");
    assert.equal(store.items["mcp:apply_edits:error"], undefined);
  });

  it("extracts partial bestEffort failure bullet and classifies file-conflict as medium", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "partial-and-conflict-1",
    });

    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [], bestEffort: true },
      workspaceDir: "/work/demo",
      result: {
        text: [
          "Partial edit applied (4/5 files succeeded, 1 failed):",
          "Applied:",
          "- src/a.ts (1 hunk)",
          "Failed (1):",
          "- src/b.ts hunk #2: target matched 2 times (lines 14, 30).",
        ].join("\n"),
        isError: true,
      },
      durationMs: 20,
    });

    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [] },
      workspaceDir: "/work/demo",
      result: {
        text: "src/new.ts: file already exists (pass overwrite: true to replace).",
        isError: true,
      },
      durationMs: 8,
    });
    await observer.flush();

    const store = await readFeedbackStore(tmpRepo);
    const ambig = store.items["mcp:apply_edits:ambiguous-target"];
    assert.ok(ambig, "Expected mcp:apply_edits:ambiguous-target for partial bestEffort");
    assert.equal(ambig.severity, "medium");
    assert.match(ambig.evidence[0]!.detail, /^partial\(4\/5\b/);
    assert.match(ambig.evidence[0]!.detail, /target matched 2 times/);

    const conflict = store.items["mcp:apply_edits:file-conflict"];
    assert.ok(conflict, "Expected mcp:apply_edits:file-conflict");
    assert.equal(conflict.severity, "medium");
    assert.equal(store.items["mcp:apply_edits:error"], undefined);
  });

  it("applies tool-aware spill filtering for batch_search", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "batch-search-spill-1",
    });
    const spilledText = "Results...\nFull output saved: /tmp/spill.txt";

    // Explicit heavy/constrained queries should NOT emit mcp:batch_search:spill
    observer.observe({
      tool: "batch_search",
      rawArgs: { queries: [{ type: "git", subcommand: "log" }] },
      workspaceDir: "/work/demo",
      result: { text: spilledText, isError: false },
      durationMs: 30,
    });
    observer.observe({
      tool: "batch_search",
      rawArgs: { queries: [{ type: "text", pattern: "foo", contextLines: 2 }] },
      workspaceDir: "/work/demo",
      result: { text: spilledText, isError: false },
      durationMs: 30,
    });
    observer.observe({
      tool: "batch_search",
      rawArgs: { queries: [{ type: "text", pattern: "foo", maxResults: 100 }] },
      workspaceDir: "/work/demo",
      result: { text: spilledText, isError: false },
      durationMs: 30,
    });
    observer.observe({
      tool: "batch_search",
      rawArgs: { queries: [{ type: "text", pattern: "foo" }], maxChars: 2000 },
      workspaceDir: "/work/demo",
      result: { text: spilledText, isError: false },
      durationMs: 30,
    });
    await observer.flush();
    await assert.rejects(fs.stat(getFeedbackStorePath(tmpRepo)));

    // Default content query spill DOES emit with query count/types/mode in detail
    observer.observe({
      tool: "batch_search",
      rawArgs: {
        queries: [
          { type: "text", pattern: "alpha" },
          { type: "files", glob: "**/*.ts" },
        ],
      },
      workspaceDir: "/work/demo",
      result: { text: spilledText, isError: false },
      durationMs: 35,
    });
    await observer.flush();

    const store = await readFeedbackStore(tmpRepo);
    const spill = store.items["mcp:batch_search:spill"];
    assert.ok(spill, "Expected mcp:batch_search:spill");
    assert.equal(spill.severity, "medium");
    assert.match(spill.evidence[0]!.detail, /2q: text,files; mode=content/);
  });

  it("applies tool-aware spill filtering for run_checks", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "run-checks-spill-1",
    });

    // outputMode: "full" -> skip
    observer.observe({
      tool: "run_checks",
      rawArgs: { commands: ["npm test", "npm run lint"], outputMode: "full" },
      workspaceDir: "/work/demo",
      result: {
        text: "Checks: 2/2 passed (1.2s)\n...\nFull output saved: /tmp/checks-full.txt",
        isError: false,
      },
      durationMs: 1200,
    });

    // Failing check -> skip
    observer.observe({
      tool: "run_checks",
      rawArgs: { commands: ["npm test", "npm run lint"], outputMode: "compact" },
      workspaceDir: "/work/demo",
      result: {
        text: "Checks: 1/2 passed, 1 failed (1.5s)\n...\nFull output saved: /tmp/checks-fail.txt",
        isError: false,
      },
      durationMs: 1500,
    });
    await observer.flush();
    await assert.rejects(fs.stat(getFeedbackStorePath(tmpRepo)));

    // Compact all-pass spill -> DOES emit
    observer.observe({
      tool: "run_checks",
      rawArgs: { commands: ["npm test", "npm run lint"] },
      workspaceDir: "/work/demo",
      result: {
        text: "Checks: 2/2 passed (1.8s)\n...\nFull output saved: /tmp/checks-pass.txt",
        isError: false,
      },
      durationMs: 1800,
    });
    await observer.flush();

    const store = await readFeedbackStore(tmpRepo);
    const spill = store.items["mcp:run_checks:spill"];
    assert.ok(spill, "Expected mcp:run_checks:spill");
    assert.equal(spill.severity, "medium");
    assert.match(spill.evidence[0]!.detail, /2 cmd\(s\); mode=compact; all-pass/);
  });

  it("excludes apply_edits inline verify duration from slow threshold", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "apply-edits-slow-1",
    });

    // 1. Total 7700ms with 7550ms verify -> effective 150ms -> should NOT emit slow
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [], verify: "npm run typecheck" },
      workspaceDir: "/work/demo",
      result: {
        text: "Applied 1 edit.\n\nVerify [PASS in 7550ms] `npm run typecheck`:\nOK",
        isError: false,
      },
      durationMs: 7700,
    });

    // 2. Verify supplied without dryRun and no Verify timing in text -> skip slow
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [], verify: { command: "npm run typecheck" } },
      workspaceDir: "/work/demo",
      result: {
        text: "Applied 1 edit.",
        isError: false,
      },
      durationMs: 6000,
    });
    await observer.flush();
    await assert.rejects(fs.stat(getFeedbackStorePath(tmpRepo)));

    // 3. Total 5000ms with 200ms verify -> effective 4800ms -> DOES emit slow with 4800ms detail
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [], verify: "npm run lint" },
      workspaceDir: "/work/demo",
      result: {
        text: "Applied 1 edit.\n\nVerify [PASS in 200ms] `npm run lint`:\nOK",
        isError: false,
      },
      durationMs: 5000,
    });
    await observer.flush();

    let store = await readFeedbackStore(tmpRepo);
    let slow = store.items["mcp:apply_edits:slow"];
    assert.ok(slow, "Expected mcp:apply_edits:slow when non-verify duration >= 4000ms");
    assert.equal(slow.count, 1);
    assert.match(slow.evidence[0]!.detail, /duration 4800ms/);

    // 4. Without verify taking 4500ms -> DOES emit slow
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [] },
      workspaceDir: "/work/demo",
      result: {
        text: "Applied 1 edit.",
        isError: false,
      },
      durationMs: 4500,
    });

    // 5. dryRun: true with verify taking 4500ms -> DOES emit slow
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [], verify: "npm run typecheck", dryRun: true },
      workspaceDir: "/work/demo",
      result: {
        text: "Dry-run: 1 edit.",
        isError: false,
      },
      durationMs: 4500,
    });
    await observer.flush();

    store = await readFeedbackStore(tmpRepo);
    slow = store.items["mcp:apply_edits:slow"];
    assert.ok(slow);
    assert.equal(slow.count, 3);
  });

  it("does not emit mcp:apply_edits:slow on 60s verify timeouts, failing verify, or spilled verify", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "apply-edits-verify-timeout-1",
    });

    // 1. 60s verify timeout (60195ms total, 60050ms verify) -> effective 145ms -> no slow
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [], verify: "npm run build" },
      workspaceDir: "/work/demo",
      result: {
        text: "Applied edits to 1 file(s): [VERIFY TIMEOUT — fix before proceeding]\n- a.ts: updated (1 match), lines +1\n\nVerify [TIMEOUT in 60050ms] `npm run build`:\nTIMED OUT\nTip: verify hit default 60s timeout; set verifyTimeoutSec (up to 150s) or defer >60s checks to run_command.",
        isError: false,
      },
      durationMs: 60195,
    });

    // 2. Failing verify taking 7550ms (7744ms total) -> effective 194ms -> no slow
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [], verify: "npm test" },
      workspaceDir: "/work/demo",
      result: {
        text: "Applied edits to 1 file(s): [VERIFY FAIL (exit 1) — fix before proceeding]\n- a.ts: updated (1 match), lines +1\n\nVerify [FAIL (exit 1) in 7550ms] `npm test`:\nFAIL\n\nFull output saved: /tmp/verify-fail.txt",
        isError: false,
      },
      durationMs: 7744,
    });

    // 3. ERROR verify taking 4500ms (4600ms total) -> effective 100ms -> no slow
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [], verify: { command: "missing-cmd" } },
      workspaceDir: "/work/demo",
      result: {
        text: "Applied edits to 1 file(s): [VERIFY ERROR — fix before proceeding]\n- a.ts: updated (1 match), lines +1\n\nVerify [ERROR in 4500ms] `missing-cmd`:\nspawn error: ENOENT",
        isError: false,
      },
      durationMs: 4600,
    });

    await observer.flush();
    await assert.rejects(fs.stat(getFeedbackStorePath(tmpRepo)));
  });

  it("classifies run_checks timeouts strictly by timeout headers and records timeoutSec context", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "run-checks-timeout-1",
    });

    // 1. Passing command mentioning [TIMEOUT] in stdout -> does NOT trigger mcp:run_checks:timeout
    observer.observe({
      tool: "run_checks",
      rawArgs: { commands: ["npm test", "npm run lint"] },
      workspaceDir: "/work/demo",
      result: {
        text: "Checks: 2/2 passed (wall: 500ms)\n\n- [PASS 250ms] test (`npm test`): handles [TIMEOUT] cleanly\n\n- [PASS 250ms] lint (`npm run lint`): OK",
        isError: false,
      },
      durationMs: 500,
    });
    await observer.flush();
    await assert.rejects(fs.stat(getFeedbackStorePath(tmpRepo)));

    // 2. Real default-120s timeout header -> emits mcp:run_checks:timeout with default 120s label
    observer.observe({
      tool: "run_checks",
      rawArgs: { commands: ["npm run build", "npm test"] },
      workspaceDir: "/work/demo",
      result: {
        text: "Checks: 1/2 passed, 1 failed (wall: 120185ms)\n\n- [PASS 200ms] test (`npm test`): OK\n\n## [TIMEOUT 120120ms] build\n$ npm run build\nTIMED OUT",
        isError: false,
      },
      durationMs: 120185,
    });

    // 3. Real explicit timeoutSec timeout -> records explicit timeoutSec in detail
    observer.observe({
      tool: "run_checks",
      rawArgs: { commands: ["npm run e2e", "npm run lint"], timeoutSec: 12 },
      workspaceDir: "/work/demo",
      result: {
        text: "Checks: 1/2 passed, 1 failed (wall: 12100ms)\n\n- [PASS 100ms] lint (`npm run lint`): OK\n\n## [TIMEOUT 12050ms] e2e\n$ npm run e2e\nTIMED OUT",
        isError: false,
      },
      durationMs: 12100,
    });
    await observer.flush();

    const store = await readFeedbackStore(tmpRepo);
    const timeoutItem = store.items["mcp:run_checks:timeout"];
    assert.ok(timeoutItem, "Expected mcp:run_checks:timeout item");
    assert.equal(timeoutItem.count, 2);
    assert.match(timeoutItem.evidence[0]!.detail, /run_checks timeout after 120185ms \(default 120s\)/);
    assert.match(timeoutItem.evidence[1]!.detail, /run_checks timeout after 12100ms \(timeoutSec=12s\)/);
  });

  it("suppresses a single hinted target-not-found in a session and emits on repeated hinted misses", async () => {
    const observer = createMcpTelemetryObserver({
      env: { AGY_FAST_FEEDBACK: "on", AGY_FAST_FEEDBACK_REPO: tmpRepo },
      sessionId: "edit-mismatch-hinted-sess",
    });

    // Hit #1 with Closest match hint -> suppressed (normal recovered typo)
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [] },
      workspaceDir: "/work/app-hinted",
      result: {
        text: "src/a.ts hunk #1: target text not found. Copy exact current target from the closest match below (or check 'path'):\n  Closest match near line 10 (lines 8-14):\n    10: const x = 1;",
        isError: true,
      },
      durationMs: 20,
    });
    await observer.flush();
    await assert.rejects(fs.stat(getFeedbackStorePath(tmpRepo)));

    // Hit #2 with hint in the same session -> emits mcp:apply_edits:target-not-found
    observer.observe({
      tool: "apply_edits",
      rawArgs: { edits: [] },
      workspaceDir: "/work/app-hinted",
      result: {
        text: "src/a.ts hunk #1: target text not found. Whitespace mismatch at L10: indentation width mismatch.",
        isError: true,
      },
      durationMs: 18,
    });
    await observer.flush();

    const store = await readFeedbackStore(tmpRepo);
    const item = store.items["mcp:apply_edits:target-not-found"];
    assert.ok(item, "Expected mcp:apply_edits:target-not-found after repeated hinted miss");
    assert.equal(item.count, 1);
  });

  it("cleans resolved items via feedback clean while preserving surfaced and dismissed items", async () => {
    await recordFeedbackEvents(tmpRepo, [
      {
        signature: "test:resolved-old",
        category: "slow",
        severity: "medium",
        title: "Old resolved issue",
        summary: "Resolved long ago.",
        detail: "old resolved detail",
        sessionId: "s-1",
      },
      {
        signature: "test:resolved-new",
        category: "slow",
        severity: "medium",
        title: "Newer resolved issue",
        summary: "Resolved recently.",
        detail: "new resolved detail",
        sessionId: "s-2",
      },
      {
        signature: "test:surfaced-open",
        category: "crash",
        severity: "high",
        title: "Open surfaced issue",
        summary: "Still open.",
        detail: "open surfaced detail",
        sessionId: "s-3",
      },
      {
        signature: "test:dismissed-keep",
        category: "batch_one",
        severity: "low",
        title: "Dismissed issue",
        summary: "Should stay silenced.",
        detail: "dismissed detail",
        sessionId: "s-4",
      },
    ]);
    await resolveFeedbackItem(tmpRepo, "test:resolved-old", "abc1111");
    await new Promise((r) => setTimeout(r, 15));
    await resolveFeedbackItem(tmpRepo, "test:resolved-new", "def2222");
    await dismissFeedbackItem(tmpRepo, "test:dismissed-keep", "intentional");

    // 1. Clean keeping the 1 most recent resolved item
    const out1 = makeCaptureStream();
    const err1 = makeCaptureStream();
    const code1 = await runFeedbackCli(["clean", "--keep", "1", "--repo", tmpRepo], {
      stdout: out1.stream,
      stderr: err1.stream,
      cwd: tmpRepo,
      env: { AGY_FAST_FEEDBACK: "on" },
    });
    assert.equal(code1, 0, err1.output());
    assert.match(out1.output(), /Cleaned 1 resolved item\(s\) \(1 resolved remaining\)\./);

    let store = await readFeedbackStore(tmpRepo);
    assert.equal(store.items["test:resolved-old"], undefined);
    assert.ok(store.items["test:resolved-new"]);
    assert.ok(store.items["test:surfaced-open"]);
    assert.ok(store.items["test:dismissed-keep"]);

    // 2. Clean all remaining resolved items
    const out2 = makeCaptureStream();
    const err2 = makeCaptureStream();
    const code2 = await runFeedbackCli(["clean", "--repo", tmpRepo], {
      stdout: out2.stream,
      stderr: err2.stream,
      cwd: tmpRepo,
      env: { AGY_FAST_FEEDBACK: "on" },
    });
    assert.equal(code2, 0, err2.output());
    assert.match(out2.output(), /Cleaned 1 resolved item\(s\) \(0 resolved remaining\)\./);

    store = await readFeedbackStore(tmpRepo);
    assert.equal(store.items["test:resolved-new"], undefined);
    assert.ok(store.items["test:surfaced-open"]);
    assert.ok(store.items["test:dismissed-keep"]);

    const md = await fs.readFile(getFeedbackMarkdownPath(tmpRepo), "utf8");
    assert.doesNotMatch(md, /### Resolved/);
    assert.match(md, /### Dismissed/);
  });
});
