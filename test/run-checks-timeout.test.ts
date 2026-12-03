import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildTimeoutTip, runChecks, type CheckRunOutcome } from "../src/tools/run-checks.js";

function makeOutcome(opts: {
  name?: string;
  timedOut: boolean;
  explicitTimeout: boolean;
  budgetCapped: boolean;
  timeoutMs: number;
}): CheckRunOutcome {
  return {
    spec: {
      index: 0,
      name: opts.name ?? "cmd",
      command: "echo test",
      cwd: process.cwd(),
      timeoutMs: opts.timeoutMs,
      explicitTimeout: opts.explicitTimeout,
    },
    result: {
      stdout: "",
      stderr: "",
      exitCode: null,
      signal: "SIGTERM",
      timedOut: opts.timedOut,
      truncated: false,
      durationMs: opts.timeoutMs,
    },
    passed: false,
    budgetCapped: opts.budgetCapped,
  };
}

describe("run_checks timeout guidance (fb-b47bae)", () => {
  const nodeBin = JSON.stringify(process.execPath);

  it("advises run_command (NotificationTimeoutSeconds / IsDaemon: true) and timeoutSec/splitting across all timeout branches", () => {
    const defaultTip = buildTimeoutTip(
      [makeOutcome({ timedOut: true, explicitTimeout: false, budgetCapped: false, timeoutMs: 120_000 })],
      150_000,
    );
    assert.match(
      defaultTip,
      /Tip: command hit default 120s timeoutSec; set timeoutSec \(up to 150s shared MCP call budget\) or defer >120s builds\/suites to run_command\./,
    );
    assert.match(defaultTip, /run_command \(NotificationTimeoutSeconds \/ IsDaemon: true\)/);
    assert.match(defaultTip, /explicit timeoutSec \(up to 150\)/);
    assert.match(defaultTip, /split into targeted\/filtered commands/);

    const budgetTip = buildTimeoutTip(
      [makeOutcome({ timedOut: true, explicitTimeout: false, budgetCapped: true, timeoutMs: 120_000 })],
      150_000,
    );
    assert.match(
      budgetTip,
      /Tip: command hit remaining shared 150s MCP call budget; run fewer slow commands per call or defer slow builds\/suites to run_command\./,
    );
    assert.match(budgetTip, /run_command \(NotificationTimeoutSeconds \/ IsDaemon: true\)/);
    assert.match(budgetTip, /hard 150s MCP budget/);
    assert.match(budgetTip, /split into targeted\/filtered commands/);

    const combinedTip = buildTimeoutTip(
      [
        makeOutcome({ name: "a", timedOut: true, explicitTimeout: false, budgetCapped: false, timeoutMs: 120_000 }),
        makeOutcome({ name: "b", timedOut: true, explicitTimeout: false, budgetCapped: true, timeoutMs: 120_000 }),
      ],
      150_000,
    );
    assert.match(combinedTip, /hit default 120s timeoutSec or shared 150s MCP call budget/);
    assert.match(combinedTip, /run_command \(NotificationTimeoutSeconds \/ IsDaemon: true\)/);
    assert.match(combinedTip, /split into targeted\/filtered commands/);

    const explicit120Tip = buildTimeoutTip(
      [makeOutcome({ timedOut: true, explicitTimeout: true, budgetCapped: false, timeoutMs: 120_000 })],
      150_000,
    );
    assert.match(explicit120Tip, /run_checks shares a hard 150s MCP call budget/);
    assert.match(explicit120Tip, /run_command \(NotificationTimeoutSeconds \/ IsDaemon: true\)/);
    assert.match(explicit120Tip, /explicit timeoutSec \(up to 150\)/);
    assert.match(explicit120Tip, /split into targeted\/filtered commands/);

    const explicit150Tip = buildTimeoutTip(
      [makeOutcome({ timedOut: true, explicitTimeout: true, budgetCapped: false, timeoutMs: 150_000 })],
      150_000,
    );
    assert.match(explicit150Tip, /run_checks shares a hard 150s MCP call budget/);
    assert.match(explicit150Tip, /run_command \(NotificationTimeoutSeconds \/ IsDaemon: true\)/);
    assert.doesNotMatch(explicit150Tip, /pass explicit timeoutSec \(up to 150\)/);
    assert.match(explicit150Tip, /split into targeted\/filtered commands/);

    const shortExplicitTip = buildTimeoutTip(
      [makeOutcome({ timedOut: true, explicitTimeout: true, budgetCapped: false, timeoutMs: 1_000 })],
      150_000,
    );
    assert.equal(shortExplicitTip, "");
  });

  it("emits updated timeout guidance end-to-end from runChecks for default and shared-budget timeouts", async () => {
    const defaultRes = await runChecks(
      {
        commands: [
          {
            name: "slow-render",
            command: `${nodeBin} -e "setTimeout(() => {}, 10000)"`,
          },
        ],
      },
      150_000,
      { defaultTimeoutMs: 250 },
    );
    assert.equal(defaultRes.isError, false);
    assert.match(defaultRes.text, /## \[TIMEOUT \d+ms\] slow-render/);
    assert.match(defaultRes.text, /NotificationTimeoutSeconds \/ IsDaemon: true/);
    assert.match(defaultRes.text, /split into targeted\/filtered commands/);

    const budgetRes = await runChecks(
      {
        commands: [
          {
            name: "slow-suite",
            command: `${nodeBin} -e "setTimeout(() => {}, 10000)"`,
          },
        ],
      },
      250,
    );
    assert.equal(budgetRes.isError, false);
    assert.match(budgetRes.text, /## \[TIMEOUT \d+ms\] slow-suite/);
    assert.match(budgetRes.text, /NotificationTimeoutSeconds \/ IsDaemon: true/);
    assert.match(budgetRes.text, /hard 150s MCP budget/);
  });
});
