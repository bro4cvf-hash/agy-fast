import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { truncateWithByteNotice } from "./utils/output-filter.js";
import {
  formatSessionStartCompatNotice,
  readSavedEditsFormat,
  resolveHostCompat,
} from "./utils/host-compat.js";
import {
  buildWorkspaceSnapshot,
  detectOversizedWorkspaceRuleFiles,
  formatRuleLimitNotice,
} from "./utils/snapshot.js";
import {
  formatSessionStartToolNotice,
  resolveActiveAgyFastTools,
} from "./utils/tool-availability.js";
import { resolveSessionWorkspaceInfo } from "./utils/session-workspace.js";
import { readStdin, writeAndExit } from "./utils/hook-io.js";
import {
  consumeSnapshotUpdateNotice,
  readInstalledVersion,
  readUpdateState,
  resolveUpdaterSettings,
  shouldTriggerBackgroundCheck,
  spawnBackgroundUpdateCheck,
  writeUpdateState,
} from "./utils/updater-core.js";

interface SessionStartPayload {
  cwd?: string;
  workspacePaths?: string[];
  workspace_paths?: string[];
  workspaceRoots?: string[];
  workspace_roots?: string[];
  transcriptPath?: string;
  transcript_path?: string;
  artifactDirectoryPath?: string;
  artifact_directory_path?: string;
  modelName?: string;
  model_name?: string;
  hookEventName?: string;
  hook_event_name?: string;
}

const MAX_SNAPSHOT_BYTES = 1500;

async function resolveUpdaterNotice(pluginDir: string): Promise<string | null> {
  try {
    const settings = await resolveUpdaterSettings();
    if (settings.mode === "off") return null;
    const [currentVersion, state] = await Promise.all([
      readInstalledVersion(pluginDir),
      readUpdateState(process.env, pluginDir),
    ]);
    const updateNotice = await consumeSnapshotUpdateNotice(
      pluginDir,
      currentVersion,
      process.env,
    );
    if (shouldTriggerBackgroundCheck(state, Date.now(), settings.checkIntervalMs)) {
      const updaterPath = path.join(pluginDir, "dist", "updater.mjs");
      const hasUpdater = await fs
        .access(updaterPath)
        .then(() => true)
        .catch(() => false);
      if (hasUpdater) {
        await writeUpdateState(
          {
            lastCheckAttemptAt: new Date().toISOString(),
          },
          process.env,
          pluginDir,
        ).catch(() => {});
        spawnBackgroundUpdateCheck(pluginDir);
      }
    }
    return updateNotice;
  } catch {
    // Never block or break SessionStart on updater errors
    return null;
  }
}

async function resolveCompatNotice(params: {
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
}): Promise<string | null> {
  try {
    const configEditsFormat = await readSavedEditsFormat(process.env);
    const hostCompat = resolveHostCompat({
      transcriptPath: params.transcriptPath,
      artifactDirectoryPath: params.artifactDirectoryPath,
      modelName: params.modelName,
      env: process.env,
      configEditsFormat,
    });
    return formatSessionStartCompatNotice(hostCompat);
  } catch {
    // Never block SessionStart on host-compat inspection
    return null;
  }
}

async function resolveToolNotice(params: {
  pluginDir: string;
  workspaceDir: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
}): Promise<string | null> {
  try {
    const toolAvailability = await resolveActiveAgyFastTools({
      pluginDir: params.pluginDir,
      workspaceDir: params.workspaceDir,
      env: process.env,
      transcriptPath: params.transcriptPath,
      artifactDirectoryPath: params.artifactDirectoryPath,
    });
    return formatSessionStartToolNotice(toolAvailability);
  } catch {
    // Never block SessionStart on tool-availability inspection
    return null;
  }
}

async function main(): Promise<void> {
  try {
    const raw = (await readStdin(1500)).trim();
    if (!raw) {
      writeAndExit("{}\n");
      return;
    }

    let payload: SessionStartPayload;
    try {
      payload = JSON.parse(raw) as SessionStartPayload;
    } catch {
      writeAndExit("{}\n");
      return;
    }

    const pluginDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    const { workspaceDir, isHomeRoot } = await resolveSessionWorkspaceInfo(
      payload,
      pluginDir,
      process.env,
    );

    if (!workspaceDir) {
      writeAndExit("{}\n");
      return;
    }

    const transcriptPath =
      typeof payload.transcriptPath === "string"
        ? payload.transcriptPath
        : typeof payload.transcript_path === "string"
          ? payload.transcript_path
          : undefined;
    const artifactDirectoryPath =
      typeof payload.artifactDirectoryPath === "string"
        ? payload.artifactDirectoryPath
        : typeof payload.artifact_directory_path === "string"
          ? payload.artifact_directory_path
          : undefined;
    const modelName =
      typeof payload.modelName === "string"
        ? payload.modelName
        : typeof payload.model_name === "string"
          ? payload.model_name
          : undefined;

    const [
      snapshot,
      oversizedRuleFiles,
      updateNotice,
      compatNotice,
      toolNotice,
    ] = await Promise.all([
      buildWorkspaceSnapshot(workspaceDir, {
        maxChars: MAX_SNAPSHOT_BYTES,
        maxBytes: MAX_SNAPSHOT_BYTES,
        gitTimeoutMs: 800,
        isHomeRoot,
      }),
      detectOversizedWorkspaceRuleFiles(workspaceDir, { isHomeRoot }).catch(
        () => [],
      ),
      resolveUpdaterNotice(pluginDir),
      resolveCompatNotice({
        transcriptPath,
        artifactDirectoryPath,
        modelName,
      }),
      resolveToolNotice({
        pluginDir,
        workspaceDir,
        transcriptPath,
        artifactDirectoryPath,
      }),
    ]);

    if (!snapshot) {
      writeAndExit("{}\n");
      return;
    }

    const ruleLimitNotice = formatRuleLimitNotice(oversizedRuleFiles);

    const trailingNotices = [
      ruleLimitNotice,
      toolNotice,
      compatNotice,
      updateNotice,
    ].filter(
      (n): n is string => Boolean(n),
    );
    let messageText = snapshot;
    if (trailingNotices.length > 0) {
      const suffix = trailingNotices.join("\n");
      const combined = `${snapshot}\n${suffix}`;
      if (Buffer.byteLength(combined, "utf8") <= MAX_SNAPSHOT_BYTES) {
        messageText = combined;
      } else {
        const noticeBytes = Buffer.byteLength(suffix, "utf8") + 1;
        const snapshotBudget = MAX_SNAPSHOT_BYTES - noticeBytes;
        messageText =
          snapshotBudget >= 64
            ? `${truncateWithByteNotice(snapshot, snapshotBudget)}\n${suffix}`
            : truncateWithByteNotice(combined, MAX_SNAPSHOT_BYTES);
      }
    }

    const response = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: messageText,
          },
        },
      ],
    };
    writeAndExit(`${JSON.stringify(response)}\n`);
  } catch {
    // Always fail open so session startup is never blocked
    writeAndExit("{}\n");
  }
}

void main();
