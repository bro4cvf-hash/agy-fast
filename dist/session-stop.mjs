// agy-fast Stop Hook (bundled zero-dependency ESM)


// src/session-stop.ts
import path4 from "node:path";
import { fileURLToPath } from "node:url";

// src/utils/feedback-store.ts
import crypto from "node:crypto";
import fsSync from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
var STORE_DIR_NAME = ".agy-fast";
var STORE_FILE_NAME = "feedback-store.json";
var STOP_CURSOR_FILE_NAME = "stop-cursors.json";
var LOCK_FILE_NAME = "store.lock";
var MARKDOWN_FILE_NAME = "feedback.md";
var MAX_EVIDENCE_PER_ITEM = 5;
var MAX_SESSIONS_PER_ITEM = 50;
var MAX_WORKSPACES_PER_ITEM = 20;
var MAX_STOP_CURSORS = 100;
var RECURRING_SESSION_THRESHOLD = 2;
var IMMEDIATE_CATEGORIES = /* @__PURE__ */ new Set([
  "crash",
  "arg_corruption",
  "idea"
]);
function getHomeDir(env = process.env) {
  if (process.platform === "win32") {
    const driveHome = env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : "";
    return env.USERPROFILE || driveHome || env.HOME || os.homedir();
  }
  return env.HOME || env.USERPROFILE || os.homedir();
}
function getFeedbackCacheConfigPath(env = process.env) {
  const custom = env.AGY_FAST_CACHE_DIR?.trim();
  const cacheDir = custom ? path.resolve(custom) : path.join(getHomeDir(env), ".gemini", "cache", "agy-fast");
  return path.join(cacheDir, "config.json");
}
function isFeedbackDisabled(env = process.env) {
  const raw = env.AGY_FAST_FEEDBACK?.trim().toLowerCase();
  return raw === "off" || raw === "0" || raw === "false" || raw === "disabled";
}
function isDirectorySync(targetPath) {
  try {
    return fsSync.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}
function isDevSourceRepoSync(dir) {
  try {
    return fsSync.existsSync(path.join(dir, "package.json")) && fsSync.existsSync(path.join(dir, "src", "mcp-server-core.ts"));
  } catch {
    return false;
  }
}
function resolveFeedbackRepoDir(options) {
  const env = options?.env ?? process.env;
  if (isFeedbackDisabled(env)) return null;
  if (options?.explicitRepoDir?.trim()) {
    const resolved = path.resolve(options.explicitRepoDir.trim());
    return isDirectorySync(resolved) ? resolved : null;
  }
  const envRepo = env.AGY_FAST_FEEDBACK_REPO?.trim();
  if (envRepo) {
    const resolved = path.resolve(envRepo);
    return isDirectorySync(resolved) ? resolved : null;
  }
  try {
    const cfgPath = getFeedbackCacheConfigPath(env);
    const raw = fsSync.readFileSync(cfgPath, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.feedbackRepoDir === "string" && parsed.feedbackRepoDir.trim()) {
      const resolved = path.resolve(parsed.feedbackRepoDir.trim());
      if (isDirectorySync(resolved)) return resolved;
    }
  } catch {
  }
  if (options?.pluginRoot?.trim()) {
    const resolved = path.resolve(options.pluginRoot.trim());
    if (isDevSourceRepoSync(resolved)) return resolved;
  }
  return null;
}
function getFeedbackStoreDir(repoDir) {
  return path.join(repoDir, STORE_DIR_NAME);
}
function getFeedbackStorePath(repoDir) {
  return path.join(repoDir, STORE_DIR_NAME, STORE_FILE_NAME);
}
function getStopCursorPath(repoDir) {
  return path.join(repoDir, STORE_DIR_NAME, STOP_CURSOR_FILE_NAME);
}
function getFeedbackMarkdownPath(repoDir) {
  return path.join(repoDir, MARKDOWN_FILE_NAME);
}
function makeFeedbackId(signature) {
  const hash = crypto.createHash("sha256").update(signature).digest("hex").slice(0, 6);
  return `fb-${hash}`;
}
function slugifySignaturePart(text) {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return slug || "item";
}
function sanitizeWorkspaceName(raw) {
  if (!raw || !raw.trim()) return "unknown";
  const normalized = raw.trim().replace(/[\\/]+$/, "");
  const base = path.basename(normalized);
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 48);
  return cleaned || "unknown";
}
function sanitizeDetail(raw, maxLen = 160) {
  let out = String(raw || "").replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  out = out.replace(
    /[A-Za-z]:\\(?:[^\s"'`<>|;,)\]]+\\)+([^\s"'`<>|;,)\]]+)/g,
    (_m, file) => {
      const ext = path.extname(file);
      return ext && ext.length <= 12 ? `<path/*${ext}>` : "<path>";
    }
  );
  out = out.replace(
    /(?:\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes)\/[^\s"'`<>|;,)\]]+)/g,
    "<path>"
  );
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    "<redacted>"
  );
  out = out.replace(
    /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
    "Bearer <redacted>"
  );
  out = out.replace(
    /\b(Token|Authorization|api[_-]?key|password|secret)\s*[:=]\s*\S+/gi,
    "$1=<redacted>"
  );
  if (out.length > maxLen) {
    out = `${out.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
  }
  return out || "(no detail)";
}
function isSurfacedItem(item) {
  if (item.status !== "open") return false;
  if (item.regressed) return true;
  if (item.severity === "high" || IMMEDIATE_CATEGORIES.has(item.category)) {
    return item.count >= 1;
  }
  return item.sessionCount >= RECURRING_SESSION_THRESHOLD;
}
function createEmptyStore(nowIso = (/* @__PURE__ */ new Date()).toISOString()) {
  return {
    version: 1,
    updatedAt: nowIso,
    items: {}
  };
}
async function atomicWriteFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  await fs.writeFile(tmpPath, content, "utf8");
  try {
    await fs.rename(tmpPath, filePath);
  } catch {
    try {
      await fs.copyFile(tmpPath, filePath);
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => {
      });
    }
  }
}
async function withStoreLock(repoDir, fn, timeoutMs = 1200) {
  const storeDir = getFeedbackStoreDir(repoDir);
  await fs.mkdir(storeDir, { recursive: true });
  const lockPath = path.join(storeDir, LOCK_FILE_NAME);
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.writeFile(`${process.pid}:${Date.now()}
`, "utf8").catch(() => {
      });
      await handle.close().catch(() => {
      });
      acquired = true;
      break;
    } catch (err) {
      const code = err?.code;
      if (code !== "EEXIST") break;
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > 5e3) {
          await fs.rm(lockPath, { force: true }).catch(() => {
          });
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      await fs.rm(lockPath, { force: true }).catch(() => {
      });
    }
  }
}
async function readFeedbackStore(repoDir) {
  const storePath = getFeedbackStorePath(repoDir);
  try {
    const raw = await fs.readFile(storePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.items && typeof parsed.items === "object" && !Array.isArray(parsed.items)) {
      return {
        version: 1,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : (/* @__PURE__ */ new Date()).toISOString(),
        items: parsed.items
      };
    }
  } catch {
  }
  return createEmptyStore();
}
async function persistStoreAndRender(repoDir, store) {
  store.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  await atomicWriteFile(
    getFeedbackStorePath(repoDir),
    `${JSON.stringify(store, null, 2)}
`
  );
  const md = renderFeedbackMarkdown(store);
  await atomicWriteFile(getFeedbackMarkdownPath(repoDir), md);
}
function severityRank(item) {
  if (item.regressed) return 0;
  if (item.severity === "high") return 1;
  if (item.severity === "medium") return 2;
  return 3;
}
function sortItemsForDisplay(items) {
  return [...items].sort((a, b) => {
    const sr = severityRank(a) - severityRank(b);
    if (sr !== 0) return sr;
    if (b.sessionCount !== a.sessionCount) return b.sessionCount - a.sessionCount;
    if (b.count !== a.count) return b.count - a.count;
    return b.lastSeen.localeCompare(a.lastSeen);
  });
}
function formatDateShort(iso) {
  if (!iso) return "unknown";
  return iso.slice(0, 10);
}
function formatItemBlock(item) {
  const tags = [item.category, item.severity];
  if (item.regressed) tags.unshift("REGRESSION");
  const wsList = item.workspaces.length > 0 ? item.workspaces.join(", ") : "unknown";
  const lines = [
    `### \`${item.id}\` \u2014 ${item.title} [${tags.join(" | ")}]`,
    `- **Signature**: \`${item.signature}\``,
    `- **Impact**: ${item.count} hit(s) across ${item.sessionCount} session(s) \xB7 workspaces: ${wsList} \xB7 last seen: ${formatDateShort(item.lastSeen)}`,
    `- **Summary**: ${item.summary}`
  ];
  if (item.suggestedAction) {
    lines.push(`- **Suggested action**: ${item.suggestedAction}`);
  }
  if (item.regressed && item.resolvedCommit) {
    lines.push(
      `- **Regression note**: previously resolved in \`${item.resolvedCommit}\` (${formatDateShort(item.resolvedAt)}) and recurred.`
    );
  }
  const latestEvidence = item.evidence.slice(-3);
  if (latestEvidence.length > 0) {
    lines.push("- **Recent evidence**:");
    for (const ev of latestEvidence) {
      const toolTag = ev.tool ? ` [${ev.tool}]` : "";
      lines.push(
        `  - \`${formatDateShort(ev.at)}\` (${ev.workspace})${toolTag}: ${ev.detail}`
      );
    }
  }
  return lines.join("\n");
}
function renderFeedbackMarkdown(store) {
  const allItems = Object.values(store.items);
  const openItems = allItems.filter((i) => i.status === "open");
  const surfaced = sortItemsForDisplay(openItems.filter(isSurfacedItem));
  const watching = openItems.filter((i) => !isSurfacedItem(i));
  const resolved = allItems.filter((i) => i.status === "resolved").sort((a, b) => (b.resolvedAt || b.lastSeen).localeCompare(a.resolvedAt || a.lastSeen));
  const dismissed = allItems.filter((i) => i.status === "dismissed").sort((a, b) => (b.dismissedAt || b.lastSeen).localeCompare(a.dismissedAt || a.lastSeen));
  const regressions = surfaced.filter((i) => i.regressed);
  const highPriority = surfaced.filter(
    (i) => !i.regressed && (i.severity === "high" || IMMEDIATE_CATEGORIES.has(i.category))
  );
  const recurring = surfaced.filter(
    (i) => !i.regressed && !(i.severity === "high" || IMMEDIATE_CATEGORIES.has(i.category))
  );
  const out = [
    "# agy-fast Evolution Feedback",
    "",
    "> Auto-generated from `.agy-fast/feedback-store.json`. Do not hand-edit.",
    "> Triage with `/evolve` or `node dist/mcp-server.mjs --cli feedback <list|add|dismiss|resolve|render>`.",
    "",
    `- **Updated**: ${formatDateShort(store.updatedAt)} | **Surfaced**: ${surfaced.length} | **Watching (<2 sessions)**: ${watching.length} | **Resolved**: ${resolved.length} | **Dismissed**: ${dismissed.length}`,
    ""
  ];
  if (surfaced.length === 0) {
    out.push("## Actionable Queue", "");
    out.push("No actionable feedback right now \u2014 all quiet.");
    out.push("");
  }
  if (regressions.length > 0) {
    out.push("## Regressions", "");
    for (const item of regressions) {
      out.push(formatItemBlock(item), "");
    }
  }
  if (highPriority.length > 0) {
    out.push("## High-Priority & Ideas", "");
    for (const item of highPriority) {
      out.push(formatItemBlock(item), "");
    }
  }
  if (recurring.length > 0) {
    out.push("## Recurring Friction (>= 2 sessions)", "");
    for (const item of recurring) {
      out.push(formatItemBlock(item), "");
    }
  }
  if (watching.length > 0) {
    out.push(
      `> **Watching**: ${watching.length} low-signal observation(s) below the ${RECURRING_SESSION_THRESHOLD}-session threshold are hidden here (inspect via \`--cli feedback list --all\`).`,
      ""
    );
  }
  if (resolved.length > 0 || dismissed.length > 0) {
    out.push("<details>", "<summary>Resolved & Dismissed History</summary>", "");
    if (resolved.length > 0) {
      out.push("### Resolved", "");
      for (const item of resolved.slice(0, 20)) {
        const sha = item.resolvedCommit ? ` (\`${item.resolvedCommit}\`)` : "";
        out.push(
          `- \`${item.id}\` ${item.title}${sha} \u2014 ${formatDateShort(item.resolvedAt)}`
        );
      }
      out.push("");
    }
    if (dismissed.length > 0) {
      out.push("### Dismissed (Permanently Silenced)", "");
      for (const item of dismissed.slice(0, 20)) {
        const reason = item.dismissReason ? ` \u2014 ${item.dismissReason}` : "";
        out.push(`- \`${item.id}\` \`${item.signature}\`${reason}`);
      }
      out.push("");
    }
    out.push("</details>", "");
  }
  return `${out.join("\n").trimEnd()}
`;
}
function appendUniqueCapped(list, value, max) {
  if (!value) return list;
  const filtered = list.filter((x) => x !== value);
  filtered.push(value);
  return filtered.length > max ? filtered.slice(filtered.length - max) : filtered;
}
async function recordFeedbackEvents(repoDir, events) {
  if (events.length === 0) {
    return { recorded: 0, ignoredDismissed: 0, reopened: 0 };
  }
  return withStoreLock(repoDir, async () => {
    const store = await readFeedbackStore(repoDir);
    let recorded = 0;
    let ignoredDismissed = 0;
    let reopened = 0;
    for (const ev of events) {
      const sig = ev.signature.trim();
      if (!sig) continue;
      const nowIso = ev.at || (/* @__PURE__ */ new Date()).toISOString();
      const ws = sanitizeWorkspaceName(ev.workspace);
      const sessionId = (ev.sessionId || `anon-${nowIso.slice(0, 13)}`).trim();
      const detail = sanitizeDetail(ev.detail);
      const existing = store.items[sig];
      if (existing) {
        if (existing.status === "dismissed") {
          ignoredDismissed++;
          continue;
        }
        if (existing.status === "resolved") {
          const resolvedTime = existing.resolvedAt ? Date.parse(existing.resolvedAt) : 0;
          const eventTime = Date.parse(nowIso);
          if (!Number.isNaN(resolvedTime) && !Number.isNaN(eventTime) && eventTime <= resolvedTime) {
            continue;
          }
          existing.status = "open";
          existing.regressed = true;
          existing.severity = "high";
          existing.regressionCount = (existing.regressionCount ?? 0) + 1;
          reopened++;
        }
        existing.count += 1;
        const hadSession = existing.sessions.includes(sessionId);
        existing.sessions = appendUniqueCapped(
          existing.sessions,
          sessionId,
          MAX_SESSIONS_PER_ITEM
        );
        if (!hadSession) {
          existing.sessionCount += 1;
        }
        existing.workspaces = appendUniqueCapped(
          existing.workspaces,
          ws,
          MAX_WORKSPACES_PER_ITEM
        );
        existing.lastSeen = nowIso;
        existing.evidence = [
          ...existing.evidence,
          { at: nowIso, workspace: ws, ...ev.tool ? { tool: ev.tool } : {}, detail }
        ].slice(-MAX_EVIDENCE_PER_ITEM);
        if (ev.suggestedAction && !existing.suggestedAction) {
          existing.suggestedAction = sanitizeDetail(ev.suggestedAction, 220);
        }
        recorded++;
      } else {
        const item = {
          id: makeFeedbackId(sig),
          signature: sig,
          category: ev.category,
          severity: ev.severity,
          title: sanitizeDetail(ev.title, 120),
          summary: sanitizeDetail(ev.summary, 240),
          ...ev.suggestedAction ? { suggestedAction: sanitizeDetail(ev.suggestedAction, 220) } : {},
          status: "open",
          count: 1,
          sessions: [sessionId],
          sessionCount: 1,
          workspaces: [ws],
          firstSeen: nowIso,
          lastSeen: nowIso,
          evidence: [
            {
              at: nowIso,
              workspace: ws,
              ...ev.tool ? { tool: ev.tool } : {},
              detail
            }
          ]
        };
        store.items[sig] = item;
        recorded++;
      }
    }
    if (recorded > 0) {
      await persistStoreAndRender(repoDir, store);
    }
    return { recorded, ignoredDismissed, reopened };
  });
}
async function addQualitativeIdea(repoDir, input) {
  const title = sanitizeDetail(input.title, 120);
  const summary = sanitizeDetail(input.summary, 240);
  if (!title || title === "(no detail)") {
    return { ok: false, message: "Error: --title is required." };
  }
  if (!summary || summary === "(no detail)") {
    return { ok: false, message: "Error: --summary is required." };
  }
  const signature = `idea:${slugifySignaturePart(title)}`;
  return withStoreLock(repoDir, async () => {
    const store = await readFeedbackStore(repoDir);
    const existing = store.items[signature];
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const ws = sanitizeWorkspaceName(input.workspace);
    const sessionId = (input.sessionId || `idea-${nowIso.slice(0, 13)}`).trim();
    if (existing && existing.status === "dismissed" && !input.force) {
      return {
        ok: true,
        item: existing,
        skippedDismissed: true,
        message: `Skipped '${existing.id}' (${signature}): previously dismissed (${existing.dismissReason || "no reason"}). Pass --force to reopen.`
      };
    }
    if (existing) {
      existing.status = "open";
      existing.regressed = false;
      existing.severity = "high";
      existing.summary = summary;
      if (input.suggestedAction) {
        existing.suggestedAction = sanitizeDetail(input.suggestedAction, 220);
      }
      existing.count += 1;
      if (!existing.sessions.includes(sessionId)) {
        existing.sessions = appendUniqueCapped(
          existing.sessions,
          sessionId,
          MAX_SESSIONS_PER_ITEM
        );
        existing.sessionCount += 1;
      }
      existing.workspaces = appendUniqueCapped(
        existing.workspaces,
        ws,
        MAX_WORKSPACES_PER_ITEM
      );
      existing.lastSeen = nowIso;
      existing.evidence = [
        ...existing.evidence,
        { at: nowIso, workspace: ws, detail: summary }
      ].slice(-MAX_EVIDENCE_PER_ITEM);
      await persistStoreAndRender(repoDir, store);
      return {
        ok: true,
        item: existing,
        message: `Updated idea ${existing.id} (${signature}) and refreshed feedback.md.`
      };
    }
    const item = {
      id: makeFeedbackId(signature),
      signature,
      category: "idea",
      severity: "high",
      title,
      summary,
      ...input.suggestedAction ? { suggestedAction: sanitizeDetail(input.suggestedAction, 220) } : {},
      status: "open",
      count: 1,
      sessions: [sessionId],
      sessionCount: 1,
      workspaces: [ws],
      firstSeen: nowIso,
      lastSeen: nowIso,
      evidence: [{ at: nowIso, workspace: ws, detail: summary }]
    };
    store.items[signature] = item;
    await persistStoreAndRender(repoDir, store);
    return {
      ok: true,
      item,
      message: `Added idea ${item.id} (${signature}) and updated feedback.md.`
    };
  });
}
function canonicalizeForCompare(dir) {
  try {
    const real = fsSync.realpathSync(dir);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    const resolved = path.resolve(dir);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
}
function isSameDirectory(dirA, dirB) {
  return canonicalizeForCompare(dirA) === canonicalizeForCompare(dirB);
}
async function readStopCursors(repoDir) {
  const cursorPath = getStopCursorPath(repoDir);
  try {
    const raw = await fs.readFile(cursorPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
  }
  return {};
}
async function writeStopCursors(repoDir, cursors) {
  const entries = Object.entries(cursors).sort((a, b) => (b[1]?.updatedAt || "").localeCompare(a[1]?.updatedAt || "")).slice(0, MAX_STOP_CURSORS);
  const pruned = Object.fromEntries(entries);
  await atomicWriteFile(
    getStopCursorPath(repoDir),
    `${JSON.stringify(pruned, null, 2)}
`
  );
}

// src/utils/session-workspace.ts
import fs3 from "node:fs";
import os3 from "node:os";
import path3 from "node:path";

// src/utils/snapshot.ts
import { promises as fs2 } from "node:fs";
import os2 from "node:os";
import path2 from "node:path";
import { performance } from "node:perf_hooks";

// src/utils/exec-utils.ts
var DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
var strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

// src/utils/fs-utils.ts
var DEFAULT_IGNORE_DIRS = /* @__PURE__ */ new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".turbo",
  ".pnpm-store",
  ".yarn",
  ".bun",
  ".wrangler",
  ".vercel",
  ".parcel-cache",
  ".expo",
  ".astro",
  ".terraform",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
  ".idea",
  "vendor"
]);

// src/utils/snapshot.ts
var SNAPSHOT_COLLAPSE_DIRS = /* @__PURE__ */ new Set([
  "tmp",
  "temp",
  "output",
  "outputs",
  "artifacts",
  "ssl",
  "SSL",
  "playwright-report",
  "test-results",
  "coverage",
  "logs"
]);
var DEFAULT_IGNORE_DIRS_LOWER = new Set(
  [...DEFAULT_IGNORE_DIRS].map((d) => d.toLowerCase())
);
var SNAPSHOT_COLLAPSE_DIRS_LOWER = new Set(
  [...SNAPSHOT_COLLAPSE_DIRS].map((d) => d.toLowerCase())
);
function isSystemUserParentPath(p) {
  const lowerPosix = p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return lowerPosix === "/users" || lowerPosix === "/home" || /^[a-z]:\/users$/i.test(lowerPosix) || /^[a-z]:\/documents and settings$/i.test(lowerPosix);
}
function normalizePathForCompare(p) {
  const resolved = path2.resolve(p);
  const root = path2.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" || process.platform === "darwin" ? trimmed.toLowerCase() : trimmed;
}
async function boundedRealpath(p, deadlineMs) {
  if (deadlineMs === void 0) {
    return fs2.realpath(p).catch(() => p);
  }
  const res = await raceWithDeadline(fs2.realpath(p), deadlineMs);
  return res.ok ? res.value : p;
}
async function isHomeOrSystemRoot(workspaceDir, deadlineMs, env = process.env) {
  const resolved = path2.resolve(workspaceDir);
  if (path2.parse(resolved).root === resolved) return true;
  if (isSystemUserParentPath(resolved)) return true;
  const isFullAbsPath = (p) => process.platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(p) : path2.isAbsolute(p);
  const driveHome = process.platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
  const homeCandidates = /* @__PURE__ */ new Set();
  for (const cand of [env.HOME, env.USERPROFILE, driveHome]) {
    if (typeof cand === "string" && cand.trim() && isFullAbsPath(cand.trim())) {
      homeCandidates.add(path2.resolve(cand.trim()));
    }
  }
  if (homeCandidates.size === 0 || env === process.env) {
    try {
      const osHome = os2.homedir();
      if (osHome && isFullAbsPath(osHome)) {
        homeCandidates.add(path2.resolve(osHome));
      }
    } catch {
    }
  }
  const resolvedKey = normalizePathForCompare(resolved);
  for (const cand of homeCandidates) {
    if (normalizePathForCompare(cand) === resolvedKey) return true;
  }
  const candList = [...homeCandidates];
  const [realWorkspace, ...realCands] = await Promise.all([
    boundedRealpath(resolved, deadlineMs),
    ...candList.map((cand) => boundedRealpath(cand, deadlineMs))
  ]);
  if (path2.parse(realWorkspace).root === realWorkspace) return true;
  if (isSystemUserParentPath(realWorkspace)) return true;
  const wsKeys = /* @__PURE__ */ new Set([resolvedKey, normalizePathForCompare(realWorkspace)]);
  for (const realCand of realCands) {
    if (wsKeys.has(normalizePathForCompare(realCand))) return true;
  }
  return false;
}
var TIMEOUT_SENTINEL = Symbol("snapshot-timeout");
async function raceWithDeadline(promise, deadlineMs) {
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) {
    void promise.catch(() => {
    });
    return { ok: false, timedOut: true };
  }
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), remaining);
  });
  try {
    const res = await Promise.race([promise, timeoutPromise]);
    if (res === TIMEOUT_SENTINEL) {
      void promise.catch(() => {
      });
      return { ok: false, timedOut: true };
    }
    return { ok: true, value: res };
  } catch {
    return { ok: false, timedOut: false };
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
}
var MANIFEST_SKIP_SUBDIRS_LOWER = new Set(
  [
    "docs",
    "doc",
    "assets",
    "scripts",
    "test",
    "tests",
    "fixtures",
    "examples",
    ...SNAPSHOT_COLLAPSE_DIRS
  ].map((d) => d.toLowerCase())
);

