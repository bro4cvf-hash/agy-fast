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
});
