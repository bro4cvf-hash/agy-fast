import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ALL_MCP_TOOLS,
  formatSessionStartToolNotice,
  resolveActiveAgyFastTools,
} from "../src/utils/tool-availability.js";

async function withTempLayout(
  fn: (dirs: {
    root: string;
    home: string;
    pluginDir: string;
    workspaceDir: string;
    cacheDir: string;
    appDataDir: string;
  }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-tools-"));
  const home = path.join(root, "home");
  const pluginDir = path.join(root, "plugin");
  const workspaceDir = path.join(root, "workspace");
  const cacheDir = path.join(home, ".gemini", "cache", "agy-fast");
  const appDataDir = path.join(home, ".gemini", "antigravity");
  await Promise.all([
    fs.mkdir(path.join(home, ".gemini", "config"), { recursive: true }),
    fs.mkdir(appDataDir, { recursive: true }),
    fs.mkdir(cacheDir, { recursive: true }),
    fs.mkdir(pluginDir, { recursive: true }),
    fs.mkdir(workspaceDir, { recursive: true }),
  ]);
  try {
    await fn({ root, home, pluginDir, workspaceDir, cacheDir, appDataDir });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe("tool-availability", () => {
  it("returns all 5 tools enabled and null notice by default", async () => {
    await withTempLayout(async ({ home, pluginDir, workspaceDir, cacheDir, appDataDir }) => {
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: {
              command: "node",
              args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"],
              tools: Object.fromEntries(ALL_MCP_TOOLS.map((t) => [t, { eager: true }])),
            },
          },
        }),
        "utf8",
      );

      const res = await resolveActiveAgyFastTools({
        pluginDir,
        workspaceDir,
        env: { HOME: home, USERPROFILE: home, AGY_FAST_CACHE_DIR: cacheDir, ANTIGRAVITY_APP_DATA_DIR: appDataDir },
      });
      assert.deepEqual(res.enabledTools, [...ALL_MCP_TOOLS]);
      assert.deepEqual(res.disabledTools, []);
      assert.equal(formatSessionStartToolNotice(res), null);
    });
  });

  it("keeps all tools enabled for lazy mode and partial eager maps without disabled flags", async () => {
    await withTempLayout(async ({ home, pluginDir, workspaceDir, cacheDir, appDataDir }) => {
      const env = {
        HOME: home,
        USERPROFILE: home,
        AGY_FAST_CACHE_DIR: cacheDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      };

      // Lazy mode deletes tools object completely
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: { command: "node", args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"] },
          },
        }),
        "utf8",
      );
      const lazyRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env });
      assert.deepEqual(lazyRes.disabledTools, []);
      assert.equal(formatSessionStartToolNotice(lazyRes), null);

      // Partial eager map does not imply other tools are disabled
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: {
              command: "node",
              args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"],
              tools: { apply_edits: { eager: true } },
            },
          },
        }),
        "utf8",
      );
      const partialRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env });
      assert.deepEqual(partialRes.disabledTools, []);
      assert.equal(formatSessionStartToolNotice(partialRes), null);
    });
  });

  it("detects disabled tools from plugin mcp_config.json (--tools, tools.<name>.disabled/enabled/false, disabledTools, enabledTools, env)", async () => {
    await withTempLayout(async ({ home, pluginDir, workspaceDir, cacheDir, appDataDir }) => {
      const env = {
        HOME: home,
        USERPROFILE: home,
        AGY_FAST_CACHE_DIR: cacheDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      };

      // 1. tools.batch_search.disabled = true & tools.quick_outline.enabled = false & tools.read_slices = false
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: {
              command: "node",
              args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"],
              tools: {
                batch_search: { eager: true, disabled: true },
                apply_edits: { eager: true },
                read_slices: false,
                quick_outline: { enabled: false },
                run_checks: { eager: true },
              },
            },
          },
        }),
        "utf8",
      );
      const mapRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env });
      assert.deepEqual(mapRes.enabledTools, ["apply_edits", "run_checks"]);
      assert.deepEqual(mapRes.disabledTools, ["batch_search", "read_slices", "quick_outline"]);
      const notice = formatSessionStartToolNotice(mapRes);
      assert.ok(notice);
      assert.match(notice, /^\[agy-fast tools\] disabled: batch_search, read_slices, quick_outline \| enabled: apply_edits, run_checks/);

      // 2. --tools CLI flag in args
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: {
              command: "node",
              args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs", "--tools", "apply_edits,run_checks"],
            },
          },
        }),
        "utf8",
      );
      const argsRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env });
      assert.deepEqual(argsRes.enabledTools, ["apply_edits", "run_checks"]);
      assert.deepEqual(argsRes.disabledTools, ["batch_search", "read_slices", "quick_outline"]);

      // 3. disabledTools + env.AGY_FAST_TOOLS inside mcp_config.json
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: {
              command: "node",
              args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"],
              disabledTools: ["quick_outline"],
              env: { AGY_FAST_TOOLS: "apply_edits,quick_outline,run_checks" },
            },
          },
        }),
        "utf8",
      );
      const comboRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env });
      assert.deepEqual(comboRes.enabledTools, ["apply_edits", "run_checks"]);
      assert.deepEqual(comboRes.disabledTools, ["batch_search", "read_slices", "quick_outline"]);

      // 4. server disabled: true
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: {
              command: "node",
              args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"],
              disabled: true,
            },
          },
        }),
        "utf8",
      );
      const allOffRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env });
      assert.deepEqual(allOffRes.enabledTools, []);
      assert.deepEqual(allOffRes.disabledTools, [...ALL_MCP_TOOLS]);
      assert.match(formatSessionStartToolNotice(allOffRes) ?? "", /all MCP tools disabled/);
    });
  });

  it("detects external mcp_config.json, config.json, cache config.json, and env overrides without false-triggering on legacy standalone entries", async () => {
    await withTempLayout(async ({ home, pluginDir, workspaceDir, cacheDir, appDataDir }) => {
      const baseEnv = {
        HOME: home,
        USERPROFILE: home,
        AGY_FAST_CACHE_DIR: cacheDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      };
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: { command: "node", args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"] },
          },
        }),
        "utf8",
      );

      // Legacy disabled standalone entry + unrelated disabled "fast" server must NOT disable active plugin
      await fs.writeFile(
        path.join(home, ".gemini", "config", "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "agy-fast": { command: "node", args: ["/old/mcp-server.mjs"], disabled: true },
            fast: { command: "other-tool", disabled: true },
          },
        }),
        "utf8",
      );
      const cleanRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env: baseEnv });
      assert.deepEqual(cleanRes.disabledTools, []);

      // Namespaced agy-fast_fast entry in appData mcp_config.json disabling batch_search
      await fs.writeFile(
        path.join(appDataDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "agy-fast_fast": { disabledTools: ["batch_search"] },
          },
        }),
        "utf8",
      );
      const nsRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env: baseEnv });
      assert.deepEqual(nsRes.disabledTools, ["batch_search"]);

      // Process env AGY_FAST_DISABLED_TOOLS & AGY_FAST_TOOLS
      const envRes = await resolveActiveAgyFastTools({
        pluginDir,
        workspaceDir,
        env: { ...baseEnv, AGY_FAST_DISABLED_TOOLS: "run_checks" },
      });
      assert.deepEqual(envRes.disabledTools, ["batch_search", "run_checks"]);

      // Cache config.json applies, while workspace .vscode/mcp.json and .cursor/mcp.json
      // are skipped in Antigravity sessions
      await fs.writeFile(
        path.join(cacheDir, "config.json"),
        JSON.stringify({ disabledTools: ["read_slices"] }),
        "utf8",
      );
      await fs.mkdir(path.join(workspaceDir, ".vscode"), { recursive: true });
      await fs.writeFile(
        path.join(workspaceDir, ".vscode", "mcp.json"),
        JSON.stringify({
          servers: {
            "agy-fast": { command: "node", args: ["mcp-server.mjs", "--tools=apply_edits,quick_outline"] },
          },
        }),
        "utf8",
      );
      await fs.mkdir(path.join(workspaceDir, ".cursor"), { recursive: true });
      await fs.writeFile(
        path.join(workspaceDir, ".cursor", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            "agy-fast": { disabledTools: ["run_checks"] },
          },
        }),
        "utf8",
      );
      const wsRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env: baseEnv });
      assert.deepEqual(wsRes.enabledTools, ["apply_edits", "quick_outline", "run_checks"]);
      assert.deepEqual(wsRes.disabledTools, ["batch_search", "read_slices"]);

      // Non-Antigravity sessions still respect workspace .vscode/mcp.json & .cursor/mcp.json,
      // while transcriptPath under .gemini/antigravity isolates Antigravity even without env vars
      const nonAgyRes = await resolveActiveAgyFastTools({
        pluginDir,
        workspaceDir,
        env: { HOME: home, USERPROFILE: home, AGY_FAST_CACHE_DIR: cacheDir },
      });
      assert.deepEqual(nonAgyRes.enabledTools, ["apply_edits", "quick_outline"]);
      assert.deepEqual(nonAgyRes.disabledTools, ["batch_search", "read_slices", "run_checks"]);

      const transcriptAgyRes = await resolveActiveAgyFastTools({
        pluginDir,
        workspaceDir,
        env: { HOME: home, USERPROFILE: home, AGY_FAST_CACHE_DIR: cacheDir },
        transcriptPath: path.join(home, ".gemini", "antigravity", "brain", "conv-1", "transcript.jsonl"),
      });
      assert.deepEqual(transcriptAgyRes.enabledTools, ["apply_edits", "quick_outline", "run_checks"]);
      assert.deepEqual(transcriptAgyRes.disabledTools, ["batch_search", "read_slices"]);

      // Antigravity config.json plugins.agy-fast.enabled = false disables all
      await fs.writeFile(
        path.join(home, ".gemini", "config", "config.json"),
        JSON.stringify({ plugins: { "agy-fast": { enabled: false } } }),
        "utf8",
      );
      const pluginOffRes = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env: baseEnv });
      assert.deepEqual(pluginOffRes.enabledTools, []);
      assert.deepEqual(pluginOffRes.disabledTools, [...ALL_MCP_TOOLS]);
    });
  });

  it("honors GEMINI_HOME for global config, cache, and appData paths and isolates Antigravity", async () => {
    await withTempLayout(async ({ root, home, pluginDir, workspaceDir }) => {
      const customGeminiHome = path.join(root, "custom-gemini-home");
      await Promise.all([
        fs.mkdir(path.join(customGeminiHome, "config"), { recursive: true }),
        fs.mkdir(path.join(customGeminiHome, "cache", "agy-fast"), { recursive: true }),
        fs.mkdir(path.join(customGeminiHome, "antigravity-cli"), { recursive: true }),
        fs.mkdir(path.join(workspaceDir, ".vscode"), { recursive: true }),
        fs.mkdir(path.join(workspaceDir, ".cursor"), { recursive: true }),
      ]);
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: { command: "node", args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"] },
          },
        }),
        "utf8",
      );
      // Conflicting ~/.gemini/config/config.json must be ignored when GEMINI_HOME is set
      await fs.writeFile(
        path.join(home, ".gemini", "config", "config.json"),
        JSON.stringify({ plugins: { "agy-fast": { enabled: false } } }),
        "utf8",
      );
      // Workspace .vscode and .cursor must be ignored because GEMINI_HOME indicates Antigravity
      await fs.writeFile(
        path.join(workspaceDir, ".vscode", "mcp.json"),
        JSON.stringify({ servers: { "agy-fast": { disabled: true } } }),
        "utf8",
      );
      await fs.writeFile(
        path.join(workspaceDir, ".cursor", "mcp.json"),
        JSON.stringify({ mcpServers: { "agy-fast": { disabled: true } } }),
        "utf8",
      );
      // Custom GEMINI_HOME config, cache, and antigravity-cli appData
      await fs.writeFile(
        path.join(customGeminiHome, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { "agy-fast_fast": { disabledTools: ["batch_search"] } } }),
        "utf8",
      );
      await fs.writeFile(
        path.join(customGeminiHome, "cache", "agy-fast", "config.json"),
        JSON.stringify({ disabledTools: ["read_slices"] }),
        "utf8",
      );
      await fs.writeFile(
        path.join(customGeminiHome, "antigravity-cli", "mcp_config.json"),
        JSON.stringify({ mcpServers: { "agy-fast_fast": { disabledTools: ["run_checks"] } } }),
        "utf8",
      );

      const res = await resolveActiveAgyFastTools({
        pluginDir,
        workspaceDir,
        env: { HOME: home, USERPROFILE: home, GEMINI_HOME: customGeminiHome },
        transcriptPath: path.join(customGeminiHome, "antigravity-cli", "brain", "c1", "transcript.jsonl"),
      });
      assert.deepEqual(res.enabledTools, ["apply_edits", "quick_outline"]);
      assert.deepEqual(res.disabledTools, ["batch_search", "read_slices", "run_checks"]);
    });
  });

  it("treats explicit empty or unknown-only allowlists (enabledTools: [] / '' / ['unknown'], AGY_FAST_TOOLS='') as disabling all tools", async () => {
    await withTempLayout(async ({ home, pluginDir, workspaceDir, cacheDir, appDataDir }) => {
      const env = {
        HOME: home,
        USERPROFILE: home,
        AGY_FAST_CACHE_DIR: cacheDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      };
      await fs.writeFile(
        path.join(pluginDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            fast: { command: "node", args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"] },
          },
        }),
        "utf8",
      );

      for (const enabledTools of [[], "", "   ", ["unknown"], "unknown"]) {
        await fs.writeFile(
          path.join(cacheDir, "config.json"),
          JSON.stringify({ enabledTools }),
          "utf8",
        );
        const res = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env });
        assert.deepEqual(res.enabledTools, [], `expected [] for enabledTools=${JSON.stringify(enabledTools)}`);
        assert.deepEqual(res.disabledTools, [...ALL_MCP_TOOLS]);
      }

      // Empty or unknown-only disabledTools remains a safe no-op
      for (const disabledTools of [[], "", "   ", ["unknown"]]) {
        await fs.writeFile(
          path.join(cacheDir, "config.json"),
          JSON.stringify({ disabledTools }),
          "utf8",
        );
        const res = await resolveActiveAgyFastTools({ pluginDir, workspaceDir, env });
        assert.deepEqual(res.enabledTools, [...ALL_MCP_TOOLS]);
        assert.deepEqual(res.disabledTools, []);
      }

      // Explicit AGY_FAST_TOOLS="" disables all tools
      const envEmptyRes = await resolveActiveAgyFastTools({
        pluginDir,
        workspaceDir,
        env: { ...env, AGY_FAST_TOOLS: "" },
      });
      assert.deepEqual(envEmptyRes.enabledTools, []);
      assert.deepEqual(envEmptyRes.disabledTools, [...ALL_MCP_TOOLS]);
    });
  });
});
