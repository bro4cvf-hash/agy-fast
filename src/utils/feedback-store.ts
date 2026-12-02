import crypto from "node:crypto";
import fsSync from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export type FeedbackSeverity = "high" | "medium" | "low";
export type FeedbackStatus = "open" | "resolved" | "dismissed";
export type FeedbackCategory =
  | "crash"
  | "arg_corruption"
  | "edit_mismatch"
  | "spill"
  | "slow"
  | "unsupported_ext"
  | "batch_one"
  | "bypass"
  | "idea";

export interface FeedbackEvidence {
  at: string;
  workspace: string;
  tool?: string;
  detail: string;
}

export interface FeedbackItem {
  id: string;
  signature: string;
  category: FeedbackCategory;
  severity: FeedbackSeverity;
  title: string;
  summary: string;
  suggestedAction?: string;
  status: FeedbackStatus;
  count: number;
  sessions: string[];
  sessionCount: number;
  workspaces: string[];
  firstSeen: string;
  lastSeen: string;
  evidence: FeedbackEvidence[];
  dismissReason?: string;
  dismissedAt?: string;
  resolvedCommit?: string;
  resolvedAt?: string;
  regressed?: boolean;
  regressionCount?: number;
}

export interface FeedbackStore {
  version: 1;
  updatedAt: string;
  items: Record<string, FeedbackItem>;
}

export interface FeedbackEventInput {
  signature: string;
  category: FeedbackCategory;
  severity: FeedbackSeverity;
  title: string;
  summary: string;
  suggestedAction?: string;
  workspace?: string;
  sessionId?: string;
  tool?: string;
  detail: string;
  at?: string;
}

export interface StopCursorEntry {
  lastStepIndex: number;
  agyFastCalls?: number;
  hadFriction?: boolean;
  reflectionState?: "idle" | "pending" | "done";
  updatedAt: string;
}

export type StopCursorMap = Record<string, StopCursorEntry>;

const STORE_DIR_NAME = ".agy-fast";
const STORE_FILE_NAME = "feedback-store.json";
const STOP_CURSOR_FILE_NAME = "stop-cursors.json";
const LOCK_FILE_NAME = "store.lock";
const MARKDOWN_FILE_NAME = "feedback.md";

const MAX_EVIDENCE_PER_ITEM = 5;
const MAX_SESSIONS_PER_ITEM = 50;
const MAX_WORKSPACES_PER_ITEM = 20;
const MAX_STOP_CURSORS = 100;
const RECURRING_SESSION_THRESHOLD = 2;

const IMMEDIATE_CATEGORIES = new Set<FeedbackCategory>([
  "crash",
  "arg_corruption",
  "idea",
]);

function getHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") {
    const driveHome =
      env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : "";
    return env.USERPROFILE || driveHome || env.HOME || os.homedir();
  }
  return env.HOME || env.USERPROFILE || os.homedir();
}

export function getFeedbackCacheConfigPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env.AGY_FAST_CACHE_DIR?.trim();
  const cacheDir = custom
    ? path.resolve(custom)
    : path.join(getHomeDir(env), ".gemini", "cache", "agy-fast");
  return path.join(cacheDir, "config.json");
}

function isFeedbackDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.AGY_FAST_FEEDBACK?.trim().toLowerCase();
  return raw === "off" || raw === "0" || raw === "false" || raw === "disabled";
}