// src/utils/session-workspace.ts
function isFullAbsolutePath(dirPath) {
  return process.platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(dirPath) : path3.isAbsolute(dirPath);
}
function canonicalizeDirSync(dirPath) {
  const resolved = path3.resolve(dirPath);
  try {
    return typeof fs3.realpathSync.native === "function" ? fs3.realpathSync.native(resolved) : fs3.realpathSync(resolved);
  } catch {
    return resolved;
  }
}
function isSameOrSubdir(candidate, root) {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const normCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  const normRoot = caseInsensitive ? root.toLowerCase() : root;
  const rel = path3.relative(normRoot, normCandidate);
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path3.sep}`) && !path3.isAbsolute(rel);
}
function isInstalledPluginPath(dirPath) {
  const posix = dirPath.replace(/\\/g, "/");
  return /(?:^|\/)(?:\.gemini\/(?:config\/|antigravity[^/]*\/)?plugins|\.agents\/plugins)\/[^/]+(?:\/|$)/i.test(
    posix
  );
}
function detectPluginInstallDir(candidateDir, scriptPluginRoot, env = process.env, options = {}) {
  const allowLinkedDevCheckout = options.allowLinkedDevCheckout === true;
  const resolvedCandidate = path3.resolve(candidateDir);
  const canonCandidate = canonicalizeDirSync(resolvedCandidate);
  for (const envRoot of [env.PLUGIN_ROOT, env.AGY_PLUGIN_ROOT]) {
    if (typeof envRoot === "string" && envRoot.trim()) {
      const trimmedEnvRoot = envRoot.trim();
      const resolvedEnvRoot = path3.resolve(trimmedEnvRoot);
      const canonEnvRoot = canonicalizeDirSync(resolvedEnvRoot);
      if (isSameOrSubdir(canonCandidate, canonEnvRoot)) {
        if (!allowLinkedDevCheckout) {
          return trimmedEnvRoot;
        }
        const isDevCheckout = fs3.existsSync(
          path3.join(canonEnvRoot, "src", "mcp-server.ts")
        );
        if (!isDevCheckout || isSameOrSubdir(resolvedCandidate, resolvedEnvRoot) || isInstalledPluginPath(resolvedCandidate)) {
          return trimmedEnvRoot;
        }
      }
    }
  }
  const resolvedScriptRoot = path3.resolve(scriptPluginRoot);
  const canonScriptRoot = canonicalizeDirSync(resolvedScriptRoot);
  if (isSameOrSubdir(canonCandidate, canonScriptRoot)) {
    const isRuntimeOnlyInstall = fs3.existsSync(path3.join(canonScriptRoot, "plugin.json")) && !fs3.existsSync(path3.join(canonScriptRoot, "src", "mcp-server.ts"));
    if (isInstalledPluginPath(resolvedCandidate) || isInstalledPluginPath(canonScriptRoot) || isRuntimeOnlyInstall) {
      return scriptPluginRoot;
    }
  }
  return null;
}
function isPluginInstallDir(candidateDir, scriptPluginRoot, env = process.env, options = {}) {
  return detectPluginInstallDir(candidateDir, scriptPluginRoot, env, options) !== null;
}
function resolveHomeFromEnv(env) {
  const driveHome = process.platform === "win32" && typeof env.HOMEDRIVE === "string" && typeof env.HOMEPATH === "string" && env.HOMEDRIVE.trim() && env.HOMEPATH.trim() ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}` : "";
  for (const cand of [env.HOME, env.USERPROFILE, driveHome]) {
    if (typeof cand === "string" && cand.trim() && isFullAbsolutePath(cand.trim())) {
      return path3.resolve(cand.trim());
    }
  }
  try {
    const osHome = os3.homedir();
    if (osHome && isFullAbsolutePath(osHome)) {
      return path3.resolve(osHome);
    }
  } catch {
  }
  return "";
}
function expandLeadingTilde(rawPath, env) {
  if (rawPath === "~") {
    return resolveHomeFromEnv(env) || rawPath;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    const home = resolveHomeFromEnv(env);
    return home ? path3.join(home, rawPath.slice(2)) : rawPath;
  }
  return rawPath;
}
function isExistingDirectorySync(dirPath) {
  try {
    return fs3.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}
function collectExplicitWorkspaceCandidates(payload) {
  const lists = [
    payload.workspacePaths,
    payload.workspace_paths,
    payload.workspaceRoots,
    payload.workspace_roots
  ];
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        out.push(item.trim());
      }
    }
  }
  return out;
}
async function resolveSessionWorkspaceDir(payload, scriptPluginRoot, env = process.env) {
  const rawExplicit = collectExplicitWorkspaceCandidates(payload);
  const validExplicitRoots = [];
  for (const item of rawExplicit) {
    const expanded = expandLeadingTilde(item, env);
    if (!isFullAbsolutePath(expanded)) continue;
    const resolved = path3.resolve(expanded);
    if (isExistingDirectorySync(resolved)) {
      validExplicitRoots.push(resolved);
    }
  }
  let primaryWorkspace = "";
  let primaryIsHomeOrRoot = false;
  let nonHomeExplicitRoots = [];
  if (validExplicitRoots.length > 0) {
    const homeFlags = await Promise.all(
      validExplicitRoots.map((root) => isHomeOrSystemRoot(root, void 0, env))
    );
    nonHomeExplicitRoots = validExplicitRoots.filter((_, idx) => !homeFlags[idx]);
    if (nonHomeExplicitRoots.length > 0) {
      primaryWorkspace = nonHomeExplicitRoots[0];
      primaryIsHomeOrRoot = false;
    } else {
      primaryWorkspace = validExplicitRoots[0];
      primaryIsHomeOrRoot = true;
    }
  }
  const rawCwd = typeof payload.cwd === "string" ? payload.cwd.trim() : "";
  const expandedCwd = rawCwd ? expandLeadingTilde(rawCwd, env) : "";
  const resolvedCwd = expandedCwd && isFullAbsolutePath(expandedCwd) ? path3.resolve(expandedCwd) : "";
  const validCwd = resolvedCwd && isExistingDirectorySync(resolvedCwd) && !isPluginInstallDir(resolvedCwd, scriptPluginRoot, env, {
    allowLinkedDevCheckout: true
  }) ? resolvedCwd : "";
  if (primaryWorkspace && validCwd) {
    if (await isHomeOrSystemRoot(validCwd, void 0, env)) {
      return primaryWorkspace;
    }
    if (primaryIsHomeOrRoot) {
      return validCwd;
    }
    const canonCwd = canonicalizeDirSync(validCwd);
    for (const root of nonHomeExplicitRoots) {
      if (isSameOrSubdir(canonCwd, canonicalizeDirSync(root))) {
        return validCwd;
      }
    }
    return primaryWorkspace;
  }
  return primaryWorkspace || validCwd;
}

