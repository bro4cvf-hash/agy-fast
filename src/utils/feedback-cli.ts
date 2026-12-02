import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addQualitativeIdea,
  cleanFeedbackItems,
  dismissFeedbackItem,
  getFeedbackMarkdownPath,
  getFeedbackStorePath,
  listFeedbackItems,
  renderFeedbackFile,
  resolveFeedbackRepoDir,
  resolveFeedbackItem,
  type FeedbackItem,
} from "./feedback-store.js";

export interface FeedbackCliIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

export function formatFeedbackCliUsage(): string {
  return [
    "agy-fast feedback store & evolution CLI",
    "",
    "Usage:",
    "  node <plugin>/dist/mcp-server.mjs --cli feedback <subcommand> [options]",
    "",
    "Subcommands:",
    "  list [--all] [--json] [--repo <dir>]",
    "      List surfaced open items (or all including watching/resolved/dismissed with --all).",
    "  status [--repo <dir>]",
    "      Show store paths and counts.",
    "  add --title <text> --summary <text> [--action <text>] [--workspace <name>] [--force] [--repo <dir>]",
    "      Record a high-signal qualitative improvement/feature idea (respects dismissed memory unless --force).",
    "  dismiss <id-or-signature> --reason <text> [--repo <dir>]",
    "      Permanently silence an item so it never resurfaces.",
    "  resolve <id-or-signature> [--commit <sha>] [--repo <dir>]",
    "      Mark an item resolved (auto-reopens as [REGRESSION] if it fires again later).",
    "  clean [--keep <n>] [--watching] [--repo <dir>]",
    "      Remove resolved items (or keep N most recent) to reduce store/markdown bloat; keeps dismissed & surfaced items.",
    "  render [--repo <dir>]",
    "      Regenerate feedback.md from .agy-fast/feedback-store.json.",
  ].join("\n");
}

function formatItemOneLine(item: FeedbackItem): string {
  const flags: string[] = [item.status];
  if (item.regressed) flags.push("REGRESSION");
  flags.push(item.severity, item.category);
  const ws = item.workspaces.join(",") || "unknown";
  return `${item.id}  [${flags.join("|")}]  ${item.count}x/${item.sessionCount}s  (${ws})  ${item.title}  <${item.signature}>`;
}

function parseFeedbackArgs(args: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const booleanFlags = new Set(["all", "json", "force", "watching", "help", "h"]);

  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    if (raw === "-h" || raw === "--help") {
      flags.help = true;
      continue;
    }
    if (raw.startsWith("--")) {
      const eqIdx = raw.indexOf("=");
      if (eqIdx > 2) {
        const key = raw.slice(2, eqIdx);
        const val = raw.slice(eqIdx + 1);
        flags[key] = val;
        continue;
      }
      const key = raw.slice(2);
      if (booleanFlags.has(key)) {
        flags[key] = true;
      } else {
        const next = args[i + 1];
        if (next === undefined) {
          throw new Error(`Missing value for flag --${key}`);
        }
        flags[key] = next;
        i++;
      }
      continue;
    }
    positionals.push(raw);
  }
  return { positionals, flags };
}

function resolveRepoForCli(
  explicitRepo: string | undefined,
  io: FeedbackCliIo,
): string | null {
  const env = io.env ?? process.env;
  const fromConfig = resolveFeedbackRepoDir({
    env,
    pluginRoot: DEFAULT_PLUGIN_ROOT,
    explicitRepoDir: explicitRepo,
  });
  if (fromConfig) return fromConfig;
  // Fallback to current working directory if running inside a dev checkout
  const fromCwd = resolveFeedbackRepoDir({
    env,
    pluginRoot: io.cwd,
  });
  return fromCwd;
}