function isDirectorySync(targetPath: string): boolean {
  try {
    return fsSync.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isDevSourceRepoSync(dir: string): boolean {
  try {
    return (
      fsSync.existsSync(path.join(dir, "package.json")) &&
      fsSync.existsSync(path.join(dir, "src", "mcp-server-core.ts"))
    );
  } catch {
    return false;
  }
}

export function resolveFeedbackRepoDir(options?: {
  env?: NodeJS.ProcessEnv;
  pluginRoot?: string;
  explicitRepoDir?: string;
}): string | null {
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
    const parsed = JSON.parse(raw) as { feedbackRepoDir?: unknown };
    if (
      typeof parsed?.feedbackRepoDir === "string" &&
      parsed.feedbackRepoDir.trim()
    ) {
      const resolved = path.resolve(parsed.feedbackRepoDir.trim());
      if (isDirectorySync(resolved)) return resolved;
    }
  } catch {
    // Missing or unreadable config.json is fine
  }

  if (options?.pluginRoot?.trim()) {
    const resolved = path.resolve(options.pluginRoot.trim());
    if (isDevSourceRepoSync(resolved)) return resolved;
  }

  return null;
}

export function getFeedbackStoreDir(repoDir: string): string {
  return path.join(repoDir, STORE_DIR_NAME);
}

export function getFeedbackStorePath(repoDir: string): string {
  return path.join(repoDir, STORE_DIR_NAME, STORE_FILE_NAME);
}

export function getStopCursorPath(repoDir: string): string {
  return path.join(repoDir, STORE_DIR_NAME, STOP_CURSOR_FILE_NAME);
}

export function getFeedbackMarkdownPath(repoDir: string): string {
  return path.join(repoDir, MARKDOWN_FILE_NAME);
}

export function makeFeedbackId(signature: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(signature)
    .digest("hex")
    .slice(0, 6);
  return `fb-${hash}`;
}

export function slugifySignaturePart(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "item";
}

export function sanitizeWorkspaceName(raw?: string): string {
  if (!raw || !raw.trim()) return "unknown";
  const normalized = raw.trim().replace(/[\\/]+$/, "");
  const base = path.basename(normalized);
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 48);
  return cleaned || "unknown";
}