// src/utils/stop-analyzer.ts
import { promises as fs4 } from "node:fs";
var EAGER_AGY_FAST_RE = /^mcp_agy-fast(?:_[a-z0-9-]+)*_(batch_search|apply_edits|read_slices|quick_outline|run_checks)$/i;
var ARTIFACT_BRAIN_RE = /(?:^|\/)\.gemini\/antigravity(?:-(?:cli|ide))?\/brain\/[^/]+\/+(.+)$/i;
var SCRATCH_SEGMENT_RE = /(?:^|\/)scratch(?:\/|$)/i;
var RUN_CHECKS_BUDGET_SEC = 150;
function unwrapTranscriptArgString(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
    }
  }
  return trimmed;
}
function parseTranscriptNumber(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  const unwrapped = unwrapTranscriptArgString(raw);
  if (!unwrapped) return null;
  const num = Number(unwrapped);
  return Number.isFinite(num) ? num : null;
}
function isTruthyTranscriptFlag(raw) {
  return raw === true || unwrapTranscriptArgString(raw).toLowerCase() === "true";
}
function isDaemonRunCommand(tc) {
  return isTruthyTranscriptFlag(tc.args?.IsDaemon ?? tc.args?.isDaemon);
}
function isSwarmAddMissingCli(tc) {
  const args = tc.args;
  if (!args || typeof args !== "object") return false;
  const action = unwrapTranscriptArgString(args.action ?? args.Action).toLowerCase();
  if (action !== "add") return false;
  const name = unwrapTranscriptArgString(args.name ?? args.Name).toLowerCase();
  if (name === "monitor" || name === "narrator") return false;
  const brief = unwrapTranscriptArgString(args.brief ?? args.Brief);
  if (!brief) return false;
  return !/(?:^|\s)--cli(?:\s|$)|\bagy-fast-mcp\b/i.test(brief);
}
function isDefineSubagentMissingMcp(tc) {
  const args = tc.args;
  if (!args || typeof args !== "object") return false;
  return !isTruthyTranscriptFlag(args.EnableMCPTools ?? args.enableMCPTools);
}
function isNonBatchableRunCommand(tc) {
  if (isDaemonRunCommand(tc)) return true;
  const waitMs = parseTranscriptNumber(
    tc.args?.WaitMsBeforeAsync ?? tc.args?.waitMsBeforeAsync
  );
  if (waitMs !== null && waitMs >= 0 && waitMs <= 500) {
    return true;
  }
  const notifyTimeoutSec = parseTranscriptNumber(
    tc.args?.NotificationTimeoutSeconds ?? tc.args?.notificationTimeoutSeconds
  );
  if (notifyTimeoutSec !== null && notifyTimeoutSec > RUN_CHECKS_BUDGET_SEC) {
    return true;
  }
  return false;
}
function hasTruthyArtifactMetadata(meta) {
  if (!meta) return false;
  if (typeof meta === "object") return true;
  if (typeof meta === "string") {
    const normalized = meta.trim().toLowerCase();
    return Boolean(
      normalized && normalized !== "null" && normalized !== "false" && normalized !== "undefined"
    );
  }
  return false;
}
function isArtifactToolCall(tc) {
  const args = tc.args;
  if (!args || typeof args !== "object") return false;
  if (hasTruthyArtifactMetadata(args.ArtifactMetadata ?? args.artifactMetadata)) {
    return true;
  }
  const rawPath = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.FilePath ?? args.filePath;
  const normalized = unwrapTranscriptArgString(rawPath).replace(/\\/g, "/");
  if (!normalized) return false;
  const match = ARTIFACT_BRAIN_RE.exec(normalized);
  if (!match) return false;
  const relativeUnderBrainId = match[1] ?? "";
  return !SCRATCH_SEGMENT_RE.test(relativeUnderBrainId);
}
function isNonBatchableEditCall(rawName, tc) {
  if (isArtifactToolCall(tc)) return true;
  if (rawName === "write_file" && isTruthyTranscriptFlag(tc.args?.Append ?? tc.args?.append)) {
    return true;
  }
  return false;
}
function normalizePathForContainment(rawPath) {
  let normalized = rawPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return "";
  if (/^[a-z]:/i.test(normalized) || normalized.startsWith("//")) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}