export async function runFeedbackCli(
  argv: string[],
  io: FeedbackCliIo,
): Promise<number> {
  const sub = argv[0]?.trim().toLowerCase();
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(`${formatFeedbackCliUsage()}\n`);
    return 0;
  }

  let parsed: { positionals: string[]; flags: Record<string, string | boolean> };
  try {
    parsed = parseFeedbackArgs(argv.slice(1));
  } catch (err) {
    io.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (parsed.flags.help) {
    io.stdout.write(`${formatFeedbackCliUsage()}\n`);
    return 0;
  }

  const explicitRepo =
    typeof parsed.flags.repo === "string"
      ? parsed.flags.repo
      : typeof parsed.flags.cwd === "string"
        ? parsed.flags.cwd
        : undefined;
  const repoDir = resolveRepoForCli(explicitRepo, io);
  if (!repoDir) {
    io.stderr.write(
      "Error: feedback repo directory not configured or feedback is disabled (set --repo <dir>, AGY_FAST_FEEDBACK_REPO, or install agy-fast from source).\n",
    );
    return 1;
  }

  if (sub === "list" || sub === "ls") {
    const includeAll = Boolean(parsed.flags.all);
    const asJson = Boolean(parsed.flags.json);
    const result = await listFeedbackItems(repoDir, { includeAll });
    if (asJson) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    const lines: string[] = [];
    lines.push(`Surfaced (${result.surfaced.length}):`);
    if (result.surfaced.length === 0) {
      lines.push("  (none)");
    } else {
      for (const item of result.surfaced) {
        lines.push(`  ${formatItemOneLine(item)}`);
      }
    }
    if (includeAll) {
      lines.push(`Watching (<2 sessions) (${result.watching.length}):`);
      for (const item of result.watching) {
        lines.push(`  ${formatItemOneLine(item)}`);
      }
      lines.push(`Resolved (${result.resolved.length}):`);
      for (const item of result.resolved) {
        lines.push(`  ${formatItemOneLine(item)}`);
      }
      lines.push(`Dismissed (${result.dismissed.length}):`);
      for (const item of result.dismissed) {
        lines.push(
          `  ${formatItemOneLine(item)}  reason=${item.dismissReason || "-"}`,
        );
      }
    } else if (result.watching.length > 0) {
      lines.push(
        `(+ ${result.watching.length} watching below threshold; pass --all to view)`,
      );
    }
    io.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }

  if (sub === "status") {
    const result = await listFeedbackItems(repoDir, { includeAll: true });
    const lines = [
      `Feedback repo : ${repoDir}`,
      `Store file    : ${getFeedbackStorePath(repoDir)}`,
      `Rendered file : ${getFeedbackMarkdownPath(repoDir)}`,
      `Surfaced open : ${result.surfaced.length}`,
      `Watching      : ${result.watching.length}`,
      `Resolved      : ${result.resolved.length}`,
      `Dismissed     : ${result.dismissed.length}`,
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }

  if (sub === "add") {
    const title = typeof parsed.flags.title === "string" ? parsed.flags.title : "";
    const summary =
      typeof parsed.flags.summary === "string" ? parsed.flags.summary : "";
    const suggestedAction =
      typeof parsed.flags.action === "string" ? parsed.flags.action : undefined;
    const workspace =
      typeof parsed.flags.workspace === "string"
        ? parsed.flags.workspace
        : io.cwd;
    const force = Boolean(parsed.flags.force);

    const res = await addQualitativeIdea(repoDir, {
      title,
      summary,
      suggestedAction,
      workspace,
      force,
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    io.stdout.write(`${res.message}\n`);
    return 0;
  }

  if (sub === "dismiss") {
    const idOrSig = parsed.positionals[0] ?? "";
    const reason =
      typeof parsed.flags.reason === "string"
        ? parsed.flags.reason
        : parsed.positionals.slice(1).join(" ");
    if (!idOrSig) {
      io.stderr.write(
        "Error: 'feedback dismiss' requires <id-or-signature> and --reason <text>.\n",
      );
      return 1;
    }
    const res = await dismissFeedbackItem(repoDir, idOrSig, reason || "dismissed");
    if (!res.ok) {
      io.stderr.write(`Error: ${res.message}\n`);
      return 1;
    }
    io.stdout.write(`${res.message}\n`);
    return 0;
  }

  if (sub === "resolve") {
    const idOrSig = parsed.positionals[0] ?? "";
    const commit =
      typeof parsed.flags.commit === "string" ? parsed.flags.commit : undefined;
    if (!idOrSig) {
      io.stderr.write(
        "Error: 'feedback resolve' requires <id-or-signature> [--commit <sha>].\n",
      );
      return 1;
    }
    const res = await resolveFeedbackItem(repoDir, idOrSig, commit);
    if (!res.ok) {
      io.stderr.write(`Error: ${res.message}\n`);
      return 1;
    }
    io.stdout.write(`${res.message}\n`);
    return 0;
  }

  if (sub === "clean") {
    let keepResolved = 0;
    if (typeof parsed.flags.keep === "string") {
      const n = Number(parsed.flags.keep);
      if (!Number.isInteger(n) || n < 0) {
        io.stderr.write("Error: '--keep' must be a non-negative integer.\n");
        return 1;
      }
      keepResolved = n;
    }
    const includeWatching = Boolean(parsed.flags.watching);
    const res = await cleanFeedbackItems(repoDir, {
      keepResolved,
      includeWatching,
    });
    const parts = [`Cleaned ${res.removedResolved} resolved item(s)`];
    if (includeWatching) {
      parts.push(`${res.removedWatching} watching item(s)`);
    }
    io.stdout.write(
      `${parts.join(", ")} (${res.remainingResolved} resolved remaining).\n`,
    );
    return 0;
  }

  if (sub === "render") {
    const { markdownPath, surfacedCount } = await renderFeedbackFile(repoDir);
    io.stdout.write(
      `Rendered ${markdownPath} (${surfacedCount} surfaced item(s)).\n`,
    );
    return 0;
  }

  io.stderr.write(
    `Error: unknown feedback subcommand '${sub}'. Expected one of: list, status, add, dismiss, resolve, clean, render.\n`,
  );
  return 1;
}