export function sanitizeDetail(raw: string, maxLen = 160): string {
  let out = String(raw || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Redact absolute Windows and POSIX paths while keeping at most the file extension if obvious
  out = out.replace(
    /[A-Za-z]:\\(?:[^\s"'`<>|;,)\]]+\\)+([^\s"'`<>|;,)\]]+)/g,
    (_m, file: string) => {
      const ext = path.extname(file);
      return ext && ext.length <= 12 ? `<path/*${ext}>` : "<path>";
    },
  );
  out = out.replace(
    /(?:\/(?:Users|home|var|tmp|opt|etc|mnt|Volumes)\/[^\s"'`<>|;,)\]]+)/g,
    "<path>",
  );

  // Redact common secret/token formats
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    "<redacted>",
  );
  out = out.replace(
    /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
    "Bearer <redacted>",
  );
  out = out.replace(
    /\b(Token|Authorization|api[_-]?key|password|secret)\s*[:=]\s*\S+/gi,
    "$1=<redacted>",
  );

  if (out.length > maxLen) {
    out = `${out.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
  }
  return out || "(no detail)";
}

export function isSurfacedItem(item: FeedbackItem): boolean {
  if (item.status !== "open") return false;
  if (item.regressed) return true;
  if (item.severity === "high" || IMMEDIATE_CATEGORIES.has(item.category)) {
    return item.count >= 1;
  }
  return item.sessionCount >= RECURRING_SESSION_THRESHOLD;
}

function createEmptyStore(nowIso = new Date().toISOString()): FeedbackStore {
  return {
    version: 1,
    updatedAt: nowIso,
    items: {},
  };
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  await fs.writeFile(tmpPath, content, "utf8");
  try {
    await fs.rename(tmpPath, filePath);
  } catch {
    try {
      await fs.copyFile(tmpPath, filePath);
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }
}

async function withStoreLock<T>(
  repoDir: string,
  fn: () => Promise<T>,
  timeoutMs = 1200,
): Promise<T> {
  const storeDir = getFeedbackStoreDir(repoDir);
  await fs.mkdir(storeDir, { recursive: true });
  const lockPath = path.join(storeDir, LOCK_FILE_NAME);
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.writeFile(`${process.pid}:${Date.now()}\n`, "utf8").catch(() => {});
      await handle.close().catch(() => {});
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") break;
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > 5000) {
          await fs.rm(lockPath, { force: true }).catch(() => {});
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
      await fs.rm(lockPath, { force: true }).catch(() => {});
    }
  }
}

export async function readFeedbackStore(repoDir: string): Promise<FeedbackStore> {
  const storePath = getFeedbackStorePath(repoDir);
  try {
    const raw = await fs.readFile(storePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<FeedbackStore>;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.items &&
      typeof parsed.items === "object" &&
      !Array.isArray(parsed.items)
    ) {
      return {
        version: 1,
        updatedAt:
          typeof parsed.updatedAt === "string"
            ? parsed.updatedAt
            : new Date().toISOString(),
        items: parsed.items as Record<string, FeedbackItem>,
      };
    }
  } catch {
    // Missing or corrupt store -> start clean
  }
  return createEmptyStore();
}

async function persistStoreAndRender(
  repoDir: string,
  store: FeedbackStore,
): Promise<void> {
  store.updatedAt = new Date().toISOString();
  await atomicWriteFile(
    getFeedbackStorePath(repoDir),
    `${JSON.stringify(store, null, 2)}\n`,
  );
  const md = renderFeedbackMarkdown(store);
  await atomicWriteFile(getFeedbackMarkdownPath(repoDir), md);
}

function severityRank(item: FeedbackItem): number {
  if (item.regressed) return 0;
  if (item.severity === "high") return 1;
  if (item.severity === "medium") return 2;
  return 3;
}

function sortItemsForDisplay(items: FeedbackItem[]): FeedbackItem[] {
  return [...items].sort((a, b) => {
    const sr = severityRank(a) - severityRank(b);
    if (sr !== 0) return sr;
    if (b.sessionCount !== a.sessionCount) return b.sessionCount - a.sessionCount;
    if (b.count !== a.count) return b.count - a.count;
    return b.lastSeen.localeCompare(a.lastSeen);
  });
}

function formatDateShort(iso?: string): string {
  if (!iso) return "unknown";
  return iso.slice(0, 10);
}

function formatItemBlock(item: FeedbackItem): string {
  const tags: string[] = [item.category, item.severity];
  if (item.regressed) tags.unshift("REGRESSION");
  const wsList =
    item.workspaces.length > 0 ? item.workspaces.join(", ") : "unknown";
  const lines: string[] = [
    `### \`${item.id}\` — ${item.title} [${tags.join(" | ")}]`,
    `- **Signature**: \`${item.signature}\``,
    `- **Impact**: ${item.count} hit(s) across ${item.sessionCount} session(s) · workspaces: ${wsList} · last seen: ${formatDateShort(item.lastSeen)}`,
    `- **Summary**: ${item.summary}`,
  ];
  if (item.suggestedAction) {
    lines.push(`- **Suggested action**: ${item.suggestedAction}`);
  }
  if (item.regressed && item.resolvedCommit) {
    lines.push(
      `- **Regression note**: previously resolved in \`${item.resolvedCommit}\` (${formatDateShort(item.resolvedAt)}) and recurred.`,
    );
  }
  const latestEvidence = item.evidence.slice(-3);
  if (latestEvidence.length > 0) {
    lines.push("- **Recent evidence**:");
    for (const ev of latestEvidence) {
      const toolTag = ev.tool ? ` [${ev.tool}]` : "";
      lines.push(
        `  - \`${formatDateShort(ev.at)}\` (${ev.workspace})${toolTag}: ${ev.detail}`,
      );
    }
  }
  return lines.join("\n");
}

export function renderFeedbackMarkdown(store: FeedbackStore): string {
  const allItems = Object.values(store.items);
  const openItems = allItems.filter((i) => i.status === "open");
  const surfaced = sortItemsForDisplay(openItems.filter(isSurfacedItem));
  const watching = openItems.filter((i) => !isSurfacedItem(i));
  const resolved = allItems
    .filter((i) => i.status === "resolved")
    .sort((a, b) => (b.resolvedAt || b.lastSeen).localeCompare(a.resolvedAt || a.lastSeen));
  const dismissed = allItems
    .filter((i) => i.status === "dismissed")
    .sort((a, b) => (b.dismissedAt || b.lastSeen).localeCompare(a.dismissedAt || a.lastSeen));

  const regressions = surfaced.filter((i) => i.regressed);
  const highPriority = surfaced.filter(
    (i) => !i.regressed && (i.severity === "high" || IMMEDIATE_CATEGORIES.has(i.category)),
  );
  const recurring = surfaced.filter(
    (i) => !i.regressed && !(i.severity === "high" || IMMEDIATE_CATEGORIES.has(i.category)),
  );

  const out: string[] = [
    "# agy-fast Evolution Feedback",
    "",
    "> Auto-generated from `.agy-fast/feedback-store.json`. Do not hand-edit.",
    "> Triage with `/evolve` or `node dist/mcp-server.mjs --cli feedback <list|add|dismiss|resolve|render>`.",
    "",
    `- **Updated**: ${formatDateShort(store.updatedAt)} | **Surfaced**: ${surfaced.length} | **Watching (<2 sessions)**: ${watching.length} | **Resolved**: ${resolved.length} | **Dismissed**: ${dismissed.length}`,
    "",
  ];

  if (surfaced.length === 0) {
    out.push("## Actionable Queue", "");
    out.push("No actionable feedback right now — all quiet.");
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
      "",
    );
  }

  if (resolved.length > 0 || dismissed.length > 0) {
    out.push("<details>", "<summary>Resolved & Dismissed History</summary>", "");
    if (resolved.length > 0) {
      out.push("### Resolved", "");
      for (const item of resolved.slice(0, 20)) {
        const sha = item.resolvedCommit ? ` (\`${item.resolvedCommit}\`)` : "";
        out.push(
          `- \`${item.id}\` ${item.title}${sha} — ${formatDateShort(item.resolvedAt)}`,
        );
      }
      out.push("");
    }
    if (dismissed.length > 0) {
      out.push("### Dismissed (Permanently Silenced)", "");
      for (const item of dismissed.slice(0, 20)) {
        const reason = item.dismissReason ? ` — ${item.dismissReason}` : "";
        out.push(`- \`${item.id}\` \`${item.signature}\`${reason}`);
      }
      out.push("");
    }
    out.push("</details>", "");
  }

  return `${out.join("\n").trimEnd()}\n`;
}

function appendUniqueCapped(list: string[], value: string, max: number): string[] {
  if (!value) return list;
  const filtered = list.filter((x) => x !== value);
  filtered.push(value);
  return filtered.length > max ? filtered.slice(filtered.length - max) : filtered;
}

export async function recordFeedbackEvents(
  repoDir: string,
  events: FeedbackEventInput[],
): Promise<{ recorded: number; ignoredDismissed: number; reopened: number }> {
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
      const nowIso = ev.at || new Date().toISOString();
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
          const resolvedTime = existing.resolvedAt
            ? Date.parse(existing.resolvedAt)
            : 0;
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
          MAX_SESSIONS_PER_ITEM,
        );
        if (!hadSession) {
          existing.sessionCount += 1;
        }
        existing.workspaces = appendUniqueCapped(
          existing.workspaces,
          ws,
          MAX_WORKSPACES_PER_ITEM,
        );
        existing.lastSeen = nowIso;
        existing.evidence = [
          ...existing.evidence,
          { at: nowIso, workspace: ws, ...(ev.tool ? { tool: ev.tool } : {}), detail },
        ].slice(-MAX_EVIDENCE_PER_ITEM);
        if (ev.suggestedAction && !existing.suggestedAction) {
          existing.suggestedAction = sanitizeDetail(ev.suggestedAction, 220);
        }
        recorded++;
      } else {
        const item: FeedbackItem = {
          id: makeFeedbackId(sig),
          signature: sig,
          category: ev.category,
          severity: ev.severity,
          title: sanitizeDetail(ev.title, 120),
          summary: sanitizeDetail(ev.summary, 240),
          ...(ev.suggestedAction
            ? { suggestedAction: sanitizeDetail(ev.suggestedAction, 220) }
            : {}),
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
              ...(ev.tool ? { tool: ev.tool } : {}),
              detail,
            },
          ],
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

function findItemByIdOrSignature(
  store: FeedbackStore,
  idOrSig: string,
): { signature: string; item: FeedbackItem } | { error: string } {
  const needle = idOrSig.trim();
  if (!needle) return { error: "Missing feedback item id or signature." };

  if (store.items[needle]) {
    return { signature: needle, item: store.items[needle]! };
  }

  const byId = Object.entries(store.items).filter(
    ([, item]) => item.id.toLowerCase() === needle.toLowerCase(),
  );
  if (byId.length === 1) {
    return { signature: byId[0]![0], item: byId[0]![1] };
  }

  const partial = Object.entries(store.items).filter(
    ([sig, item]) =>
      item.id.toLowerCase().startsWith(needle.toLowerCase()) ||
      sig.toLowerCase().includes(needle.toLowerCase()),
  );
  if (partial.length === 1) {
    return { signature: partial[0]![0], item: partial[0]![1] };
  }
  if (partial.length > 1) {
    return {
      error: `Ambiguous identifier '${needle}' matches ${partial.length} items: ${partial.map(([, i]) => i.id).join(", ")}`,
    };
  }
  return { error: `Feedback item not found: '${needle}'` };
}

export async function addQualitativeIdea(
  repoDir: string,
  input: {
    title: string;
    summary: string;
    suggestedAction?: string;
    workspace?: string;
    sessionId?: string;
    force?: boolean;
  },
): Promise<{
  ok: boolean;
  item?: FeedbackItem;
  skippedDismissed?: boolean;
  message: string;
}> {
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
    const nowIso = new Date().toISOString();
    const ws = sanitizeWorkspaceName(input.workspace);
    const sessionId = (input.sessionId || `idea-${nowIso.slice(0, 13)}`).trim();

    if (existing && existing.status === "dismissed" && !input.force) {
      return {
        ok: true,
        item: existing,
        skippedDismissed: true,
        message: `Skipped '${existing.id}' (${signature}): previously dismissed (${existing.dismissReason || "no reason"}). Pass --force to reopen.`,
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
          MAX_SESSIONS_PER_ITEM,
        );
        existing.sessionCount += 1;
      }
      existing.workspaces = appendUniqueCapped(
        existing.workspaces,
        ws,
        MAX_WORKSPACES_PER_ITEM,
      );
      existing.lastSeen = nowIso;
      existing.evidence = [
        ...existing.evidence,
        { at: nowIso, workspace: ws, detail: summary },
      ].slice(-MAX_EVIDENCE_PER_ITEM);
      await persistStoreAndRender(repoDir, store);
      return {
        ok: true,
        item: existing,
        message: `Updated idea ${existing.id} (${signature}) and refreshed feedback.md.`,
      };
    }

    const item: FeedbackItem = {
      id: makeFeedbackId(signature),
      signature,
      category: "idea",
      severity: "high",
      title,
      summary,
      ...(input.suggestedAction
        ? { suggestedAction: sanitizeDetail(input.suggestedAction, 220) }
        : {}),
      status: "open",
      count: 1,
      sessions: [sessionId],
      sessionCount: 1,
      workspaces: [ws],
      firstSeen: nowIso,
      lastSeen: nowIso,
      evidence: [{ at: nowIso, workspace: ws, detail: summary }],
    };
    store.items[signature] = item;
    await persistStoreAndRender(repoDir, store);
    return {
      ok: true,
      item,
      message: `Added idea ${item.id} (${signature}) and updated feedback.md.`,
    };
  });
}