function isSameOrSubpath(candidate, parent) {
  if (!candidate || !parent) return false;
  if (candidate === parent) return true;
  return candidate.startsWith(`${parent}/`);
}
function extractApplyEditsCwd(tc) {
  const args = tc.args;
  if (!args || typeof args !== "object") return "";
  const direct = unwrapTranscriptArgString(args.cwd ?? args.Cwd);
  if (direct) return normalizePathForContainment(direct);
  const name = typeof tc.name === "string" ? tc.name.trim() : "";
  if (name === "call_mcp_tool") {
    const rawNested = args.Arguments ?? args.arguments;
    if (rawNested && typeof rawNested === "object" && !Array.isArray(rawNested)) {
      const nestedCwd = unwrapTranscriptArgString(
        rawNested.cwd ?? rawNested.Cwd
      );
      return normalizePathForContainment(nestedCwd);
    }
    const nestedStr = unwrapTranscriptArgString(rawNested);
    if (nestedStr.startsWith("{")) {
      try {
        const parsed = JSON.parse(nestedStr);
        const nestedCwd = unwrapTranscriptArgString(parsed?.cwd ?? parsed?.Cwd);
        return normalizePathForContainment(nestedCwd);
      } catch {
      }
    }
  }
  return "";
}
function countPackableParallelApplyEdits(calls, workspaceDir) {
  if (calls.length < 2) return 0;
  const ws = workspaceDir ? normalizePathForContainment(workspaceDir) : "";
  const cwds = calls.map((tc) => extractApplyEditsCwd(tc) || ws);
  let packable = 0;
  for (let i = 0; i < cwds.length; i++) {
    const cwdA = cwds[i];
    let hasPackablePeer = false;
    for (let j = 0; j < cwds.length; j++) {
      if (i === j) continue;
      const cwdB = cwds[j];
      if (!cwdA || !cwdB || isSameOrSubpath(cwdA, cwdB) || isSameOrSubpath(cwdB, cwdA) || ws && isSameOrSubpath(cwdA, ws) && isSameOrSubpath(cwdB, ws)) {
        hasPackablePeer = true;
        break;
      }
    }
    if (hasPackablePeer) packable++;
  }
  return packable;
}
function resolveAgyFastCanonicalTool(tc) {
  const name = typeof tc.name === "string" ? tc.name.trim() : "";
  if (!name) return null;
  const eagerMatch = EAGER_AGY_FAST_RE.exec(name);
  if (eagerMatch) {
    return eagerMatch[1].toLowerCase();
  }
  if (name === "call_mcp_tool" && tc.args && typeof tc.args === "object") {
    const serverName = unwrapTranscriptArgString(
      tc.args.ServerName ?? tc.args.serverName
    ).toLowerCase();
    const toolName = unwrapTranscriptArgString(
      tc.args.ToolName ?? tc.args.toolName
    ).toLowerCase();
    if (serverName.includes("agy-fast") && (toolName === "batch_search" || toolName === "apply_edits" || toolName === "read_slices" || toolName === "quick_outline" || toolName === "run_checks")) {
      return toolName;
    }
  }
  return null;
}
var REFLECTION_BLOCK_RE = /```agy-fast-idea\s*\r?\n([\s\S]*?)```/gi;
function extractReflectionIdeasFromText(text) {
  const ideas = [];
  if (!text || !text.includes("agy-fast-idea")) return ideas;
  REFLECTION_BLOCK_RE.lastIndex = 0;
  let match;
  while ((match = REFLECTION_BLOCK_RE.exec(text)) !== null) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      continue;
    }
    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    for (const entry of candidates) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry;
      const title = typeof obj.title === "string" ? obj.title.trim() : "";
      const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
      const action = typeof obj.action === "string" ? obj.action.trim() : typeof obj.suggestedAction === "string" ? obj.suggestedAction.trim() : void 0;
      if (title && summary) {
        ideas.push({ title, summary, ...action ? { action } : {} });
        if (ideas.length >= 2) return ideas;
      }
    }
  }
  return ideas;
}
function analyzeTranscriptLines(rawText, options) {
  const lines = rawText.split(/\r?\n/);
  let maxStepIndex = options.lastStepIndex;
  let agyFastCallCount = 0;
  let hadStepError = false;
  const reflectionIdeas = [];
  const turns = [[]];
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const idx = typeof parsed.step_index === "number" && Number.isInteger(parsed.step_index) ? parsed.step_index : -1;
    if (idx <= options.lastStepIndex) continue;
    if (idx > maxStepIndex) maxStepIndex = idx;
    const status = typeof parsed.status === "string" ? parsed.status.trim().toUpperCase() : "";
    if (status === "ERROR") {
      hadStepError = true;
    }
    if (parsed.type === "USER_INPUT") {
      if (turns[turns.length - 1].length > 0) {
        turns.push([]);
      }
      continue;
    }
    if (parsed.type === "PLANNER_RESPONSE") {
      if (typeof parsed.content === "string" && parsed.content.includes("agy-fast-idea")) {
        for (const idea of extractReflectionIdeasFromText(parsed.content)) {
          if (reflectionIdeas.length < 2) reflectionIdeas.push(idea);
        }
      }
      if (Array.isArray(parsed.tool_calls)) {
        const calls = parsed.tool_calls.filter(
          (c) => Boolean(c) && typeof c === "object"
        );
        if (calls.length > 0) {
          turns[turns.length - 1].push({
            calls,
            isFailed: status === "ERROR" || status === "CANCELED"
          });
        }
      }
    }
  }
  const events = [];
  const emittedInDelta = /* @__PURE__ */ new Set();
  const pushOnce = (ev) => {
    if (emittedInDelta.has(ev.signature)) return;
    emittedInDelta.add(ev.signature);
    events.push(ev);
  };
  for (const turnSteps of turns) {
    if (turnSteps.length === 0) continue;
    let editStreak = 0;
    let maxEditStreak = 0;
    let applyEditsUsed = 0;
    let runChecksUsed = 0;
    let maxParallelCommandsInStep = 0;
    for (const step of turnSteps) {
      const parallelToolCounts = /* @__PURE__ */ new Map();
      const applyEditsCallsInStep = [];
      let stepCommands = 0;
      let stepEdits = 0;
      let stepExecutedCommand = false;
      for (const tc of step.calls) {
        const rawName = typeof tc.name === "string" ? tc.name.trim() : "";
        if (rawName === "edit_file" || rawName === "write_file") {
          if (!step.isFailed && !isNonBatchableEditCall(rawName, tc)) {
            stepEdits++;
          }
        } else if (rawName === "run_command") {
          stepExecutedCommand = true;
          if (!step.isFailed && !isNonBatchableRunCommand(tc)) {
            stepCommands++;
          }
        } else if (rawName === "swarm" && !step.isFailed && isSwarmAddMissingCli(tc)) {
          pushOnce({
            signature: "bypass:swarm-missing-cli",
            category: "bypass",
            severity: "medium",
            title: "Swarm worker brief omitted agy-fast --cli",
            summary: "Coordinator called swarm(action='add') without agy-fast --cli instructions in brief; swarm workers lack MCP/rules.",
            suggestedAction: "Include the Rule 6 --cli / agy-fast-mcp snippet in every swarm add brief.",
            workspace: options.workspaceDir,
            sessionId: options.sessionId,
            tool: "swarm",
            detail: "swarm add brief lacked --cli or agy-fast-mcp"
          });
        } else if (rawName === "define_subagent" && !step.isFailed && isDefineSubagentMissingMcp(tc)) {
          pushOnce({
            signature: "bypass:subagent-missing-mcp",
            category: "bypass",
            severity: "medium",
            title: "define_subagent omitted EnableMCPTools: true",
            summary: "Custom subagent defined without EnableMCPTools: true cannot access agy-fast MCP tools.",
            suggestedAction: "Set EnableMCPTools: true when calling define_subagent for coding/research agents.",
            workspace: options.workspaceDir,
            sessionId: options.sessionId,
            tool: "define_subagent",
            detail: "define_subagent missing EnableMCPTools: true"
          });
        }
        const agyTool = resolveAgyFastCanonicalTool(tc);
        if (agyTool) {
          agyFastCallCount++;
          if (agyTool === "apply_edits") {
            applyEditsUsed++;
            applyEditsCallsInStep.push(tc);
          }
          if (agyTool === "run_checks") {
            runChecksUsed++;
            stepExecutedCommand = true;
          }
          parallelToolCounts.set(
            agyTool,
            (parallelToolCounts.get(agyTool) ?? 0) + 1
          );
        }
      }
      if (stepEdits > 0) {
        editStreak += stepEdits;
        if (editStreak > maxEditStreak) {
          maxEditStreak = editStreak;
        }
      }
      if (stepExecutedCommand) {
        editStreak = 0;
      }
      if (stepCommands > maxParallelCommandsInStep) {
        maxParallelCommandsInStep = stepCommands;
      }
      for (const [agyTool, count] of parallelToolCounts.entries()) {
        const effectiveCount = agyTool === "apply_edits" ? countPackableParallelApplyEdits(applyEditsCallsInStep, options.workspaceDir) : count;
        if (effectiveCount >= 2) {
          pushOnce({
            signature: `bypass:parallel-duplicate:${agyTool}`,
            category: "bypass",
            severity: "medium",
            title: `Parallel duplicate ${agyTool} calls in one turn`,
            summary: `Agent issued ${effectiveCount} parallel calls to '${agyTool}' in a single step instead of packing them into 1 call.`,
            suggestedAction: `Reinforce single-call batching for '${agyTool}' in rules/AGENTS.md or tool description.`,
            workspace: options.workspaceDir,
            sessionId: options.sessionId,
            tool: agyTool,
            detail: `${effectiveCount} parallel ${agyTool} calls in one step`
          });
        }
      }
    }
    if (maxEditStreak >= 3 && applyEditsUsed === 0) {
      pushOnce({
        signature: "bypass:serial-edits",
        category: "bypass",
        severity: "medium",
        title: "Serial edit_file/write_file calls bypassed apply_edits",
        summary: "Agent made >=3 edit_file/write_file calls in a single turn without using apply_edits.",
        suggestedAction: "Inspect why apply_edits was skipped (schema friction, error recovery, or AGENTS.md rule clarity).",
        workspace: options.workspaceDir,
        sessionId: options.sessionId,
        tool: "apply_edits",
        detail: `${maxEditStreak} serial edit_file/write_file calls in 1 turn`
      });
    }
    if (runChecksUsed === 0 && maxParallelCommandsInStep >= 2) {
      pushOnce({
        signature: "bypass:serial-commands",
        category: "bypass",
        severity: "medium",
        title: "Parallel run_command calls bypassed run_checks",
        summary: "Agent made >=2 parallel run_command calls in a single step without batching via run_checks.",
        suggestedAction: "Clarify run_checks routing rule or investigate command-batching ergonomics.",
        workspace: options.workspaceDir,
        sessionId: options.sessionId,
        tool: "run_checks",
        detail: `${maxParallelCommandsInStep} parallel run_command calls in 1 step`
      });
    }
  }
  return {
    events,
    maxStepIndex,
    agyFastCallCount,
    hadStepError,
    reflectionIdeas
  };
}
var MAX_TRANSCRIPT_READ_BYTES = 12 * 1024 * 1024;
async function analyzeTranscriptFile(transcriptPath, options) {
  try {
    const stat = await fs4.stat(transcriptPath);
    if (!stat.isFile() || stat.size === 0) {
      return {
        events: [],
        maxStepIndex: options.lastStepIndex,
        agyFastCallCount: 0,
        hadStepError: false,
        reflectionIdeas: []
      };
    }
    let raw;
    if (stat.size <= MAX_TRANSCRIPT_READ_BYTES) {
      raw = await fs4.readFile(transcriptPath, "utf8");
    } else {
      const fh = await fs4.open(transcriptPath, "r");
      try {
        const buf = Buffer.allocUnsafe(MAX_TRANSCRIPT_READ_BYTES);
        const startPos = stat.size - MAX_TRANSCRIPT_READ_BYTES;
        const { bytesRead } = await fh.read(buf, 0, MAX_TRANSCRIPT_READ_BYTES, startPos);
        const chunk = buf.subarray(0, bytesRead).toString("utf8");
        const firstNewline = chunk.indexOf("\n");
        raw = firstNewline >= 0 ? chunk.slice(firstNewline + 1) : chunk;
      } finally {
        await fh.close().catch(() => {
        });
      }
    }
    return analyzeTranscriptLines(raw, options);
  } catch {
    return {
      events: [],
      maxStepIndex: options.lastStepIndex,
      agyFastCallCount: 0,
      hadStepError: false,
      reflectionIdeas: []
    };
  }
}

