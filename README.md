<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-light.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-dark.svg" />
  <img src="assets/logo.svg" alt="agy-fast logo" width="80" />
</picture>

# agy-fast <sub><sup>(`bro4cvf-hash` fork)</sup></sub>

**Enhanced Fork of [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) — Latency, Token-Quota & Tool-Call Accelerator Plugin for Google Antigravity**

[![Upstream](https://img.shields.io/badge/fork%20of-INK--Q%2Fagy--fast-38BDF8?style=flat-square&labelColor=0F172A)](https://github.com/INK-Q/agy-fast)
[![Base Version](https://img.shields.io/badge/base-v0.3.4-38BDF8?style=flat-square&labelColor=0F172A)](CHANGELOG.md)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square&logo=node.js&logoColor=white&labelColor=0F172A)](#quick-start)
[![Runtime Dependencies: 0](https://img.shields.io/badge/runtime%20deps-0-38BDF8?style=flat-square&labelColor=0F172A)](#how-it-works)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-64748B?style=flat-square&labelColor=0F172A)](#quick-start)
[![MIT License](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square&labelColor=0F172A)](LICENSE)

[What's New in This Fork](#whats-new-in-this-fork) · [Quick Start](#quick-start) · [How It Works](#how-it-works) · [The 5 MCP Tools](#the-5-mcp-tools) · [Evolution Loop (`/evolve`)](#evolution-feedback-loop-evolve) · [Benchmarks](#benchmarks) · [Development](#development)

</div>

<br />

This repository is an active fork of [**`INK-Q/agy-fast`**](https://github.com/INK-Q/agy-fast) (based on `v0.3.4`). **`agy-fast`** is a zero-dependency, policy-compliant local [MCP](https://modelcontextprotocol.io/) plugin for **Google Antigravity** (CLI `agy`, Desktop 2.0, and IDE). It cuts agent wall-clock latency, billable token quota, and upload traffic by consolidating high-frequency searches, multi-language symbol outlines, atomic multi-file edits, and build/test checks into batched local calls—and injecting a sub-50 ms workspace snapshot once per session—without patching client binaries or bypassing Antigravity's built-in safety evaluations.

On top of upstream `INK-Q/agy-fast`, this fork adds a **closed-loop session telemetry & `/evolve` feedback system**, **Windows PowerShell auto-routing with `-EncodedCommand`**, **`batch_search` depth/exclude/no-ignore controls**, **smarter `cwd` inference & edit mismatch diagnostics**, and **tighter routing rules** built from real multi-workspace usage.

<p align="center">
  <img src="assets/demo-before-after.gif" alt="agy-fast Before vs. After multi-file workflow comparison: 6 turns (48.2s) reduced to 2 turns (14.1s) with 0 disk spills" width="100%" />
</p>

## What's New in This Fork

| Area | Fork Enhancements over Upstream [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) |
| :--- | :--- |
| **Evolution Feedback Loop (`/evolve` + `Stop` Hook)** | Adds [`dist/session-stop.mjs`](dist/session-stop.mjs) (`Stop` hook in [`hooks.json`](hooks.json)), live MCP telemetry ([`src/utils/telemetry.ts`](src/utils/telemetry.ts)), transcript friction analysis ([`src/utils/stop-analyzer.ts`](src/utils/stop-analyzer.ts)), a persistent store (`.agy-fast/feedback-store.json` + [`feedback.md`](feedback.md)), a `SessionStart` digest, `--cli feedback` management commands, and the [`.agents/skills/evolve/SKILL.md`](.agents/skills/evolve/SKILL.md) skill. |
| **Upgraded `batch_search`** | Adds `maxDepth` (`1..32`, CLI `--max-depth`), `noIgnore` (CLI `--no-ignore`, still pruning high-noise directories like `.git`/`node_modules` unless explicitly targeted), `exclude` glob arrays (CLI `--exclude`), a bounded 6-query concurrent pool, adaptive default result caps, and 2 MiB large-file skip warnings when explicitly targeted. |
| **Windows PowerShell Routing & `run_checks` Timeouts** | Adds `shell` selection (`auto` \| `powershell` \| `pwsh` \| `cmd`, CLI `--shell`) with automatic Windows routing for `.ps1` scripts, PowerShell cmdlets/aliases, multi-line scripts, and leading `&` call operators via UTF-8 `-EncodedCommand` (`-NoLogo -NoProfile -NonInteractive`); raises default `timeoutSec` to `120` s (within the `150` s shared MCP budget) and emits actionable timeout guidance (`run_command` with `NotificationTimeoutSeconds` / `IsDaemon: true`). |
| **Smarter `apply_edits` Diagnostics** | Prioritizes closest-match anchor hints, reports horizontal whitespace / tab-vs-space / indent-width mismatches accurately (suppressing false positives on 1-off hinted lines), and clarifies `startLine`–`endLine` search bounds on failure. |
| **Multi-Target `cwd` Inference** | Infers the common existing parent directory when `cwd` is omitted on hosts without MCP `roots/list` (e.g., Desktop 2.0 / Hub) as long as all targets are explicit full absolute paths, and normalizes file paths passed as `cwd` to their parent directory. |
| **Calibrated Routing Rules (`rules/AGENTS.md`)** | Keeps single short low-output commands (`<=120` s, `<4 KB`) on `run_command`, batches `>=2` parallel commands or `>4 KB` outputs onto `run_checks`, defers `>120` s builds/renders/suites to `run_command`, enforces single-call cross-repo `batch_search` packing, and checks `define_subagent` (`EnableMCPTools: true`) and `/swarm` (`--cli`) wiring. |

## Quick Start

**Requirements:** **Node.js >= 20** (no `npm install` needed — pre-built, unminified zero-dependency ESM bundles are included in `dist/`). Optional: [`ripgrep` (`rg`)](https://github.com/BurntSushi/ripgrep) for faster code search (automatically falls back to pure Node.js when absent).

### Install from This Fork (Recommended)

#### Local Clone (Any OS)
```bash
git clone https://github.com/bro4cvf-hash/agy-fast.git
cd agy-fast
node scripts/install.mjs install
```

> [!TIP]
> **Developing on the fork?** Pass `--link` (`node scripts/install.mjs install --link`) so Antigravity loads your local clone via symlink/junction without copying files on every `npm run build`.

#### One-Command Remote Install (Sets `AGY_FAST_REPO` to This Fork)

**macOS / Linux:**
```bash
AGY_FAST_REPO=https://github.com/bro4cvf-hash/agy-fast.git \
  sh -c "$(curl -fsSL https://raw.githubusercontent.com/bro4cvf-hash/agy-fast/main/install.sh)"
```

**Windows (PowerShell):**
```powershell
$env:AGY_FAST_REPO = 'https://github.com/bro4cvf-hash/agy-fast.git'
irm https://raw.githubusercontent.com/bro4cvf-hash/agy-fast/main/install.ps1 | iex
```

> [!TIP]
> **Activating in Desktop 2.0 / IDE:** Open **Customizations → Installed** in Antigravity, confirm `agy-fast` is enabled, and start a **new session** to load the `SessionStart`/`Stop` hooks and MCP tools.
>
> **Launching `agy` CLI without approval prompts (optional):**
> ```bash
> agy --dangerously-skip-permissions
> ```
> *(Official `agy` flag that auto-approves tool permission requests without prompting — use only in trusted repositories, or pair with `--sandbox`.)*

<details>
<summary>More installation options (direct clone into Antigravity plugins dir, per-repo install, standalone MCP server)</summary>

#### Direct Clone into Antigravity Plugins Directory
Antigravity automatically discovers plugins placed in `~/.gemini/config/plugins/`:

```bash
# macOS / Linux
git clone https://github.com/bro4cvf-hash/agy-fast.git ~/.gemini/config/plugins/agy-fast
```

```powershell
# Windows (PowerShell)
git clone https://github.com/bro4cvf-hash/agy-fast.git "$env:USERPROFILE\.gemini\config\plugins\agy-fast"
```

#### Per-Repository Installation (Team Sharing)
Install only for a single repository (writes to `<repo>/.agents/plugins/agy-fast`):
```bash
node scripts/install.mjs install --project /path/to/your-repo
```

#### Standalone Pure MCP Server (Any Standard MCP Host)
Standard third-party MCP hosts (Codex, Claude Code, etc.) can mount the fork's MCP stdio server directly from your local clone:

```json
{
  "mcpServers": {
    "agy-fast": {
      "command": "node",
      "args": ["/path/to/agy-fast/dist/mcp-server.mjs"]
    }
  }
}
```

Or generate the snippet and host-agnostic routing rules from your clone:
```bash
node scripts/install.mjs mcp-config --rules
```

Optional flags: `--tools batch_search,quick_outline,run_checks` (expose a subset) and `--schema-compat=minimal` (strip JSON Schema range keywords for strict hosts).

</details>

## How It Works

Empirical analysis from upstream [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) across **55 real Antigravity sessions** (**8,446 LLM turns**, **17,302 tool calls**, **55.25 hours** of active time; see [docs/ANALYSIS_REPORT.md](docs/ANALYSIS_REPORT.md)) identified four structural bottlenecks that dominate agent wall-clock time:

| Measured Bottleneck | Empirical Cost | How `agy-fast` Eliminates It |
| :--- | :--- | :--- |
| **Per-turn TTFT floor** | `~6.1 s` median TTFT (`79%` of a median turn; `68.1%` of turns emit `<700` tokens) | Batches multiple logical operations into one MCP call, eliminating unnecessary round-trip turns (`~6–8 s` each) |
| **Serial checks & fragmented ops** | `52.5%` of `edit_file` calls are same-file splits; `46.3%` of `run_command` calls are read-only searches | Consolidates up to 20 searches, 50 file edits + `verify`, or 12 build/test commands inside one persistent local Stdio MCP server |
| **Cold-start exploration** | First 3 turns average **49.2 s** inspecting layout, git state, and scripts | `SessionStart` hook injects a `<=1.5 KB` snapshot (git state, 2-level tree, package scripts) once in `~35–50 ms` |
| **Context bloat & cache decay** | `read_file` accounts for **81.9%** of tool-returned bytes; `>60 s` gaps spike cache misses | Symbol outlines first + parallel targeted `read_file`, hard `<=8.8 KB` UTF-8 inline cap (overflow saved to disk spills), and tiered image hygiene |

### Hybrid Execution Architecture

`agy-fast` never replaces fast native reads. It pairs batched local MCP tools with Antigravity's locally allowlisted `read_file` (`~7 ms`, `46 KB / 800 lines` inline, zero remote safety check):

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg" />
    <img alt="agy-fast Hybrid Execution Architecture" src="assets/architecture-light.svg" width="100%" />
  </picture>
</p>

### Plugin Components

| Component | Path | Role |
| :--- | :--- | :--- |
| **Plugin Manifest** | [`plugin.json`](plugin.json) | Standard Antigravity manifest; passes `agy plugin validate --strict` |
| **Local Stdio MCP Server** | [`mcp_config.json`](mcp_config.json) → [`dist/mcp-server.mjs`](dist/mcp-server.mjs) | Persistent local server exposing 5 eagerly loaded composite tools (`agy-fast_fast`) + live telemetry observer + `--cli` runner |
| **Startup Snapshot Hook** | [`hooks.json`](hooks.json) → [`dist/session-start.mjs`](dist/session-start.mjs) | Runs once on `SessionStart` (`<=1.5 KB` workspace snapshot, 24 KB rule-cap warning, host compat notice, and `/evolve` digest) |
| **Session Stop Analyzer Hook** | [`hooks.json`](hooks.json) → [`dist/session-stop.mjs`](dist/session-stop.mjs) | Fork addition: scans finished session turns incrementally for friction/bypasses and optional 1-shot reflection |
| **Routing & Hygiene Rules** | [`rules/AGENTS.md`](rules/AGENTS.md) | Compact routing guide with inlined schemas (supports user-owned `rules/AGENTS.local.md` with `trigger: always_on` frontmatter) |
| **Evolution Skill** | [`.agents/skills/evolve/SKILL.md`](.agents/skills/evolve/SKILL.md) | Fork addition: `/evolve` triage workflow for `.agy-fast/feedback-store.json` and `feedback.md` |
| **Background Update Checker** | [`dist/updater.mjs`](dist/updater.mjs) | Detached 4 h release checker (`notify`-only by default; verified staging + `SHA256SUMS.txt` + MCP smoke test on explicit update) |
| **Offline Benchmark CLI** | [`dist/benchmark.mjs`](dist/benchmark.mjs) | Local `transcript.jsonl` analyzer and before/after A/B comparator |

## The 5 MCP Tools

| Scenario | Preferred Tool | Why |
| :--- | :--- | :--- |
| Run `>=2` text, regex, glob, fuzzy, or read-only git queries | **`batch_search`** | 1 call for up to 20 concurrent queries across one or multiple repos |
| Map unknown large files (`>800` lines, or `>=3` `>300`-line files) | **`quick_outline`** *(or **`read_slices`**)* | Flat `paths`-only symbol outlines across up to 40 files before targeted `read_file` |
| Read `1–2` files (`<=800` lines) or known line ranges | Built-in `read_file` | Locally allowlisted (`~7 ms`, `46 KB / 800 lines`, 0 remote safety check) |
| Edit `>=2` hunks/files in one turn, or edit + inline `verify` | **`apply_edits`** | Atomic or `bestEffort` multi-file edits (1–50 files) + optional inline `verify` |
| Run `>=2` independent commands or 1 noisy command (`>4 KB`) | **`run_checks`** | Concurrent worker pool (`1..8`), Windows PowerShell auto-routing, head-tail folded output |

> [!NOTE]
> **Antigravity eager loading:** Under eager loading, Antigravity requires a concise `toolSummary` field on every `mcp_agy-fast_fast_*` call (see [`rules/AGENTS.md` Rule 1](rules/AGENTS.md)). Pass an explicit absolute `cwd` when the host omits MCP `roots/list` (or pass absolute target paths on every query/file/command so `agy-fast` infers the common parent root automatically).

### 1. `batch_search` — Concurrent Code, Path & Read-Only Git Search
- **Up to 20 mixed queries per call** (executed in a bounded 6-query pool): `text`, `regex`, `glob`, `fuzzy`, and read-only `git` (`status`, `diff`, `log`, `show`, `branch`, `rev-parse`, `ls-files`, `blame`, `shortlog`, `describe`, `tag --list`, `remote -v`), including cross-repo lookups via per-query `path`.
- **Precision controls:** `fileType`, `glob` (`*/{a,b}`, no `|`), `exclude` globs (`string[]`), `maxDepth` (`1..32`), `noIgnore` (still skipping high-noise dirs like `.git`/`node_modules` unless explicitly targeted), `outputMode` (`content` | `files_with_matches` | `count`), `multiline`, `caseSensitive`, `contextLines` (`0..10`), `maxResults` (`1..200`), and `sortBy` (`path` | `mtime`).
- **Resilient & inline-safe:** Uses `rg` when installed with pure Node.js fallback (`walkFiles` with directory pruning), warns when an explicitly targeted file exceeds the 2 MiB search limit, and enforces the `<=8.8 KB` UTF-8 inline cap with spill-to-disk on overflow.

### 2. `apply_edits` — Atomic Multi-Hunk & Multi-File Edits + Verify
- **Up to 50 files per call:** Validates every hunk and overlap in memory before touching disk (`0` files modified on error), or set `bestEffort: true` so valid files commit atomically per file while failed files surface prioritized diagnostics first.
- **Faithful file handling & workspace boundary:** Enforces writes and `verify.cwd` inside workspace `cwd` by default (opt out via `AGY_FAST_ALLOW_OUTSIDE_CWD=1`); preserves CRLF/mixed line endings, UTF-8 BOM, file permissions, and in-workspace symlinks; supports unique-drift auto-recovery (`<=50` lines), tab/space & indent-width mismatch hints, `replaceAll`, `create`/`overwrite`, `dryRun`, and compact `+-2`-line `diff: true` output.
- **Inline `verify`:** Runs a post-write build/typecheck/test command (60 s default, up to `150` s) with noisy log filtering and a line-1 `[VERIFY ...]` badge on failure.

### 3. `quick_outline` — Flat Multi-Language Symbol Outlines
- **Up to 40 files per call** *(10–20 recommended)*: Extracts `[startLine, endLine]` symbol/section maps for **TypeScript / JavaScript** *(incl. routes & tests)*, **HTML / Vue / Svelte**, **CSS / SCSS / Less**, **Python** *(incl. Flask/FastAPI routes, `@dataclass`, `@pytest.fixture`)*, **GDScript (`.gd`)**, **Go**, **Rust**, **Java / Kotlin / C# / Swift / C / C++**, **Shell**, **Markdown**, and **JSON / YAML** (including BOM-marked UTF-16 read support).

### 4. `read_slices` — Symbol Outlines + Targeted Line Slices
- Combines up to 40 outlines with up to 30 tiny `[startLine, endLine]` slices (`slices` or `lineRanges: ["path:start-end,s2-e2"]`) under the `<=8.8 KB` UTF-8 cap, steering `>150`-line reads to parallel built-in `read_file`.

### 5. `run_checks` — Concurrent Build, Lint, Test & Diagnostic Runner
- **Up to 12 commands per call:** Bounded worker pool (`concurrency: 1..8`, default `4`), `120` s default `timeoutSec` (up to `150` s shared MCP call budget), ANSI escape stripping, and `compact` (default: 1-line pass summaries + head-tail folded failures) vs. `full` modes.
- **Windows PowerShell auto-routing:** Supports per-command or top-level `shell: "auto" | "powershell" | "pwsh" | "cmd"`. In `auto` mode on Windows, `.ps1` invocations, PowerShell cmdlets/aliases, multi-line scripts, and leading `&` call operators automatically execute via UTF-8 `-EncodedCommand` (`-NoLogo -NoProfile -NonInteractive`), while trivial `powershell -Command "..."` wrappers around standard binaries unwrap directly.

<details>
<summary>Example batched MCP calls (JSON payloads)</summary>

**`batch_search` — Multi-repo / filtered queries in one call:**
```json
{
  "queries": [
    { "type": "regex", "pattern": "export (async )?function", "fileType": "typescript", "exclude": ["**/dist/**"], "maxDepth": 4, "outputMode": "files_with_matches" },
    { "type": "fuzzy", "pattern": "mcp server" },
    { "type": "git", "pattern": "status --short" }
  ]
}
```

**`apply_edits` — Multi-file edit + inline verify in one call:**
```json
{
  "edits": [
    { "path": "src/a.ts", "hunks": [{ "target": "oldCall()", "replacement": "newCall()" }] },
    { "path": "src/b.ts", "hunks": [{ "target": "v1", "replacement": "v2", "startLine": 10, "endLine": 25 }] }
  ],
  "bestEffort": true,
  "verify": "npm run typecheck"
}
```

**`run_checks` — Mixed concurrent checks with Windows PowerShell support:**
```json
{
  "commands": [
    { "name": "typecheck", "command": "npm run typecheck" },
    { "name": "git-diff", "command": "git diff --stat" }
  ],
  "outputMode": "compact"
}
```

</details>

## Evolution Feedback Loop (`/evolve`)

This fork includes an opt-in-free, 100% local self-improvement feedback loop designed to turn real session friction into tested plugin fixes without cluttering chat:

1. **Observe:** The MCP server records sanitized tool friction (edit mismatches, timeouts, slow queries, `cwd` rejections, arg corruption) in-process, and the `Stop` hook (`dist/session-stop.mjs`) incrementally inspects transcripts for bypasses (serial `edit_file`/`write_file`, parallel `run_command`, missing `swarm` `--cli` briefs, missing `define_subagent` `EnableMCPTools: true`) while filtering out non-batchable calls (artifacts, `Append: true`, async/daemon commands, `>150` s builds).
2. **Threshold & Deduplicate:** Observations go into `<repo>/.agy-fast/feedback-store.json` (gitignored) and render to `feedback.md` (gitignored). Low-signal items stay hidden as `watching` until seen across `>=2` sessions; dismissed signatures stay permanently silenced; resolved items auto-reopen as `[REGRESSION]` if they recur.
3. **Triage with `/evolve` or CLI:**
   ```bash
   # Inspect surfaced & watching items
   node dist/mcp-server.mjs --cli feedback list --all

   # Add a manual qualitative idea
   node dist/mcp-server.mjs --cli feedback add --title "..." --summary "..." --action "..."

   # Dismiss noise permanently, mark fixed, or prune resolved history
   node dist/mcp-server.mjs --cli feedback dismiss <id> --reason "..."
   node dist/mcp-server.mjs --cli feedback resolve <id> --commit <sha>
   node dist/mcp-server.mjs --cli feedback clean --keep 10
   ```

## Direct CLI Mode (Swarm Workers & Scripts)

Every MCP tool and the feedback store can be invoked directly without an MCP host via `dist/mcp-server.mjs --cli`:

```bash
node dist/mcp-server.mjs --cli search --path src --text "runChecks" --exclude "**/dist/**" --max-depth 4
node dist/mcp-server.mjs --cli outline src/a.ts src/b.ts
node dist/mcp-server.mjs --cli slice src/a.ts:1-60 --outline src/b.ts
node dist/mcp-server.mjs --cli edit --best-effort --diff --verify "npm run typecheck" --from-file edits.json
node dist/mcp-server.mjs --cli check --compact --shell auto "npm run typecheck" "git status --short"
node dist/mcp-server.mjs --cli feedback status
```

## Benchmarks

Upstream [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) benchmarked 10 days of sanitized real coding transcripts (**14 baseline main sessions / 5,771 turns** vs. **7 `agy-fast` main sessions / 901 turns**, averaging **4.89** logical operations per MCP call; full methodology and 628-session Prompt Cache prefix alignment audit in [docs/ANALYSIS_REPORT.md](docs/ANALYSIS_REPORT.md)):

| Metric *(normalized per logical action)* | Main Sessions (Baseline) | Main Sessions (`agy-fast`) | Delta | `>=150k` Long Context | Subagents |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **LLM turns / 10 actions** | 5.23 | **3.47** | **-33.7%** | **-38.2%** | **-58.8%** |
| **Upstream requests / 10 actions** | 9.82 | **6.05** | **-38.4%** | **-42.6%** | **-62.0%** |
| **Uncached fresh input / action** | 10,413 tok | **4,822 tok** | **-53.7%** | **-61.5%** | **-51.3%** |
| **Est. billable quota / action** *(1 : 0.1 : 5)* | 22,458 eq | **15,387 eq** | **-31.5%** | **-36.5%** | **-54.0%** |
| **Tool-return upload / action** | 5.06 KB | **3.05 KB** | **-39.7%** | **-42.6%** | **-13.3%** |

### Verify on Your Own Transcripts (100% Offline)

```bash
node dist/benchmark.mjs analyze --local
node dist/benchmark.mjs analyze --local --recent 10
node dist/benchmark.mjs analyze --local --since 2026-12-01T00:00:00Z --split-usage
node dist/benchmark.mjs compare --before ./run-before/transcript.jsonl --after ./run-after/transcript.jsonl
```

## Management, Updates & Environment Variables

| Task | Command |
| :--- | :--- |
| **Health check** *(Node, `rg`, live MCP handshake, `SessionStart` latency, manifest validation, local storage check)* | `node ~/.gemini/config/plugins/agy-fast/scripts/install.mjs doctor` |
| **Check / apply updates** *(set `AGY_FAST_REPO` to track this fork)* | `AGY_FAST_REPO=https://github.com/bro4cvf-hash/agy-fast.git node ~/.gemini/config/plugins/agy-fast/scripts/install.mjs update --channel main` |
| **Configure auto-update** *(`notify` \| `auto` \| `off`)* | `node ~/.gemini/config/plugins/agy-fast/scripts/install.mjs config --auto-update notify --interval 24` |
| **Switch tool loading / edits format** | `node ~/.gemini/config/plugins/agy-fast/scripts/install.mjs config --tool-loading eager --edits-format auto` |
| **Uninstall cleanly** | `node ~/.gemini/config/plugins/agy-fast/scripts/install.mjs uninstall` |

<details>
<summary>Environment variable overrides</summary>

| Environment Variable | Values / Default | Purpose |
| :--- | :--- | :--- |
| `AGY_FAST_REPO` | Git URL | Point installer/updater to a fork (e.g. `https://github.com/bro4cvf-hash/agy-fast.git`) |
| `AGY_FAST_UPDATE_CHANNEL` | `release` *(default)* \| `main` | Track release tags or `main` branch |
| `AGY_FAST_AUTO_UPDATE` | `notify` *(default)* \| `auto` \| `off` | Overrides saved update mode (`notify` never overwrites local files silently) |
| `AGY_FAST_REQUIRE_CHECKSUMS` | `0` *(default)* \| `1` | Require `SHA256SUMS.txt` asset verification during release updates |
| `AGY_FAST_TOOL_LOADING` | `eager` *(default)* \| `lazy` | Controls MCP tool loading mode written to `mcp_config.json` |
| `AGY_FAST_TOOLS` | Comma-separated list *(default: all 5)* | Exposes only a subset (e.g. `batch_search,quick_outline,read_slices` for read-only mode) |
| `AGY_FAST_SCHEMA_COMPAT` | `standard` *(default)* \| `minimal` | Strips range keywords from `tools/list` for strict JSON Schema hosts |
| `AGY_FAST_EDITS_FORMAT` | `auto` *(default)* \| `array` \| `string` | Controls `apply_edits.edits` schema (`server` always accepts both) |
| `AGY_FAST_ALLOW_OUTSIDE_CWD` | `0` *(default)* \| `1` | Allow `apply_edits` writes and `verify.cwd` outside workspace `cwd` |
| `AGY_FAST_SPILL` | `1` *(default)* \| `0` \| `off` | Enable/disable saving truncated tool output to `<cache>/spills/` (`<=2 MiB`, 20-file FIFO) |
| `AGY_FAST_CACHE_DIR` | Path *(default: `~/.gemini/cache/agy-fast`)* | Overrides local cache directory for config, update state, and `spills/` |
| `AGY_FAST_FEEDBACK_REPO` | Path | Overrides the target repo directory for `.agy-fast/feedback-store.json` & `feedback.md` |
| `AGY_FAST_FEEDBACK_DISABLED` | `0` *(default)* \| `1` | Disables telemetry/Stop-hook feedback recording |

</details>

## Policy Compliance & Safety

- **Official interfaces only:** Built exclusively on documented Antigravity plugin APIs (`plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md`). Never patches client binaries or alters safety evaluations (see [docs/SAFETY_MONITOR_ANALYSIS.md](docs/SAFETY_MONITOR_ANALYSIS.md)).
- **Workspace write boundary & `.git` guard:** `apply_edits` blocks writes and `verify.cwd` outside workspace `cwd` (including symlink escapes and `.git` internals) by default, serializes in-process commits, and checks pre-write file freshness.
- **Fail-open hooks & 100% local execution:** Both `SessionStart` and `Stop` hooks fail open cleanly (`{}`) on bad input or unreadable directories; all MCP tools, benchmarks, and feedback analysis run locally with zero external code/transcript uploads. See [SECURITY.md](SECURITY.md) for verification instructions.

## Development

```bash
npm install
npm run typecheck    # Strict TypeScript check (tsc --noEmit)
npm run build        # Bundle src/*.ts -> dist/*.mjs with esbuild
npm test             # Build + run full unit, MCP protocol, hook, feedback, and installer suite
npm run bench:stress # Run end-to-end stress & performance benchmark
npm run validate     # Run `agy plugin validate --strict .`
```

## Upstream Attribution & License

- **Upstream project:** [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) by [inkwhite](https://github.com/INK-Q) and contributors — see [CHANGELOG.md](CHANGELOG.md) for the upstream release history and [`docs/ANALYSIS_REPORT.md`](docs/ANALYSIS_REPORT.md) / [`docs/SAFETY_MONITOR_ANALYSIS.md`](docs/SAFETY_MONITOR_ANALYSIS.md) for the empirical reports.
- **License:** [MIT](LICENSE)