export async function dismissFeedbackItem(
  repoDir: string,
  idOrSig: string,
  reason: string,
): Promise<{ ok: boolean; item?: FeedbackItem; message: string }> {
  const cleanReason = sanitizeDetail(reason || "dismissed", 200);
  return withStoreLock(repoDir, async () => {
    const store = await readFeedbackStore(repoDir);
    const found = findItemByIdOrSignature(store, idOrSig);
    if ("error" in found) return { ok: false, message: found.error };

    found.item.status = "dismissed";
    found.item.regressed = false;
    found.item.dismissReason = cleanReason;
    found.item.dismissedAt = new Date().toISOString();
    await persistStoreAndRender(repoDir, store);
    return {
      ok: true,
      item: found.item,
      message: `Dismissed ${found.item.id} (${found.signature}) permanently: ${cleanReason}`,
    };
  });
}

export async function resolveFeedbackItem(
  repoDir: string,
  idOrSig: string,
  commitSha?: string,
): Promise<{ ok: boolean; item?: FeedbackItem; message: string }> {
  const cleanCommit = commitSha?.trim()
    ? commitSha.trim().replace(/[^A-Za-z0-9._/-]+/g, "").slice(0, 40)
    : undefined;
  return withStoreLock(repoDir, async () => {
    const store = await readFeedbackStore(repoDir);
    const found = findItemByIdOrSignature(store, idOrSig);
    if ("error" in found) return { ok: false, message: found.error };

    found.item.status = "resolved";
    found.item.regressed = false;
    found.item.resolvedAt = new Date().toISOString();
    if (cleanCommit) {
      found.item.resolvedCommit = cleanCommit;
    }
    await persistStoreAndRender(repoDir, store);
    return {
      ok: true,
      item: found.item,
      message: `Resolved ${found.item.id} (${found.signature})${cleanCommit ? ` at ${cleanCommit}` : ""}. Auto-reopens on regression.`,
    };
  });
}