// src/session-stop.ts
var MIN_AGY_FAST_CALLS_FOR_REFLECTION = 4;
var REFLECTION_PROMPT = [
  "[agy-fast 1-shot hands-on reflection]",
  "You actively used agy-fast in this session.",
  "Speaking STRICTLY from concrete friction, workarounds, missing capabilities, or speed bottlenecks you directly experienced here (never generic or speculative fluff):",
  "Is there 1 genuinely valuable feature addition, tool option, or bug fix for agy-fast that would have made this work noticeably faster?",
  'If YES, reply with ONLY a fenced ```agy-fast-idea JSON block (no tool calls): {"title":"short specific title","summary":"what happened in this session and why it cost time","action":"concrete change in agy-fast"}.',
  "If NO (everything worked smoothly or nothing truly high-signal), reply with just: No agy-fast feedback."
].join(" ");
var MAX_STDIN_BYTES = 256 * 1024;
async function readStdin(timeoutMs = 1200) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const endsWithCloseBrace = (buf) => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i];
        if (b === 32 || b === 9 || b === 10 || b === 13) continue;
        return b === 125;
      }
      return false;
    };
    const hasCompleteJsonObject = () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text);
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };
    const onData = (chunk) => {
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
    const ignoreLateError = () => {
    };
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
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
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
function writeAndExit(payload = {}) {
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
    process.stdout.write(`${JSON.stringify(payload)}
`, done);
  } catch {
    done();
  }
}
async function main() {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit();
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      writeAndExit();
      return;
    }
    const pluginDir = path4.resolve(
      path4.dirname(fileURLToPath(import.meta.url)),
      ".."
    );
    const repoDir = resolveFeedbackRepoDir({
      env: process.env,
      pluginRoot: pluginDir
    });
    if (!repoDir) {
      writeAndExit();
      return;
    }
    const transcriptPath = typeof payload.transcriptPath === "string" ? payload.transcriptPath : typeof payload.transcript_path === "string" ? payload.transcript_path : "";
    if (!transcriptPath.trim()) {
      writeAndExit();
      return;
    }
    const conversationId = typeof payload.conversationId === "string" && payload.conversationId.trim() || typeof payload.conversation_id === "string" && payload.conversation_id.trim() || `stop-${path4.basename(path4.dirname(transcriptPath))}`;
    const workspaceDir = await resolveSessionWorkspaceDir(payload, pluginDir, process.env) || payload.cwd || void 0;
    const cursors = await readStopCursors(repoDir);
    const prev = cursors[conversationId];
    const lastStepIndex = prev?.lastStepIndex ?? -1;
    const {
      events,
      maxStepIndex,
      agyFastCallCount,
      hadStepError,
      reflectionIdeas
    } = await analyzeTranscriptFile(transcriptPath, {
      lastStepIndex,
      sessionId: conversationId,
      workspaceDir
    });
    const totalAgyFastCalls = (prev?.agyFastCalls ?? 0) + agyFastCallCount;
    const hadFriction = Boolean(prev?.hadFriction) || events.length > 0 || agyFastCallCount > 0 && hadStepError;
    let reflectionState = prev?.reflectionState ?? "idle";
    if (events.length > 0) {
      await recordFeedbackEvents(repoDir, events).catch(() => {
      });
    }
    if (reflectionState === "pending") {
      reflectionState = "done";
      cursors[conversationId] = {
        lastStepIndex: Math.max(lastStepIndex, maxStepIndex),
        agyFastCalls: totalAgyFastCalls,
        hadFriction,
        reflectionState,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      await writeStopCursors(repoDir, cursors).catch(() => {
      });
      for (const idea of reflectionIdeas) {
        await addQualitativeIdea(repoDir, {
          title: idea.title,
          summary: idea.summary,
          suggestedAction: idea.action,
          workspace: workspaceDir,
          sessionId: conversationId
        }).catch(() => {
        });
      }
      writeAndExit({});
      return;
    }
    const reflectEnv = process.env.AGY_FAST_FEEDBACK_REFLECT?.trim().toLowerCase();
    const reflectionEnabled = reflectEnv !== "off" && reflectEnv !== "0" && reflectEnv !== "false";
    const continuationActive = Boolean(
      payload.continuationActive ?? payload.continuation_active ?? false
    );
    const fullyIdle = (payload.fullyIdle ?? payload.fully_idle) !== false;
    const terminationReason = typeof payload.terminationReason === "string" ? payload.terminationReason : typeof payload.termination_reason === "string" ? payload.termination_reason : "";
    const inFeedbackRepo = Boolean(workspaceDir) && isSameDirectory(repoDir, workspaceDir);
    const experiencedEnough = totalAgyFastCalls >= MIN_AGY_FAST_CALLS_FOR_REFLECTION || totalAgyFastCalls >= 1 && hadFriction;
    const shouldReflect = reflectionEnabled && reflectionState === "idle" && !continuationActive && fullyIdle && terminationReason === "NO_TOOL_CALL" && !inFeedbackRepo && experiencedEnough;
    if (shouldReflect) {
      cursors[conversationId] = {
        lastStepIndex: Math.max(lastStepIndex, maxStepIndex),
        agyFastCalls: totalAgyFastCalls,
        hadFriction,
        reflectionState: "pending",
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      await writeStopCursors(repoDir, cursors).catch(() => {
      });
      writeAndExit({
        decision: "continue",
        reason: REFLECTION_PROMPT
      });
      return;
    }
    if (maxStepIndex > lastStepIndex) {
      cursors[conversationId] = {
        lastStepIndex: maxStepIndex,
        agyFastCalls: totalAgyFastCalls,
        hadFriction,
        reflectionState,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      await writeStopCursors(repoDir, cursors).catch(() => {
      });
    }
  } catch {
  }
  writeAndExit({});
}
void main();
