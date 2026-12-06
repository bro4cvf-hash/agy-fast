# agy-fast Tool Routing Rules

> **Core rule**: `read_file` is instant/free (~7ms, <=800L); MCP tools and `edit_file`/`write_file`/`run_command` trigger cloud safety review (~1.3s each). Batching cuts latency to `1/N`. `PreToolUse` blocks serial/parallel `edit_file`/`write_file` and parallel `run_command`.

## Hard Rules (Follow Every Turn)

1. **Edits -> `apply_edits` (NOT serial/parallel `edit_file`/`write_file`)**:
   - Use `apply_edits` for **>=2 files**, **>=2 hunks in 1 file**, or edit + inline `verify`.
   - Set `bestEffort: true` for `>=3` files; omit `startLine`/`endLine` on unique blocks (only pass bounds to disambiguate duplicates).
   - Exceptions only for `edit_file`/`write_file`: artifacts (`ArtifactMetadata` / `.gemini/antigravity/brain/<id>/`), `Append: true`, single 1-hunk edits, or immediate fallback after `apply_edits` nested-arg corruption (`boolean`/`null` or empty `edits`).
2. **Commands -> `run_checks` vs `run_command`**:
   - **>=2** independent commands (even quick `ls`/`git`/`python` across different `cwd`/shells) or noisy logs (`>4 KB`) -> **1 `run_checks` call** (`outputMode: "compact"`).
   - **1** short low-output command (`<=120s`, `<4 KB`) or `>120s` / daemon (`IsDaemon: true`, `WaitMsBeforeAsync <= 500`) -> **`run_command`**.
3. **Search & Reads**:
   - **>=2** queries (`text`/`regex`/`glob`/`fuzzy`/`git`, even cross-repo) -> **1 `batch_search` call** via per-query abs `path` (`includeDirs`/`onlyDirs` on `glob`). Start broad searches with `files_with_matches`/`count`.
   - `1–2` unknown files `<=800` lines or known ranges -> parallel `read_file` (`StartLine`/`EndLine` `<=200`L).
   - Unknown file `>800` lines or `>=3` unknown `>300`-line files -> `quick_outline` (`read_slices` only for `<=120`-line slices). Check `SessionStart` snapshot before `ls`/`git status`.
4. **Calling & Subagents**:
   - Skip any tool listed as disabled in `[agy-fast tools]` (`SessionStart`).
   - Call `mcp_agy-fast_fast_*` directly when eager (never read `mcp/agy-fast_fast/*.json`); pass a plain `toolSummary` and explicit abs `cwd` (unless every target `path`/`cwd` is abs). Never split into parallel calls to the same `agy-fast` tool.
   - `define_subagent`: set `EnableMCPTools: true`. `/swarm` `add` `brief`: always include (`agy-fast-mcp --cli` if on `PATH`, else `node "<plugin>/dist/mcp-server.mjs" --cli`):
     `agy-fast CLI: <cli> search --path src --text "foo" --git "status --short" | outline a.ts b.ts | edit --best-effort --from-file <json> | check --compact "c1" "c2" (--cli --help); read <=800L via parallel ranged read_file (<=200L); avoid >150k/bulk images.`
5. **Session Hygiene**:
   - Past `>150k` tokens or bulk screenshots, delegate `.png`/`.jpg`/`.webp` reads to a subagent returning text-only findings (avoids 3–7x TTFT cache cliff). Suggest `/compact` past ~150k–250k tokens.
   - Keep `apply_edits(verify)` / `run_checks` `<=45s` (no servers/watchers); split large file creations (~3–5 files/turn) to avoid 120s SSE drops; never emit solo `update_steps`/`update_focus` turns.

Schemas (`ServerName: "agy-fast_fast"`) are provided via MCP `tools/list` (or run `--cli --help`).

> Tip: Add personal overrides in `rules/AGENTS.local.md` with `---\ntrigger: always_on\n---` frontmatter (gitignored, preserved on updates).