export async function cleanFeedbackItems(
  repoDir: string,
  options?: { keepResolved?: number; includeWatching?: boolean },
): Promise<{
  removedResolved: number;
  removedWatching: number;
  remainingResolved: number;
}> {
  const keepCount =
    options?.keepResolved !== undefined && Number.isFinite(options.keepResolved)
      ? Math.max(0, Math.trunc(options.keepResolved))
      : 0;
  const includeWatching = Boolean(options?.includeWatching);

  return withStoreLock(repoDir, async () => {
    const store = await readFeedbackStore(repoDir);
    const resolvedEntries = Object.entries(store.items)
      .filter(([, item]) => item.status === "resolved")
      .sort((a, b) =>
        (b[1].resolvedAt || b[1].lastSeen).localeCompare(
          a[1].resolvedAt || a[1].lastSeen,
        ),
      );

    let removedResolved = 0;
    for (const [sig] of resolvedEntries.slice(keepCount)) {
      delete store.items[sig];
      removedResolved++;
    }

    let removedWatching = 0;
    if (includeWatching) {
      for (const [sig, item] of Object.entries(store.items)) {
        if (item.status === "open" && !isSurfacedItem(item)) {
          delete store.items[sig];
          removedWatching++;
        }
      }
    }

    const remainingResolved = Math.min(resolvedEntries.length, keepCount);
    if (removedResolved > 0 || removedWatching > 0) {
      await persistStoreAndRender(repoDir, store);
    }

    return { removedResolved, removedWatching, remainingResolved };
  });
}

export async function renderFeedbackFile(
  repoDir: string,
): Promise<{ markdownPath: string; surfacedCount: number }> {
  return withStoreLock(repoDir, async () => {
    const store = await readFeedbackStore(repoDir);
    const md = renderFeedbackMarkdown(store);
    const markdownPath = getFeedbackMarkdownPath(repoDir);
    await atomicWriteFile(markdownPath, md);
    const surfacedCount = Object.values(store.items).filter(isSurfacedItem).length;
    return { markdownPath, surfacedCount };
  });
}

export async function listFeedbackItems(
  repoDir: string,
  options?: { includeAll?: boolean },
): Promise<{
  surfaced: FeedbackItem[];
  watching: FeedbackItem[];
  resolved: FeedbackItem[];
  dismissed: FeedbackItem[];
}> {
  const store = await readFeedbackStore(repoDir);
  const all = Object.values(store.items);
  const open = all.filter((i) => i.status === "open");
  const surfaced = sortItemsForDisplay(open.filter(isSurfacedItem));
  const watching = sortItemsForDisplay(open.filter((i) => !isSurfacedItem(i)));
  const resolved = sortItemsForDisplay(all.filter((i) => i.status === "resolved"));
  const dismissed = sortItemsForDisplay(all.filter((i) => i.status === "dismissed"));
  if (!options?.includeAll) {
    return { surfaced, watching, resolved: [], dismissed: [] };
  }
  return { surfaced, watching, resolved, dismissed };
}

function canonicalizeForCompare(dir: string): string {
  try {
    const real = fsSync.realpathSync(dir);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    const resolved = path.resolve(dir);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
}

export function isSameDirectory(dirA: string, dirB: string): boolean {
  return canonicalizeForCompare(dirA) === canonicalizeForCompare(dirB);
}

export async function formatSessionStartFeedbackDigest(
  repoDir: string,
  workspaceDir: string,
): Promise<string | null> {
  if (!isSameDirectory(repoDir, workspaceDir)) {
    return null;
  }
  const store = await readFeedbackStore(repoDir);
  const surfaced = sortItemsForDisplay(
    Object.values(store.items).filter(isSurfacedItem),
  );
  if (surfaced.length === 0) return null;

  const regCount = surfaced.filter((i) => i.regressed).length;
  const highCount = surfaced.filter(
    (i) => !i.regressed && (i.severity === "high" || IMMEDIATE_CATEGORIES.has(i.category)),
  ).length;
  const recCount = surfaced.length - regCount - highCount;

  const breakdown: string[] = [];
  if (regCount > 0) breakdown.push(`${regCount} regression`);
  if (highCount > 0) breakdown.push(`${highCount} high/idea`);
  if (recCount > 0) breakdown.push(`${recCount} recurring`);

  const topPreview = surfaced
    .slice(0, 2)
    .map((i) => `${i.id}: ${i.title}`)
    .join("; ");

  return `[agy-fast evolution] ${surfaced.length} surfaced item(s) (${breakdown.join(", ")}) in feedback.md — run /evolve to triage & fix. Top: ${topPreview}`;
}

export async function readStopCursors(repoDir: string): Promise<StopCursorMap> {
  const cursorPath = getStopCursorPath(repoDir);
  try {
    const raw = await fs.readFile(cursorPath, "utf8");
    const parsed = JSON.parse(raw) as StopCursorMap;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Missing or unreadable cursor map
  }
  return {};
}

export async function writeStopCursors(
  repoDir: string,
  cursors: StopCursorMap,
): Promise<void> {
  const entries = Object.entries(cursors)
    .sort((a, b) => (b[1]?.updatedAt || "").localeCompare(a[1]?.updatedAt || ""))
    .slice(0, MAX_STOP_CURSORS);
  const pruned: StopCursorMap = Object.fromEntries(entries);
  await atomicWriteFile(
    getStopCursorPath(repoDir),
    `${JSON.stringify(pruned, null, 2)}\n`,
  );
}
