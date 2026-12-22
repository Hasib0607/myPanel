import { Worker } from "bullmq";
import { DeploymentFramework, DeploymentPackageManager, DeploymentProcessManager, DeploymentRuntime, Prisma } from "@prisma/client";
import dns from "node:dns/promises";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { redis } from "../lib/redis.js";
import { logger } from "../lib/logger.js";
import {
  deploymentHasLaravelArtisan,
  deploymentHasLaravelPublicIndex,
  deploymentRunsLaravel,
  detectDeploymentFiles,
  detectDeploymentSource,
  findDeploymentAppRoot,
  findLaravelAppRoot,
  nodeStartUsesVitePreview
} from "../lib/deploymentDetection.js";
import { nginxUpstreamFailure, nodePackageBinaryMissing, prismaDatabaseAuthFailure, supervisorStartStillStarting } from "../lib/deploymentFailureRuntimeRepairs.js";
import { normalizeLoopbackRuntimeUrls } from "../lib/deploymentEnv.js";
import { appendFrontendModuleNotFoundHint, envDrivenRuntimeExecutables, isComposerPlatformCheckInconclusive, requiredRuntimeExecutables, runtimeInstallTargetsForComposerPlatformIssue, runtimeInstallTargetsForMissingExecutables, runtimeInstallTargetsForTools } from "../lib/deploymentRuntimeTools.js";
import {
  deploymentRecoveryAttempts,
  isRecoverableHealthFailure,
  restartDeploymentProcess,
  runGuardianDeploymentRepair,
  sleep as guardianRepairSleep
} from "../lib/deploymentGuardianRepair.js";
import { localRuntimeHealthUrl } from "../lib/deploymentHealthUrl.js";
import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";
import { sanitizePrismaJson, sanitizePrismaText } from "../lib/prismaSanitize.js";
import { deleteSecret, getSecret, putSecret } from "../lib/secrets.js";
import { sysagent } from "../lib/sysagent.js";
import { currentVpsIp } from "../lib/serverIp.js";
import { resolvePublicA } from "../lib/publicDns.js";
import { selectDeploymentProbeDomain } from "../lib/deploymentProbeDomain.js";
import { githubHttpsRepositoryUrl, retrySourceTransport, tlsRepairWarning } from "../lib/deploymentTransportRecovery.js";
import { isolateDeploymentDomain } from "../lib/deploymentDomainIsolation.js";
import {
  deploymentWorkerMax,
  inferredLaravelManagedProcesses,
  laravelManagedProgramName,
  queueGroupCommand,
  renderLaravelProcessCommand
} from "../lib/laravelProcesses.js";
import { normalizeDeploymentResourcePolicy } from "../lib/deploymentResourcePolicy.js";
import { calculateDeployMemoryBudget } from "../lib/deploymentResourceBudget.js";
import { nextMiddlewareProxyRepairEligible, nodeBuildTerminatedByMemorySignal } from "../lib/deploymentBuildFailures.js";
import { deploymentManualStopRequested } from "../lib/deploymentStopControl.js";
import { sslQueue, guardianQueue } from "./queues.js";
import { runDomainHostSync } from "../lib/domainHostSync.js";
import {
  type BoundDomain,
  boundDomainFromBinding,
  deploymentFallbackRootPath,
  deploymentServerName,
  deploymentSslCertificatePaths,
  deploymentHttpsReady,
  deploymentSslCertificatePathsWhenReady,
  deploymentCertbotIncludeWww,
  deploymentSslContactEmail,
  deploymentWantsSsl,
  disableDeploymentTlsInDatabase,
  syncDeploymentTlsWithCertificate,
  ensureAcmeWebroot,
  ensureParentDomainDeploymentProxy,
  buildDeploymentNginxRequest,
  publishDeploymentProxyNginx,
  publishPublicHtmlNginxVhost,
  retireDeploymentNginxRoute,
  waitForQueueJob
} from "../lib/deploymentDomainSsl.js";
import { certbotCertificateName, isWildcardHostname } from "../lib/nginxNames.js";

const execFileAsync = promisify(execFile);

type DeployJobData = {
  deploymentId?: string;
  releaseId?: string;
};

type DeployStep = "PREFLIGHT" | "CLONING" | "INSTALLING" | "MIGRATING" | "BUILDING" | "CONFIGURING_PROXY" | "STARTING" | "HEALTH_CHECK" | "SUCCEEDED" | "FAILED" | "ROLLBACK";
const buildLogRetentionMs = 24 * 60 * 60 * 1000;
const deploymentWorkerInclude = Prisma.validator<Prisma.DeploymentInclude>()({
  domain: { include: { account: true } },
  domainBindings: {
    include: {
      domain: { include: { account: true } },
      subdomain: { include: { domain: { include: { account: true } } } }
    },
    orderBy: [{ role: "asc" }, { createdAt: "asc" }]
  },
  env: true
});

type DeploymentWithWorkerRelations = Prisma.DeploymentGetPayload<{ include: typeof deploymentWorkerInclude }>;

type DeploymentDatabaseRuntime = {
  id: string;
  port: number;
  dbType?: "POSTGRESQL" | "MYSQL" | null;
  dbName?: string | null;
  dbUser?: string | null;
  dbPasswordSecretRef?: string | null;
};

type DeployResourceLimits = {
  memoryMaxMb: number;
  cpuQuotaPercent: number;
  tasksMax: number;
  nice: number;
  ioWeight: number;
};

type DeployResourceBudget = {
  resourceLimits: DeployResourceLimits;
  env: Record<string, string>;
  snapshot: unknown;
  summary: {
    totalMemoryMb: number;
    availableMemoryMb: number;
    runningAppsMemoryMb: number;
    appReserveMb: number;
    systemReserveMb: number;
    deployMemoryMb: number;
    cpuCount: number;
    cpuQuotaPercent: number;
    nodeHeapMb: number;
    nextWorkers: number;
  };
};

function deploymentRuntimeResourceLimits(processConfig: unknown): DeployResourceLimits {
  const policy = normalizeDeploymentResourcePolicy(processConfig);
  return {
    memoryMaxMb: policy.memoryMaxMb,
    cpuQuotaPercent: policy.cpuQuotaPercent,
    tasksMax: Math.max(128, policy.workersMax * 96),
    nice: policy.priorityTier === "P1" ? 0 : policy.priorityTier === "P2" ? 5 : 10,
    ioWeight: policy.priorityTier === "P1" ? 500 : policy.priorityTier === "P2" ? 200 : 100
  };
}

const deploymentLocks = new Map<string, Promise<unknown>>();
const heavyBuildLocks = new Map<string, Promise<unknown>>();

async function runDeploymentExclusive<T>(deploymentId: string, task: () => Promise<T>) {
  const previous = deploymentLocks.get(deploymentId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  let tracked: Promise<unknown>;
  tracked = next.finally(() => {
    if (deploymentLocks.get(deploymentId) === tracked) deploymentLocks.delete(deploymentId);
  });
  deploymentLocks.set(deploymentId, tracked);
  return tracked as Promise<T>;
}

async function runHeavyBuildExclusive<T>(task: () => Promise<T>) {
  const key = "heavy-build";
  const previous = heavyBuildLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  let tracked: Promise<unknown>;
  tracked = next.finally(() => {
    if (heavyBuildLocks.get(key) === tracked) heavyBuildLocks.delete(key);
  });
  heavyBuildLocks.set(key, tracked);
  return tracked as Promise<T>;
}

const defaultProcessManagerByFramework: Record<DeploymentFramework, DeploymentProcessManager> = {
  LARAVEL: "SUPERVISOR",
  NEXTJS: "PM2",
  NODEJS: "PM2",
  PYTHON: "SUPERVISOR",
  GO: "SUPERVISOR",
  STATIC: "STATIC"
};

async function writeLog(deploymentId: string, releaseId: string | undefined, step: DeployStep, message: string, metadata: Prisma.InputJsonObject = {}, level = "info") {
  await pruneBuildLogs(deploymentId);
  await prisma.deployment.update({
    where: { id: deploymentId },
    data: { updatedAt: new Date() }
  }).catch(() => undefined);
  return prisma.deploymentLog.create({
    data: {
      deploymentId,
      releaseId,
      step,
      level: sanitizePrismaText(level),
      message: sanitizePrismaText(message),
      metadata: sanitizePrismaJson(metadata)
    }
  });
}

function deploymentLogDir(slug: string) {
  return `${env.DEPLOYMENT_LOG_ROOT.replace(/\/+$/, "")}/${slug}`;
}

function deploymentProcessConfig(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

function deploymentArtifactRootPath(deployment: { rootPath: string; processConfig: unknown }) {
  const config = deploymentProcessConfig(deployment.processConfig);
  return typeof config.activeArtifactPath === "string" && config.activeArtifactPath.trim()
    ? config.activeArtifactPath
    : deployment.rootPath;
}

function deploymentReleaseRootPath(deployment: { rootPath: string }, releaseId: string | undefined) {
  const safeReleaseId = (releaseId || new Date().toISOString()).replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return path.join(deployment.rootPath, ".panel-releases", `${Date.now()}-${safeReleaseId || "release"}`);
}

function deploymentUsesAtomicArtifact(deployment: { framework: DeploymentFramework; gitUrl: string | null; processManager: DeploymentProcessManager | null }) {
  return Boolean(deployment.gitUrl) && deployment.processManager === "PM2" && (deployment.framework === "NEXTJS" || deployment.framework === "NODEJS");
}

const nodeWorkspaceLockfiles = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];

function pathIsInside(child: string, parent: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function quarantineParentNodeLockfilesForRelease(
  deploymentId: string,
  releaseId: string | undefined,
  framework: DeploymentFramework,
  appPath: string,
  deploymentRootPath: string
) {
  if (!["NEXTJS", "NODEJS"].includes(framework)) return [];
  const deploymentRoot = path.resolve(deploymentRootPath);
  const releaseRoot = path.join(deploymentRoot, ".panel-releases");
  const resolvedAppPath = path.resolve(appPath);
  if (!pathIsInside(resolvedAppPath, releaseRoot)) return [];

  const backupDir = path.join(deploymentRoot, ".panel-stale-root-lockfiles");
  const moved: Array<{ from: string; to: string }> = [];
  for (const filename of nodeWorkspaceLockfiles) {
    const source = path.join(deploymentRoot, filename);
    try {
      await fs.access(source);
    } catch {
      continue;
    }
    await fs.mkdir(backupDir, { recursive: true });
    const target = path.join(backupDir, `${Date.now()}-${filename}`);
    await fs.rename(source, target);
    moved.push({ from: source, to: target });
  }
  if (moved.length > 0) {
    await writeLog(deploymentId, releaseId, "PREFLIGHT", "Quarantined stale parent Node lockfiles for release app", {
      appPath,
      deploymentRootPath,
      moved,
      reason: "Next.js can infer the parent deployment directory as workspace root when both parent and release lockfiles exist, causing next start to miss the release .next build."
    }, "warn");
  }
  return moved;
}

async function assertNextProductionBuildReady(deploymentId: string, releaseId: string | undefined, framework: DeploymentFramework, appPath: string) {
  if (framework !== "NEXTJS") return;
  const buildIdPath = path.join(appPath, ".next", "BUILD_ID");
  if (await pathExists(buildIdPath)) return;
  await writeLog(deploymentId, releaseId, "STARTING", "Blocked Next.js start without production build", {
    appPath,
    buildIdPath,
    fix: "Run a successful next build for this release before starting the process."
  }, "error");
  throw new Error(`Next.js production build is missing at ${buildIdPath}. The deployment will not start until next build succeeds for this release.`);
}

class ManualDeploymentStopError extends Error {
  constructor() {
    super("Deployment was manually stopped before it could start.");
    this.name = "ManualDeploymentStopError";
  }
}

function isManualDeploymentStopError(error: unknown) {
  return error instanceof ManualDeploymentStopError;
}

async function assertDeploymentNotManuallyStopped(deploymentId: string) {
  const deployment = await prisma.deployment.findUnique({
    where: { id: deploymentId },
    select: { status: true, processConfig: true }
  });
  if (!deployment) return;
  if (deploymentManualStopRequested(deployment.processConfig)) {
    throw new ManualDeploymentStopError();
  }
}

async function deploymentIsManuallyStopped(deploymentId: string) {
  const deployment = await prisma.deployment.findUnique({
    where: { id: deploymentId },
    select: { status: true, processConfig: true }
  });
  return Boolean(deployment?.status === "STOPPED" && deploymentManualStopRequested(deployment.processConfig));
}

async function cancelReleaseForManualStop(deploymentId: string, releaseId: string | undefined, startedAt: Date) {
  if (!releaseId) return;
  const finishedAt = new Date();
  await prisma.deploymentRelease.updateMany({
    where: { id: releaseId, deploymentId, status: { not: "CANCELLED" } },
    data: {
      status: "CANCELLED",
      finishedAt,
      durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime())
    }
  });
}

class ReleaseCancelledError extends Error {
  constructor() { super("Release cancelled by user"); }
}
async function assertReleaseNotCancelled(releaseId: string | undefined) {
  if (!releaseId) return;
  const release = await prisma.deploymentRelease.findUnique({ where: { id: releaseId }, select: { status: true } });
  if (!release || release.status === "CANCELLED") throw new ReleaseCancelledError();
}

async function activateDeploymentArtifact(deployment: DeploymentWithWorkerRelations, releaseId: string | undefined, artifactRootPath: string | null, terminalStatus: "SUCCEEDED" | "ROLLED_BACK") {
  const currentConfig = deploymentProcessConfig(deployment.processConfig);

  const nextProcessConfig = {
    ...currentConfig
  };
  if (artifactRootPath) {
    nextProcessConfig.activeArtifactPath = artifactRootPath;
  } else {
    delete nextProcessConfig.activeArtifactPath;
  }
  return prisma.$transaction(async (tx) => {
    if (releaseId) {
      const updated = await tx.deploymentRelease.updateMany({
        where: { id: releaseId, status: { not: "CANCELLED" } },
        data: { sourcePath: deployment.rootPath, artifactPath: artifactRootPath, status: terminalStatus }
      });
      if (!updated.count) throw new ReleaseCancelledError();
    }
    return tx.deployment.update({
      where: { id: deployment.id },
      data: { processConfig: nextProcessConfig as Prisma.InputJsonValue },
      include: deploymentWorkerInclude
    });
  });
}

function artifactPathIsInsideReleaseRoot(artifactPath: string, releaseRoot: string) {
  const relative = path.relative(path.resolve(releaseRoot), path.resolve(artifactPath));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function removeReleaseArtifactPath(artifactPath: string | null | undefined, deploymentRootPath: string) {
  if (!artifactPath) return false;
  const releaseRoot = path.join(deploymentRootPath, ".panel-releases");
  if (!artifactPathIsInsideReleaseRoot(artifactPath, releaseRoot)) return false;
  await fs.rm(artifactPath, { recursive: true, force: true });
  return true;
}

async function releaseArtifactPathExists(
  artifactPath: string | null | undefined,
  framework?: DeploymentFramework,
  rootDirectory = "."
) {
  if (!artifactPath) return false;
  try {
    await fs.access(artifactPath);
    if (framework === "NEXTJS" || framework === "NODEJS") {
      const appPath = deploymentAppPath(artifactPath, rootDirectory);
      await fs.access(path.join(appPath, "package.json"));
      if (framework === "NEXTJS") await fs.access(path.join(appPath, ".next", "BUILD_ID"));
    }
    return true;
  } catch {
    return false;
  }
}

async function pruneDeploymentReleaseArtifacts(
  deploymentId: string,
  releaseId: string | undefined,
  deploymentRootPath: string,
  activeArtifactPath: string | null | undefined
) {
  const releaseRoot = path.join(deploymentRootPath, ".panel-releases");
  let entries: Array<{ path: string; mtimeMs: number }> = [];
  try {
    const dirents = await fs.readdir(releaseRoot, { withFileTypes: true });
    entries = await Promise.all(dirents
      .filter((dirent) => dirent.isDirectory())
      .map(async (dirent) => {
        const fullPath = path.join(releaseRoot, dirent.name);
        const stat = await fs.stat(fullPath).catch(() => null);
        return { path: fullPath, mtimeMs: stat?.mtimeMs ?? 0 };
      }));
  } catch {
    return { removed: [], kept: [], skipped: true };
  }

  entries.sort((left, right) => right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path));
  const keep = new Set<string>();
  if (activeArtifactPath && artifactPathIsInsideReleaseRoot(activeArtifactPath, releaseRoot)) {
    keep.add(path.resolve(activeArtifactPath));
  }
  const previousSuccessfulRelease = await prisma.deploymentRelease.findMany({
    where: {
      deploymentId,
      status: { in: ["SUCCEEDED", "ROLLED_BACK"] },
      artifactPath: { not: null }
    },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { artifactPath: true }
  });
  for (const release of previousSuccessfulRelease) {
    if (!release.artifactPath || release.artifactPath === activeArtifactPath) continue;
    if (artifactPathIsInsideReleaseRoot(release.artifactPath, releaseRoot)
      && await fs.access(release.artifactPath).then(() => true).catch(() => false)) {
      keep.add(path.resolve(release.artifactPath));
      break;
    }
  }
  for (const entry of entries.slice(0, env.DEPLOY_RELEASE_ARTIFACTS_KEEP)) {
    keep.add(path.resolve(entry.path));
  }

  const removed: string[] = [];
  const kept: string[] = [];
  for (const entry of entries) {
    const resolved = path.resolve(entry.path);
    if (keep.has(resolved)) {
      kept.push(entry.path);
      continue;
    }
    try {
      await fs.rm(entry.path, { recursive: true, force: true });
      removed.push(entry.path);
    } catch (error) {
      kept.push(entry.path);
      await writeLog(deploymentId, releaseId, "SUCCEEDED", "Could not prune old release artifact; keeping successful deployment active", {
        artifactPath: entry.path,
        error: error instanceof Error ? error.message : String(error)
      }, "warn");
    }
  }

  if (removed.length > 0) {
    await prisma.deploymentRelease.updateMany({
      where: {
        deploymentId,
        artifactPath: { in: removed }
      },
      data: { artifactPath: null }
    });
    await writeLog(deploymentId, releaseId, "SUCCEEDED", "Pruned old release artifact folders", {
      keepLatest: env.DEPLOY_RELEASE_ARTIFACTS_KEEP,
      kept,
      removed,
      note: "Release history is kept, but old artifact folders are removed to prevent disk growth. Rollback can still rebuild from git commit when available."
    });
  }

  return { removed, kept, skipped: false };
}

function laravelWorkerConfig(value: unknown) {
  const raw = value && typeof value === "object" ? value as Record<string, any> : {};
  const enabled = Boolean(raw.enabled);
  const minWorkers = Math.max(0, Math.min(deploymentWorkerMax, Number(raw.minWorkers ?? 0) || 0));
  const maxWorkers = Math.max(1, Math.min(deploymentWorkerMax, Number(raw.maxWorkers ?? deploymentWorkerMax) || deploymentWorkerMax));
  const desiredWorkers = enabled ? Math.max(minWorkers, Math.min(maxWorkers, Number(raw.desiredWorkers ?? raw.currentWorkers ?? minWorkers) || 0)) : 0;
  return {
    enabled,
    autoscale: Boolean(raw.autoscale),
    desiredWorkers,
    minWorkers,
    maxWorkers: Math.min(deploymentWorkerMax, Math.max(maxWorkers, minWorkers, desiredWorkers)),
    queueCommand: typeof raw.queueCommand === "string" && raw.queueCommand.trim() ? raw.queueCommand.trim() : "php artisan queue:work --sleep=3 --tries=3 --timeout=90",
    currentWorkers: Math.max(0, Math.min(deploymentWorkerMax, Number(raw.currentWorkers ?? 0) || 0)),
    lastScaledAt: typeof raw.lastScaledAt === "string" ? raw.lastScaledAt : undefined,
    lastScaleReason: typeof raw.lastScaleReason === "string" ? raw.lastScaleReason : undefined
  };
}

function laravelWorkerProgramName(slug: string) {
  return `${slug}-queue`;
}

async function applyLaravelManagedProcesses(
  deployment: { id: string; slug: string; port: number; processConfig: unknown },
  releaseId: string | undefined,
  appPath: string,
  envVars: Record<string, string>,
  action: "apply" | "stop"
) {
  const processConfig = deploymentProcessConfig(deployment.processConfig);
  const managed = inferredLaravelManagedProcesses(envVars, processConfig.laravelManagedProcesses);
  const definitions: Array<{ key: string; enabled: boolean; instances: number; command: string }> = [
    { key: "scheduler", ...managed.scheduler },
    { key: "horizon", ...managed.horizon },
    { key: "reverb", ...managed.reverb },
    ...managed.queueGroups.map((group) => ({
      key: `queue-${group.id}`,
      enabled: group.enabled,
      instances: group.desiredWorkers,
      command: queueGroupCommand(group)
    }))
  ];

  const pythonFollowupDirectory = path.join(appPath, "followup_bot");
  const pythonFollowupWorker = path.join(pythonFollowupDirectory, "worker.py");
  const pythonFollowupRequirements = path.join(pythonFollowupDirectory, "requirements.txt");
  const hasPythonFollowup = await pathExists(pythonFollowupWorker)
    && await pathExists(pythonFollowupRequirements);

  if (hasPythonFollowup) {
    if (action === "apply") {
      await ensurePythonVenvRuntime(
        deployment.id,
        releaseId,
        pythonFollowupDirectory,
        ".venv/bin/python worker.py --sleep 30"
      );
    }
    definitions.push({
      key: "python-followup",
      enabled: true,
      instances: 1,
      command: "followup_bot/.venv/bin/python followup_bot/worker.py --sleep 30"
    });
  }

  const status: Record<string, unknown> = {};
  const policy = normalizeDeploymentResourcePolicy(deployment.processConfig);
  const runtimeResourceLimits = deploymentRuntimeResourceLimits(deployment.processConfig);
  for (const definition of definitions) {
    const desiredWorkers = action === "stop" || !definition.enabled ? 0 : Math.min(definition.instances, policy.workersMax);
    status[definition.key] = await runStep(
      deployment.id,
      releaseId,
      "STARTING",
      `Laravel ${definition.key} ${desiredWorkers > 0 ? "apply" : "stop"}`,
      () => sysagent.deploymentLaravelWorkers({
        name: laravelManagedProgramName(deployment.slug, definition.key),
        rootPath: appPath,
        action: desiredWorkers > 0 ? "apply" : "stop",
        desiredWorkers,
        queueCommand: renderLaravelProcessCommand(definition.command, deployment.port),
        env: envVars,
        logDir: deploymentLogDir(deployment.slug),
        logPrefix: definition.key,
        resourceLimits: runtimeResourceLimits
      })
    );
  }
  const latest = await prisma.deployment.findUnique({ where: { id: deployment.id }, select: { processConfig: true } });
  await prisma.deployment.update({
    where: { id: deployment.id },
    data: {
      processConfig: {
        ...deploymentProcessConfig(latest?.processConfig ?? processConfig),
        laravelManagedProcesses: managed
      } as Prisma.InputJsonValue
    }
  });
  return status;
}

function laravelMainStartCommand(deployment: { port: number; processConfig: unknown }, envVars: Record<string, string>, fallback: string | null) {
  const managed = inferredLaravelManagedProcesses(envVars, deploymentProcessConfig(deployment.processConfig).laravelManagedProcesses);
  return managed.octane.enabled ? renderLaravelProcessCommand(managed.octane.command, deployment.port) : fallback;
}

async function gracefulLaravelWorkerReload(
  deployment: { id: string; processConfig: unknown },
  releaseId: string | undefined,
  appPath: string,
  envVars: Record<string, string>
) {
  const managed = inferredLaravelManagedProcesses(envVars, deploymentProcessConfig(deployment.processConfig).laravelManagedProcesses);
  const commands = ["php artisan queue:restart", ...(managed.horizon.enabled ? ["php artisan horizon:terminate"] : [])];
  for (const command of commands) {
    const result = await runStep(deployment.id, releaseId, "STARTING", `Graceful ${command}`, () =>
      sysagent.deploymentBuild({ rootPath: appPath, command, env: envVars })
    );
    try {
      assertCommandTree(result, command);
    } catch (error) {
      await writeLog(deployment.id, releaseId, "STARTING", `${command} warning`, {
        warning: error instanceof Error ? error.message : String(error)
      }, "warn");
    }
  }
}

function deploymentPortRange() {
  const start = env.DEPLOYMENT_PORT_START;
  const end = env.DEPLOYMENT_PORT_END;
  if (start > end) {
    throw new Error("DEPLOYMENT_PORT_START must be lower than or equal to DEPLOYMENT_PORT_END");
  }
  return { start, end };
}

function reservedDeploymentPorts() {
  const ports = new Set<number>();
  for (const rawPort of env.DEPLOYMENT_RESERVED_PORTS.split(",")) {
    const port = Number(rawPort.trim());
    if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
  }

  ports.add(env.PANEL_PORT);
  const loginPort = Number(env.PANEL_LOGIN_PORT ?? 8453);
  if (Number.isInteger(loginPort) && loginPort > 0 && loginPort <= 65535) ports.add(loginPort);
  const accountPort = Number(env.CPANEL_LOGIN_PORT ?? 3138);
  if (Number.isInteger(accountPort) && accountPort > 0 && accountPort <= 65535) ports.add(accountPort);
  return ports;
}

function deploymentPortPolicyError(port: number) {
  const { start, end } = deploymentPortRange();
  if (port < start || port > end) {
    return `Deployment port ${port} is outside the managed project range ${start}-${end}`;
  }
  if (reservedDeploymentPorts().has(port)) {
    return `Deployment port ${port} is reserved for panel or system services`;
  }
  return null;
}

async function wwwPointsToThisVps(domain: BoundDomain) {
  if (!deploymentCertbotIncludeWww(domain)) return false;
  try {
    const vpsIp = await currentVpsIp();
    const records = await dns.resolve4(`www.${domain.name}`);
    return records.includes(vpsIp);
  } catch {
    return false;
  }
}

function deploymentSslQueuePayload(domain: BoundDomain, source: string, includeWww: boolean) {
  const wildcard = isWildcardHostname(domain.name);
  const parentDomain = wildcard ? domain.name.replace(/^\*\./, "") : undefined;
  return {
    domainId: domain.id.startsWith("subdomain:") ? null : domain.id,
    subdomainId: domain.id.startsWith("subdomain:") ? domain.id.slice("subdomain:".length) : null,
    domain: domain.name,
    email: deploymentSslContactEmail(domain),
    webRoot: deploymentFallbackRootPath(domain) ?? `${env.FILE_MANAGER_ROOT}/${domain.name}/public_html`,
    includeWww: wildcard ? false : includeWww,
    forceSsl: true,
    dnsChallenge: wildcard || undefined,
    parentDomain,
    certName: wildcard ? certbotCertificateName(domain.name) : undefined,
    source
  };
}

async function nextAvailableDeploymentPort(excludeDeploymentId?: string, blockedPorts = new Set<number>()) {
  const deployments = await prisma.deployment.findMany({
    where: excludeDeploymentId ? { id: { not: excludeDeploymentId } } : undefined,
    select: { port: true },
    orderBy: { port: "asc" }
  });
  const used = new Set(deployments.map((deployment) => deployment.port));
  const reserved = reservedDeploymentPorts();
  const { start, end } = deploymentPortRange();
  for (let port = start; port <= end; port += 1) {
    if (!used.has(port) && !reserved.has(port) && !blockedPorts.has(port)) return port;
  }
  throw new Error(`No available deployment ports in ${start}-${end}`);
}

async function dbPortOwner(port: number, deploymentId: string) {
  return prisma.deployment.findFirst({
    where: {
      port,
      id: { not: deploymentId }
    },
    select: { id: true, name: true, slug: true, port: true }
  });
}

async function livePortConflict(port: number, deployment: DeploymentWithWorkerRelations) {
  const processManager = deployment.processManager ?? defaultProcessManagerByFramework[deployment.framework];
  try {
    const status = await sysagent.deploymentPortStatus({
      rootPath: deploymentAppPath(deployment.rootPath, deployment.rootDirectory),
      port,
      processName: deployment.slug,
      processManager
    });
    if (status.dryRun || status.reusable || !status.occupied) return null;
    return status.owner ?? status.stderr ?? `port ${port} is already listening`;
  } catch (error) {
    return null;
  }
}

async function ensureManagedDeploymentPort(deployment: DeploymentWithWorkerRelations, releaseId: string | undefined) {
  let currentPort = deployment.port;
  const blockedPorts = new Set<number>();
  const { start, end } = deploymentPortRange();

  for (let attempt = 0; attempt <= end - start; attempt += 1) {
    const policyError = deploymentPortPolicyError(currentPort);
    const owner = policyError ? null : await dbPortOwner(currentPort, deployment.id);
    const liveOwner = !policyError && !owner ? await livePortConflict(currentPort, deployment) : null;

    if (!policyError && !owner && !liveOwner) {
      if (currentPort === deployment.port) return deployment;
      await writeLog(deployment.id, releaseId, "PREFLIGHT", `Deployment port reassigned to ${currentPort}`, {
        previousPort: deployment.port,
        nextPort: currentPort
      }, "warn");
      return prisma.deployment.update({
        where: { id: deployment.id },
        data: { port: currentPort },
        include: deploymentWorkerInclude
      });
    }

    if (owner) {
      await writeLog(deployment.id, releaseId, "PREFLIGHT", `Deployment port ${currentPort} is already assigned to another deployment`, {
        port: currentPort,
        owner,
        hint: "Deployment ports are persistent. Fix the duplicate database port assignment instead of moving this deployment automatically, otherwise existing domain vhosts can point at a stale upstream after restart."
      }, "error");
      throw new Error(`Deployment port ${currentPort} is already assigned to ${owner.name || owner.slug}. Fix the duplicate port assignment; the panel will not silently move this deployment to a different port.`);
    }

    if (liveOwner) {
      await writeLog(deployment.id, releaseId, "PREFLIGHT", `Deployment port ${currentPort} is already occupied by another live process; searching for a free port`, {
        port: currentPort,
        owner: liveOwner,
        hint: "A foreign live process is using the saved deployment port. The deploy will move this project to the next free managed port and refresh generated vhosts during the proxy step."
      }, "warn");
      blockedPorts.add(currentPort);
      currentPort = await nextAvailableDeploymentPort(deployment.id, blockedPorts);
      continue;
    }

    blockedPorts.add(currentPort);
    const reason = policyError ?? "unavailable";
    await writeLog(deployment.id, releaseId, "PREFLIGHT", `Port ${currentPort} is ${reason}; searching for a free port`, {
      port: currentPort,
      owner: null
    }, "warn");
    currentPort = await nextAvailableDeploymentPort(deployment.id, blockedPorts);
  }

  throw new Error(`No available deployment ports in ${start}-${end}`);
}

async function pruneBuildLogs(deploymentId: string) {
  await prisma.deploymentLog.deleteMany({
    where: {
      deploymentId,
      createdAt: { lt: new Date(Date.now() - buildLogRetentionMs) }
    }
  });
}

async function resetBuildLogs(deploymentId: string) {
  await prisma.deploymentLog.deleteMany({ where: { deploymentId } });
}

async function runStep<T>(deploymentId: string, releaseId: string | undefined, step: DeployStep, message: string, fn: () => Promise<T>) {
  await assertReleaseNotCancelled(releaseId);
  await writeLog(deploymentId, releaseId, step, `${message} started`);
  // Retry delivery while an in-flight command is running, including transient agent outages.
  let checkingCancellation = false;
  const cancellationWatch = releaseId ? setInterval(() => {
    if (checkingCancellation) return;
    checkingCancellation = true;
    void (async () => {
      const release = await prisma.deploymentRelease.findUnique({ where: { id: releaseId }, select: { status: true } });
      if (release?.status === "CANCELLED") await sysagent.deploymentCancelRelease({ releaseId });
    })().catch(() => undefined).finally(() => { checkingCancellation = false; });
  }, 2000) : undefined;
  try {
    const result = await fn();
    await assertReleaseNotCancelled(releaseId);
    await writeLog(deploymentId, releaseId, step, `${message} completed`, { result: sanitizePrismaJson(JSON.parse(JSON.stringify(result ?? null))) });
    return result;
  } catch (error) {
    const detail = sanitizePrismaText(error instanceof Error ? error.message : "Unknown deployment step error");
    await writeLog(deploymentId, releaseId, step, `${message} failed`, { error: detail }, "error");
    throw error;
  } finally {
    if (cancellationWatch) clearInterval(cancellationWatch);
  }
}

function isSysagentConnectionError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /sysagent .* request failed: .*(?:ECONNREFUSED|ECONNRESET|socket hang up)/i.test(message);
}

function sudoNeedsPassword(error: unknown) {
  const text = `${error instanceof Error ? error.message : String(error)} ${(error as { stderr?: string } | undefined)?.stderr ?? ""}`;
  return /sudo:.*password is required|a password is required|sudo: a terminal is required/i.test(text);
}

async function waitForSysagentHealthy(maxAttempts = 20) {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const health = await sysagent.health();
      return { attempt, health };
    } catch (error) {
      lastError = error;
      await sleep(1000);
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError ?? "unknown error");
  throw new Error(`Sysagent health check failed after ${maxAttempts} seconds: ${detail}`);
}

async function repairSysagentConnectionForDeployment(deploymentId: string, releaseId: string | undefined, step: DeployStep, reason: string) {
  await writeLog(deploymentId, releaseId, step, "Sysagent connection repair started", { reason }, "warn");
  let restart: Awaited<ReturnType<typeof systemctlRestart>>;
  try {
    restart = await systemctlRestart("vps-panel-sysagent");
  } catch (error) {
    if (sudoNeedsPassword(error)) {
      await ensureDoctorApprovalExists(deploymentId, {
        actionKey: "repair-sysagent-service",
        label: "Restart VPS panel sysagent service",
        command: "sudo systemctl restart vps-panel-sysagent && sudo systemctl enable vps-panel-sysagent",
        reason: "Deployments require vps-panel-sysagent for live git/build/process/nginx operations. The service is down and the panel user cannot restart it without passwordless sudo permission."
      });
      await writeLog(deploymentId, releaseId, step, "Sysagent connection repair needs root permission", {
        reason,
        command: "sudo systemctl restart vps-panel-sysagent && sudo systemctl enable vps-panel-sysagent",
        sudoError: error instanceof Error ? error.message : String(error)
      }, "error");
      throw new Error(
        "vps-panel-sysagent is not running and the panel user cannot restart it because sudo requires a password. Run `sudo systemctl restart vps-panel-sysagent && sudo systemctl enable vps-panel-sysagent`, or add passwordless sudo permission for restarting vps-panel-sysagent, then redeploy."
      );
    }
    throw error;
  }
  const ready = await waitForSysagentHealthy();
  await writeLog(deploymentId, releaseId, step, "Sysagent connection repair completed", {
    restart: {
      stdout: restart.stdout,
      stderr: restart.stderr
    },
    ready
  });
  return ready;
}

async function runStepWithSysagentConnectionRepair<T>(
  deploymentId: string,
  releaseId: string | undefined,
  step: DeployStep,
  message: string,
  fn: () => Promise<T>
) {
  try {
    return await runStep(deploymentId, releaseId, step, message, fn);
  } catch (error) {
    if (!isSysagentConnectionError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    try {
      const ready = await waitForSysagentHealthy(40);
      await writeLog(deploymentId, releaseId, step, "Sysagent connection recovered", { reason, attempt: ready.attempt }, "warn");
    } catch {
      await repairSysagentConnectionForDeployment(deploymentId, releaseId, step, reason);
    }
    return runStep(deploymentId, releaseId, step, `${message} retry after sysagent reconnect`, fn);
  }
}

function assertLiveResult(result: unknown, label: string) {
  const message = liveResultFailureMessage(result, label);
  if (message) throw new Error(message);
}

function isDryRunResult(result: unknown) {
  return Boolean(result && typeof result === "object" && (result as { dryRun?: boolean }).dryRun);
}

function isSupervisorSpawnError(result: unknown) {
  if (!result || typeof result !== "object") return false;
  const text = JSON.stringify(result).toLowerCase();
  return text.includes("spawn error") || text.includes("can't spawn") || text.includes("cannot spawn");
}

function isSupervisorStartStillStarting(result: unknown) {
  if (!result || typeof result !== "object") return false;
  return supervisorStartStillStarting(JSON.stringify(result));
}

function isLaravelVendorAutoloadMissing(result: unknown) {
  if (!result || typeof result !== "object") return false;
  const text = JSON.stringify(result).toLowerCase();
  return text.includes("vendor/autoload.php") && (text.includes("artisan") || text.includes("autoload"));
}

function isPythonPep604RuntimeIssue(result: unknown) {
  if (!result || typeof result !== "object") return false;
  const text = JSON.stringify(result).toLowerCase();
  return text.includes("unsupported operand type")
    && text.includes("for |")
    && text.includes("nonetype")
    && text.includes("python3.9");
}

const liveSystemCommandsFix = "Set ALLOW_LIVE_SYSTEM_COMMANDS=true on vps-panel-sysagent, restart vps-panel-sysagent and vps-panel-workers, then retry.";

type SysagentLiveDiagnosis = {
  config?: { liveSystemCommandsEnabled?: boolean };
  incidents?: Array<{ category?: string; title?: string; detail?: string }>;
};

type DeploymentProcessBody = {
  deploymentId: string;
  name: string;
  rootPath: string;
  action: string;
  processManager: DeploymentProcessManager;
  startCommand: string | null;
  port: number;
  env: Record<string, string>;
  logDir: string;
  framework?: DeploymentFramework;
  resourceLimits?: DeployResourceLimits;
  restartDelayMs?: number;
  strictHealth?: boolean;
};

function sysagentLiveCommandsDisabled(diagnosis: SysagentLiveDiagnosis) {
  const disabledByConfig = diagnosis.config?.liveSystemCommandsEnabled === false;
  const disabledByIncident = diagnosis.incidents?.some((incident) =>
    incident.category === "sysagent" && /live system commands/i.test(`${incident.title ?? ""} ${incident.detail ?? ""}`)
  );
  return Boolean(disabledByConfig || disabledByIncident);
}

async function setPanelEnvValue(key: string, value: string) {
  const envPath = path.join(env.PANEL_UPDATE_WORKDIR, ".env");
  const current = await fs.readFile(envPath, "utf8");
  const next = new RegExp(`^${key}=.*$`, "m").test(current)
    ? current.replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`)
    : `${current.replace(/\s*$/, "")}\n${key}=${value}\n`;
  if (next !== current) {
    await fs.writeFile(envPath, next, "utf8");
  }
  return { envPath, changed: next !== current };
}

async function systemctlRestart(service: string, noBlock = false) {
  const candidates = ["/usr/bin/systemctl", "/bin/systemctl", "systemctl"];
  let lastError: unknown = null;
  for (const systemctl of candidates) {
    try {
      const args = noBlock
        ? ["-n", systemctl, "--no-block", "restart", service]
        : ["-n", systemctl, "restart", service];
      return await execFileAsync("sudo", args, { timeout: 60_000 });
    } catch (error) {
      lastError = error;
      const code = (error as { code?: string }).code;
      if (code === "ENOENT") continue;
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("systemctl not found");
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSysagentLiveCommandsEnabled(maxAttempts = 20) {
  let lastDiagnosis: SysagentLiveDiagnosis | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    await sleep(1000);
    lastDiagnosis = await sysagent.guardianDiagnosis() as SysagentLiveDiagnosis;
    if (!sysagentLiveCommandsDisabled(lastDiagnosis)) {
      return { attempt, diagnosis: lastDiagnosis };
    }
  }
  throw new Error(`Sysagent live commands still disabled after ${maxAttempts} seconds`);
}

async function repairSysagentLiveCommands() {
  const envResults = [];
  envResults.push(await setPanelEnvValue("ALLOW_LIVE_SYSTEM_COMMANDS", "true"));
  envResults.push(await setPanelEnvValue("ALLOW_LIVE_FILE_MANAGER", "true"));
  envResults.push(await setPanelEnvValue("ALLOW_LIVE_NGINX", "true"));
  envResults.push(await setPanelEnvValue("ALLOW_LIVE_SSL", "true"));

  let reload: { reloaded: boolean; liveSystemCommandsEnabled: boolean; panelEnvPath?: string | null } | null = null;
  try {
    reload = await sysagent.reloadPanelEnv();
  } catch {
    reload = { reloaded: false, liveSystemCommandsEnabled: false };
  }

  if (reload.liveSystemCommandsEnabled) {
    const liveReady = await waitForSysagentLiveCommandsEnabled();
    return { envResults, reload, liveReady };
  }

  const restart = await systemctlRestart("vps-panel-sysagent");
  const liveReady = await waitForSysagentLiveCommandsEnabled();
  return {
    envResults,
    reload,
    restart: {
      stdout: restart.stdout,
      stderr: restart.stderr
    },
    liveReady
  };
}

async function repairSysagentLiveCommandsForDeployment(deploymentId: string, releaseId: string | undefined, reason: string) {
  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Sysagent live command auto-repair started", { reason });
  const repair = await repairSysagentLiveCommands();
  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Sysagent live command auto-repair completed", repair as Prisma.InputJsonObject);
  return repair;
}

async function assertSysagentLiveCommandsEnabled(deploymentId: string, releaseId: string | undefined) {
  let diagnosis = await sysagent.guardianDiagnosis() as SysagentLiveDiagnosis;
  if (!sysagentLiveCommandsDisabled(diagnosis)) return diagnosis;

  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Sysagent live command preflight failed", {
    fix: liveSystemCommandsFix,
    config: diagnosis.config ?? null
  }, "error");

  try {
    await repairSysagentLiveCommandsForDeployment(deploymentId, releaseId, "diagnosis reported live commands disabled");
    await writeLog(deploymentId, releaseId, "PREFLIGHT", "Sysagent live command mode repaired; rechecking");
    const liveReady = await waitForSysagentLiveCommandsEnabled();
    await writeLog(deploymentId, releaseId, "PREFLIGHT", "Sysagent live command preflight passed after repair", {
      attempt: liveReady.attempt,
      config: liveReady.diagnosis.config ?? null
    });
    return liveReady.diagnosis;
  } catch (error) {
    await writeLog(deploymentId, releaseId, "PREFLIGHT", "Sysagent live command auto-repair failed", {
      error: error instanceof Error ? error.message : String(error)
    }, "error");
  }

  throw new Error(`Sysagent live system commands are disabled. ${liveSystemCommandsFix}`);
}

async function runLiveDeploymentProcess(
  deploymentId: string,
  releaseId: string | undefined,
  label: string,
  body: DeploymentProcessBody
) {
  let result = await runStep(deploymentId, releaseId, "STARTING", label, () => sysagent.deploymentProcess(body));
  if (isDryRunResult(result)) {
    await writeLog(deploymentId, releaseId, "STARTING", `${label} returned dry-run; repairing sysagent live mode and retrying`, {
      result: result as Prisma.InputJsonValue
    }, "warn");
    try {
      await repairSysagentLiveCommandsForDeployment(deploymentId, releaseId, `${label} returned dry-run`);
      await waitForSysagentLiveCommandsEnabled();
      result = await runStep(deploymentId, releaseId, "STARTING", `${label} retry after sysagent live repair`, () =>
        sysagent.deploymentProcess(body)
      );
    } catch (error) {
      await writeLog(deploymentId, releaseId, "STARTING", `${label} live-mode repair failed`, {
        error: error instanceof Error ? error.message : String(error)
      }, "error");
    }
  }

  if (isSupervisorSpawnError(result)) {
    await writeLog(deploymentId, releaseId, "STARTING", `${label} hit Supervisor spawn error; repairing permissions and retrying`, {
      result: result as Prisma.InputJsonValue
    }, "warn");
    try {
      const repair = await sysagent.deploymentRepairPermissions({ rootPath: body.rootPath, logDir: body.logDir });
      await writeLog(deploymentId, releaseId, "STARTING", "Supervisor spawn permission repair completed", repair as Prisma.InputJsonObject);
      result = await runStep(deploymentId, releaseId, "STARTING", `${label} retry after Supervisor permission repair`, () =>
        sysagent.deploymentProcess(body)
      );
    } catch (error) {
      await writeLog(deploymentId, releaseId, "STARTING", "Supervisor spawn permission repair failed", {
        error: error instanceof Error ? error.message : String(error)
      }, "error");
    }
  }

  if (isLaravelVendorAutoloadMissing(result)) {
    await writeLog(deploymentId, releaseId, "STARTING", `${label} missing Laravel vendor/autoload; running Guardian dependency repair and retrying`, {
      result: result as Prisma.InputJsonValue
    }, "warn");
    try {
      const install = await runStep(deploymentId, releaseId, "INSTALLING", "Guardian Laravel dependency install", () =>
        sysagent.deploymentInstall({
          rootPath: body.rootPath,
          packageManager: "COMPOSER",
          command: "composer install --no-dev --optimize-autoloader --no-interaction",
          env: body.env
        })
      );
      assertLiveResult(install, "Guardian Laravel dependency install");
      await runStep(deploymentId, releaseId, "STARTING", "Guardian deployment repair", async () =>
        runGuardianDeploymentRepair({ rootPath: body.rootPath, framework: "LARAVEL", envVars: body.env })
      );
      result = await runStep(deploymentId, releaseId, "STARTING", `${label} retry after Laravel dependency repair`, () =>
        sysagent.deploymentProcess(body)
      );
    } catch (error) {
      await writeLog(deploymentId, releaseId, "STARTING", "Guardian Laravel dependency repair failed", {
        error: error instanceof Error ? error.message : String(error)
      }, "error");
    }
  }

  if (isPythonPep604RuntimeIssue(result)) {
    await writeLog(deploymentId, releaseId, "STARTING", `${label} hit Python 3.9 syntax/runtime mismatch; running Guardian Python runtime repair`, {
      result: result as Prisma.InputJsonValue
    }, "warn");
    try {
      let repair = await runStep(deploymentId, releaseId, "PREFLIGHT", "Guardian Python runtime repair", () =>
        sysagent.deploymentRepairPythonRuntime({ rootPath: body.rootPath, startCommand: body.startCommand })
      );
      if (liveResultFailureMessage(repair, "Guardian Python runtime repair")?.includes("Python 3.10+")) {
        const install = await runStep(deploymentId, releaseId, "PREFLIGHT", "Auto-repair Python 3.11 runtime", () =>
          sysagent.deploymentInstallRuntimeTool({ tool: "python311" })
        );
        assertLiveResult(install, "Auto-repair Python 3.11 runtime");
        repair = await runStep(deploymentId, releaseId, "PREFLIGHT", "Guardian Python runtime repair retry", () =>
          sysagent.deploymentRepairPythonRuntime({ rootPath: body.rootPath, startCommand: body.startCommand })
        );
      }
      assertLiveResult(repair, "Guardian Python runtime repair");
      result = await runStep(deploymentId, releaseId, "STARTING", `${label} retry after Python runtime repair`, () =>
        sysagent.deploymentProcess(body)
      );
    } catch (error) {
      await writeLog(deploymentId, releaseId, "STARTING", "Guardian Python runtime repair failed", {
        error: error instanceof Error ? error.message : String(error)
      }, "error");
    }
  }

  if (isSupervisorStartStillStarting(result)) {
    await writeLog(deploymentId, releaseId, "STARTING", `${label} returned Supervisor abnormal termination while status is STARTING; waiting for health before failing`, {
      result: result as Prisma.InputJsonValue
    }, "warn");
    let lastHealth: unknown = null;
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      await sleep(3000);
      lastHealth = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} Supervisor STARTING health poll ${attempt}`, () =>
        sysagent.deploymentHealth({
          deploymentId: body.deploymentId,
          port: body.port,
          processName: body.name,
          processManager: body.processManager,
          rootPath: body.rootPath,
          framework: body.framework,
          logDir: body.logDir,
          strictHealth: body.strictHealth
        })
      );
      const healthError = liveResultFailureMessage(lastHealth, `${label} Supervisor STARTING health poll ${attempt}`);
      if (!healthError) {
        await writeLog(deploymentId, releaseId, "STARTING", `${label} recovered after Supervisor STARTING health poll`, {
          attempt,
          health: lastHealth as Prisma.InputJsonValue
        });
        return {
          ...(result as Record<string, unknown>),
          returncode: 0,
          stderr: "",
          recoveredFromSupervisorStarting: true,
          health: lastHealth
        };
      }
    }
    await writeLog(deploymentId, releaseId, "STARTING", `${label} stayed unhealthy after Supervisor STARTING health polling`, {
      health: lastHealth as Prisma.InputJsonValue
    }, "warn");
  }

  return result;
}

async function ensurePythonVenvRuntime(deploymentId: string, releaseId: string | undefined, appPath: string, startCommand?: string | null) {
  let repair = await runStep(deploymentId, releaseId, "PREFLIGHT", "Prepare Python 3.10+ virtualenv", () =>
    sysagent.deploymentRepairPythonRuntime({ rootPath: appPath, startCommand })
  );
  const failure = liveResultFailureMessage(repair, "Prepare Python 3.10+ virtualenv");
  if (failure?.includes("Python 3.10+")) {
    const install = await runStep(deploymentId, releaseId, "PREFLIGHT", "Install Python 3.11 runtime", () =>
      sysagent.deploymentInstallRuntimeTool({ tool: "python311" })
    );
    assertLiveResult(install, "Install Python 3.11 runtime");
    repair = await runStep(deploymentId, releaseId, "PREFLIGHT", "Prepare Python 3.10+ virtualenv retry", () =>
      sysagent.deploymentRepairPythonRuntime({ rootPath: appPath, startCommand })
    );
  }
  assertLiveResult(repair, "Prepare Python 3.10+ virtualenv");
  return repair;
}

function liveResultFailureMessage(result: unknown, label: string) {
  const value = result as {
    dryRun?: boolean;
    blocked?: boolean;
    liveCommandsDisabled?: boolean;
    returncode?: number;
    stderr?: string;
    stdout?: string;
    reason?: string;
    path?: { allowed?: boolean; target?: string; root?: string };
  };
  if (value?.blocked) {
    const pathHint = value.path?.allowed === false && value.path?.target && value.path?.root
      ? ` Path ${value.path.target} is outside ${value.path.root}.`
      : "";
    return `${label} was blocked: ${value.reason ?? value.stderr ?? "policy restriction"}.${pathHint}`;
  }
  if (value?.dryRun) {
    if (value.liveCommandsDisabled) {
      return `${label} did not run live. ${liveSystemCommandsFix}`;
    }
    const detail = value.reason ?? value.stderr ?? value.stdout;
    return detail
      ? `${label} did not run live: ${detail}`
      : `${label} did not run live. ${liveSystemCommandsFix}`;
  }
  if (typeof value?.returncode === "number" && value.returncode !== 0) {
    const signal = "signal" in value && typeof value.signal === "string" ? value.signal : null;
    const stderrText = value.stderr ?? "";
    const stdoutText = value.stdout ?? "";
    const logsText = "logs" in value && typeof value.logs === "object" && value.logs !== null
      ? ((value.logs as { stderr?: string; stdout?: string; text?: string }).stderr || (value.logs as { stderr?: string; stdout?: string; text?: string }).stdout || (value.logs as { stderr?: string; stdout?: string; text?: string }).text || "")
      : "";
    const postStatusText = "postStatus" in value && typeof value.postStatus === "object" && value.postStatus !== null
      ? ((value.postStatus as { stdout?: string; stderr?: string }).stdout || (value.postStatus as { stdout?: string; stderr?: string }).stderr || "")
      : "";
    const detailText = [stderrText || stdoutText, logsText ? `Runtime logs: ${logsText}` : "", postStatusText ? `Supervisor status: ${postStatusText}` : ""].filter(Boolean).join("\n");
    const oomKilled = value.returncode === -9 || signal === "SIGKILL" || stderrText.includes("SIGKILL");
    const sigtermKilled = !oomKilled && (value.returncode === -15 || signal === "SIGTERM");
    const signalHint = oomKilled
      ? " The process was killed by the OOM killer (SIGKILL) — the server ran out of memory. Add swap space: run `fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab` in the panel Terminal, then redeploy."
      : sigtermKilled
        ? " The command was terminated by SIGTERM. This may be caused by the OS killing the process due to low memory — try adding swap or reducing build memory usage (e.g. NODE_OPTIONS=--max-old-space-size=512 in env vars). If it repeats, increase DEPLOYMENT_COMMAND_TIMEOUT_SECONDS."
        : "";
    return `${label} failed with exit code ${value.returncode}${signal ? ` (${signal})` : ""}${detailText ? `: ${detailText}` : ""}${signalHint}`;
  }
  return null;
}

function bytesToMb(value: unknown) {
  const bytes = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Math.max(0, Math.round(bytes / 1024 / 1024));
}

function clampNumber(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function calculateDeployResourceBudget(snapshot: any): DeployResourceBudget {
  const totalMemoryMb = bytesToMb(snapshot?.memory?.totalBytes);
  const availableMemoryMb = bytesToMb(snapshot?.memory?.availableBytes);
  const runningAppsMemoryMb = bytesToMb(snapshot?.runningApps?.memoryBytes);
  const cpuCount = Math.max(1, Number(snapshot?.cpu?.count || 1));
  const defaults = snapshot?.defaults?.resourceLimits ?? {};
  const systemReserveMb = Number(env.DEPLOY_SYSTEM_RESERVE_MB || 4096);
  const minAppReserveMb = Number(env.DEPLOY_MIN_APP_RESERVE_MB || 8192);
  const appReserveMultiplier = Number(env.DEPLOY_APP_RESERVE_MULTIPLIER || 2);
  const minDeployMemoryMb = Number(env.DEPLOY_MIN_MEMORY_MB || 3072);
  const maxDeployMemoryMb = Number(env.DEPLOY_MAX_MEMORY_MB || 12288);
  const freeCpuCores = Number(env.DEPLOY_FREE_CPU_CORES || 2);
  const memoryBudget = calculateDeployMemoryBudget({
    totalMemoryMb,
    availableMemoryMb,
    runningAppsMemoryMb,
    systemReserveMb,
    minAppReserveMb,
    appReserveMultiplier,
    minDeployMemoryMb,
    maxDeployMemoryMb,
    fallbackMemoryMb: Number(defaults.memoryMaxMb || 4096)
  });
  const { appReserveMb, deployMemoryMb } = memoryBudget;
  const usableCpuCores = Math.max(1, cpuCount - freeCpuCores);
  const cpuQuotaPercent = clampNumber(usableCpuCores * 100, 100, Math.min(600, cpuCount * 100));
  const nodeHeapMb = Math.max(512, deployMemoryMb - 1536);
  const nextWorkers = clampNumber(Math.floor(deployMemoryMb / 2048), 1, usableCpuCores);
  return {
    resourceLimits: {
      memoryMaxMb: deployMemoryMb,
      cpuQuotaPercent,
      tasksMax: Number(defaults.tasksMax || 384),
      nice: Number(defaults.nice || 10),
      ioWeight: Number(defaults.ioWeight || 100)
    },
    env: {
      NODE_OPTIONS: `--max-old-space-size=${nodeHeapMb}`,
      CIRCLE_NODE_TOTAL: String(nextWorkers + 1)
    },
    snapshot,
    summary: {
      totalMemoryMb,
      availableMemoryMb,
      runningAppsMemoryMb,
      appReserveMb,
      systemReserveMb,
      deployMemoryMb,
      cpuCount,
      cpuQuotaPercent,
      nodeHeapMb,
      nextWorkers
    }
  };
}

async function prepareDeployResourceBudget(deploymentId: string, releaseId: string | undefined, rootPath: string) {
  try {
    const snapshot = await sysagent.deploymentResourceSnapshot({ rootPath });
    const budget = await applyPriorityReserveToDeployBudget(deploymentId, calculateDeployResourceBudget(snapshot));
    await writeLog(deploymentId, releaseId, "PREFLIGHT", "Dynamic deploy resource budget", budget.summary as unknown as Prisma.InputJsonObject);
    return budget;
  } catch (error) {
    const fallbackSnapshot = {
      memory: { totalBytes: 0, availableBytes: 0 },
      runningApps: { memoryBytes: 0 },
      cpu: { count: 2 },
      defaults: { resourceLimits: { memoryMaxMb: 4096, cpuQuotaPercent: 300, tasksMax: 256, nice: 10, ioWeight: 100 } },
      error: error instanceof Error ? error.message : String(error)
    };
    const budget = await applyPriorityReserveToDeployBudget(deploymentId, calculateDeployResourceBudget(fallbackSnapshot));
    await writeLog(deploymentId, releaseId, "PREFLIGHT", "Dynamic deploy resource budget fallback", {
      ...budget.summary,
      error: fallbackSnapshot.error
    } as unknown as Prisma.InputJsonObject, "warn");
    return budget;
  }
}

async function applyPriorityReserveToDeployBudget(deploymentId: string, budget: DeployResourceBudget): Promise<DeployResourceBudget> {
  const current = await prisma.deployment.findUnique({ where: { id: deploymentId }, select: { processConfig: true } });
  const currentPolicy = normalizeDeploymentResourcePolicy(current?.processConfig);
  const running = await prisma.deployment.findMany({
    where: { id: { not: deploymentId }, status: "RUNNING" },
    select: { processConfig: true }
  });
  const p1Count = running.filter((deployment) => normalizeDeploymentResourcePolicy(deployment.processConfig).priorityTier === "P1").length;
  if (p1Count === 0 || currentPolicy.priorityTier === "P1") return budget;
  const protectedBuildMemoryMb = Math.max(Number(env.DEPLOY_MIN_MEMORY_MB || 3072), Math.min(8192, Number(env.DEPLOY_MAX_MEMORY_MB || 12288)));
  const deployMemoryMb = Math.min(budget.resourceLimits.memoryMaxMb, protectedBuildMemoryMb);
  const cpuQuotaPercent = Math.min(budget.resourceLimits.cpuQuotaPercent, 200);
  return {
    ...budget,
    resourceLimits: {
      ...budget.resourceLimits,
      memoryMaxMb: deployMemoryMb,
      cpuQuotaPercent,
      nice: Math.max(budget.resourceLimits.nice, 10),
      ioWeight: Math.min(budget.resourceLimits.ioWeight, 100)
    },
    env: {
      ...budget.env,
      NODE_OPTIONS: `--max-old-space-size=${Math.max(512, deployMemoryMb - 1536)}`,
      CIRCLE_NODE_TOTAL: "2"
    },
    summary: {
      ...budget.summary,
      deployMemoryMb,
      cpuQuotaPercent,
      nodeHeapMb: Math.max(512, deployMemoryMb - 1536),
      nextWorkers: 1
    }
  };
}

async function markRelease(releaseId: string | undefined, status: "RUNNING" | "SUCCEEDED" | "FAILED" | "ROLLED_BACK", startedAt?: Date) {
  if (!releaseId) return;
  const finished = status === "SUCCEEDED" || status === "FAILED" || status === "ROLLED_BACK" ? new Date() : undefined;
  await prisma.deploymentRelease.updateMany({
    where: { id: releaseId, status: { not: "CANCELLED" } },
    data: {
      status,
      startedAt: startedAt ?? (status === "RUNNING" ? new Date() : undefined),
      finishedAt: status === "RUNNING" ? null : finished,
      durationMs: status === "RUNNING" ? null : finished && startedAt ? finished.getTime() - startedAt.getTime() : undefined
    }
  });
}

type GitSyncCommitInfo = {
  sha: string | null;
  message: string | null;
  author: string | null;
};

function gitSyncCommitInfo(result: unknown): GitSyncCommitInfo | null {
  if (!result || typeof result !== "object") return null;
  const commit = (result as { commit?: unknown }).commit;
  if (!commit || typeof commit !== "object") return null;
  const value = commit as { sha?: unknown; message?: unknown; author?: unknown };
  const sha = typeof value.sha === "string" && value.sha ? value.sha : null;
  const message = typeof value.message === "string" && value.message ? value.message : null;
  const author = typeof value.author === "string" && value.author ? value.author : null;
  return sha || message || author ? { sha, message, author } : null;
}

async function syncReleaseCommitInfo(releaseId: string | undefined, commit: GitSyncCommitInfo | null) {
  if (!commit?.sha) return;
  const data = {
    commitSha: commit.sha,
    commitMessage: commit.message,
    commitAuthor: commit.author
  };
  if (releaseId) {
    await prisma.deploymentRelease.updateMany({
      where: { id: releaseId, status: { not: "CANCELLED" } },
      data
    });
  }
}

function sourceSyncCommitSha(
  action: string,
  release: { commitSha: string | null } | null,
  deployment: { commitSha: string | null }
) {
  if (action === "rollback") return release?.commitSha ?? null;
  if (!release?.commitSha) return null;
  return release.commitSha !== deployment.commitSha ? release.commitSha : null;
}

function renderDeploymentCommand(command: string | null | undefined, port: number) {
  return command?.replaceAll("{PORT}", String(port)).replaceAll("$PORT", String(port)) ?? null;
}

function renderPythonInstallCommand(command: string | null | undefined, packageManager: string | null | undefined, port: number) {
  const rendered = renderDeploymentCommand(command, port)?.trim();
  if (!rendered) {
    return packageManager === "PIP" ? ".venv/bin/python -m pip install -r requirements.txt" : rendered;
  }
  return rendered
    .replace(/^(?:python3(?:\.\d+)?|python)\s+-m\s+pip\b/, ".venv/bin/python -m pip")
    .replace(/^(?:pip3|pip)\b/, ".venv/bin/python -m pip");
}

function renderPythonStartCommand(command: string | null | undefined, port: number) {
  const rendered = renderDeploymentCommand(command, port);
  if (!rendered) return rendered;
  return rendered
    .replace(/^\.?\/?\.venv\/bin\/uvicorn\b/, ".venv/bin/python -m uvicorn")
    .replace(/^\.?\/?\.venv\/bin\/gunicorn\b/, ".venv/bin/python -m gunicorn")
    .replace(/^\.?\/?\.venv\/bin\/flask\b/, ".venv/bin/python -m flask")
    .replace(/^(?:python3(?:\.\d+)?|python)\b/, ".venv/bin/python")
    .replace(/^uvicorn\b/, ".venv/bin/python -m uvicorn")
    .replace(/^gunicorn\b/, ".venv/bin/python -m gunicorn")
    .replace(/^flask\b/, ".venv/bin/python -m flask");
}

function laravelStartCommand(_port: number) {
  return "php-fpm";
}

function isLegacyLaravelPhpFpmCommand(command: string | null | undefined) {
  const normalized = command?.trim().toLowerCase() ?? "";
  return !normalized || normalized === "php-fpm" || /^php\d*-fpm/.test(normalized) || /^php-fpm/.test(normalized);
}

function renderStartCommand(deployment: { framework: DeploymentFramework; startCommand: string | null; port: number }) {
  if (deployment.framework === "NEXTJS") {
    return `npx next start -p ${deployment.port} -H 127.0.0.1`;
  }
  if (deployment.framework === "PYTHON") {
    return renderPythonStartCommand(deployment.startCommand, deployment.port);
  }
  if (deployment.framework === "LARAVEL" && isLegacyLaravelPhpFpmCommand(deployment.startCommand)) {
    return laravelStartCommand(deployment.port);
  }
  if (deployment.framework === "LARAVEL" && deployment.startCommand?.trim().toLowerCase().startsWith("php artisan serve")) {
    return "php-fpm";
  }
  return renderDeploymentCommand(deployment.startCommand, deployment.port);
}

function deploymentAppPath(rootPath: string, rootDirectory: string | null | undefined) {
  const cleanRootDirectory = (rootDirectory || ".").replace(/^\/+|\/+$/g, "");
  return cleanRootDirectory && cleanRootDirectory !== "." ? path.join(rootPath, cleanRootDirectory) : rootPath;
}

async function staticRootHasIndex(rootPath: string | null) {
  if (!rootPath) return false;
  for (const filename of ["index.html", "index.htm", "index.php"]) {
    try {
      await fs.access(path.join(rootPath, filename));
      return true;
    } catch {
      // Keep looking for another supported index file.
    }
  }
  return false;
}

async function retireStaleBackendOnlyPublicRoute(deploymentId: string, releaseId: string | undefined, domain: BoundDomain | null) {
  try {
    const retireResult = await runStep(deploymentId, releaseId, "CONFIGURING_PROXY", "Retire stale public route for backend-only Laravel deployment", () =>
      retireDeploymentNginxRoute(deploymentId, domain)
    );
    const testError = liveResultFailureMessage((retireResult as { test?: unknown } | null)?.test, "Retire stale public route nginx test");
    const reloadError = liveResultFailureMessage((retireResult as { reload?: unknown } | null)?.reload, "Retire stale public route nginx reload");
    if (testError || reloadError || liveResultFailureMessage(retireResult, "Retire stale public route")) {
      await writeLog(deploymentId, releaseId, "CONFIGURING_PROXY", "Stale public route retire warning", {
        warning: testError ?? reloadError ?? liveResultFailureMessage(retireResult, "Retire stale public route"),
        result: retireResult as Prisma.InputJsonValue
      }, "warn");
    }
    return retireResult;
  } catch (error) {
    await writeLog(deploymentId, releaseId, "CONFIGURING_PROXY", "Stale public route retire skipped after sysagent error", {
      warning: error instanceof Error ? error.message : String(error)
    }, "warn");
    return null;
  }
}

function deploymentDomain(deployment: { domain?: BoundDomain | null; domainBindings?: Array<{ role: string; domain?: BoundDomain | null; subdomain?: { id: string; name: string; sslEnabled: boolean; domainId: string; domain: { name: string; documentRoot?: string | null } } | null }> }) {
  const primary = deployment.domainBindings?.find((binding) => binding.role === "primary");
  return (primary ? boundDomainFromBinding(primary) : null)
    ?? (deployment.domainBindings?.[0] ? boundDomainFromBinding(deployment.domainBindings[0]) : null)
    ?? deployment.domain
    ?? null;
}

function deploymentRouteDomains(deployment: { domain?: BoundDomain | null; domainBindings?: Array<{ role: string; domain?: BoundDomain | null; subdomain?: { id: string; name: string; sslEnabled: boolean; domainId: string; domain: { name: string; documentRoot?: string | null } } | null }> }) {
  const domains = [
    ...(deployment.domainBindings ?? []).map((binding) => boundDomainFromBinding(binding)),
    deployment.domain ?? null
  ].filter(Boolean) as BoundDomain[];
  const seen = new Set<string>();
  return domains.filter((domain) => {
    const key = domain.name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function deploymentValidationDomain(deployment: DeploymentWithWorkerRelations, releaseId: string | undefined) {
  const primary = deploymentDomain(deployment);
  const domains = deploymentRouteDomains(deployment);
  if (!["NEXTJS", "NODEJS"].includes(deployment.framework) || domains.length < 2) return primary;
  const selected = await selectDeploymentProbeDomain(primary, domains, await currentVpsIp(), resolvePublicA, deploymentHttpsReady);
  if (selected && selected.name !== primary?.name) {
    await writeLog(deployment.id, releaseId, "HEALTH_CHECK", "Using bound HTTPS domain for shared deployment validation", {
      configuredPrimary: primary?.name,
      validationDomain: selected.name,
      reason: "Primary public DNS points elsewhere; validating this release through a bound domain served by this VPS. Configured primary is unchanged."
    }, "warn");
  }
  return selected;
}

async function refreshDeploymentDomainHostState(deploymentId: string, releaseId: string | undefined, routeDomains: BoundDomain[]) {
  const domainNames = [...new Set(routeDomains.map((domain) => domain.name.toLowerCase()).filter(Boolean))];
  if (domainNames.length === 0) return null;
  try {
    const result = await runDomainHostSync({
      includeDns: true,
      queueRepair: true,
      domainNames,
      limit: Math.max(domainNames.length * 4, 20)
    });
    await writeLog(deploymentId, releaseId, "CONFIGURING_PROXY", "Domain host SSL state refreshed", {
      domainNames,
      checked: result.checked,
      stale: result.stale.length,
      repairQueued: result.repairQueued.length,
      errors: result.errors.length
    }, result.stale.length || result.errors.length ? "warn" : "info");
    return result;
  } catch (error) {
    const warning = error instanceof Error ? error.message : String(error);
    await writeLog(deploymentId, releaseId, "CONFIGURING_PROXY", "Domain host SSL state refresh warning", {
      domainNames,
      warning
    }, "warn");
    return null;
  }
}

function deploymentPublicEnv(domain: BoundDomain | null, httpsReady = false) {
  if (!domain?.name) return {} as Record<string, string>;
  const scheme = httpsReady ? "https" : "http";
  const url = `${scheme}://${domain.name}`;
  const shared = {
    APP_URL: url,
    ASSET_URL: url,
    APP_ORIGIN: url,
    AUTH_URL: url,
    BASE_URL: url,
    HOST: domain.name,
    HOSTNAME: domain.name,
    NEXTAUTH_URL: url,
    NEXT_PUBLIC_APP_URL: url,
    NEXT_PUBLIC_APP_ORIGIN: url,
    NEXT_PUBLIC_BASE_URL: url,
    NEXT_PUBLIC_DOMAIN: domain.name,
    NEXT_PUBLIC_HOST: domain.name,
    NEXT_PUBLIC_HOSTNAME: domain.name,
    NEXT_PUBLIC_ORIGIN: url,
    NEXT_PUBLIC_SITE_URL: url,
    NEXT_PUBLIC_URL: url,
    VITE_APP_URL: url,
    VITE_BASE_URL: url,
    VITE_PUBLIC_URL: url,
    ORIGIN: url,
    PUBLIC_URL: url,
    SERVER_URL: url,
    SITE_URL: url,
    URL: url,
    VERCEL_URL: domain.name
  };
  if (scheme === "https") {
    return {
      ...shared,
      SESSION_SECURE_COOKIE: "true",
      SESSION_SAME_SITE: "lax",
      TRUSTED_PROXIES: "*"
    };
  }
  return {
    ...shared,
    SESSION_SECURE_COOKIE: "false"
  };
}

function isLocalhostValue(value: string | null | undefined) {
  return Boolean(value && /(^|\/\/|\.)localhost(?::\d+)?(\/|$)|(^|\/\/)127\.0\.0\.1(?::\d+)?(\/|$)|(^|\/\/)0\.0\.0\.0(?::\d+)?(\/|$)/i.test(value));
}

function isSameDomainPublicUrl(value: string | null | undefined, domain: BoundDomain | null) {
  if (!value || !domain?.name) return false;
  try {
    const parsed = new URL(value);
    return parsed.hostname === domain.name && (parsed.protocol === "http:" || parsed.protocol === "https:");
  } catch {
    return value === domain.name || value === `http://${domain.name}` || value === `https://${domain.name}`;
  }
}

function isSiblingDomainPublicUrl(value: string | null | undefined, domain: BoundDomain | null) {
  if (!value || !domain?.name) return false;
  try {
    const parsed = new URL(value);
    const currentLabels = domain.name.toLowerCase().split(".").filter(Boolean);
    const valueLabels = parsed.hostname.toLowerCase().split(".").filter(Boolean);
    if (currentLabels.length < 2 || valueLabels.length < 2) return false;
    return currentLabels.slice(-2).join(".") === valueLabels.slice(-2).join(".");
  } catch {
    return false;
  }
}

function deploymentEnvWithPublicUrl(envVars: Record<string, string>, domain: BoundDomain | null, httpsReady = false, deploymentPort?: number) {
  const publicEnv: Record<string, string> = deploymentPublicEnv(domain, httpsReady);
  const merged: Record<string, string> = {
    ...publicEnv,
    ...normalizeLoopbackRuntimeUrls(envVars, deploymentPort)
  };

  if (!domain?.name) return merged;

  for (const [key, publicValue] of Object.entries(publicEnv)) {
    const currentValue = merged[key];
    if (!currentValue || isLocalhostValue(currentValue) || isSameDomainPublicUrl(currentValue, domain) || isSiblingDomainPublicUrl(currentValue, domain)) {
      merged[key] = publicValue;
    }
  }

  if (httpsReady) {
    const httpsUrl = `https://${domain.name}`;
    for (const key of ["APP_URL", "ASSET_URL", "APP_ORIGIN", "AUTH_URL", "BASE_URL", "PUBLIC_URL", "SITE_URL", "URL"]) {
      const current = merged[key];
      if (!current || isLocalhostValue(current) || isSameDomainPublicUrl(current, domain) || isSiblingDomainPublicUrl(current, domain)) {
        merged[key] = httpsUrl;
      }
    }
    merged.SESSION_SECURE_COOKIE = "true";
    merged.SESSION_SAME_SITE = merged.SESSION_SAME_SITE || "lax";
    merged.TRUSTED_PROXIES = merged.TRUSTED_PROXIES || "*";
  }

  return merged;
}

const sharedDomainRuntimeEnvKeys = [
  "APP_URL",
  "ASSET_URL",
  "APP_ORIGIN",
  "AUTH_URL",
  "BASE_URL",
  "HOST",
  "HOSTNAME",
  "NEXTAUTH_URL",
  "NEXT_PUBLIC_APP_URL",
  "NEXT_PUBLIC_APP_ORIGIN",
  "NEXT_PUBLIC_BASE_URL",
  "NEXT_PUBLIC_DOMAIN",
  "NEXT_PUBLIC_HOST",
  "NEXT_PUBLIC_HOSTNAME",
  "NEXT_PUBLIC_ORIGIN",
  "NEXT_PUBLIC_SITE_URL",
  "NEXT_PUBLIC_URL",
  "ORIGIN",
  "PUBLIC_URL",
  "SERVER_URL",
  "SITE_URL",
  "URL",
  "VERCEL_URL",
  "VITE_APP_URL",
  "VITE_BASE_URL",
  "VITE_PUBLIC_URL"
] as const;

function envValueHostname(value: string | undefined) {
  if (!value) return null;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return value.replace(/^https?:\/\//i, "").split("/")[0]?.split(":")[0]?.toLowerCase() || null;
  }
}

function scrubSharedNodeDomainRuntimeEnv(envVars: Record<string, string>, framework: DeploymentFramework, routeDomains: BoundDomain[]) {
  if (!["NEXTJS", "NODEJS"].includes(framework) || routeDomains.length <= 1) return envVars;
  const routeHosts = new Set(routeDomains.map((domain) => domain.name.toLowerCase()));
  const nextEnv = { ...envVars };
  for (const key of sharedDomainRuntimeEnvKeys) {
    const hostname = envValueHostname(nextEnv[key]);
    if (hostname && routeHosts.has(hostname)) {
      delete nextEnv[key];
    }
  }
  return nextEnv;
}

function deploymentRuntimeEnvWithPublicUrl(
  envVars: Record<string, string>,
  domain: BoundDomain | null,
  routeDomains: BoundDomain[],
  framework: DeploymentFramework,
  httpsReady = false,
  deploymentPort?: number
) {
  return scrubSharedNodeDomainRuntimeEnv(
    deploymentEnvWithPublicUrl(envVars, domain, httpsReady, deploymentPort),
    framework,
    routeDomains
  );
}

function isPostgresDeploymentEnvironment(deployment: { dbType?: string | null }, envVars: Record<string, string>) {
  if (deployment.dbType === "MYSQL") return false;
  return deployment.dbType === "POSTGRESQL"
    || envVars.DB_CONNECTION === "pgsql"
    || envVars.DATABASE_URL?.startsWith("postgres://")
    || envVars.DATABASE_URL?.startsWith("postgresql://");
}

async function normalizePostgresRuntimeEnv(deploymentId: string, envVars: Record<string, string>, persist = true) {
  const normalized = { ...envVars };
  let changed = false;

  if ((normalized.DB_CHARSET || "").toLowerCase() !== "utf8") {
    normalized.DB_CHARSET = "utf8";
    changed = true;
    if (persist) await upsertDeploymentEnvValue(deploymentId, "DB_CHARSET", "utf8");
  }

  if ((normalized.DB_COLLATION || "").length > 0) {
    normalized.DB_COLLATION = "";
    changed = true;
    if (persist) await upsertDeploymentEnvValue(deploymentId, "DB_COLLATION", "");
  }

  if ((normalized.DB_CONNECTION || "").toLowerCase() !== "pgsql") {
    normalized.DB_CONNECTION = "pgsql";
    changed = true;
    if (persist) await upsertDeploymentEnvValue(deploymentId, "DB_CONNECTION", "pgsql");
  }

  return { envVars: normalized, changed };
}

async function assertHealthResult(
  result: unknown,
  label: string,
  deployment: { id: string; slug: string },
  releaseId?: string,
  appPath?: string
) {
  const value = result as { degraded?: boolean; httpCode?: number; stderr?: string };
  if (value?.degraded) {
    let runtimeText = "";
    try {
      const logs = await sysagent.deploymentRuntimeLogs({
        name: deployment.slug,
        logDir: deploymentLogDir(deployment.slug),
        rootPath: appPath,
        lines: 120
      });
      runtimeText = logs.text ? `\n\nRunning log tail:\n${logs.text}` : "";
    } catch {
      runtimeText = "";
    }
    await writeLog(deployment.id, releaseId, "HEALTH_CHECK", `${label} degraded`, {
      httpCode: value.httpCode ?? null,
      detail: value.stderr ?? null,
      runtimeText: runtimeText || null
    }, "warn");
    return { degraded: true as const, httpCode: value.httpCode, message: value.stderr ?? `${label} returned HTTP ${value.httpCode ?? "error"}` };
  }

  const message = liveResultFailureMessage(result, label);
  if (!message) return { degraded: false as const };

  let runtimeText = "";
  try {
    const logs = await sysagent.deploymentRuntimeLogs({
      name: deployment.slug,
      logDir: deploymentLogDir(deployment.slug),
      rootPath: appPath,
      lines: 120
    });
    runtimeText = logs.text ? `\n\nRunning log tail:\n${logs.text}` : "";
  } catch (error) {
    runtimeText = `\n\nCould not read running log: ${error instanceof Error ? error.message : "unknown error"}`;
  }

  throw new Error(`${message}${runtimeText}`);
}

async function runHealthCheckWithGuardianRecovery(
  deployment: {
    id: string;
    slug: string;
    framework: DeploymentFramework;
    port: number;
    healthUrl: string | null;
    startCommand: string | null;
    processManager: DeploymentProcessManager | null;
    processConfig?: unknown;
    dbType?: "POSTGRESQL" | "MYSQL" | null;
    dbName?: string | null;
    dbUser?: string | null;
    dbPasswordSecretRef?: string | null;
  },
  releaseId: string | undefined,
  appPath: string,
  envVars: Record<string, string>,
  processManager: DeploymentProcessManager,
  label: string
) {
  const attempts = deploymentRecoveryAttempts();
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const health = await runStep(
      deployment.id,
      releaseId,
      "HEALTH_CHECK",
      attempt === 1 ? label : `${label} retry ${attempt}`,
      () =>
        sysagent.deploymentHealth({
          deploymentId: deployment.id,
          port: deployment.port,
          healthUrl: localRuntimeHealthUrl(deployment.healthUrl, deployment.port),
          processName: deployment.slug,
          processManager,
          rootPath: appPath,
          framework: deployment.framework,
          logDir: deploymentLogDir(deployment.slug),
          strictHealth: normalizeDeploymentResourcePolicy(deployment.processConfig).healthStrict
        })
    );

    try {
      const outcome = await assertHealthResult(health, label, deployment, releaseId, appPath);
      if (attempt > 1) {
        await writeLog(deployment.id, releaseId, "HEALTH_CHECK", "Guardian recovery succeeded", { attempt });
      }
      return { health, outcome };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt >= attempts || !isRecoverableHealthFailure(health)) {
        break;
      }

      await writeLog(deployment.id, releaseId, "HEALTH_CHECK", `Guardian recovery attempt ${attempt}/${attempts}`, {
        error: lastError.message,
        health: health as Prisma.InputJsonValue
      }, "warn");

      const repairedDatabaseEnv = await autoRepairDatabaseAccess(deployment, releaseId, appPath, lastError.message, envVars).catch(() => null);
      if (repairedDatabaseEnv) {
        envVars = repairedDatabaseEnv;
      }

      await runStep(deployment.id, releaseId, "HEALTH_CHECK", "Guardian deployment repair", async () =>
        runGuardianDeploymentRepair({ rootPath: appPath, framework: deployment.framework, envVars })
      ).then(async (repair) => {
        const repairedKey = (repair as { appKey?: string }).appKey;
        if (repairedKey) {
          envVars.APP_KEY = repairedKey;
          await upsertDeploymentEnvValue(deployment.id, "APP_KEY", repairedKey);
        }
        return repair;
      });
      await runStep(deployment.id, releaseId, "HEALTH_CHECK", "Guardian process restart", () =>
        restartDeploymentProcess({
          deploymentId: deployment.id,
          slug: deployment.slug,
          appPath,
          port: deployment.port,
          processManager,
          startCommand: renderStartCommand(deployment),
          envVars,
          logDir: deploymentLogDir(deployment.slug)
        })
      );
      await guardianRepairSleep(5000);
    }
  }

  throw lastError ?? new Error(`${label} failed`);
}

async function deploymentRuntimeLogTail(deployment: { slug: string }, appPath?: string) {
  try {
    const logs = await sysagent.deploymentRuntimeLogs({
      name: deployment.slug,
      logDir: deploymentLogDir(deployment.slug),
      rootPath: appPath,
      lines: 80
    });
    return logs.text ? `\n\nRunning log tail:\n${logs.text}` : "";
  } catch {
    return "";
  }
}

function isNginxStaticRootForbidden(warning: string) {
  return /HTTP 403/i.test(warning) && /403 Forbidden/i.test(warning) && /nginx/i.test(warning);
}

function isPublicRouteHttp403(warning: string) {
  return /HTTP 403/i.test(warning);
}

function isPublicRouteHttp404(result: unknown, warning: string) {
  const route = result as { httpCode?: number; stderr?: string };
  return route.httpCode === 404 || /HTTP 404/i.test(warning);
}

function laravelRootRouteMissingMessage(domainName: string | null | undefined) {
  const publicUrl = domainName ? `https://${domainName}/` : "the public domain root";
  return `Laravel is reachable on ${publicUrl}, but GET / returns HTTP 404. This is an application routing issue, not an Nginx/upstream failure. Add a Laravel route or redirect for /, or set the deployment health/public check URL to an existing route such as /login, /admin, or the app's real entry path.`;
}

function isSslProtocolPublicRouteIssue(result: unknown, warning: string | null | undefined) {
  const route = result as { returncode?: number; stderr?: string; httpCode?: number };
  const text = `${warning ?? ""} ${route.stderr ?? ""}`;
  return route.returncode === 35
    || [51, 58, 60, 77, 83, 90, 91].includes(route.returncode ?? 0)
    || /SSL handshake failed|invalid SSL response|ERR_SSL_PROTOCOL|SSL_PROTOCOL_ERROR|no alternative certificate subject name matches|certificate subject name|curl:\s*\(60\)/i.test(text);
}

async function repairDeploymentSslAccess(
  deploymentId: string,
  releaseId: string | undefined,
  deployment: {
    id: string;
    port: number;
    rootPath: string;
    framework: DeploymentFramework;
    startCommand?: string | null;
    publicDirectory?: string | null;
    outputDirectory?: string | null;
  },
  domain: BoundDomain
) {
  const includeWww = await wwwPointsToThisVps(domain);
  const serverName = deploymentServerName({ ...domain, includeWww });
  if (!serverName) return null;

  const sslPaths = await deploymentSslCertificatePathsWhenReady(domain);
  const repairResult = await runStep(deploymentId, releaseId, "CONFIGURING_PROXY", "Repair public nginx and SSL listeners", () =>
    sysagent.deploymentPublicAccessRepair(
      buildDeploymentNginxRequest({
        deploymentId: deployment.id,
        fqdn: serverName,
        upstreamPort: deployment.port,
        rootPath: deployment.rootPath,
        framework: deployment.framework,
        startCommand: deployment.startCommand,
        publicDirectory: deployment.publicDirectory,
        outputDirectory: deployment.outputDirectory,
        fallbackRootPath: deploymentFallbackRootPath(domain),
        forceSsl: false,
        ...sslPaths
      })
    )
  );
  assertLiveResult((repairResult as { test?: unknown }).test, "Public access repair nginx test");
  assertLiveResult((repairResult as { reload?: unknown }).reload, "Public access repair nginx reload");

  if (await deploymentHttpsReady(domain)) {
    await republishDeploymentNginxVhost(deploymentId, releaseId, deployment, domain);
    return null;
  }

  try {
    const wildcard = isWildcardHostname(domain.name);
    const includeWww = wildcard ? false : await wwwPointsToThisVps(domain);
    await runStep(deploymentId, releaseId, "CONFIGURING_PROXY", "ACME preflight before SSL repair", async () => {
      if (wildcard) {
        return {
          skipped: true,
          reason: "Wildcard certificates use DNS-01 validation, not HTTP ACME webroot validation.",
          domain: domain.name
        };
      }
      await ensureAcmeWebroot(domain);
      const webRoot = deploymentFallbackRootPath(domain) ?? `${env.FILE_MANAGER_ROOT}/${domain.name}/public_html`;
      const preflight = await sysagent.sslPreflight({
        domain: domain.name,
        webRoot,
        includeWww
      });
      const checks = (preflight as { checks?: Array<{ returncode?: number }> }).checks ?? [];
      const failed = checks.filter((check) => check.returncode !== 0);
      if (failed.length > 0) {
        throw new Error(`ACME HTTP challenge is not reachable for ${domain.name}. Point DNS A record to this VPS, then redeploy.`);
      }
      return preflight;
    });
    const sslJob = await sslQueue.add("issue", deploymentSslQueuePayload(domain, "deployment-repair", includeWww));
    await runStep(deploymentId, releaseId, "CONFIGURING_PROXY", "SSL repair issue", async () => {
      await waitForQueueJob(sslJob);
      return { jobId: sslJob.id, completed: true };
    });
    await syncDeploymentTlsWithCertificate(domain);
    await republishDeploymentNginxVhost(deploymentId, releaseId, deployment, domain);
    return null;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `${detail} Open http://${domain.name}/ until HTTPS is fixed.`;
  }
}

function isMissingLaravelAppKeyWarning(warning: string) {
  return /MissingAppKeyException/i.test(warning) || /No application encryption key has been specified/i.test(warning);
}

async function republishDeploymentNginxVhost(
  deploymentId: string,
  releaseId: string | undefined,
  deployment: {
    id: string;
    port: number;
    rootPath: string;
    framework: DeploymentFramework;
    startCommand?: string | null;
    publicDirectory?: string | null;
    outputDirectory?: string | null;
  },
  domain: BoundDomain
) {
  const serverName = deploymentServerName(domain);
  if (!serverName) return;
  const httpsReady = await deploymentHttpsReady(domain);
  await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Republish nginx vhost", () =>
    publishDeploymentProxyNginx({
      deploymentId: deployment.id,
      fqdn: serverName,
      upstreamPort: deployment.port,
      rootPath: deployment.rootPath,
      framework: deployment.framework,
      startCommand: deployment.startCommand,
      publicDirectory: deployment.publicDirectory,
      outputDirectory: deployment.outputDirectory,
      fallbackRootPath: deploymentFallbackRootPath(domain),
      forceHttps: httpsReady
    })
  );
}

async function inspectAndRepairDeploymentNginxRoute(
  deploymentId: string,
  releaseId: string | undefined,
  deployment: {
    id: string;
    port: number;
    rootPath: string;
    framework: DeploymentFramework;
    startCommand?: string | null;
    publicDirectory?: string | null;
    outputDirectory?: string | null;
  },
  domain: BoundDomain,
  reason: string
) {
  const serverName = deploymentServerName(domain);
  const inspect = await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Inspect public nginx route after upstream failure", () =>
    sysagent.deploymentNginxInspect({
      deploymentId: deployment.id,
      serverName: serverName ?? domain.name,
      upstreamPort: deployment.port,
      rootPath: deployment.rootPath,
      framework: deployment.framework
    })
  );
  const inspectFailed = liveResultFailureMessage(inspect, "Inspect public nginx route after upstream failure");
  if (inspectFailed) {
    await writeLog(deploymentId, releaseId, "HEALTH_CHECK", "Public nginx route inspection found a stale or wrong vhost", {
      reason,
      inspect: inspect as Prisma.InputJsonValue
    }, "warn");
    await republishDeploymentNginxVhost(deploymentId, releaseId, deployment, domain);
    return { repaired: true, inspect };
  }

  await writeLog(deploymentId, releaseId, "HEALTH_CHECK", "Public nginx route points at the expected upstream", {
    reason,
    inspect: inspect as Prisma.InputJsonValue
  }, "warn");
  return { repaired: false, inspect };
}

async function publishDeploymentNginxRoute(
  deploymentId: string,
  releaseId: string | undefined,
  deployment: {
    id: string;
    port: number;
    rootPath: string;
    framework: DeploymentFramework;
    startCommand?: string | null;
    publicDirectory?: string | null;
    outputDirectory?: string | null;
  },
  domain: BoundDomain,
  forceSsl: boolean,
  label = `Nginx proxy config for ${domain.name}`
) {
  const serverName = deploymentServerName(domain);
  const nginxResult = await runStepWithSysagentConnectionRepair(deploymentId, releaseId, "CONFIGURING_PROXY", label, async () =>
    sysagent.deploymentNginx(
      buildDeploymentNginxRequest({
        deploymentId: deployment.id,
        fqdn: serverName ?? domain.name,
        upstreamPort: deployment.port,
        rootPath: deployment.rootPath,
        framework: deployment.framework,
        startCommand: deployment.startCommand,
        publicDirectory: deployment.publicDirectory,
        outputDirectory: deployment.outputDirectory,
        fallbackRootPath: deploymentFallbackRootPath(domain),
        forceSsl,
        ...(await deploymentSslCertificatePathsWhenReady(domain))
      })
    )
  );
  assertLiveResult((nginxResult as { write?: unknown }).write, `${label} write`);
  assertLiveResult((nginxResult as { enable?: unknown }).enable, `${label} enable`);
  assertLiveResult((nginxResult as { test?: unknown }).test, `${label} test`);
  assertLiveResult((nginxResult as { reload?: unknown }).reload, `${label} reload`);
  return nginxResult;
}

async function reconcileNodeProductionStartCommand(
  deployment: DeploymentWithWorkerRelations,
  releaseId: string | undefined
) {
  if (deployment.framework !== "NODEJS" && deployment.framework !== "NEXTJS") {
    return deployment;
  }

  const detection = await detectDeploymentSource(deployment.rootPath, deployment.rootDirectory);
  const suggested = detection.suggestions.startCommand;
  if (!suggested || suggested === deployment.startCommand) {
    return deployment;
  }

  const usesPreview = nodeStartUsesVitePreview(deployment.startCommand);
  const suggestsServe = /\bserve\s+-s\b/.test(suggested);
  if (!usesPreview || !suggestsServe) {
    return deployment;
  }

  const updated = await prisma.deployment.update({
    where: { id: deployment.id },
    data: { startCommand: suggested, processManager: detection.suggestions.processManager ?? "PM2" },
    include: deploymentWorkerInclude
  });

  await writeLog(deployment.id, releaseId, "PREFLIGHT", "Switched Node start command from Vite preview to static serve", {
    previousStartCommand: deployment.startCommand,
    startCommand: suggested
  }, "warn");

  return updated;
}

async function assertPublicRouteResult(result: unknown, label: string, deployment: { slug: string; domain?: { name: string } | null }, appPath?: string) {
  const value = result as { degraded?: boolean; httpCode?: number; stderr?: string };
  if (value?.degraded) {
    const runtimeText = await deploymentRuntimeLogTail(deployment, appPath);
    const base = value.stderr ?? `${label} returned HTTP ${value.httpCode ?? "error"}`;
    if (nginxUpstreamFailure(result, base)) {
      throw new Error(`${base}. Nginx cannot reach the deployment process on its configured upstream port.${runtimeText}`);
    }
    if (isPublicRouteHttp404(result, base)) {
      return `${base}\n\n${laravelRootRouteMissingMessage(deployment.domain?.name)}${runtimeText}`;
    }
    return `${base}${runtimeText}`;
  }

  const message = liveResultFailureMessage(result, label);
  if (!message) return null;

  const runtimeText = await deploymentRuntimeLogTail(deployment, appPath);
  const routeMeta = result as { effectiveUrl?: string; stdout?: string };
  const curlDiagnostic = stripAnsi(`${message}\n${routeMeta.stdout ?? ""}\n${routeMeta.effectiveUrl ?? ""}`);
  const localhostProxyMatch = curlDiagnostic.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i);
  const domainHint = localhostProxyMatch
    ? ` The app is healthy on localhost, but the public route resolved to an internal URL (${localhostProxyMatch[0]}). Fix the deployed app env/source so public URLs use ${deployment.domain?.name ? `https://${deployment.domain.name}` : "the domain"} instead of localhost.`
    : deployment.domain?.name
      ? ` The app is healthy on localhost, but the public domain returned an error. Check the Nginx vhost, SSL redirect, DNS A record, and upstream port.`
      : "";
  throw new Error(`${message}${domainHint}${runtimeText}`);
}

function stripAnsi(text: string) {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function extractFirstPartyAssetPaths(html: string | undefined, domainName: string | null | undefined) {
  if (!html || !domainName) return [];
  const paths = new Set<string>();
  const domainFamily = domainName.toLowerCase().split(".").filter(Boolean).slice(-2).join(".");
  const belongsToDomainFamily = (hostname: string) =>
    hostname === domainName || (domainFamily.length > 0 && hostname.toLowerCase().split(".").filter(Boolean).slice(-2).join(".") === domainFamily);
  const assetPattern = /\.(?:css|js|mjs|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|otf)(?:[?#][^"'\s<>]*)?$/i;
  const attrPattern = /\b(?:href|src)=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = attrPattern.exec(html))) {
    const raw = match[1]?.trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("data:") || raw.startsWith("mailto:") || raw.startsWith("tel:")) continue;
    let pathValue: string | null = null;
    if (raw.startsWith("//")) {
      try {
        const parsed = new URL(`https:${raw}`);
        if (belongsToDomainFamily(parsed.hostname)) pathValue = `${parsed.pathname}${parsed.search}`;
      } catch {
        pathValue = null;
      }
    } else if (/^https?:\/\//i.test(raw)) {
      try {
        const parsed = new URL(raw);
        if (belongsToDomainFamily(parsed.hostname)) pathValue = `${parsed.pathname}${parsed.search}`;
      } catch {
        pathValue = null;
      }
    } else if (raw.startsWith("/")) {
      pathValue = raw;
    }
    if (!pathValue || !assetPattern.test(pathValue)) continue;
    paths.add(pathValue);
  }
  return [...paths].sort((a, b) => {
    const score = (value: string) => value.endsWith(".css") || value.includes(".css?") ? 0 : value.endsWith(".js") || value.includes(".js?") ? 1 : 2;
    return score(a) - score(b);
  }).slice(0, 16);
}

function isMissingPublicStaticAssetsFailure(value: unknown) {
  const message = value instanceof Error ? value.message : String(value ?? "");
  return message.includes("Laravel public page references missing first-party static assets:");
}

async function validatePublicStaticAssets(
  deploymentId: string,
  releaseId: string | undefined,
  label: string,
  deployment: { slug: string; rootPath?: string; publicDirectory?: string | null; framework: DeploymentFramework; domain?: BoundDomain | null },
  appPath: string,
  publicRoute: unknown,
  requireHttps: boolean
) {
  if (!(await deploymentRunsLaravel(deployment.framework, appPath))) return null;
  const domainName = deployment.domain?.name;
  const serverName = deploymentServerName(deployment.domain);
  if (!domainName || !serverName) return null;
  const html = (publicRoute as { stdout?: string })?.stdout ?? "";
  const assetPaths = extractFirstPartyAssetPaths(html, domainName);
  if (!assetPaths.length) return null;

  const publicRoot = path.join(appPath, deployment.publicDirectory || "public");
  const missing: Array<{ path: string; httpCode?: number; detail: string; diskPath: string; existsOnDisk: boolean }> = [];
  for (const assetPath of assetPaths) {
    const urlPath = new URL(assetPath, "http://deployment.local").pathname;
    const relativePath = decodeURIComponent(urlPath).replace(/^\/+/, "").replace(/^public\//, "");
    const diskPath = path.join(publicRoot, relativePath);
    const result = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `Static asset check ${assetPath}`, () =>
      sysagent.deploymentPublicRoute({
        serverName,
        path: assetPath,
        rootPath: appPath,
        framework: deployment.framework,
        requireHttps
      })
    );
    const failed = liveResultFailureMessage(result, `Static asset check ${assetPath}`)
      ?? ((result as { degraded?: boolean; stderr?: string }).degraded ? ((result as { stderr?: string }).stderr ?? "Asset returned HTTP error") : null);
    if (failed) {
      missing.push({
        path: assetPath,
        httpCode: (result as { httpCode?: number }).httpCode,
        detail: failed,
        diskPath,
        existsOnDisk: await pathExists(diskPath)
      });
    }
  }

  if (!missing.length) return null;
  const preview = missing.slice(0, 8).map((item) => `${item.path}${item.httpCode ? ` (${item.httpCode})` : ""}`).join(", ");
  const existingOnDisk = missing.filter((item) => item.existsOnDisk).map((item) => item.diskPath);
  const absentOnDisk = missing.filter((item) => !item.existsOnDisk).map((item) => item.diskPath);
  const diskHint = existingOnDisk.length
    ? ` Some missing URLs do exist on disk (${existingOnDisk.slice(0, 3).join(", ")}), so check Nginx public root, permissions, and Laravel asset routing.`
    : ` The checked files are absent under the current public root (${absentOnDisk.slice(0, 3).join(", ")}), so the deployment is using the wrong app/public root or the source/build did not provide those assets.`;
  const failure = `Laravel public page references first-party static assets that are not reachable through Nginx: ${preview}. Current app root: ${appPath}. Current public root: ${publicRoot}.${diskHint}`;
  await writeLog(deploymentId, releaseId, "HEALTH_CHECK", `${label} static asset check failed`, {
    missing,
    appPath,
    publicRoot,
    sourceRoot: deployment.rootPath ?? null
  }, "error");
  throw new Error(failure);
}

async function optionalPublicRouteWarning(...args: Parameters<typeof publicRouteWarningWithRepair>) {
  const [deploymentId, releaseId, label, deployment] = args;
  const result = await isolateDeploymentDomain(deployment.domain?.name ?? deployment.slug, label, () => publicRouteWarningWithRepair(...args));
  if (!result.ok) {
    await writeLog(deploymentId, releaseId, "HEALTH_CHECK", "Skipped failed domain check; application deployment continues", { domain: deployment.domain?.name, warning: result.warning }, "warn");
    return result.warning;
  }
  return result.value;
}

async function runDeploymentDomainTask<T>(deploymentId: string, releaseId: string | undefined, domain: string, task: string, operation: () => Promise<T>) {
  const result = await isolateDeploymentDomain(domain, task, operation);
  if (!result.ok) {
    await writeLog(deploymentId, releaseId, "CONFIGURING_PROXY", "Skipped failed domain task; application deployment continues", { domain, task, warning: result.warning }, "warn");
  }
  return result;
}

async function publicRouteWarningWithRepair(
  deploymentId: string,
  releaseId: string | undefined,
  label: string,
  deployment: { id: string; slug: string; rootPath: string; publicDirectory?: string | null; framework: DeploymentFramework; port: number; startCommand: string | null; processManager: DeploymentProcessManager | null; domain?: BoundDomain | null; dbType?: "POSTGRESQL" | "MYSQL" | null; dbName?: string | null; dbUser?: string | null; dbPasswordSecretRef?: string | null },
  appPath: string,
  envVars: Record<string, string>,
  processManager: DeploymentProcessManager,
  routeDomains: BoundDomain[] = deployment.domain ? [deployment.domain] : []
) {
  const domain = deployment.domain;
  if (!domain) return null;

  if (await deploymentRunsLaravel(deployment.framework, appPath)) {
    if (!(await deploymentHasLaravelPublicIndex(appPath))) {
      const detectedLaravelAppRoot = await findDeploymentAppRoot(deployment.rootPath, ".", "LARAVEL");
      if (detectedLaravelAppRoot?.detection.detected === "LARAVEL" && detectedLaravelAppRoot.hasLaravelPublicIndex) {
        await writeLog(deploymentId, releaseId, "HEALTH_CHECK", "Laravel public root exists outside current app path", {
          domain: domain.name,
          appPath,
          detectedAppPath: detectedLaravelAppRoot.appPath,
          reason: "Current app path has no public/index.php, but a nested Laravel public web root exists. Redeploy/start will correct rootDirectory before health checks."
        }, "warn");
        throw new Error(`Laravel public web root exists at ${detectedLaravelAppRoot.appPath}, but deployment is running from ${appPath}. Redeploy or restart so Deployment Doctor can correct rootDirectory before Nginx health checks.`);
      }
      await writeLog(deploymentId, releaseId, "HEALTH_CHECK", "Skipped public website check for backend-only Laravel deployment", {
        domain: domain.name,
        appPath,
        reason: "No public/index.php exists, so this deployment is database/controller/storage only and should not be probed through Nginx."
      }, "warn");
      return null;
    }
    await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Prepare Laravel public route check", () =>
      sysagent.deploymentRepairLaravelWritablePaths({ rootPath: appPath })
    );
    if (await deploymentHttpsReady(domain)) {
      envVars = deploymentRuntimeEnvWithPublicUrl(envVars, domain, routeDomains, deployment.framework, true, deployment.port);
    }
    envVars = await ensureLaravelAppKey(deploymentId, releaseId, appPath, deployment.port, envVars);
    // Do NOT run unconditional Guardian repair + process restart + 5s sleep here.
    // By this point localhost health already passed and PHP-FPM is serving the site.
    // The old preflight always re-ran artisan optimize/config/cache/route/view:clear
    // and reloaded FPM, which made Laravel auto-deploys look stuck for minutes even
    // when nothing was wrong. Failure handling below still repairs + restarts.
    await writeLog(deploymentId, releaseId, "HEALTH_CHECK", "Skipped Laravel Guardian preflight repair before public check", {
      reason: "Runtime health already passed; public-route failure path still runs Guardian repair if needed"
    });
  }

  const httpsReady = await deploymentHttpsReady(domain);
  let publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", label, () =>
    sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: httpsReady })
  );

  try {
    let warning = await assertPublicRouteResult(publicRoute, label, deployment, appPath);
    if (warning && isMysqlAccessDenied(warning)) {
      const repairedEnv = await autoRepairDatabaseAccess(deployment, releaseId, appPath, warning, envVars);
      if (repairedEnv) {
        envVars = repairedEnv;
        await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Restart after database credential repair", () =>
          restartDeploymentProcess({
            deploymentId,
            slug: deployment.slug,
            appPath,
            port: deployment.port,
            processManager,
            startCommand: renderStartCommand(deployment),
            envVars,
            logDir: deploymentLogDir(deployment.slug)
          })
        );
        await guardianRepairSleep(5000);
        publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} retry after database credential repair`, () =>
          sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: httpsReady })
        );
        warning = await assertPublicRouteResult(publicRoute, label, deployment, appPath);
      }
    }
    if (warning && isPhpRedisClassMissing(warning)) {
      const repairedEnv = await autoRepairLaravelRedis(deploymentId, releaseId, appPath, deployment.port, warning, envVars);
      if (repairedEnv) {
        envVars = repairedEnv;
        await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Restart after Redis driver repair", () =>
          restartDeploymentProcess({
            deploymentId,
            slug: deployment.slug,
            appPath,
            port: deployment.port,
            processManager,
            startCommand: renderStartCommand(deployment),
            envVars,
            logDir: deploymentLogDir(deployment.slug)
          })
        );
        await guardianRepairSleep(5000);
        publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} retry after Redis repair`, () =>
          sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: httpsReady })
        );
        warning = await assertPublicRouteResult(publicRoute, label, deployment, appPath);
      }
    }
    if (warning && isMissingLaravelPublicEntrypoint(warning)) {
      await autoRepairLaravelWritablePaths(deploymentId, releaseId, appPath, warning).catch(() => false);
      await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Restart after Laravel public/index.php repair", () =>
        restartDeploymentProcess({
          deploymentId,
          slug: deployment.slug,
          appPath,
          port: deployment.port,
          processManager,
          startCommand: renderStartCommand(deployment),
          envVars,
          logDir: deploymentLogDir(deployment.slug)
        })
      );
      await guardianRepairSleep(5000);
      publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} retry after Laravel public/index.php repair`, () =>
        sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: httpsReady })
      );
      warning = await assertPublicRouteResult(publicRoute, label, deployment, appPath);
    }
    if (warning && isPublicRouteHttp403(warning) && deployment.framework === "NODEJS" && nodeStartUsesVitePreview(deployment.startCommand)) {
      const current = await prisma.deployment.findUniqueOrThrow({ where: { id: deploymentId }, include: deploymentWorkerInclude });
      const reconciled = await reconcileNodeProductionStartCommand(current, releaseId);
      Object.assign(deployment, { startCommand: reconciled.startCommand, processManager: reconciled.processManager });
      await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Restart after Node production start command fix", () =>
        restartDeploymentProcess({
          deploymentId,
          slug: deployment.slug,
          appPath,
          port: deployment.port,
          processManager,
          startCommand: renderStartCommand(deployment),
          envVars,
          logDir: deploymentLogDir(deployment.slug)
        })
      );
      await guardianRepairSleep(5000);
      warning = null;
    }
    if (warning && (isNginxStaticRootForbidden(warning) || isPublicRouteHttp403(warning))) {
      await republishDeploymentNginxVhost(deploymentId, releaseId, { ...deployment, rootPath: appPath }, domain);
      await guardianRepairSleep(2000);
      publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} retry after nginx public route fix`, () =>
        sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: httpsReady })
      );
      warning = await assertPublicRouteResult(publicRoute, label, deployment, appPath);
    }
    if (warning && isSslProtocolPublicRouteIssue(publicRoute, warning)) {
      const sslRepairWarning = await repairDeploymentSslAccess(deploymentId, releaseId, { ...deployment, rootPath: appPath }, domain);
      await guardianRepairSleep(2000);
      const retryHttpsReady = await deploymentHttpsReady(domain);
      publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} retry after SSL/nginx repair`, () =>
        sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: retryHttpsReady })
      );
      warning = (await assertPublicRouteResult(publicRoute, label, deployment, appPath)) ?? sslRepairWarning;
    }
    if (warning && isMissingLaravelAppKeyWarning(warning)) {
      envVars = await ensureLaravelAppKey(deploymentId, releaseId, appPath, deployment.port, envVars);
      await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Restart after APP_KEY repair", () =>
        restartDeploymentProcess({
          deploymentId,
          slug: deployment.slug,
          appPath,
          port: deployment.port,
          processManager,
          startCommand: renderStartCommand(deployment),
          envVars,
          logDir: deploymentLogDir(deployment.slug)
        })
      );
      await guardianRepairSleep(5000);
      publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} retry after APP_KEY repair`, () =>
        sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: httpsReady })
      );
      warning = await assertPublicRouteResult(publicRoute, label, deployment, appPath);
    }
    const routeMeta = publicRoute as { effectiveUrl?: string };
    if (
      await deploymentRunsLaravel(deployment.framework, appPath)
      && httpsReady
      && routeMeta.effectiveUrl?.toLowerCase().startsWith(`http://${domain.name.toLowerCase()}`)
    ) {
      envVars = deploymentRuntimeEnvWithPublicUrl(envVars, domain, routeDomains, deployment.framework, true, deployment.port);
      envVars = await ensureLaravelAppKey(deploymentId, releaseId, appPath, deployment.port, envVars);
      await republishDeploymentNginxVhost(deploymentId, releaseId, { ...deployment, rootPath: appPath }, domain);
      await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Restart after HTTPS URL repair", () =>
        restartDeploymentProcess({
          deploymentId,
          slug: deployment.slug,
          appPath,
          port: deployment.port,
          processManager,
          startCommand: renderStartCommand(deployment),
          envVars,
          logDir: deploymentLogDir(deployment.slug)
        })
      );
      await guardianRepairSleep(5000);
      publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} retry after HTTPS URL repair`, () =>
        sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: true })
      );
      warning = await assertPublicRouteResult(publicRoute, label, deployment, appPath);
    }
    if (!warning) {
      const staticAssetWarning = await validatePublicStaticAssets(deploymentId, releaseId, label, deployment, appPath, publicRoute, await deploymentHttpsReady(domain));
      if (staticAssetWarning) return staticAssetWarning;
    }
    return warning;
  } catch (error) {
    const firstMessage = error instanceof Error ? error.message : "Public route check failed";
    if (isMissingPublicStaticAssetsFailure(error)) throw error;
    await writeLog(deploymentId, releaseId, "HEALTH_CHECK", `${label} failed; running public-route repair`, { warning: firstMessage }, "warn");

    if (isSslProtocolPublicRouteIssue(publicRoute, firstMessage)) {
      const tlsWarning = await tlsRepairWarning(async () => {
        const sslRepairWarning = await repairDeploymentSslAccess(deploymentId, releaseId, { ...deployment, rootPath: appPath }, domain);
        await guardianRepairSleep(2000);
        const retryHttpsReady = await deploymentHttpsReady(domain);
        publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} retry after SSL/nginx repair`, () =>
          sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: retryHttpsReady })
        );
        const warning = (await assertPublicRouteResult(publicRoute, label, deployment, appPath)) ?? sslRepairWarning;
        if (!warning) {
          await writeLog(deploymentId, releaseId, "HEALTH_CHECK", `${label} recovered after SSL/nginx repair`);
          const staticAssetWarning = await validatePublicStaticAssets(deploymentId, releaseId, label, deployment, appPath, publicRoute, await deploymentHttpsReady(domain));
          if (staticAssetWarning) return staticAssetWarning;
        }
        return warning;
      }, (error) => isMissingPublicStaticAssetsFailure(error)
        || /\bHTTP [45]\d\d\b/.test(error instanceof Error ? error.message : String(error)));
      if (tlsWarning) {
        await guardianQueue.add("ssl-renew-watch", { source: "deployment-tls-warning", deploymentId }, {
          jobId: `deployment-tls-repair-${deploymentId}-${Math.floor(Date.now() / 900_000)}`,
          delay: 30_000, attempts: 3, backoff: { type: "exponential", delay: 30_000 },
          removeOnComplete: 100, removeOnFail: 100
        }).catch(async (error) => {
          await writeLog(deploymentId, releaseId, "HEALTH_CHECK", "Could not queue TLS renewal watch; scheduled Guardian watch remains available", { error: String(error) }, "warn");
        });
      }
      return tlsWarning;
    }

    envVars = await ensureLaravelAppKey(deploymentId, releaseId, appPath, deployment.port, envVars);
    const repairedCharset = await autoRepairPostgresEncoding(deploymentId, releaseId, firstMessage, envVars).catch(() => null);
    if (repairedCharset) {
      envVars = repairedCharset;
      await ensureLaravelAppKey(deploymentId, releaseId, appPath, deployment.port, envVars);
    }
    if (isLaravelWritablePathIssue(firstMessage)) {
      await autoRepairLaravelWritablePaths(deploymentId, releaseId, appPath, firstMessage).catch(() => false);
    }
    const repairedDatabaseEnv = await autoRepairDatabaseAccess(deployment, releaseId, appPath, firstMessage, envVars).catch(() => null);
    if (repairedDatabaseEnv) {
      envVars = repairedDatabaseEnv;
    }
    const repairedRedis = await autoRepairLaravelRedis(deploymentId, releaseId, appPath, deployment.port, firstMessage, envVars).catch(() => null);
    if (repairedRedis) {
      envVars = repairedRedis;
    }

    if (nginxUpstreamFailure(publicRoute, firstMessage)) {
      await inspectAndRepairDeploymentNginxRoute(deploymentId, releaseId, { ...deployment, rootPath: appPath }, domain, firstMessage);
    }
    await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Guardian public-route repair", () =>
      runGuardianDeploymentRepair({ rootPath: appPath, framework: deployment.framework, envVars })
    );
    await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Guardian public-route process restart", () =>
      restartDeploymentProcess({
        deploymentId,
        slug: deployment.slug,
        appPath,
        port: deployment.port,
        processManager,
        startCommand: renderStartCommand(deployment),
        envVars,
        logDir: deploymentLogDir(deployment.slug)
      })
    );
    await guardianRepairSleep(5000);
    const retryHttpsReady = await deploymentHttpsReady(domain);
    publicRoute = await runStep(deploymentId, releaseId, "HEALTH_CHECK", `${label} retry after Guardian repair`, () =>
      sysagent.deploymentPublicRoute({ serverName: deploymentServerName(domain), rootPath: appPath, framework: deployment.framework, requireHttps: retryHttpsReady })
    );
  }

  try {
    const warning = await assertPublicRouteResult(publicRoute, label, deployment, appPath);
    if (!warning) {
      await writeLog(deploymentId, releaseId, "HEALTH_CHECK", `${label} recovered after Guardian repair`);
      const staticAssetWarning = await validatePublicStaticAssets(deploymentId, releaseId, label, deployment, appPath, publicRoute, await deploymentHttpsReady(domain));
      if (staticAssetWarning) return staticAssetWarning;
    }
    return warning;
  } catch (error) {
    if (isMissingPublicStaticAssetsFailure(error)) throw error;
    const message = error instanceof Error ? error.message : "Public route check failed";
    await writeLog(deploymentId, releaseId, "HEALTH_CHECK", `${label} warning`, { warning: message }, "warn");
    if (isSslProtocolPublicRouteIssue(publicRoute, message)) {
      return `${message}\n\nThe app passed localhost health, so deploy will continue. The public HTTPS route is serving a certificate that does not match ${domain.name}. Redeploy will keep HTTP active while SSL is reissued; check DNS A record, Cloudflare proxy mode, and the SSL job for ${domain.name}.`;
    }
    if (nginxUpstreamFailure(publicRoute, message)) {
      await inspectAndRepairDeploymentNginxRoute(deploymentId, releaseId, { ...deployment, rootPath: appPath }, domain, message).catch((inspectError) =>
        writeLog(deploymentId, releaseId, "HEALTH_CHECK", "Public nginx route inspection failed", {
          warning: inspectError instanceof Error ? inspectError.message : String(inspectError)
        }, "warn")
      );
      return `${message}\n\nThe app passed localhost health, so deploy will continue. The public Nginx route still returns 502/503/504 after repair; check the generated vhost, conflicting server_name configs, and nginx error log for ${domain.name}.`;
    }
    return message;
  }
}

function githubTokenSecretRef() {
  return "github:superadmin:token";
}

function accountGithubTokenSecretRef(accountId: string) {
  return `github:account:${accountId}:token`;
}

async function assertRuntimeToolsInstalled(deploymentId: string, releaseId: string | undefined, deployment: {
  framework: DeploymentFramework;
  packageManager: DeploymentPackageManager | null;
  runtime: DeploymentRuntime | null;
  processManager: DeploymentProcessManager | null;
  installCommand?: string | null;
  buildCommand?: string | null;
  startCommand?: string | null;
}) {
  const requiredTools = requiredRuntimeExecutables(deployment);
  if (requiredTools.length === 0) return;

  const inspectTools = async () =>
    runStep(deploymentId, releaseId, "PREFLIGHT", "Runtime tools check", () =>
      sysagent.deploymentRuntimeTools({ tools: requiredTools })
    );

  let toolsResult = await inspectTools();
  let missing = toolsResult.items.filter((tool) => !tool.installed).map((tool) => tool.name);
  if (missing.length === 0) return;

  const remainingApprovalTargets = runtimeInstallTargetsForMissingExecutables(missing);
  for (const target of remainingApprovalTargets) {
    const existing = await prisma.deploymentDoctorApproval.findFirst({
      where: {
        deploymentId,
        actionKey: target.actionKey,
        status: { in: ["PENDING", "APPROVED"] }
      }
    });
    if (existing) continue;
    await prisma.deploymentDoctorApproval.create({
      data: {
        deploymentId,
        actionKey: target.actionKey,
        label: target.label,
        command: target.command,
        reason: target.reason
      }
    });
  }

  throw new Error(
    `Missing runtime tools on the server: ${missing.join(", ")}. Installation requires explicit approval. Open the deployment runtime review modal or Deployment Doctor, approve the installs, then redeploy.`
  );
}

function envRuntimeTools(envVars: Record<string, string>) {
  return envDrivenRuntimeExecutables(envVars);
}

async function assertEnvRuntimeToolsInstalled(deploymentId: string, releaseId: string | undefined, envVars: Record<string, string>) {
  const requiredTools = envRuntimeTools(envVars);
  if (requiredTools.length === 0) return;
  if (requiredTools.includes("php-ext-swoole") && !requiredTools.includes("php")) requiredTools.unshift("php");
  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Env-driven runtime requirements detected", { tools: requiredTools });

  const inspectTools = async () =>
    runStep(deploymentId, releaseId, "PREFLIGHT", "Env runtime tools check", () =>
      sysagent.deploymentRuntimeTools({ tools: requiredTools })
    );

  const toolsResult = await inspectTools();
  const missing = toolsResult.items.filter((tool) => !tool.installed).map((tool) => tool.name);
  if (missing.length === 0) return;

  const approvalTargets = runtimeInstallTargetsForMissingExecutables(missing);
  const phpVersion = toolsResult.items.find((tool) => tool.name === "php")?.version ?? "0.0";
  const [phpMajor = 0, phpMinor = 0] = phpVersion.split(".").map(Number);
  if (missing.includes("php-ext-swoole") && (phpMajor < 8 || (phpMajor === 8 && phpMinor < 2))) {
    approvalTargets.unshift(...runtimeInstallTargetsForTools(["php82"]));
  }

  for (const target of approvalTargets) {
    await ensureDoctorApprovalExists(deploymentId, {
      actionKey: target.actionKey,
      label: target.label,
      command: target.command,
      reason: target.reason
    });
  }

  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Env-driven runtime tools are missing; continuing with approval hints", {
    missing,
    approvalTargets: approvalTargets.map((target) => target.actionKey)
  });
}

async function ensureDoctorApprovalExists(deploymentId: string, target: { actionKey: string; label: string; command: string; reason: string }) {
  const existing = await prisma.deploymentDoctorApproval.findFirst({
    where: {
      deploymentId,
      actionKey: target.actionKey,
      status: { in: ["PENDING", "APPROVED"] }
    }
  });
  if (existing) return existing;
  return prisma.deploymentDoctorApproval.create({
    data: {
      deploymentId,
      actionKey: target.actionKey,
      label: target.label,
      command: target.command,
      reason: target.reason
    }
  });
}

async function upsertDeploymentEnvValue(deploymentId: string, key: string, value: string) {
  return prisma.deploymentEnvVar.upsert({
    where: { deploymentId_key: { deploymentId, key } },
    update: { value, isSecret: false, secretRef: null },
    create: { deploymentId, key, value, isSecret: false, secretRef: null }
  });
}

async function stripStaleDatabaseEnvFromPanel(deploymentId: string) {
  for (const key of ["DB_PASSWORD", "DATABASE_URL"] as const) {
    const row = await prisma.deploymentEnvVar.findUnique({
      where: { deploymentId_key: { deploymentId, key } },
      select: { value: true, secretRef: true }
    });
    if (!row) continue;
    if (key === "DB_PASSWORD" && row.secretRef) continue;
    if (row.value !== null || key === "DATABASE_URL") {
      await deleteDeploymentEnvValue(deploymentId, key);
    }
  }
}

type DatabaseProvisionResponse = {
  password?: string;
  result?: {
    verifyLocal?: { returncode?: number };
    verifyTcp?: { returncode?: number };
  };
};

async function deleteDeploymentEnvValue(deploymentId: string, key: string) {
  const existing = await prisma.deploymentEnvVar.findUnique({
    where: { deploymentId_key: { deploymentId, key } },
    select: { secretRef: true }
  });
  if (existing?.secretRef) {
    await deleteSecret(existing.secretRef);
  }
  await prisma.deploymentEnvVar.delete({ where: { deploymentId_key: { deploymentId, key } } }).catch(() => undefined);
}

async function normalizeSelectedDatabaseEngineEnv(
  deployment: { id: string; dbType?: "POSTGRESQL" | "MYSQL" | null },
  envVars: Record<string, string>
) {
  if (!deployment.dbType) return { envVars, changed: false };

  const nextEnv = { ...envVars };
  let changed = false;
  const desiredConnection = deployment.dbType === "MYSQL" ? "mysql" : "pgsql";
  const oppositeUrlPrefixes = deployment.dbType === "MYSQL" ? ["postgres://", "postgresql://"] : ["mysql://", "mariadb://"];

  if ((nextEnv.DB_CONNECTION || "").toLowerCase() !== desiredConnection) {
    nextEnv.DB_CONNECTION = desiredConnection;
    await upsertDeploymentEnvValue(deployment.id, "DB_CONNECTION", desiredConnection);
    changed = true;
  }

  const databaseUrl = nextEnv.DATABASE_URL || "";
  if (oppositeUrlPrefixes.some((prefix) => databaseUrl.startsWith(prefix))) {
    delete nextEnv.DATABASE_URL;
    await deleteDeploymentEnvValue(deployment.id, "DATABASE_URL");
    changed = true;
  }

  if (deployment.dbType === "MYSQL") {
    if (!nextEnv.DB_PORT || nextEnv.DB_PORT === "5432") {
      nextEnv.DB_PORT = "3306";
      await upsertDeploymentEnvValue(deployment.id, "DB_PORT", "3306");
      changed = true;
    }
    if ((nextEnv.DB_CHARSET || "").toLowerCase() === "utf8") {
      nextEnv.DB_CHARSET = "utf8mb4";
      await upsertDeploymentEnvValue(deployment.id, "DB_CHARSET", "utf8mb4");
      changed = true;
    }
    if ((nextEnv.DB_COLLATION || "") === "") {
      nextEnv.DB_COLLATION = "utf8mb4_unicode_ci";
      await upsertDeploymentEnvValue(deployment.id, "DB_COLLATION", "utf8mb4_unicode_ci");
      changed = true;
    }
    return { envVars: nextEnv, changed };
  }

  if (!nextEnv.DB_PORT || nextEnv.DB_PORT === "3306") {
    nextEnv.DB_PORT = "5432";
    await upsertDeploymentEnvValue(deployment.id, "DB_PORT", "5432");
    changed = true;
  }
  if ((nextEnv.DB_CHARSET || "").toLowerCase() !== "utf8") {
    nextEnv.DB_CHARSET = "utf8";
    await upsertDeploymentEnvValue(deployment.id, "DB_CHARSET", "utf8");
    changed = true;
  }
  if ((nextEnv.DB_COLLATION || "") !== "") {
    nextEnv.DB_COLLATION = "";
    await upsertDeploymentEnvValue(deployment.id, "DB_COLLATION", "");
    changed = true;
  }
  return { envVars: nextEnv, changed };
}

async function autoRepairComposerPlatformIssue(deploymentId: string, releaseId: string | undefined, errorText: string) {
  const targets = runtimeInstallTargetsForComposerPlatformIssue(errorText);
  if (targets.length === 0) return false;

  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Composer platform mismatch detected", {
    targets: targets.map((target) => target.actionKey),
    evidence: errorText.slice(0, 4000)
  }, "warn");

  for (const target of targets) {
    await ensureDoctorApprovalExists(deploymentId, target);
  }

  const autoInstalled: string[] = [];
  for (const target of targets) {
    const installResult = await runStep(deploymentId, releaseId, "PREFLIGHT", `Auto-repair ${target.tool}`, () =>
      sysagent.deploymentInstallRuntimeTool({ tool: target.tool })
    );
    assertLiveResult(installResult, `Auto-repair ${target.tool}`);
    autoInstalled.push(target.tool);
  }

  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Composer platform repair applied", { tools: autoInstalled });
  return autoInstalled.length > 0;
}

async function ensureComposerPlatformCompatible(
  deploymentId: string,
  releaseId: string | undefined,
  appPath: string,
  envVars: Record<string, string>
) {
  const verify = () =>
    runStep(deploymentId, releaseId, "PREFLIGHT", "Composer platform requirements check", () =>
      sysagent.deploymentBuild({
        rootPath: appPath,
        command: "composer check-platform-reqs --no-interaction",
        env: envVars
      })
    );

  let result = await verify();
  try {
    assertCommandTree(result, "Composer platform requirements check");
    return;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    let repairFailure: string | null = null;
    const repaired = await autoRepairComposerPlatformIssue(deploymentId, releaseId, detail).catch((repairError) => {
      repairFailure = repairError instanceof Error ? repairError.message : String(repairError);
      return false;
    });
    if (!repaired) {
      if (isComposerPlatformCheckInconclusive(detail)) {
        await writeLog(deploymentId, releaseId, "PREFLIGHT", "Composer platform check was inconclusive before vendor install; continuing to dependency install", {
          evidence: detail.slice(0, 4000)
        }, "warn");
        return;
      }
      if (repairFailure) {
        throw new Error(`${detail}\n\nComposer platform auto-repair failed: ${repairFailure}`);
      }
      throw error;
    }

    result = await verify();
    assertCommandTree(result, "Composer platform requirements check retry");
  }
}

async function ensureComposerDeclaredPlatformExtensions(deploymentId: string, releaseId: string | undefined, appPath: string) {
  const composerJsonPath = path.join(appPath, "composer.json");
  let composerJson: unknown;
  try {
    composerJson = JSON.parse(await fs.readFile(composerJsonPath, "utf8"));
  } catch {
    return false;
  }

  const manifest = composerJson as {
    require?: Record<string, unknown>;
    "require-dev"?: Record<string, unknown>;
  };
  const requiredKeys = new Set([
    ...Object.keys(manifest.require ?? {}),
    ...Object.keys(manifest["require-dev"] ?? {})
  ].map((key) => key.toLowerCase()));

  const targets = [];
  if (requiredKeys.has("ext-soap")) targets.push({ tool: "php-soap" as const, label: "PHP SOAP extension" });
  if (requiredKeys.has("ext-gd")) targets.push({ tool: "php-gd" as const, label: "PHP GD extension" });
  if (requiredKeys.has("ext-bcmath")) targets.push({ tool: "php-bcmath" as const, label: "PHP BCMath extension" });
  if (requiredKeys.has("ext-intl")) targets.push({ tool: "php-intl" as const, label: "PHP Intl extension" });
  if (requiredKeys.has("ext-swoole") || requiredKeys.has("ext-openswoole")) targets.push({ tool: "php-swoole" as const, label: "PHP Swoole/OpenSwoole extension" });
  if (targets.length === 0) return false;

  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Composer declared PHP extensions detected", {
    composerJsonPath,
    tools: targets.map((target) => target.tool)
  }, "warn");

  const installed: string[] = [];
  for (const target of targets) {
    const result = await runStep(deploymentId, releaseId, "PREFLIGHT", `Pre-install ${target.label}`, () =>
      sysagent.deploymentInstallRuntimeTool({ tool: target.tool })
    );
    assertLiveResult(result, `Pre-install ${target.label}`);
    installed.push(target.tool);
  }

  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Composer PHP extension preflight completed", { tools: installed });
  return installed.length > 0;
}

function hasGoogleDriveEnv(envVars: Record<string, string>) {
  const keys = Object.keys(envVars).map((key) => key.toUpperCase());
  return keys.some((key) => key.startsWith("GOOGLE_DRIVE_"))
    || keys.includes("GOOGLE_CLIENT_ID")
    || keys.includes("GOOGLE_CLIENT_SECRET")
    || keys.includes("GOOGLE_REDIRECT")
    || keys.includes("GOOGLE_REDIRECT_URI");
}

function composerTextHasGoogleDriveSupport(text: string | null) {
  if (!text) return false;
  const lower = text.toLowerCase();
  return lower.includes("google/apiclient")
    || lower.includes("google/apiclient-services")
    || lower.includes("flysystem-google-drive")
    || lower.includes("google-drive-adapter")
    || lower.includes("google-drive");
}

async function ensureLaravelGoogleDriveSupport(
  deploymentId: string,
  releaseId: string | undefined,
  appPath: string,
  envVars: Record<string, string>
) {
  if (!hasGoogleDriveEnv(envVars)) return false;

  const composerJsonPath = path.join(appPath, "composer.json");
  const composerLockPath = path.join(appPath, "composer.lock");
  const composerJson = await fs.readFile(composerJsonPath, "utf8").catch(() => null);
  const composerLock = await fs.readFile(composerLockPath, "utf8").catch(() => null);
  const alreadyInstalled = composerTextHasGoogleDriveSupport(composerJson) || composerTextHasGoogleDriveSupport(composerLock);

  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Google Drive env detected for Laravel deployment", {
    envKeys: Object.keys(envVars).filter((key) => key.toUpperCase().startsWith("GOOGLE_")).sort(),
    composerHasGoogleDriveSupport: alreadyInstalled,
    docs: "docs/deployment-google-drive.md"
  }, alreadyInstalled ? "info" : "warn");

  if (alreadyInstalled) return false;

  const result = await runStep(deploymentId, releaseId, "INSTALLING", "Install Laravel Google Drive client dependency", () =>
    sysagent.deploymentBuild({
      rootPath: appPath,
      command: "composer require google/apiclient:^2.15 --no-interaction --no-scripts",
      env: {
        ...envVars,
        COMPOSER_ALLOW_SUPERUSER: "1"
      }
    })
  );
  assertCommandTree(result, "Install Laravel Google Drive client dependency");
  return true;
}

function isLaravelWritablePathIssue(text: string) {
  const lower = text.toLowerCase();
  return lower.includes("please provide a valid cache path")
    || lower.includes("bootstrap/cache")
    || lower.includes("storage/framework")
    || isMissingLaravelPublicEntrypoint(text)
    || lower.includes("laravel package discovery failed");
}

function isMissingLaravelPublicEntrypoint(text: string) {
  const lower = text.toLowerCase();
  return lower.includes("public/index.php")
    || /provided cwd\s+["'][^"']+\/public["']\s+does not exist/i.test(text);
}

function isPhpRedisClassMissing(text: string) {
  return /class\s+["']redis["']\s+not\s+found/i.test(text);
}

function isMysqlAccessDenied(text: string) {
  const lower = text.toLowerCase();
  return (lower.includes("sqlstate[hy000] [1045]") || lower.includes("access denied for user"))
    && lower.includes("using password");
}

function isDatabaseAccessAuthFailure(text: string) {
  return isMysqlAccessDenied(text) || prismaDatabaseAuthFailure(text);
}

async function autoRepairDatabaseAccess(
  deployment: DeploymentDatabaseRuntime,
  releaseId: string | undefined,
  appPath: string,
  errorText: string,
  envVars: Record<string, string>
) {
  if (!isDatabaseAccessAuthFailure(errorText)) return null;
  if (!deployment.dbType || !deployment.dbName || !deployment.dbUser) return null;

  await writeLog(deployment.id, releaseId, "PREFLIGHT", "Database access denied detected; repairing deployment credentials", {
    dbType: deployment.dbType,
    dbName: deployment.dbName,
    dbUser: deployment.dbUser,
    evidence: errorText.slice(0, 4000)
  }, "warn");

  const repaired = await buildDatabaseRuntimeEnv(deployment, envVars, { forcePasswordRotate: true, releaseId });
  const nextEnv = repaired.envVars;
  await ensureLaravelAppKey(deployment.id, releaseId, appPath, deployment.port, nextEnv);
  return nextEnv;
}

function databaseConnectionDiagnostics(envVars: Record<string, string>) {
  const databaseUrl = envVars.DATABASE_URL || "";
  let databaseUrlSummary: string | null = null;
  if (databaseUrl) {
    try {
      const parsed = new URL(databaseUrl);
      databaseUrlSummary = `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}${parsed.pathname}`;
    } catch {
      databaseUrlSummary = "present but invalid URL";
    }
  }
  return {
    DB_CONNECTION: envVars.DB_CONNECTION ?? null,
    DB_HOST: envVars.DB_HOST ?? null,
    DB_PORT: envVars.DB_PORT ?? null,
    DB_DATABASE: envVars.DB_DATABASE ?? null,
    DB_USERNAME: envVars.DB_USERNAME ?? null,
    hasDbPassword: Boolean(envVars.DB_PASSWORD),
    DATABASE_URL: databaseUrlSummary
  };
}

function laravelDatabaseVerifyCommand() {
  return `php -r 'require "vendor/autoload.php"; $app = require "bootstrap/app.php"; $kernel = $app->make(Illuminate\\Contracts\\Console\\Kernel::class); $kernel->bootstrap(); $app["db"]->connection()->getPdo(); echo "database-ok\\n";'`;
}

async function ensureLaravelDatabaseConnection(
  deployment: DeploymentDatabaseRuntime,
  releaseId: string | undefined,
  appPath: string,
  port: number,
  envVars: Record<string, string>
) {
  if (!deployment.dbType || !deployment.dbName || !deployment.dbUser) return envVars;

  await runStep(deployment.id, releaseId, "PREFLIGHT", "Prepare Laravel writable paths before database check", () =>
    sysagent.deploymentRepairLaravelWritablePaths({ rootPath: appPath })
  ).catch((error) =>
    writeLog(deployment.id, releaseId, "PREFLIGHT", "Laravel writable path preflight warning", {
      warning: error instanceof Error ? error.message : String(error),
      rootPath: appPath
    }, "warn")
  );

  const clearConfig = await runStep(deployment.id, releaseId, "PREFLIGHT", "Clear Laravel config cache before database check", () =>
    sysagent.deploymentBuild({
      rootPath: appPath,
      command: "php artisan config:clear",
      env: envVars
    })
  );
  try {
    assertCommandTree(clearConfig, "Clear Laravel config cache before database check");
  } catch (error) {
    await writeLog(deployment.id, releaseId, "PREFLIGHT", "Laravel config cache clear warning", {
      warning: error instanceof Error ? error.message : String(error),
      result: JSON.parse(JSON.stringify(clearConfig ?? null))
    }, "warn");
  }

  const verify = () =>
    runStep(deployment.id, releaseId, "PREFLIGHT", "Verify Laravel database connection", () =>
      sysagent.deploymentBuild({
        rootPath: appPath,
        command: laravelDatabaseVerifyCommand(),
        env: envVars
      })
    );

  let result = await verify();
  try {
    assertCommandTree(result, "Laravel database connection");
    return envVars;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await writeLog(deployment.id, releaseId, "PREFLIGHT", "Laravel database connection diagnostic", {
      error: message,
      selectedDatabase: {
        dbType: deployment.dbType,
        dbName: deployment.dbName,
        dbUser: deployment.dbUser
      },
      env: databaseConnectionDiagnostics(envVars),
      result: JSON.parse(JSON.stringify(result ?? null))
    }, "error");
    const repairedWritablePaths = await autoRepairLaravelWritablePaths(deployment.id, releaseId, appPath, message).catch(() => false);
    if (repairedWritablePaths) {
      result = await verify();
      assertCommandTree(result, "Laravel database connection");
      return envVars;
    }
    if (isPostgresEncodingMismatch(message) && deployment.dbType === "MYSQL") {
      await writeLog(deployment.id, releaseId, "PREFLIGHT", "Laravel is using stale PostgreSQL env; forcing selected MySQL env", {
        evidence: message.slice(0, 4000),
        selectedDatabase: {
          dbType: deployment.dbType,
          dbName: deployment.dbName,
          dbUser: deployment.dbUser
        }
      }, "warn");
      const repaired = await buildDatabaseRuntimeEnv(deployment, envVars, { releaseId });
      const nextEnv = await ensureLaravelAppKey(deployment.id, releaseId, appPath, port, repaired.envVars);
      await runStep(deployment.id, releaseId, "PREFLIGHT", "Clear Laravel config cache after MySQL env repair", () =>
        sysagent.deploymentBuild({
          rootPath: appPath,
          command: "php artisan optimize:clear",
          env: nextEnv
        })
      ).catch((cacheError) =>
        writeLog(deployment.id, releaseId, "PREFLIGHT", "Laravel cache clear after MySQL env repair warning", {
          warning: cacheError instanceof Error ? cacheError.message : String(cacheError)
        }, "warn")
      );
      result = await runStep(deployment.id, releaseId, "PREFLIGHT", "Verify Laravel database connection after MySQL env repair", () =>
        sysagent.deploymentBuild({
          rootPath: appPath,
          command: laravelDatabaseVerifyCommand(),
          env: nextEnv
        })
      );
      assertCommandTree(result, "Laravel database connection");
      return nextEnv;
    }
    if (!isMysqlAccessDenied(message)) throw error;
    await writeLog(deployment.id, releaseId, "PREFLIGHT", "Laravel database connection failed; repairing credentials", {
      evidence: message.slice(0, 4000)
    }, "warn");
    const repaired = await buildDatabaseRuntimeEnv(deployment, envVars, { forcePasswordRotate: true, releaseId });
    const nextEnv = await ensureLaravelAppKey(deployment.id, releaseId, appPath, port, repaired.envVars);
    result = await runStep(deployment.id, releaseId, "PREFLIGHT", "Verify Laravel database connection retry", () =>
      sysagent.deploymentBuild({
        rootPath: appPath,
        command: laravelDatabaseVerifyCommand(),
        env: nextEnv
      })
    );
    assertCommandTree(result, "Laravel database connection");
    return nextEnv;
  }
}

async function autoRepairLaravelRedis(
  deploymentId: string,
  releaseId: string | undefined,
  appPath: string,
  port: number,
  errorText: string,
  envVars: Record<string, string>
) {
  if (!isPhpRedisClassMissing(errorText)) return null;

  await writeLog(deploymentId, releaseId, "HEALTH_CHECK", "PHP Redis extension missing for Laravel", {
    evidence: errorText.slice(0, 2000)
  }, "warn");

  try {
    await runStep(deploymentId, releaseId, "HEALTH_CHECK", "Install PHP Redis extension", () =>
      sysagent.deploymentInstallRuntimeTool({ tool: "php-redis" })
    );
  } catch (error) {
    await writeLog(deploymentId, releaseId, "HEALTH_CHECK", "PHP Redis extension install skipped", {
      warning: error instanceof Error ? error.message : String(error)
    }, "warn");
  }

  const fallbackDrivers: Record<string, string> = {
    CACHE_DRIVER: "file",
    CACHE_STORE: "file",
    SESSION_DRIVER: "file",
    QUEUE_CONNECTION: "sync",
    BROADCAST_DRIVER: "log"
  };
  for (const [key, value] of Object.entries(fallbackDrivers)) {
    if ((envVars[key] || "").toLowerCase() === "redis" || (envVars[key] || "").toLowerCase() === "phpredis") {
      envVars[key] = value;
      await upsertDeploymentEnvValue(deploymentId, key, value);
    }
  }

  return ensureLaravelAppKey(deploymentId, releaseId, appPath, port, envVars);
}

async function applyLaravelAppKeyFromSync(
  deploymentId: string,
  envVars: Record<string, string>,
  syncResult: unknown
) {
  const appKey = (syncResult as { appKey?: string }).appKey;
  if (appKey && appKey !== envVars.APP_KEY) {
    envVars.APP_KEY = appKey;
    await upsertDeploymentEnvValue(deploymentId, "APP_KEY", appKey);
  }
  return envVars;
}

async function reconcileMissingStartCommand(
  deployment: DeploymentWithWorkerRelations,
  releaseId: string | undefined
) {
  if (deployment.framework === "STATIC" || deployment.startCommand?.trim()) {
    return deployment;
  }

  const detection = await detectDeploymentSource(deployment.rootPath, deployment.rootDirectory);
  const startCommand = detection.suggestions.startCommand;
  if (!startCommand) {
    return deployment;
  }

  const updated = await prisma.deployment.update({
    where: { id: deployment.id },
    data: {
      framework: detection.detected,
      runtime: detection.suggestions.runtime,
      packageManager: detection.suggestions.packageManager,
      installCommand: detection.suggestions.installCommand,
      buildCommand: detection.suggestions.buildCommand,
      startCommand,
      outputDirectory: detection.suggestions.outputDirectory,
      processManager: detection.suggestions.processManager ?? "PM2"
    },
    include: deploymentWorkerInclude
  });

  await writeLog(deployment.id, releaseId, "PREFLIGHT", "Applied detected start command", {
    framework: detection.detected,
    startCommand,
    processManager: updated.processManager
  });

  return updated;
}

function isAutoManagedPythonStartCommand(command: string | null | undefined) {
  const normalized = (command || "").trim().toLowerCase();
  if (!normalized) return true;
  return (
    normalized.includes("uvicorn app.main:app")
    || normalized.includes("uvicorn app:app")
    || normalized.includes("uvicorn main:app")
    || normalized.includes("uvicorn server:app")
    || normalized.includes("uvicorn api:app")
    || normalized.includes("manage.py runserver")
  );
}

async function reconcilePythonStartCommand(
  deployment: DeploymentWithWorkerRelations,
  releaseId: string | undefined,
  appPath: string
) {
  if (deployment.framework !== "PYTHON" || !isAutoManagedPythonStartCommand(deployment.startCommand)) {
    return deployment;
  }

  const detection = await detectDeploymentSource(appPath, ".");
  const suggested = detection.detected === "PYTHON" ? detection.suggestions.startCommand : null;
  if (!suggested || suggested === deployment.startCommand) {
    return deployment;
  }

  const updated = await prisma.deployment.update({
    where: { id: deployment.id },
    data: {
      runtime: detection.suggestions.runtime,
      packageManager: detection.suggestions.packageManager,
      installCommand: detection.suggestions.installCommand,
      buildCommand: detection.suggestions.buildCommand,
      startCommand: suggested,
      outputDirectory: detection.suggestions.outputDirectory,
      processManager: detection.suggestions.processManager
    },
    include: deploymentWorkerInclude
  });

  await writeLog(deployment.id, releaseId, "PREFLIGHT", "Corrected Python ASGI start command", {
    previousStartCommand: deployment.startCommand,
    startCommand: suggested,
    reason: detection.reason,
    files: detection.files ?? []
  }, "warn");

  return updated;
}

async function reconcileMisdetectedLaravelFramework(
  deployment: DeploymentWithWorkerRelations,
  releaseId: string | undefined,
  appPath: string
) {
  if (await deploymentHasLaravelArtisan(appPath)) {
    return deployment;
  }

  if (deployment.framework !== "LARAVEL") {
    return deployment;
  }

  let detection = await detectDeploymentSource(deployment.rootPath, deployment.rootDirectory);
  if (detection.detected === "LARAVEL") {
    const sourceRoot = path.resolve(deployment.rootPath, deployment.rootDirectory || ".");
    const files = await fs.readdir(sourceRoot);
    const packageJson = await fs.readFile(path.join(sourceRoot, "package.json"), "utf8").catch(() => null);
    detection = detectDeploymentFiles(files, packageJson, null);
  }
  const updated = await prisma.deployment.update({
    where: { id: deployment.id },
    data: {
      framework: detection.detected,
      runtime: detection.suggestions.runtime,
      packageManager: detection.suggestions.packageManager,
      installCommand: detection.suggestions.installCommand,
      buildCommand: detection.suggestions.buildCommand,
      startCommand: detection.suggestions.startCommand,
      outputDirectory: detection.suggestions.outputDirectory,
      processManager: detection.suggestions.processManager
    },
    include: deploymentWorkerInclude
  });

  await writeLog(deployment.id, releaseId, "PREFLIGHT", "Corrected misdetected Laravel framework", {
    previousFramework: "LARAVEL",
    detected: detection.detected,
    reason: detection.reason
  }, "warn");

  return updated;
}

async function reconcileDeploymentRootDirectory(
  deployment: DeploymentWithWorkerRelations,
  releaseId: string | undefined,
  appPath: string,
  searchRootPath = deployment.rootPath
) {
  const nestedRoot = (deployment.rootDirectory || ".").replace(/^\/+|\/+$/g, "");
  if (nestedRoot && nestedRoot !== ".") {
    try {
      await fs.access(appPath);
    } catch {
      const reset = await prisma.deployment.update({
        where: { id: deployment.id },
        data: { rootDirectory: "." },
        include: deploymentWorkerInclude
      });
      await writeLog(deployment.id, releaseId, "PREFLIGHT", "Reset missing nested deployment root directory", {
        previousRootDirectory: nestedRoot,
        previousAppPath: appPath,
        rootDirectory: ".",
        appPath: searchRootPath
      }, "warn");
      deployment = reset;
      appPath = searchRootPath;
    }
  }

  const detected = await findDeploymentAppRoot(searchRootPath, deployment.rootDirectory, deployment.framework);
  if (!detected) {
    return { deployment, appPath };
  }

  const rootPath = path.resolve(searchRootPath);
  const detectedAppPath = path.resolve(detected.appPath);
  const currentAppPath = path.resolve(appPath);
  if (detectedAppPath === currentAppPath) {
    return { deployment, appPath };
  }

  const relativeRootDirectory = path.relative(rootPath, detectedAppPath);
  if (relativeRootDirectory.startsWith("..") || path.isAbsolute(relativeRootDirectory)) {
    return { deployment, appPath };
  }

  const nextRootDirectory = relativeRootDirectory || ".";
  if (nextRootDirectory === (deployment.rootDirectory || ".")) {
    return { deployment, appPath };
  }

  const updated = await prisma.deployment.update({
    where: { id: deployment.id },
    data: {
      rootDirectory: nextRootDirectory,
      publicDirectory: detected.detection.detected === "LARAVEL" ? deployment.publicDirectory || "public" : deployment.publicDirectory
    },
    include: deploymentWorkerInclude
  });

  await writeLog(deployment.id, releaseId, "PREFLIGHT", "Corrected nested deployment app root directory", {
    framework: detected.detection.detected,
    previousRootDirectory: deployment.rootDirectory,
    previousAppPath: appPath,
    appPath: detectedAppPath,
    rootDirectory: updated.rootDirectory,
    reason: detected.detection.reason
  }, "warn");

  return { deployment: updated, appPath: detectedAppPath };
}

async function reconcileLaravelRootDirectory(
  deployment: DeploymentWithWorkerRelations,
  releaseId: string | undefined,
  appPath: string
) {
  if (deployment.framework !== "LARAVEL") {
    return { deployment, appPath };
  }
  if (await deploymentHasLaravelArtisan(appPath) && await deploymentHasLaravelPublicIndex(appPath)) {
    return { deployment, appPath };
  }

  const detectedLaravelAppRoot = await findLaravelAppRoot(deployment.rootPath, deployment.rootDirectory);
  const rootPath = path.resolve(deployment.rootPath);
  const parentPath = path.dirname(rootPath);
  const appParentPath = path.dirname(path.resolve(appPath));
  if (path.basename(path.resolve(appPath)).toLowerCase() === "public" && await deploymentHasLaravelArtisan(appParentPath)) {
    const updated = await prisma.deployment.update({
      where: { id: deployment.id },
      data: { rootPath: appParentPath, rootDirectory: ".", publicDirectory: deployment.publicDirectory || "public" },
      include: deploymentWorkerInclude
    });

    await writeLog(deployment.id, releaseId, "PREFLIGHT", "Corrected Laravel deployment root from public directory", {
      previousRootPath: deployment.rootPath,
      previousRootDirectory: deployment.rootDirectory,
      appPath,
      rootPath: appParentPath,
      publicDirectory: updated.publicDirectory
    }, "warn");

    return { deployment: updated, appPath: appParentPath };
  }
  if (path.basename(rootPath).toLowerCase() === "public" && await deploymentHasLaravelArtisan(parentPath)) {
    const updated = await prisma.deployment.update({
      where: { id: deployment.id },
      data: { rootPath: parentPath, rootDirectory: ".", publicDirectory: deployment.publicDirectory || "public" },
      include: deploymentWorkerInclude
    });

    await writeLog(deployment.id, releaseId, "PREFLIGHT", "Corrected Laravel deployment root from public directory", {
      previousRootPath: deployment.rootPath,
      previousRootDirectory: deployment.rootDirectory,
      appPath,
      rootPath: parentPath,
      publicDirectory: updated.publicDirectory
    }, "warn");

    return { deployment: updated, appPath: parentPath };
  }
  if (detectedLaravelAppRoot) {
    const relativeRootDirectory = path.relative(rootPath, detectedLaravelAppRoot);
    if (relativeRootDirectory && !relativeRootDirectory.startsWith("..") && !path.isAbsolute(relativeRootDirectory)) {
      const updated = await prisma.deployment.update({
        where: { id: deployment.id },
        data: { rootDirectory: relativeRootDirectory, publicDirectory: deployment.publicDirectory || "public" },
        include: deploymentWorkerInclude
      });

      await writeLog(deployment.id, releaseId, "PREFLIGHT", "Corrected nested Laravel app root directory", {
        previousRootDirectory: deployment.rootDirectory,
        previousAppPath: appPath,
        appPath: detectedLaravelAppRoot,
        rootDirectory: updated.rootDirectory,
        publicDirectory: updated.publicDirectory
      }, "warn");

      return { deployment: updated, appPath: detectedLaravelAppRoot };
    }
  }
  if (!(await deploymentHasLaravelArtisan(deployment.rootPath))) {
    return { deployment, appPath };
  }

  const updated = await prisma.deployment.update({
    where: { id: deployment.id },
    data: { rootDirectory: ".", publicDirectory: deployment.publicDirectory || "public" },
    include: deploymentWorkerInclude
  });

  await writeLog(deployment.id, releaseId, "PREFLIGHT", "Corrected Laravel app root directory", {
    previousRootDirectory: deployment.rootDirectory,
    previousAppPath: appPath,
    appPath: deployment.rootPath,
    publicDirectory: updated.publicDirectory
  }, "warn");

  return { deployment: updated, appPath: deployment.rootPath };
}

async function ensureLaravelAppKey(
  deploymentId: string,
  releaseId: string | undefined,
  appPath: string,
  port: number,
  envVars: Record<string, string>
) {
  if (!(await deploymentHasLaravelArtisan(appPath))) {
    await writeLog(deploymentId, releaseId, "PREFLIGHT", "Skipped Laravel .env sync (no artisan file)", { appPath }, "warn");
    return envVars;
  }

  const syncResult = await runStep(deploymentId, releaseId, "PREFLIGHT", "Sync Laravel .env", () =>
    sysagent.deploymentSyncLaravelEnv({
      rootPath: appPath,
      port,
      env: envVars
    })
  );
  assertCommandTree(syncResult, "Sync Laravel .env");
  return applyLaravelAppKeyFromSync(deploymentId, envVars, syncResult);
}

async function ensureLaravelPublicIndexForDomain(
  deploymentId: string,
  releaseId: string | undefined,
  appPath: string,
  domain?: BoundDomain | null
) {
  if (!domain) return false;
  if (!(await deploymentHasLaravelArtisan(appPath))) return false;
  if (await deploymentHasLaravelPublicIndex(appPath)) return false;
  const result = await runStep(deploymentId, releaseId, "BUILDING", "Create Laravel public entrypoint", () =>
    sysagent.deploymentEnsureLaravelPublicIndex({ rootPath: appPath })
  );
  assertCommandTree(result, "Create Laravel public entrypoint");
  await writeLog(deploymentId, releaseId, "BUILDING", "Created Laravel public entrypoint for domain routing", {
    domain: domain.name,
    appPath,
    result: result as Prisma.InputJsonObject
  }, "warn");
  return true;
}

async function prepareLaravelForStart(
  deploymentId: string,
  releaseId: string | undefined,
  appPath: string,
  port: number,
  envVars: Record<string, string>
) {
  await runStep(deploymentId, releaseId, "BUILDING", "Prepare Laravel runtime paths", () =>
    sysagent.deploymentRepairLaravelWritablePaths({ rootPath: appPath })
  );

  await runStep(deploymentId, releaseId, "BUILDING", "Clear Laravel config cache", () =>
    sysagent.deploymentBuild({
      rootPath: appPath,
      command: "php artisan config:clear",
      env: envVars
    })
  );

  if (!(await deploymentHasLaravelPublicIndex(appPath))) {
    await writeLog(deploymentId, releaseId, "BUILDING", "Skipped Laravel public storage link", {
      appPath,
      reason: "No public/index.php exists, so Laravel storage:link has no public web root target."
    }, "warn");
    return;
  }

  await runStep(deploymentId, releaseId, "BUILDING", "Link Laravel public storage", () =>
    sysagent.deploymentBuild({
      rootPath: appPath,
      command: "php artisan storage:link",
      env: envVars
    })
  ).catch(() => undefined);
}

async function autoRepairLaravelWritablePaths(deploymentId: string, releaseId: string | undefined, appPath: string, errorText: string) {
  if (!isLaravelWritablePathIssue(errorText)) return false;
  await writeLog(deploymentId, releaseId, "PREFLIGHT", "Laravel writable path issue detected", {
    rootPath: appPath,
    evidence: errorText.slice(0, 4000)
  }, "warn");
  const repairResult = await runStep(deploymentId, releaseId, "PREFLIGHT", "Repair Laravel writable paths", () =>
    sysagent.deploymentRepairLaravelWritablePaths({ rootPath: appPath })
  );
  assertLiveResult(repairResult, "Repair Laravel writable paths");
  return true;
}

function isPostgresEncodingMismatch(text: string) {
  const lower = text.toLowerCase();
  return lower.includes("client_encoding")
    && lower.includes("utf8mb4")
    && (lower.includes("postgres") || lower.includes("pgsql") || lower.includes("postgresconnector"));
}

async function autoRepairPostgresEncoding(deploymentId: string, releaseId: string | undefined, errorText: string, envVars: Record<string, string>) {
  if (!isPostgresEncodingMismatch(errorText)) return null;

  await writeLog(deploymentId, releaseId, "PREFLIGHT", "PostgreSQL charset mismatch detected", {
    evidence: errorText.slice(0, 4000),
    previousCharset: envVars.DB_CHARSET ?? null,
    previousCollation: envVars.DB_COLLATION ?? null
  }, "warn");

  const normalized = await normalizePostgresRuntimeEnv(deploymentId, envVars, true);
  return normalized.envVars;
}

async function shouldRunDatabaseMigration(
  deployment: { id: string; dbType?: "POSTGRESQL" | "MYSQL" | null; dbName?: string | null },
  releaseId: string | undefined,
  envVars: Record<string, string>
) {
  const explicitSkip = ["1", "true", "yes"].includes((envVars.SKIP_DATABASE_MIGRATIONS || envVars.SKIP_DB_MIGRATIONS || "").toLowerCase());
  if (explicitSkip) {
    await writeLog(deployment.id, releaseId, "MIGRATING", "Migration skipped by env flag", {
      SKIP_DATABASE_MIGRATIONS: envVars.SKIP_DATABASE_MIGRATIONS ?? null,
      SKIP_DB_MIGRATIONS: envVars.SKIP_DB_MIGRATIONS ?? null
    });
    return false;
  }

  const explicitRun = ["1", "true", "yes"].includes((envVars.RUN_DATABASE_MIGRATIONS || envVars.RUN_DB_MIGRATIONS || "").toLowerCase());
  if (explicitRun) return true;

  if (!deployment.dbType || !deployment.dbName) return true;

  try {
    const tables = await sysagent.databaseTables({
      engine: deployment.dbType,
      database: deployment.dbName
    }) as { tables?: string[]; result?: unknown };
    const tableCount = tables.tables?.length ?? 0;
    if (tableCount > 0) {
      await writeLog(deployment.id, releaseId, "MIGRATING", "Migration skipped for existing selected database", {
        dbType: deployment.dbType,
        dbName: deployment.dbName,
        tableCount,
        reason: "Selected database already has tables. Add RUN_DATABASE_MIGRATIONS=true to force migrations."
      });
      return false;
    }
  } catch (error) {
    await writeLog(deployment.id, releaseId, "MIGRATING", "Could not inspect selected database before migration", {
      dbType: deployment.dbType ?? null,
      dbName: deployment.dbName ?? null,
      warning: error instanceof Error ? error.message : String(error)
    }, "warn");
  }

  return true;
}

async function githubCloneToken(sourceProvider: string, gitUrl: string | null, accountId?: string | null) {
  if (sourceProvider !== "GITHUB" || !githubHttpsRepositoryUrl(gitUrl)) return null;
  if (accountId) {
    const accountToken = await getSecret(accountGithubTokenSecretRef(accountId));
    if (accountToken) return accountToken;
  }
  return getSecret(githubTokenSecretRef());
}

async function resolveEnvVars(env: { key: string; value: string | null; secretRef: string | null }[]): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  await Promise.all(
    env.map(async (v) => {
      if (v.value !== null && v.value !== undefined) {
        resolved[v.key] = v.value;
      } else if (v.secretRef) {
        const secret = await getSecret(v.secretRef);
        if (secret !== null) resolved[v.key] = secret;
      }
    })
  );
  return resolved;
}

async function buildDatabaseRuntimeEnv(
  deployment: { id: string; dbType?: "POSTGRESQL" | "MYSQL" | null; dbName?: string | null; dbUser?: string | null; dbPasswordSecretRef?: string | null },
  envVars: Record<string, string>,
  options?: { forcePasswordRotate?: boolean; releaseId?: string }
) {
  const selectedEngine = await normalizeSelectedDatabaseEngineEnv(deployment, envVars);
  const nextEnv = { ...selectedEngine.envVars };
  let changed = selectedEngine.changed;

  if (!deployment.dbType || !deployment.dbName || !deployment.dbUser) return { envVars: nextEnv, changed };

  await stripStaleDatabaseEnvFromPanel(deployment.id);
  delete nextEnv.DB_PASSWORD;
  delete nextEnv.DATABASE_URL;
  changed = true;

  const secretRef = deployment.dbPasswordSecretRef ?? `deployment:${deployment.id}:database-password`;
  let password = options?.forcePasswordRotate ? null : await getSecret(secretRef);
  const protectedUsers = new Set(["root", "mysql", "mariadb.sys", "postgres"]);
  if (!protectedUsers.has(deployment.dbUser)) {
    let provision = (await sysagent.provisionDatabase({
      engine: deployment.dbType,
      database: deployment.dbName,
      username: deployment.dbUser,
      password: password ?? undefined
    })) as DatabaseProvisionResponse;
    assertCommandTree(provision.result, "Database provision/grant");

    const verifyOk =
      provision.result?.verifyLocal?.returncode === 0 || provision.result?.verifyTcp?.returncode === 0;
    if (!verifyOk) {
      await writeLog(deployment.id, options?.releaseId, "PREFLIGHT", "Database credential verify failed; rotating password", {
        dbUser: deployment.dbUser,
        dbName: deployment.dbName
      }, "warn");
      const rotated = (await sysagent.databasePassword({
        engine: deployment.dbType,
        username: deployment.dbUser
      })) as { password?: string };
      password = rotated.password ?? null;
      provision = (await sysagent.provisionDatabase({
        engine: deployment.dbType,
        database: deployment.dbName,
        username: deployment.dbUser,
        password: password ?? undefined
      })) as DatabaseProvisionResponse;
      assertCommandTree(provision.result, "Database reprovision after password rotate");
    }

    if (provision.password) {
      password = provision.password;
    }
    if (password) {
      await putSecret({
        ref: secretRef,
        value: password,
        kind: "DATABASE_PASSWORD",
        label: `${deployment.dbUser}@${deployment.dbName}`,
        metadata: { deploymentId: deployment.id, engine: deployment.dbType, database: deployment.dbName, username: deployment.dbUser }
      });
      if (deployment.dbPasswordSecretRef !== secretRef) {
        await prisma.deployment.update({
          where: { id: deployment.id },
          data: { dbPasswordSecretRef: secretRef }
        });
      }
    }
  }
  if (deployment.dbType === "MYSQL") {
    const host = nextEnv.DB_HOST || "localhost";
    const port = nextEnv.DB_PORT || "3306";
    const desiredUrl = password !== null
      ? `mysql://${encodeURIComponent(deployment.dbUser)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(deployment.dbName)}`
      : null;
    const updates: Record<string, string> = {
      DB_CONNECTION: "mysql",
      DB_HOST: host,
      DB_PORT: port,
      DB_DATABASE: deployment.dbName,
      DB_USERNAME: deployment.dbUser,
      DB_CHARSET: "utf8mb4",
      DB_COLLATION: "utf8mb4_unicode_ci"
    };
    for (const [key, value] of Object.entries(updates)) {
      if (nextEnv[key] !== value) {
        nextEnv[key] = value;
        changed = true;
      }
    }
    if (desiredUrl && nextEnv.DATABASE_URL !== desiredUrl) {
      nextEnv.DATABASE_URL = desiredUrl;
      changed = true;
    }
    if (password !== null && nextEnv.DB_PASSWORD !== password) {
      nextEnv.DB_PASSWORD = password;
      changed = true;
    }
    return { envVars: nextEnv, changed };
  }

  const host = nextEnv.DB_HOST || "127.0.0.1";
  const port = nextEnv.DB_PORT || "5432";
  const desiredUrl = password !== null
    ? `postgresql://${encodeURIComponent(deployment.dbUser)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(deployment.dbName)}`
    : null;
  const updates: Record<string, string> = {
    DB_CONNECTION: "pgsql",
    DB_HOST: host,
    DB_PORT: port,
    DB_DATABASE: deployment.dbName,
    DB_USERNAME: deployment.dbUser,
    DB_CHARSET: "utf8"
  };
  for (const [key, value] of Object.entries(updates)) {
    if (nextEnv[key] !== value) {
      nextEnv[key] = value;
      changed = true;
    }
  }
  if ((nextEnv.DB_COLLATION || "") !== "") {
    nextEnv.DB_COLLATION = "";
    changed = true;
  }
  if (desiredUrl && nextEnv.DATABASE_URL !== desiredUrl) {
    nextEnv.DATABASE_URL = desiredUrl;
    changed = true;
  }
  if (password !== null && nextEnv.DB_PASSWORD !== password) {
    nextEnv.DB_PASSWORD = password;
    changed = true;
  }
  return { envVars: nextEnv, changed };
}

function enrichDeployBuildError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const enriched = appendFrontendModuleNotFoundHint(message);
  if (enriched === message) return error instanceof Error ? error : new Error(message);
  return new Error(enriched);
}

function assertCommandTree(result: unknown, label: string) {
  if (!result || typeof result !== "object") return;
  const value = result as { dryRun?: boolean; returncode?: number; stderr?: string; reason?: string; command?: unknown };
  if (Array.isArray(value.command) || typeof value.returncode === "number" || value.dryRun !== undefined) {
    try {
      assertLiveResult(value, label);
    } catch (error) {
      throw enrichDeployBuildError(error);
    }
    return;
  }
  for (const [key, child] of Object.entries(result)) {
    if (child === null || key === "path") continue;
    assertCommandTree(child, `${label} ${key}`);
  }
}

function nodeDependencyRepairCommand(packageManager: DeploymentPackageManager | null) {
  if (packageManager === "PNPM") return "pnpm install --prod=false";
  if (packageManager === "YARN") return "yarn install --production=false";
  return "npm install --include=dev --production=false";
}

function nextTurbopackBuildFailure(text: string) {
  const lower = text.toLowerCase();
  return lower.includes("next.js")
    && lower.includes("turbopack")
    && (lower.includes("exit code 1") || lower.includes("build failed") || lower.includes("creating an optimized production build"));
}

function nextWebpackBuildCommand(command: string | null | undefined) {
  const rendered = command?.trim();
  if (!rendered || rendered.includes("--webpack")) return null;
  if (/\bnext\s+build\b/.test(rendered)) {
    return rendered.replace(/\bnext\s+build\b/, "next build --webpack");
  }
  if (/\b(?:npm|pnpm)\s+run\s+build\b/.test(rendered) || /\byarn\s+build\b/.test(rendered)) {
    return `${rendered} -- --webpack`;
  }
  return null;
}

function commandWithManagedNodeHeap(command: string | null | undefined, heapMb: number) {
  const rendered = command?.trim();
  if (!rendered) return rendered;
  return rendered.replace(/--max-old-space-size=\d+/g, `--max-old-space-size=${Math.max(512, Math.floor(heapMb))}`);
}

async function capPackageJsonNodeHeap(appPath: string, heapMb: number) {
  const packageJsonPath = path.join(appPath, "package.json");
  const raw = await fs.readFile(packageJsonPath, "utf8").catch(() => null);
  if (!raw) return null;

  let pkg: { scripts?: Record<string, string> };
  try {
    pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
  } catch {
    return null;
  }

  const scripts = pkg.scripts ?? {};
  const changedScripts: Record<string, { before: string; after: string }> = {};
  for (const [name, script] of Object.entries(scripts)) {
    const next = commandWithManagedNodeHeap(script, heapMb);
    if (next && next !== script) {
      scripts[name] = next;
      changedScripts[name] = { before: script, after: next };
    }
  }

  if (Object.keys(changedScripts).length === 0) return null;
  pkg.scripts = scripts;
  await fs.writeFile(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  return { packageJsonPath, changedScripts, nodeHeapMb: Math.max(512, Math.floor(heapMb)) };
}

function transformNextMiddlewareToProxy(content: string) {
  return content
    .replace(/\bfunction\s+middleware\b/g, "function proxy")
    .replace(/\bconst\s+middleware\b/g, "const proxy")
    .replace(/\blet\s+middleware\b/g, "let proxy")
    .replace(/\bvar\s+middleware\b/g, "var proxy")
    .replace(/\bmiddleware\s+as\s+default\b/g, "proxy as default")
    .replace(/\bmiddleware\s+as\s+middleware\b/g, "proxy as proxy")
    .replace(/\bmiddleware\s*\}/g, "proxy }")
    .replace(/\bmiddleware\s*,/g, "proxy,");
}

async function repairNextMiddlewareProxyConvention(appPath: string) {
  const extensions = ["ts", "tsx", "js", "jsx", "mjs", "cjs"];
  const roots = [appPath, path.join(appPath, "src")];
  const backupRoot = path.join(appPath, ".panel", "next-middleware-backups");
  const repaired = [];
  await fs.mkdir(backupRoot, { recursive: true });

  for (const root of roots) {
    for (const extension of extensions) {
      const middlewarePath = path.join(root, `middleware.${extension}`);
      const proxyPath = path.join(root, `proxy.${extension}`);
      try {
        await fs.access(middlewarePath);
      } catch {
        continue;
      }

      const content = await fs.readFile(middlewarePath, "utf8");
      let proxyCreated = false;
      try {
        await fs.access(proxyPath);
      } catch {
        await fs.writeFile(proxyPath, transformNextMiddlewareToProxy(content), "utf8");
        proxyCreated = true;
      }

      const relative = path.relative(appPath, middlewarePath).replace(/[\\/]/g, "__");
      const backupPath = path.join(backupRoot, `${relative}.${Date.now()}`);
      await fs.rename(middlewarePath, backupPath);
      repaired.push({ middlewarePath, proxyPath, backupPath, proxyCreated });
    }
  }

  return repaired;
}

async function ensureNodeLowMemoryBuildEnv(deploymentId: string, releaseId: string | undefined, envVars: Record<string, string>) {
  const current = envVars.NODE_OPTIONS ?? "";
  let value = current;
  let changed = false;
  if (!value.includes("--max-old-space-size=")) {
    value = [value, "--max-old-space-size=512"].filter(Boolean).join(" ").trim();
    await prisma.deploymentEnvVar.upsert({
      where: { deploymentId_key: { deploymentId, key: "NODE_OPTIONS" } },
      update: { value, isSecret: false, secretRef: null },
      create: { deploymentId, key: "NODE_OPTIONS", value, isSecret: false, secretRef: null }
    });
    changed = true;
  }
  const nextEnv = {
    ...envVars,
    NODE_OPTIONS: value || envVars.NODE_OPTIONS,
    // Next.js derives its default build worker count from this CI variable.
    // Setting it to 2 makes Next use 1 worker, which prevents small VPS builds
    // from spawning enough parallel workers to get SIGTERM/143 from memory pressure.
    CIRCLE_NODE_TOTAL: "2"
  };
  if (envVars.CIRCLE_NODE_TOTAL !== "2") changed = true;
  if (changed) await writeLog(deploymentId, releaseId, "BUILDING", "Applied low-memory Node build env after SIGTERM", {
    key: "NODE_OPTIONS",
    value: nextEnv.NODE_OPTIONS,
    CIRCLE_NODE_TOTAL: nextEnv.CIRCLE_NODE_TOTAL,
    reason: "Node build exited with SIGTERM/143, usually from memory pressure on small VPS instances. Next.js will retry with a single build worker."
  }, "warn");
  return { envVars: nextEnv, changed };
}

function currentNextWorkers(envVars: Record<string, string>, budget: DeployResourceBudget) {
  const circleTotal = Number(envVars.CIRCLE_NODE_TOTAL || 0);
  if (circleTotal > 1) return Math.max(1, circleTotal - 1);
  return Math.max(1, budget.summary.nextWorkers);
}

function nodeBuildEnvWithWorkers(envVars: Record<string, string>, workers: number) {
  return {
    ...envVars,
    CIRCLE_NODE_TOTAL: String(Math.max(1, workers) + 1)
  };
}

function isNodePackageManager(packageManager: DeploymentPackageManager | null) {
  return packageManager === "NPM" || packageManager === "PNPM" || packageManager === "YARN";
}

type JsPackageManager = "NPM" | "PNPM" | "YARN";

type LaravelFrontendAssets = {
  hasPackageJson: boolean;
  hasFrontendMarkers: boolean;
  hasBuiltAssets: boolean;
  packageManager: JsPackageManager;
  installCommand: string;
  buildCommand: string | null;
  evidence: string[];
};

function jsPackageManagerForFiles(files: Set<string>): JsPackageManager {
  if (files.has("pnpm-lock.yaml")) return "PNPM";
  if (files.has("yarn.lock")) return "YARN";
  return "NPM";
}

function jsInstallCommand(packageManager: JsPackageManager) {
  if (packageManager === "PNPM") return "pnpm install --prod=false";
  if (packageManager === "YARN") return "yarn install --production=false";
  return "npm install --include=dev --production=false";
}

function jsRunCommand(packageManager: JsPackageManager, script: string) {
  if (packageManager === "PNPM") return `pnpm run ${script}`;
  if (packageManager === "YARN") return `yarn ${script}`;
  return `npm run ${script}`;
}

async function pathExists(filePath: string) {
  return fs.access(filePath).then(() => true).catch(() => false);
}

async function inspectLaravelFrontendAssets(appPath: string, publicDirectory: string | null | undefined): Promise<LaravelFrontendAssets> {
  const files = new Set<string>();
  const rootEntries = await fs.readdir(appPath).catch(() => []);
  for (const entry of rootEntries) files.add(entry.toLowerCase());
  const packageManager = jsPackageManagerForFiles(files);
  const packageJsonText = await fs.readFile(path.join(appPath, "package.json"), "utf8").catch(() => null);
  if (!packageJsonText) {
    return {
      hasPackageJson: false,
      hasFrontendMarkers: false,
      hasBuiltAssets: false,
      packageManager,
      installCommand: jsInstallCommand(packageManager),
      buildCommand: null,
      evidence: ["package.json not found"]
    };
  }

  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  try {
    pkg = JSON.parse(packageJsonText) as typeof pkg;
  } catch {
    pkg = {};
  }
  const scripts = pkg.scripts ?? {};
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const publicRoot = path.join(appPath, publicDirectory || "public");
  const viteConfig = files.has("vite.config.js") || files.has("vite.config.ts") || files.has("vite.config.mjs") || files.has("vite.config.cjs");
  const mixConfig = files.has("webpack.mix.js") || files.has("webpack.mix.cjs");
  const hasFrontendMarkers = Boolean(
    viteConfig
    || mixConfig
    || deps.vite
    || deps["laravel-vite-plugin"]
    || deps["laravel-mix"]
    || scripts.build
    || scripts.production
    || scripts.prod
  );
  const hasBuiltAssets = await pathExists(path.join(publicRoot, "build", "manifest.json"))
    || await pathExists(path.join(publicRoot, "mix-manifest.json"))
    || await pathExists(path.join(publicRoot, "admin", "assets", "css"))
    || await pathExists(path.join(publicRoot, "css"))
    || await pathExists(path.join(publicRoot, "js"));
  const buildScript = scripts.build ? "build" : scripts.production ? "production" : scripts.prod ? "prod" : null;
  return {
    hasPackageJson: true,
    hasFrontendMarkers,
    hasBuiltAssets,
    packageManager,
    installCommand: jsInstallCommand(packageManager),
    buildCommand: buildScript ? jsRunCommand(packageManager, buildScript) : null,
    evidence: [
      `packageManager=${packageManager}`,
      `vite=${Boolean(viteConfig || deps.vite || deps["laravel-vite-plugin"])}`,
      `mix=${Boolean(mixConfig || deps["laravel-mix"])}`,
      `builtAssets=${hasBuiltAssets}`,
      `buildCommand=${buildScript ?? "none"}`
    ]
  };
}

function laravelFrontendMissingSourceHint(text: string, appPath: string) {
  const match = text.match(/Can't resolve ['"]([^'"]+)['"] in ['"]([^'"]+)['"]/i);
  if (!match && !/module not found/i.test(text)) return null;
  const importPath = match?.[1] ?? "a referenced frontend source file";
  const fromDirectory = match?.[2] ? path.relative(appPath, match[2]) || "." : "the frontend source tree";
  return `Laravel Mix/Vite/webpack cannot find source file ${importPath} under ${fromDirectory}. Add the missing file to Git, fix the import path/case, or commit pre-built public assets (mix-manifest.json / public/build) and redeploy. The VPS cannot create missing application source files automatically.`;
}

async function ensureLaravelFrontendAssets(
  deploymentId: string,
  releaseId: string | undefined,
  appPath: string,
  publicDirectory: string | null | undefined,
  envVars: Record<string, string>,
  existingBuildCommand: string | null | undefined
) {
  const assets = await inspectLaravelFrontendAssets(appPath, publicDirectory);
  if (!assets.hasPackageJson || !assets.hasFrontendMarkers) return;
  if (assets.hasBuiltAssets && !assets.buildCommand && !existingBuildCommand) return;
  const deferBuild = Boolean(existingBuildCommand);
  if (!assets.buildCommand && !deferBuild) {
    await writeLog(deploymentId, releaseId, "BUILDING", "Laravel frontend assets may be missing but no build script exists", {
      evidence: assets.evidence
    }, "warn");
    return;
  }

  await assertRuntimeToolsInstalled(deploymentId, releaseId, {
    framework: "NODEJS",
    packageManager: assets.packageManager,
    runtime: "NODE",
    processManager: "PM2",
    installCommand: assets.installCommand,
    buildCommand: assets.buildCommand,
    startCommand: null
  });

  const installResult = await runStep(deploymentId, releaseId, "INSTALLING", "Laravel frontend dependency install", () =>
    sysagent.deploymentInstall({
      rootPath: appPath,
      command: assets.installCommand,
      packageManager: assets.packageManager,
      env: envVars
    })
  );
  assertCommandTree(installResult, "Laravel frontend dependency install");

  if (deferBuild) {
    await writeLog(deploymentId, releaseId, "BUILDING", "Laravel frontend dependencies ready; asset build deferred to deployment build command", {
      buildCommand: existingBuildCommand,
      evidence: assets.evidence
    });
    return;
  }

  const runFrontendBuild = () => runStep(deploymentId, releaseId, "BUILDING", "Laravel frontend asset build", () =>
    sysagent.deploymentBuild({
      rootPath: appPath,
      command: assets.buildCommand!,
      env: envVars
    })
  );
  let buildResult = await runFrontendBuild();
  try {
    assertCommandTree(buildResult, "Laravel frontend asset build");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const afterFailure = await inspectLaravelFrontendAssets(appPath, publicDirectory);
    if (afterFailure.hasBuiltAssets) {
      await writeLog(deploymentId, releaseId, "BUILDING", "Laravel frontend build reported errors but public assets exist; continuing deploy", {
        warning: detail.slice(0, 2000),
        evidence: afterFailure.evidence
      }, "warn");
      return;
    }
    const missingSourceHint = laravelFrontendMissingSourceHint(detail, appPath);
    if (missingSourceHint) throw new Error(`${detail}\n\n${missingSourceHint}`);
    if (!nodePackageBinaryMissing(detail)) throw error;
    await writeLog(deploymentId, releaseId, "BUILDING", "Laravel frontend build binary missing; reinstalling dev dependencies", {
      packageManager: assets.packageManager,
      evidence: detail.slice(0, 2000)
    }, "warn");
    const repairInstall = await runStep(deploymentId, releaseId, "INSTALLING", "Repair Laravel frontend dependencies", () =>
      sysagent.deploymentInstall({
        rootPath: appPath,
        command: nodeDependencyRepairCommand(assets.packageManager),
        packageManager: assets.packageManager,
        env: envVars
      })
    );
    assertCommandTree(repairInstall, "Repair Laravel frontend dependencies");
    buildResult = await runFrontendBuild();
    try {
      assertCommandTree(buildResult, "Laravel frontend asset build retry");
    } catch (retryError) {
      const retryDetail = retryError instanceof Error ? retryError.message : String(retryError);
      const afterRetry = await inspectLaravelFrontendAssets(appPath, publicDirectory);
      if (afterRetry.hasBuiltAssets) {
        await writeLog(deploymentId, releaseId, "BUILDING", "Laravel frontend build retry reported errors but public assets exist; continuing deploy", {
          warning: retryDetail.slice(0, 2000),
          evidence: afterRetry.evidence
        }, "warn");
        return;
      }
      const retryMissingSourceHint = laravelFrontendMissingSourceHint(retryDetail, appPath);
      if (retryMissingSourceHint) throw new Error(`${retryDetail}\n\n${retryMissingSourceHint}`);
      throw retryError;
    }
  }

  const after = await inspectLaravelFrontendAssets(appPath, publicDirectory);
  await writeLog(deploymentId, releaseId, "BUILDING", after.hasBuiltAssets ? "Laravel frontend assets ready" : "Laravel frontend build completed but assets were not detected", {
    evidence: after.evidence
  }, after.hasBuiltAssets ? "info" : "warn");
}

async function processLifecycleAction(action: string, deploymentId: string, releaseId: string | undefined) {
  let deployment = await prisma.deployment.findUniqueOrThrow({ where: { id: deploymentId }, include: deploymentWorkerInclude });
  const processAction = action === "redeploy" || action === "deploy" ? "start" : action;

  if (processAction === "stop" && !deploymentManualStopRequested(deployment.processConfig)) {
    await writeLog(deployment.id, releaseId, "STARTING", "Stale stop job skipped because deployment was resumed", {}, "warn");
    return { status: deployment.status, healthStatus: deployment.healthStatus, skipped: true };
  }

  try {
    await runStepWithSysagentConnectionRepair(deployment.id, releaseId, "PREFLIGHT", "Sysagent live command preflight", () =>
      assertSysagentLiveCommandsEnabled(deployment.id, releaseId)
    );

    if (action !== "stop") {
      deployment = await ensureManagedDeploymentPort(deployment, releaseId);
    }
    if (processAction !== "stop") {
      await assertRuntimeToolsInstalled(deployment.id, releaseId, {
        framework: deployment.framework,
        packageManager: deployment.packageManager,
        runtime: deployment.runtime,
        processManager: deployment.processManager,
        installCommand: deployment.installCommand,
        buildCommand: deployment.buildCommand,
        startCommand: deployment.startCommand
      });
    }

    const envVars = await resolveEnvVars(deployment.env);
    const lifecycleRootPath = deploymentArtifactRootPath(deployment);
    let appPath = deploymentAppPath(lifecycleRootPath, deployment.rootDirectory);
    ({ deployment, appPath } = await reconcileDeploymentRootDirectory(deployment, releaseId, appPath, lifecycleRootPath));
    ({ deployment, appPath } = await reconcileLaravelRootDirectory(deployment, releaseId, appPath));
    deployment = await reconcilePythonStartCommand(deployment, releaseId, appPath);
    if (processAction !== "stop") {
      await assertDeploymentNotManuallyStopped(deployment.id);
      await quarantineParentNodeLockfilesForRelease(deployment.id, releaseId, deployment.framework, appPath, deployment.rootPath);
      await assertNextProductionBuildReady(deployment.id, releaseId, deployment.framework, appPath);
    }
    const processManager = deployment.processManager ?? defaultProcessManagerByFramework[deployment.framework];
    const domain = processAction === "stop" ? deploymentDomain(deployment) : await deploymentValidationDomain(deployment, releaseId);
    const routeDomains = deploymentRouteDomains(deployment);
    const lifecycleDomainWarnings: string[] = [];
    const runtimeEnvVars = deploymentRuntimeEnvWithPublicUrl(envVars, domain, routeDomains, deployment.framework, false, deployment.port);

    if (processAction !== "stop" && domain && await deploymentRunsLaravel(deployment.framework, appPath)) {
      await ensureLaravelPublicIndexForDomain(deployment.id, releaseId, appPath, domain);
    }

    const lifecycleBackendOnlyLaravel = Boolean(
      processAction !== "stop"
      && domain
      && await deploymentRunsLaravel(deployment.framework, appPath)
      && !(await deploymentHasLaravelPublicIndex(appPath))
    );
    if (processAction !== "stop" && domain && lifecycleBackendOnlyLaravel && await staticRootHasIndex(deploymentFallbackRootPath(domain))) {
      const result = await runDeploymentDomainTask(deployment.id, releaseId, domain.name, "backend-only public route", () => publishPublicHtmlNginxVhost(domain));
      if (!result.ok) lifecycleDomainWarnings.push(result.warning);
    } else if (processAction !== "stop" && domain && lifecycleBackendOnlyLaravel) {
      const retireResult = await retireStaleBackendOnlyPublicRoute(deployment.id, releaseId, domain);
      await writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", "Skipped public route for backend-only Laravel deployment", {
        domain: domain.name,
        appPath,
        retire: retireResult as Prisma.InputJsonValue,
        reason: "No public/index.php exists and public_html has no index file. The Laravel process can still run as backend-only/worker-safe."
      }, "warn");
    }
    if (processAction !== "stop" && routeDomains.length > 0 && !lifecycleBackendOnlyLaravel) {
      await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "Link deployment domains", async () =>
        Promise.all(routeDomains.map((routeDomain) =>
          runDeploymentDomainTask(deployment.id, releaseId, routeDomain.name, "domain binding", () => ensureParentDomainDeploymentProxy(deployment.id, routeDomain)).then((result) => ({
            domain: routeDomain.name,
            domainId: routeDomain.id,
            fallbackRootPath: deploymentFallbackRootPath(routeDomain),
            skipped: !result.ok
          }))
        ))
      );
      for (const routeDomain of routeDomains) {
        const result = await runDeploymentDomainTask(deployment.id, releaseId, routeDomain.name, "domain proxy", async () => {
          const httpsReady = await deploymentHttpsReady(routeDomain);
          if (deploymentWantsSsl(routeDomain) && !httpsReady) throw new Error("HTTPS certificate is not ready; existing domain route is unchanged and scheduled SSL renewal remains enabled.");
          return publishDeploymentNginxRoute(
            deployment.id,
            releaseId,
            { ...deployment, rootPath: appPath },
            routeDomain,
            httpsReady,
            `Nginx proxy config for ${routeDomain.name}`
          );
        });
        if (!result.ok) lifecycleDomainWarnings.push(result.warning);
      }
    }

    if (deployment.framework === "LARAVEL" && processAction !== "stop") {
      await gracefulLaravelWorkerReload(deployment, releaseId, appPath, runtimeEnvVars);
    }
    if (deployment.framework === "PYTHON" && processAction !== "stop") {
      await ensurePythonVenvRuntime(deployment.id, releaseId, appPath, renderStartCommand(deployment));
    }
    const runtimePolicy = normalizeDeploymentResourcePolicy(deployment.processConfig);
    const runtimeResourceLimits = deploymentRuntimeResourceLimits(deployment.processConfig);

    // Prevent EADDRINUSE: stop any orphan process occupying the port before start/restart
    if (processAction !== "stop") {
      try {
        const portConflict = await livePortConflict(deployment.port, deployment);
        if (portConflict) {
          await writeLog(deployment.id, releaseId, "STARTING", "Stopping existing process on port before lifecycle action", {
            port: deployment.port,
            action: processAction,
            reason: portConflict
          }, "warn");
          await runStep(deployment.id, releaseId, "STARTING", "Pre-lifecycle process stop", () =>
            sysagent.deploymentProcess({
              deploymentId: deployment.id,
              name: deployment.slug,
              rootPath: appPath,
              action: "stop",
              processManager,
              startCommand: renderStartCommand(deployment),
              port: deployment.port,
              env: runtimeEnvVars,
              logDir: deploymentLogDir(deployment.slug),
              framework: deployment.framework
            })
          );
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      } catch (stopError) {
        await writeLog(deployment.id, releaseId, "STARTING", "Pre-lifecycle process stop skipped", {
          error: stopError instanceof Error ? stopError.message : String(stopError)
        }, "warn");
      }
    }

    const result = await runLiveDeploymentProcess(
      deployment.id,
      releaseId,
      `${action} process`,
      {
        deploymentId: deployment.id,
        name: deployment.slug,
        rootPath: appPath,
        action: processAction,
        processManager,
        startCommand: deployment.framework === "LARAVEL"
          ? laravelMainStartCommand(deployment, runtimeEnvVars, renderStartCommand(deployment))
          : renderStartCommand(deployment),
        port: deployment.port,
        env: runtimeEnvVars,
        logDir: deploymentLogDir(deployment.slug),
        framework: deployment.framework,
        resourceLimits: runtimeResourceLimits,
        restartDelayMs: runtimePolicy.restartDelayMs,
        strictHealth: runtimePolicy.healthStrict
      }
    );
    assertLiveResult(result, `${action} process`);

    if (deployment.framework === "LARAVEL") {
      const config = laravelWorkerConfig(deploymentProcessConfig(deployment.processConfig).laravelWorkers);
      const desiredWorkers = processAction === "stop" || !config.enabled ? 0 : Math.min(config.desiredWorkers, runtimePolicy.workersMax);
      const workerResult = await runStep(deployment.id, releaseId, "STARTING", `Laravel queue workers ${desiredWorkers > 0 ? "apply" : "stop"}`, () =>
        sysagent.deploymentLaravelWorkers({
          name: laravelWorkerProgramName(deployment.slug),
          rootPath: appPath,
          action: desiredWorkers > 0 ? "apply" : "stop",
          desiredWorkers,
          queueCommand: config.queueCommand,
          env: runtimeEnvVars,
          logDir: deploymentLogDir(deployment.slug),
          resourceLimits: runtimeResourceLimits
        })
      );
      const runningWorkers = (workerResult as { runningWorkers?: number; status?: { running?: number } }).runningWorkers ?? (workerResult as { status?: { running?: number } }).status?.running ?? 0;
      await prisma.deployment.update({
        where: { id: deployment.id },
        data: {
          processConfig: {
            ...deploymentProcessConfig(deployment.processConfig),
            laravelWorkers: {
              ...config,
              desiredWorkers,
              currentWorkers: runningWorkers,
              lastScaledAt: new Date().toISOString(),
              lastScaleReason: `${action} lifecycle`
            }
          } as Prisma.InputJsonValue
        }
      });
      await applyLaravelManagedProcesses(
        deployment,
        releaseId,
        appPath,
        runtimeEnvVars,
        processAction === "stop" ? "stop" : "apply"
      );
    }

    if (processAction === "stop") {
      await prisma.deployment.update({ where: { id: deployment.id }, data: { status: "STOPPED", healthStatus: "DOWN", lastHealthCheckAt: new Date() } });
      if (domain) {
        await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "Public HTML fallback config", async () =>
          publishPublicHtmlNginxVhost(domain)
        );
      }
      return { result, status: "STOPPED", healthStatus: "DOWN" };
    }

    const { health, outcome: healthOutcome } = await runHealthCheckWithGuardianRecovery(
      deployment,
      releaseId,
      appPath,
      envVars,
      processManager,
      `${action} health check`
    );

    const publicRouteWarning = await optionalPublicRouteWarning(deployment.id, releaseId, `${action} public website check`, { ...deployment, domain }, appPath, envVars, processManager, routeDomains);
    if (publicRouteWarning) {
      await writeLog(deployment.id, releaseId, "HEALTH_CHECK", `${action} public website check warning; process remains running`, {
        warning: publicRouteWarning,
        appPath
      }, "warn");
    }

    const healthStatus = publicRouteWarning || lifecycleDomainWarnings.length || healthOutcome.degraded ? "DEGRADED" : "HEALTHY";
    await prisma.deployment.update({ where: { id: deployment.id }, data: { status: "RUNNING", healthStatus, lastHealthCheckAt: new Date() } });
    return { result, health, status: "RUNNING", healthStatus, publicRouteWarning };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown lifecycle error";
    const manuallyStopped = isManualDeploymentStopError(error) || await deploymentIsManuallyStopped(deployment.id);
    const nextStatus = processAction === "stop" || manuallyStopped ? "STOPPED" : "FAILED";
    const nextHealth = "DOWN";
    await prisma.deployment.update({
      where: { id: deployment.id },
      data: { status: nextStatus, healthStatus: nextHealth, lastHealthCheckAt: new Date() }
    });
    await writeLog(deployment.id, releaseId, "FAILED", `${action} failed`, { error: message }, "error");
    throw error;
  }
}

async function processDeploy(action: string, deploymentId: string, releaseId: string | undefined): Promise<Record<string, unknown>> {
  const startedAt = new Date();
  let deployment = await prisma.deployment.findUniqueOrThrow({ where: { id: deploymentId }, include: deploymentWorkerInclude });
  const initialDeploymentStatus = deployment.status;
  const initialHealthStatus = deployment.healthStatus;
  if (deploymentManualStopRequested(deployment.processConfig)) {
    await cancelReleaseForManualStop(deployment.id, releaseId, startedAt);
    await writeLog(deployment.id, releaseId, "STARTING", "Deploy skipped because the deployment is manually stopped", {
      status: deployment.status
    }, "warn");
    return { dryRun: false, completed: false, cancelled: true, status: "STOPPED", healthStatus: "DOWN" };
  }
  const release = releaseId ? await prisma.deploymentRelease.findUnique({ where: { id: releaseId } }) : null;
  if (release?.status === "CANCELLED") return { cancelled: true, completed: false };
  let artifactRootPath: string | null = null;
  let runtimeSwitchStarted = false;
  if (action !== "rollback") {
    await resetBuildLogs(deployment.id);
  }
  await markRelease(releaseId, "RUNNING", startedAt);
  await prisma.deployment.update({ where: { id: deployment.id }, data: { status: "DEPLOYING" } });

  try {
    deployment = await ensureManagedDeploymentPort(deployment, releaseId);
    await runStep(deployment.id, releaseId, "PREFLIGHT", "Preflight", async () => ({
      rootPath: deployment.rootPath,
      port: deployment.port,
      sourceProvider: deployment.sourceProvider,
      envCount: deployment.env.length
    }));
    await runStepWithSysagentConnectionRepair(deployment.id, releaseId, "PREFLIGHT", "Sysagent live command preflight", () =>
      assertSysagentLiveCommandsEnabled(deployment.id, releaseId)
    );
    if (env.DEPLOY_WEB_RUNTIME_OPTIMIZATION_ENABLED) {
      await runStep(deployment.id, releaseId, "PREFLIGHT", "Server web runtime optimization", () =>
        sysagent.ensureWebRuntimeOptimizations()
      );
    }
    let rollbackArtifactPath = action === "rollback" && release?.artifactPath ? release.artifactPath : null;
    if (rollbackArtifactPath && !await releaseArtifactPathExists(rollbackArtifactPath, deployment.framework, deployment.rootDirectory)) {
      await writeLog(deployment.id, releaseId, "ROLLBACK", "Rollback release artifact is missing; falling back to source rebuild when possible", {
        artifactRootPath: rollbackArtifactPath,
        commitSha: release?.commitSha ?? null
      }, "warn");
      await prisma.deploymentRelease.updateMany({
        where: { id: releaseId, deploymentId: deployment.id },
        data: { artifactPath: null }
      });
      rollbackArtifactPath = null;
    }
    const usingRollbackArtifact = Boolean(rollbackArtifactPath);
    const shouldUseAtomicArtifact = !rollbackArtifactPath && deploymentUsesAtomicArtifact(deployment);
    let workingRootPath = rollbackArtifactPath || (shouldUseAtomicArtifact ? deploymentReleaseRootPath(deployment, releaseId) : deployment.rootPath);
    artifactRootPath = workingRootPath !== deployment.rootPath ? workingRootPath : null;
    if (artifactRootPath) {
      await writeLog(deployment.id, releaseId, "PREFLIGHT", "Using isolated release artifact directory", {
        sourceRootPath: deployment.rootPath,
        artifactRootPath,
        reason: rollbackArtifactPath ? "Rollback release has a built artifact path" : "Next/Node PM2 deployments build outside the active runtime directory"
      });
    }

    let deployBudget = await prepareDeployResourceBudget(deployment.id, releaseId, workingRootPath);

    if ((deployment.gitUrl || action === "pull") && !rollbackArtifactPath) {
      await assertDeploymentNotManuallyStopped(deployment.id);
      const gitToken = await githubCloneToken(deployment.sourceProvider, deployment.gitUrl, deployment.accountId);
      const transportGitUrl = gitToken ? githubHttpsRepositoryUrl(deployment.gitUrl) ?? deployment.gitUrl : deployment.gitUrl;
      if (transportGitUrl !== deployment.gitUrl) {
        await writeLog(deployment.id, releaseId, "CLONING", "Using connected GitHub token over verified HTTPS instead of repository SSH", {
          reason: "Existing repository authorization avoids dependency on the SSH deploy key; saved repository URL is unchanged."
        });
      }
      const commitSha = sourceSyncCommitSha(action, release, deployment);
      let useSshFallback = false;
      const syncResult = await retrySourceTransport(async () => {
        const sync = () => runStep(deployment.id, releaseId, "CLONING", "Source sync", () => sysagent.deploymentGitSync({
          rootPath: workingRootPath,
          releaseId,
          gitUrl: artifactRootPath ? (useSshFallback ? deployment.gitUrl : transportGitUrl) : action === "pull" && transportGitUrl === deployment.gitUrl ? null : useSshFallback ? deployment.gitUrl : transportGitUrl,
          branch: deployment.branch,
          commitSha,
          gitToken: useSshFallback ? null : gitToken,
          resourceLimits: deployBudget.resourceLimits
        }));
        try {
          const result = await sync();
          assertCommandTree(result, "Source sync");
          return result;
        } catch (error) {
          if (transportGitUrl === deployment.gitUrl || useSshFallback) throw error;
          useSshFallback = true;
          await writeLog(deployment.id, releaseId, "CLONING", "Connected HTTPS transport failed; trying configured repository SSH with host verification", {}, "warn");
          const result = await sync();
          assertCommandTree(result, "Source sync");
          return result;
        }
      }, async (attempt, error) => {
        await writeLog(deployment.id, releaseId, "CLONING", "Retrying transient repository transport failure", { attempt, error: error.message }, "warn");
      }, guardianRepairSleep);
      await syncReleaseCommitInfo(releaseId, gitSyncCommitInfo(syncResult));
    } else {
      await writeLog(deployment.id, releaseId, "CLONING", "Source sync skipped", {
        sourceProvider: deployment.sourceProvider,
        reason: rollbackArtifactPath ? "Rollback is using an existing release artifact" : "Non-Git source"
      });
    }

    let appPath = deploymentAppPath(workingRootPath, deployment.rootDirectory);
    ({ deployment, appPath } = await reconcileDeploymentRootDirectory(deployment, releaseId, appPath, workingRootPath));
    await quarantineParentNodeLockfilesForRelease(deployment.id, releaseId, deployment.framework, appPath, deployment.rootPath);

    const detection = await runStep(deployment.id, releaseId, "PREFLIGHT", "Runtime detection", () =>
      detectDeploymentSource(workingRootPath, deployment.rootDirectory)
    );
    deployment = await prisma.deployment.update({
      where: { id: deployment.id },
      data: {
        framework: detection.detected,
        runtime: detection.suggestions.runtime,
        packageManager: detection.suggestions.packageManager,
        installCommand: detection.suggestions.installCommand,
        buildCommand: detection.suggestions.buildCommand,
        startCommand: detection.suggestions.startCommand,
        outputDirectory: detection.suggestions.outputDirectory,
        processManager: detection.suggestions.processManager
      },
      include: deploymentWorkerInclude
    });
    await assertRuntimeToolsInstalled(deployment.id, releaseId, deployment);

    ({ deployment, appPath } = await reconcileLaravelRootDirectory(deployment, releaseId, appPath));
    deployment = await reconcileMisdetectedLaravelFramework(deployment, releaseId, appPath);
    deployment = await reconcileMissingStartCommand(deployment, releaseId);
    deployment = await reconcileNodeProductionStartCommand(deployment, releaseId);
    deployment = await reconcilePythonStartCommand(deployment, releaseId, appPath);
    await assertRuntimeToolsInstalled(deployment.id, releaseId, deployment);

    if (deployment.processManager === "NONE" && deployment.framework !== "STATIC") {
      throw new Error(`No runnable start command found for ${deployment.slug}. Add a package.json start script or set a manual start command.`);
    }
    workingRootPath = path.resolve(appPath, deployment.rootDirectory && deployment.rootDirectory !== "." ? ".." : ".");
    await quarantineParentNodeLockfilesForRelease(deployment.id, releaseId, deployment.framework, appPath, deployment.rootPath);
    deployBudget = await prepareDeployResourceBudget(deployment.id, releaseId, appPath);
    let domain = await deploymentValidationDomain(deployment, releaseId);
    let routeDomains = deploymentRouteDomains(deployment);
    let envVars: Record<string, string> = {
      ...deploymentRuntimeEnvWithPublicUrl(await resolveEnvVars(deployment.env), domain, routeDomains, deployment.framework, false, deployment.port),
      ...deployBudget.env,
      ...(releaseId ? { PANEL_DEPLOY_RELEASE_ID: releaseId } : {})
    };
    const databaseRuntime = await buildDatabaseRuntimeEnv(deployment, envVars, { releaseId });
    envVars = databaseRuntime.envVars;
    if (deployment.dbType && deployment.dbUser) {
      const policy = normalizeDeploymentResourcePolicy(deployment.processConfig);
      const maxConnections = policy.priorityTier === "P1" ? 80 : policy.priorityTier === "P2" ? 40 : 10;
      await runStep(deployment.id, releaseId, "PREFLIGHT", "Database protection policy", () =>
        sysagent.databaseProtection({
          engine: deployment.dbType,
          username: deployment.dbUser,
          maxConnections,
          slowQueryMs: 1000
        })
      ).catch((error) =>
        writeLog(deployment.id, releaseId, "PREFLIGHT", "Database protection policy warning", {
          warning: error instanceof Error ? error.message : String(error),
          dbType: deployment.dbType,
          dbUser: deployment.dbUser,
          maxConnections
        }, "warn")
      );
    }
    if (databaseRuntime.changed) {
      await writeLog(deployment.id, releaseId, "PREFLIGHT", "Normalized deployment database runtime env", {
        dbType: deployment.dbType,
        DB_CONNECTION: envVars.DB_CONNECTION,
        DB_HOST: envVars.DB_HOST,
        DB_PORT: envVars.DB_PORT,
        DB_DATABASE: envVars.DB_DATABASE,
        hasDatabaseUrl: Boolean(envVars.DATABASE_URL)
      }, "warn");
    }
    if (isPostgresDeploymentEnvironment(deployment, envVars)) {
      const normalized = await normalizePostgresRuntimeEnv(deployment.id, envVars, true);
      envVars = normalized.envVars;
      if (normalized.changed) {
        await writeLog(deployment.id, releaseId, "PREFLIGHT", "Normalized PostgreSQL runtime env", {
          DB_CONNECTION: envVars.DB_CONNECTION,
          DB_CHARSET: envVars.DB_CHARSET,
          DB_COLLATION: envVars.DB_COLLATION
        }, "warn");
      }
    }

    if (await deploymentRunsLaravel(deployment.framework, appPath)) {
      await assertEnvRuntimeToolsInstalled(deployment.id, releaseId, envVars);
    }

    if (deployment.framework === "PYTHON") {
      await ensurePythonVenvRuntime(deployment.id, releaseId, appPath, renderStartCommand(deployment));
    }

    if ((deployment.installCommand || deployment.packageManager) && !usingRollbackArtifact) {
      await assertDeploymentNotManuallyStopped(deployment.id);
      await prisma.deployment.update({ where: { id: deployment.id }, data: { status: "BUILDING" } });
      const installCommandText = deployment.framework === "PYTHON"
        ? renderPythonInstallCommand(deployment.installCommand, deployment.packageManager, deployment.port)
        : renderDeploymentCommand(deployment.installCommand, deployment.port);
      const runsComposer = deployment.packageManager === "COMPOSER" || /\bcomposer\b/i.test(installCommandText ?? "");
      if (runsComposer) {
        try {
          await ensureComposerPlatformCompatible(deployment.id, releaseId, appPath, envVars);
          await ensureComposerDeclaredPlatformExtensions(deployment.id, releaseId, appPath);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          await writeLog(deployment.id, releaseId, "PREFLIGHT", "Composer PHP extension preflight failed", {
            error: detail
          }, "error");
          throw new Error(`Composer PHP extension preflight failed before dependency install: ${detail}`);
        }
      }
      const runDependencyInstall = () => runHeavyBuildExclusive(() =>
        runStepWithSysagentConnectionRepair(deployment.id, releaseId, "INSTALLING", "Dependency install", () =>
          sysagent.deploymentInstall({
            rootPath: appPath,
            command: installCommandText,
            packageManager: deployment.packageManager,
            env: envVars,
            resourceLimits: deployBudget.resourceLimits
          })
        )
      );
      let installResult = await runDependencyInstall();
      try {
        assertCommandTree(installResult, "Dependency install");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        let repairFailure: string | null = null;
        const repaired = await autoRepairComposerPlatformIssue(deployment.id, releaseId, detail).catch((repairError) => {
          repairFailure = repairError instanceof Error ? repairError.message : String(repairError);
          return false;
        });
        if (!repaired) {
          if (repairFailure) {
            throw new Error(`${detail}\n\nComposer platform auto-repair failed: ${repairFailure}`);
          }
          throw error;
        }
        installResult = await runDependencyInstall();
        try {
          assertCommandTree(installResult, "Dependency install retry after Composer platform repair");
        } catch (retryError) {
          const retryDetail = retryError instanceof Error ? retryError.message : String(retryError);
          throw new Error(`${retryDetail}\n\nComposer platform auto-repair was attempted but the dependency install still failed. Deployment Doctor has a pending repair target for the detected PHP platform issue.`);
        }
      }
    } else if (usingRollbackArtifact) {
      await writeLog(deployment.id, releaseId, "INSTALLING", "Dependency install skipped for rollback artifact", {
        reason: "Rollback is reusing the previously built release artifact to avoid mutating or rebuilding the last good release."
      });
    }

    if (await deploymentRunsLaravel(deployment.framework, appPath) && !usingRollbackArtifact) {
      envVars = await ensureLaravelAppKey(deployment.id, releaseId, appPath, deployment.port, envVars);
      envVars = await ensureLaravelDatabaseConnection(deployment, releaseId, appPath, deployment.port, envVars);
      const installedGoogleDriveSupport = await ensureLaravelGoogleDriveSupport(deployment.id, releaseId, appPath, envVars);

      const optimizeClearResult = await runStep(deployment.id, releaseId, "INSTALLING", "Laravel cache clear", () =>
        runHeavyBuildExclusive(() =>
          sysagent.deploymentBuild({
            rootPath: appPath,
            command: "php artisan optimize:clear",
            env: envVars,
            resourceLimits: deployBudget.resourceLimits
          })
        )
      );
      try {
        assertCommandTree(optimizeClearResult, "Laravel cache clear");
      } catch (error) {
        await writeLog(deployment.id, releaseId, "INSTALLING", "Laravel cache clear warning", {
          warning: error instanceof Error ? error.message : String(error)
        }, "warn");
      }

      if (installedGoogleDriveSupport) {
        const googleCacheClearResult = await runStep(deployment.id, releaseId, "INSTALLING", "Laravel cache clear after Google Drive dependency install", () =>
          runHeavyBuildExclusive(() =>
            sysagent.deploymentBuild({
              rootPath: appPath,
              command: "php artisan optimize:clear",
              env: envVars,
              resourceLimits: deployBudget.resourceLimits
            })
          )
        );
        try {
          assertCommandTree(googleCacheClearResult, "Laravel cache clear after Google Drive dependency install");
        } catch (error) {
          await writeLog(deployment.id, releaseId, "INSTALLING", "Laravel Google Drive cache clear warning", {
            warning: error instanceof Error ? error.message : String(error)
          }, "warn");
        }
      }

      const runLaravelPackageDiscovery = () => runStep(deployment.id, releaseId, "INSTALLING", "Laravel package discovery", () =>
        runHeavyBuildExclusive(() =>
          sysagent.deploymentBuild({
            rootPath: appPath,
            command: "php artisan package:discover --ansi -vvv",
            env: envVars,
            resourceLimits: deployBudget.resourceLimits
          })
        )
      );
      let packageDiscoverResult = await runLaravelPackageDiscovery();
      try {
        assertCommandTree(packageDiscoverResult, "Laravel package discovery");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const repaired = await autoRepairLaravelWritablePaths(deployment.id, releaseId, appPath, detail).catch(() => false);
        if (!repaired) throw error;
        packageDiscoverResult = await runLaravelPackageDiscovery();
        assertCommandTree(packageDiscoverResult, "Laravel package discovery");
      }

      if (await shouldRunDatabaseMigration(deployment, releaseId, envVars)) {
        const runDatabaseMigration = () => runStep(deployment.id, releaseId, "MIGRATING", "Database migration", () =>
          runHeavyBuildExclusive(() =>
            sysagent.deploymentMigrate({
              rootPath: appPath,
              command: "php artisan migrate --force",
              env: envVars,
              resourceLimits: deployBudget.resourceLimits
            })
          )
        );
        let migrateResult = await runDatabaseMigration();
        try {
          assertCommandTree(migrateResult, "Database migration");
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const repairedEnv = await autoRepairPostgresEncoding(deployment.id, releaseId, detail, envVars).catch(() => null);
          if (!repairedEnv) throw error;
          envVars = repairedEnv;
          migrateResult = await runDatabaseMigration();
          assertCommandTree(migrateResult, "Database migration");
        }
      }

      await ensureLaravelFrontendAssets(
        deployment.id,
        releaseId,
        appPath,
        deployment.publicDirectory,
        envVars,
        deployment.buildCommand
      );
    } else {
      await writeLog(deployment.id, releaseId, "MIGRATING", "Migration skipped for framework", { framework: deployment.framework });
    }

    if (deployment.buildCommand && !usingRollbackArtifact) {
      await assertDeploymentNotManuallyStopped(deployment.id);
      const rawDefaultBuildCommand = renderDeploymentCommand(deployment.buildCommand, deployment.port);
      const defaultBuildCommand = commandWithManagedNodeHeap(rawDefaultBuildCommand, deployBudget.summary.nodeHeapMb);
      const webpackBuildCommand = commandWithManagedNodeHeap(nextWebpackBuildCommand(defaultBuildCommand), deployBudget.summary.nodeHeapMb);
      const packageHeapCap = await capPackageJsonNodeHeap(appPath, deployBudget.summary.nodeHeapMb);
      if (packageHeapCap) {
        await writeLog(deployment.id, releaseId, "BUILDING", "Capped package.json Node heap in build scripts", packageHeapCap as Prisma.InputJsonObject, "warn");
      }
      if (rawDefaultBuildCommand !== defaultBuildCommand) {
        await writeLog(deployment.id, releaseId, "BUILDING", "Capped inline Node heap in build command", {
          originalCommand: rawDefaultBuildCommand,
          command: defaultBuildCommand,
          nodeHeapMb: deployBudget.summary.nodeHeapMb,
          memoryMaxMb: deployBudget.summary.deployMemoryMb
        }, "warn");
      }
      const runBuild = (label = "Build", command = defaultBuildCommand, heapMb = deployBudget.summary.nodeHeapMb) => runHeavyBuildExclusive(() =>
        runStep(deployment.id, releaseId, label === "Build" ? "BUILDING" : "BUILDING", label, () =>
          sysagent.deploymentBuild({
            rootPath: appPath,
            command: commandWithManagedNodeHeap(command, heapMb),
            env: envVars,
            resourceLimits: deployBudget.resourceLimits
          })
        )
      );
      const retryBuildWithWebpack = async (detail: string, context: string) => {
        if (!webpackBuildCommand || !nextTurbopackBuildFailure(detail)) return false;
        await writeLog(deployment.id, releaseId, "BUILDING", "Retrying Next build with Webpack fallback", {
          context,
          command: webpackBuildCommand,
          evidence: detail.slice(0, 2000)
        }, "warn");
        try {
          const retryResult = await runBuild("Build retry with Next Webpack fallback", webpackBuildCommand);
          assertCommandTree(retryResult, "Build retry with Next Webpack fallback");
          return true;
        } catch (retryError) {
          const retryDetail = retryError instanceof Error ? retryError.message : String(retryError);
          if (nodeBuildTerminatedByMemorySignal(retryDetail)) {
            return retryBuildAfterMemorySignal(retryDetail, `${context} webpack fallback`, webpackBuildCommand);
          }
          throw retryError;
        }
      };
      const retryBuildAfterNextMiddlewareRepair = async (detail: string, context: string) => {
        if (!nextMiddlewareProxyRepairEligible(detail)) return false;
        const repaired = await repairNextMiddlewareProxyConvention(appPath);
        await writeLog(deployment.id, releaseId, "BUILDING", "Repaired deprecated Next middleware convention", {
          context,
          repaired,
          evidence: detail.slice(0, 2000)
        }, repaired.length > 0 ? "warn" : "error");
        if (repaired.length === 0) {
          return false;
        }
        try {
          const retryResult = await runBuild("Build retry after Next proxy repair");
          assertCommandTree(retryResult, "Build retry after Next proxy repair");
        } catch (retryError) {
          const retryDetail = retryError instanceof Error ? retryError.message : String(retryError);
          if (await retryBuildWithWebpack(retryDetail, "after Next proxy repair")) {
            return true;
          }
          if (nodeBuildTerminatedByMemorySignal(retryDetail)) {
            return retryBuildAfterMemorySignal(retryDetail, "after Next proxy repair");
          }
          throw retryError;
        }
        return true;
      };
      const retryBuildAfterMemorySignal = async (detail: string, context: string, command = defaultBuildCommand) => {
        const startingWorkers = currentNextWorkers(envVars, deployBudget);
        const workerTargets = [...new Set([
          Math.max(1, Math.floor(startingWorkers / 2)),
          1
        ])].filter((workers) => workers < startingWorkers || workers === 1);
        const heapTargets = [...new Set([
          Math.min(deployBudget.summary.nodeHeapMb, Math.max(512, deployBudget.summary.deployMemoryMb - 2048)),
          Math.min(2048, deployBudget.summary.nodeHeapMb),
          Math.min(1024, deployBudget.summary.nodeHeapMb),
          512
        ])].filter((heap) => heap >= 512);
        let lastDetail = detail;
        for (const workers of workerTargets) {
          const heapMb = workers === 1 ? heapTargets[heapTargets.length - 1] : heapTargets[0];
          envVars = nodeBuildEnvWithWorkers(envVars, workers);
          await writeLog(deployment.id, releaseId, "BUILDING", "Retrying Node build with reduced workers", {
            context,
            workers,
            CIRCLE_NODE_TOTAL: envVars.CIRCLE_NODE_TOTAL,
            memoryMaxMb: deployBudget.summary.deployMemoryMb,
            nodeHeapMb: heapMb,
            command: commandWithManagedNodeHeap(command, heapMb)
          }, "warn");
          const retryResult = await runBuild(`Build retry after memory pressure with ${workers} worker${workers === 1 ? "" : "s"}`, command, heapMb);
          try {
            assertCommandTree(retryResult, `Build retry after memory pressure with ${workers} worker${workers === 1 ? "" : "s"}`);
            return true;
          } catch (retryError) {
            lastDetail = retryError instanceof Error ? retryError.message : String(retryError);
            if (!nodeBuildTerminatedByMemorySignal(lastDetail)) {
              throw retryError;
            }
          }
        }
        throw new Error(`${lastDetail}\n\nNode build is still being terminated by memory pressure after the reduced-worker retry ladder. Deploy budget: ${deployBudget.summary.deployMemoryMb}MB memory, ${deployBudget.summary.cpuQuotaPercent}% CPU, Node heap ${deployBudget.summary.nodeHeapMb}MB, apps reserved ${deployBudget.summary.appReserveMb}MB, system reserved ${deployBudget.summary.systemReserveMb}MB. Increase DEPLOY_MAX_MEMORY_MB or add swap if running apps have enough reserve.`);
      };
      let buildResult = await runBuild();
      try {
        assertCommandTree(buildResult, "Build");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const frontendAssets = await inspectLaravelFrontendAssets(appPath, deployment.publicDirectory);
        const repairPackageManager = isNodePackageManager(deployment.packageManager)
          ? deployment.packageManager
          : frontendAssets.hasPackageJson ? frontendAssets.packageManager : null;
        let buildRecovered = false;
        if (nodeBuildTerminatedByMemorySignal(detail) && repairPackageManager) {
          buildRecovered = await retryBuildAfterMemorySignal(detail, "initial build");
        }
        if (!buildRecovered && nextMiddlewareProxyRepairEligible(detail)) {
          buildRecovered = await retryBuildAfterNextMiddlewareRepair(detail, "initial build");
        }
        if (!buildRecovered && nextTurbopackBuildFailure(detail)) {
          buildRecovered = await retryBuildWithWebpack(detail, "initial build");
        }
        if (!buildRecovered && prismaDatabaseAuthFailure(detail)) {
          const repairedDatabaseEnv = await autoRepairDatabaseAccess(deployment, releaseId, appPath, detail, envVars).catch(() => null);
          if (repairedDatabaseEnv) {
            envVars = repairedDatabaseEnv;
            buildResult = await runBuild("Build retry after database credential repair");
            assertCommandTree(buildResult, "Build retry after database credential repair");
            buildRecovered = true;
          }
        }
        if (!buildRecovered) {
          if (!nodePackageBinaryMissing(detail) || !repairPackageManager) {
            throw error;
          }
          await writeLog(deployment.id, releaseId, "BUILDING", "Node build package binary missing; reinstalling dependencies with devDependencies", {
            packageManager: repairPackageManager,
            evidence: detail.slice(0, 2000)
          }, "warn");
          const repairInstall = await runHeavyBuildExclusive(() =>
            runStep(deployment.id, releaseId, "INSTALLING", "Repair Node build dependencies", () =>
              sysagent.deploymentInstall({
                rootPath: appPath,
                command: nodeDependencyRepairCommand(repairPackageManager),
                packageManager: repairPackageManager,
                env: envVars,
                resourceLimits: deployBudget.resourceLimits
              })
            )
          );
          assertCommandTree(repairInstall, "Repair Node build dependencies");
          buildResult = await runBuild();
          try {
            assertCommandTree(buildResult, "Build retry after Node dependency repair");
          } catch (retryError) {
            const retryDetail = retryError instanceof Error ? retryError.message : String(retryError);
            let dependencyRepairRecovered = false;
            if (nodeBuildTerminatedByMemorySignal(retryDetail)) {
              dependencyRepairRecovered = await retryBuildAfterMemorySignal(retryDetail, "dependency repair");
            }
            if (!dependencyRepairRecovered && nextMiddlewareProxyRepairEligible(retryDetail)) {
              dependencyRepairRecovered = await retryBuildAfterNextMiddlewareRepair(retryDetail, "dependency repair");
            }
            if (!dependencyRepairRecovered && nextTurbopackBuildFailure(retryDetail)) {
              dependencyRepairRecovered = await retryBuildWithWebpack(retryDetail, "dependency repair");
            }
            if (!dependencyRepairRecovered) {
              throw new Error(`${retryDetail}\n\nGuardian reinstalled Node dependencies with devDependencies because a local build binary was missing, but the build still failed.`);
            }
          }
        }
      }
    } else if (deployment.buildCommand && usingRollbackArtifact) {
      await writeLog(deployment.id, releaseId, "BUILDING", "Build skipped for rollback artifact", {
        reason: "Rollback is reusing the previously successful build output instead of running a new build under memory pressure."
      }, "warn");
    }

    await assertDeploymentNotManuallyStopped(deployment.id);

    if (domain && await deploymentRunsLaravel(deployment.framework, appPath)) {
      await ensureLaravelPublicIndexForDomain(deployment.id, releaseId, appPath, domain);
    }

    const backendOnlyLaravel = Boolean(
      domain
      && await deploymentRunsLaravel(deployment.framework, appPath)
      && !(await deploymentHasLaravelPublicIndex(appPath))
    );
    let proxyHttpsReady = false;
    let sslDeploymentWarning: string | null = null;
    const configuredDomainName = domain?.name;
    const domainConfiguration = await runDeploymentDomainTask(deployment.id, releaseId, configuredDomainName ?? deployment.slug, "domain configuration", async () => {
      if (domain && backendOnlyLaravel) {
        const fallbackRootPath = deploymentFallbackRootPath(domain);
        const hasFallbackIndex = await staticRootHasIndex(fallbackRootPath);
        if (hasFallbackIndex) {
          await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "Backend-only Laravel public fallback config", () =>
            publishPublicHtmlNginxVhost(domain)
          );
        } else {
          await retireStaleBackendOnlyPublicRoute(deployment.id, releaseId, domain);
        }
        await writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", hasFallbackIndex ? "Published indexed public_html fallback for backend-only Laravel deployment" : "Skipped public route for backend-only Laravel deployment", {
          domain: domain.name,
          appPath,
          fallbackRootPath,
          reason: hasFallbackIndex
            ? "No public/index.php exists, so the idle worker-safe process does not listen on the managed web port. The indexed public_html site was published instead."
            : "No public/index.php exists and public_html has no index file. The Laravel process can still run as backend-only/worker-safe."
        }, "warn");
      }
      if (routeDomains.length > 0 && !backendOnlyLaravel) {
        await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "Link deployment domains", async () =>
          Promise.all(routeDomains.map((routeDomain) =>
            runDeploymentDomainTask(deployment.id, releaseId, routeDomain.name, "domain binding", () => ensureParentDomainDeploymentProxy(deployment.id, routeDomain)).then((result) => ({
              domain: routeDomain.name,
              domainId: routeDomain.id,
              fallbackRootPath: deploymentFallbackRootPath(routeDomain),
              skipped: !result.ok
            }))
          ))
        );
      }
      await repairSysagentLiveCommandsForDeployment(
        deployment.id,
        releaseId,
        "before nginx proxy and SSL"
      ).catch(() => undefined);
      if (domain && !backendOnlyLaravel) {
        if (deploymentWantsSsl(domain) && !await deploymentHttpsReady(domain)) {
          throw new Error("HTTPS certificate is expired, missing or unusable; skipped this domain without changing its existing route. Scheduled SSL renewal remains enabled.");
        }
        const tlsSync = await syncDeploymentTlsWithCertificate(domain);
        if (!tlsSync.domain) {
          throw new Error(`Could not resolve deployment domain for ${deployment.slug}`);
        }
        const primaryDomain = tlsSync.domain;
        domain = primaryDomain;
        proxyHttpsReady = tlsSync.httpsReady;
        await publishDeploymentNginxRoute(
          deployment.id,
          releaseId,
          { ...deployment, rootPath: appPath },
          primaryDomain,
          proxyHttpsReady,
          `Nginx proxy config for ${primaryDomain.name}`
        );
        const secondaryRouteDomains = routeDomains.filter((routeDomain) => routeDomain.name.toLowerCase() !== primaryDomain.name.toLowerCase());
        if (secondaryRouteDomains.length > 0) {
          await writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", "Deferred secondary domain proxy refresh until after release activation", {
            primaryDomain: primaryDomain.name,
            deferredDomains: secondaryRouteDomains.map((routeDomain) => routeDomain.name),
            reason: "Existing secondary routes point at the same managed upstream port, so refreshing every vhost before process start delays latest-code activation."
          }, "warn");
        }
      } else {
        await writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", "Nginx proxy config skipped", {
          reason: backendOnlyLaravel
            ? "Backend-only Laravel deployment has no public web process; stale public route was retired."
            : "No linked domain; deployment will remain reachable through its managed internal port."
        });
      }

      if (domain && !backendOnlyLaravel && !proxyHttpsReady) {
        const wildcard = isWildcardHostname(domain.name);
        await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "Prepare ACME webroot", async () => {
          if (wildcard) {
            return {
              skipped: true,
              reason: "Wildcard certificates use DNS-01 validation, not HTTP ACME webroot validation.",
              domain: domain!.name
            };
          }
          await ensureAcmeWebroot(domain);
          return { domain: domain!.name };
        });
        const includeWww = wildcard ? false : await wwwPointsToThisVps(domain);
        const serverName = deploymentServerName({ ...domain, includeWww });
        const sslJob = await sslQueue.add("issue", deploymentSslQueuePayload(domain, "deployment", includeWww));
        try {
          await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "SSL certificate issue", async () => {
            await waitForQueueJob(sslJob);
            return { queued: true, jobId: sslJob.id, completed: true };
          });
          proxyHttpsReady = true;
          const httpsSslPaths = await deploymentSslCertificatePathsWhenReady(domain);
          const httpsNginx = await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "Nginx HTTPS proxy config", () =>
            publishDeploymentProxyNginx({
              deploymentId: deployment.id,
              fqdn: deploymentServerName({ ...domain!, includeWww }) ?? domain!.name,
              upstreamPort: deployment.port,
              rootPath: appPath,
              framework: deployment.framework,
              startCommand: deployment.startCommand,
              publicDirectory: deployment.publicDirectory,
              outputDirectory: deployment.outputDirectory,
              fallbackRootPath: deploymentFallbackRootPath(domain),
              forceHttps: true,
              ...httpsSslPaths
            })
          );
          assertLiveResult((httpsNginx as { write?: unknown }).write, "Nginx HTTPS proxy config write");
          assertLiveResult((httpsNginx as { enable?: unknown }).enable, "Nginx HTTPS proxy config enable");
          assertLiveResult((httpsNginx as { test?: unknown }).test, "Nginx HTTPS config test");
          assertLiveResult((httpsNginx as { reload?: unknown }).reload, "Nginx HTTPS reload");
          envVars = deploymentRuntimeEnvWithPublicUrl(envVars, domain, routeDomains, deployment.framework, true, deployment.port);
          if (await deploymentRunsLaravel(deployment.framework, appPath)) {
            envVars = await ensureLaravelAppKey(deployment.id, releaseId, appPath, deployment.port, envVars);
          }
        } catch (error) {
          const sslDetail = error instanceof Error ? error.message : String(error);
          domain = await disableDeploymentTlsInDatabase(domain, { clearForceSsl: false });
          sslDeploymentWarning = `SSL is pending for ${domain.name}; deployment stayed live over HTTP. ${sslDetail}`;
          await writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", "SSL certificate issue warning", {
            warning: sslDetail,
            hint: `Use http://${domain.name}/ until SSL succeeds. Check ALLOW_LIVE_SSL=true, certbot installed, and DNS A record for ${domain.name}.`
          }, "warn");
          await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "Nginx HTTP fallback after SSL failure", () =>
            publishDeploymentProxyNginx({
              deploymentId: deployment.id,
              fqdn: serverName ?? domain!.name,
              upstreamPort: deployment.port,
              rootPath: appPath,
              framework: deployment.framework,
              startCommand: deployment.startCommand,
              publicDirectory: deployment.publicDirectory,
              outputDirectory: deployment.outputDirectory,
              fallbackRootPath: deploymentFallbackRootPath(domain),
              forceHttps: false
            })
          );
        }
      } else {
        await writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", "SSL request skipped", {
          reason: backendOnlyLaravel ? "Backend-only Laravel deployment has no public web process" : domain ? "Certificate already active" : "No linked domain"
        });
      }

      if (domain && !backendOnlyLaravel) {
        const includeWww = isWildcardHostname(domain.name) ? false : await wwwPointsToThisVps(domain);
        const tlsSync = await syncDeploymentTlsWithCertificate({ ...domain, includeWww });
        const activeDomain = { ...(tlsSync.domain ?? domain), includeWww };
        const serverName = deploymentServerName(activeDomain);
        domain = activeDomain;
        const activeSslPaths = tlsSync.httpsReady ? await deploymentSslCertificatePathsWhenReady(activeDomain) : {};
        await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "Finalize deployment proxy vhost", () =>
          publishDeploymentProxyNginx({
            deploymentId: deployment.id,
            fqdn: serverName ?? activeDomain.name,
            upstreamPort: deployment.port,
            rootPath: appPath,
            framework: deployment.framework,
            startCommand: deployment.startCommand,
            publicDirectory: deployment.publicDirectory,
            outputDirectory: deployment.outputDirectory,
            fallbackRootPath: deploymentFallbackRootPath(activeDomain),
            forceHttps: tlsSync.httpsReady,
            ...activeSslPaths
          })
        );
        const diagnose = await runStep(deployment.id, releaseId, "CONFIGURING_PROXY", "Public access diagnose", () =>
          sysagent.deploymentPublicAccessDiagnose({
            serverName: serverName ?? activeDomain.name,
            rootPath: appPath,
            framework: deployment.framework
          })
        );
        if (!tlsSync.httpsReady) {
          envVars = deploymentRuntimeEnvWithPublicUrl(envVars, activeDomain, routeDomains, deployment.framework, false, deployment.port);
          await repairDeploymentSslAccess(deployment.id, releaseId, { ...deployment, rootPath: appPath }, activeDomain).catch((error) =>
            writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", "Automatic SSL repair skipped", {
              warning: error instanceof Error ? error.message : String(error)
            }, "warn")
          );
          await writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", "HTTPS not active yet", {
            publicUrl: `http://${activeDomain.name}/`,
            diagnose: JSON.parse(JSON.stringify(diagnose)) as Prisma.InputJsonValue
          }, "warn");
        } else {
          envVars = deploymentRuntimeEnvWithPublicUrl(envVars, activeDomain, routeDomains, deployment.framework, true, deployment.port);
        }
      }

    });
    if (!domainConfiguration.ok) {
      sslDeploymentWarning = domainConfiguration.warning;
      domain = null;
      if (!backendOnlyLaravel) {
        for (const candidate of routeDomains.filter((row) => row.name !== configuredDomainName)) {
          const fallback = await runDeploymentDomainTask(deployment.id, releaseId, candidate.name, "fallback domain configuration", async () => {
            await ensureParentDomainDeploymentProxy(deployment.id, candidate);
            const httpsReady = await deploymentHttpsReady(candidate);
            if (deploymentWantsSsl(candidate) && !httpsReady) throw new Error("HTTPS certificate is not ready; skipped domain without changing its existing route.");
            await publishDeploymentNginxRoute(deployment.id, releaseId, { ...deployment, rootPath: appPath }, candidate, httpsReady, `Nginx proxy config for ${candidate.name}`);
          });
          if (fallback.ok) {
            domain = candidate;
            break;
          }
        }
      }
    }

    const processManager = deployment.processManager ?? defaultProcessManagerByFramework[deployment.framework];
    await assertDeploymentNotManuallyStopped(deployment.id);
    if (await deploymentRunsLaravel(deployment.framework, appPath)) {
      envVars = await ensureLaravelAppKey(deployment.id, releaseId, appPath, deployment.port, envVars);
      await prepareLaravelForStart(deployment.id, releaseId, appPath, deployment.port, envVars);
      await gracefulLaravelWorkerReload(deployment, releaseId, appPath, envVars);
    }
    await assertNextProductionBuildReady(deployment.id, releaseId, deployment.framework, appPath);

    await assertReleaseNotCancelled(releaseId);
    delete (envVars as Record<string, string>).PANEL_DEPLOY_RELEASE_ID;
    runtimeSwitchStarted = true;
    // Gracefully stop any existing process on this port before starting the new one.
    // This prevents EADDRINUSE when PM2 "delete + start" races with an orphan process
    // that was managed outside the current PM2 home (e.g. a previous release's orphan).
    try {
      const portConflict = await livePortConflict(deployment.port, deployment);
      if (portConflict) {
        await writeLog(deployment.id, releaseId, "STARTING", "Stopping existing process on port before start", {
          port: deployment.port,
          reason: portConflict
        }, "warn");
        await runStep(deployment.id, releaseId, "STARTING", "Pre-start process stop", () =>
          sysagent.deploymentProcess({
            deploymentId: deployment.id,
            name: deployment.slug,
            rootPath: appPath,
            action: "stop",
            processManager,
            startCommand: renderStartCommand(deployment),
            port: deployment.port,
            env: envVars,
            logDir: deploymentLogDir(deployment.slug),
            framework: deployment.framework
          })
        );
        // Give the OS time to release the port after the process exits
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } catch (stopError) {
      await writeLog(deployment.id, releaseId, "STARTING", "Pre-start process stop skipped", {
        error: stopError instanceof Error ? stopError.message : String(stopError)
      }, "warn");
    }

    const startResult = await runLiveDeploymentProcess(
      deployment.id,
      releaseId,
      "Process start",
      {
        deploymentId: deployment.id,
        name: deployment.slug,
        rootPath: appPath,
        action: "start",
        processManager,
        startCommand: await deploymentRunsLaravel(deployment.framework, appPath)
          ? laravelMainStartCommand(deployment, envVars, renderStartCommand(deployment))
          : renderStartCommand(deployment),
        port: deployment.port,
        env: envVars,
        logDir: deploymentLogDir(deployment.slug),
        framework: deployment.framework
      }
    );
    assertLiveResult(startResult, "Process start");

    if (domain && !backendOnlyLaravel && routeDomains.length > 1) {
      const primaryName = domain.name.toLowerCase();
      const secondaryRouteDomains = routeDomains.filter((routeDomain) => routeDomain.name.toLowerCase() !== primaryName);
      await writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", "Secondary domain proxy refresh deferred", {
        primaryDomain: domain.name,
        deferredCount: secondaryRouteDomains.length,
        deferredDomains: secondaryRouteDomains.slice(0, 25).map((routeDomain) => routeDomain.name),
        omittedDomains: Math.max(0, secondaryRouteDomains.length - 25),
        reason: "Secondary deployment domains share the same managed upstream port. Refreshing every vhost and SSL binding inline can turn a small deploy into a long maintenance pass; Guardian/domain-host sync will repair stale secondary SSL routes asynchronously."
      }, "warn");
    }

    if (!backendOnlyLaravel && routeDomains.length > 0) {
      const hostSyncDomains = domain ? [domain] : routeDomains.slice(0, 1);
      const hostSyncResult = await runDeploymentDomainTask(deployment.id, releaseId, domain?.name ?? deployment.slug, "domain SSL state sync", () => refreshDeploymentDomainHostState(deployment.id, releaseId, hostSyncDomains));
      const hostSync = hostSyncResult.ok ? hostSyncResult.value : null;
      if (!hostSyncResult.ok) sslDeploymentWarning = hostSyncResult.warning;
      if (hostSync?.stale.length || hostSync?.errors.length) {
        sslDeploymentWarning = sslDeploymentWarning ?? "One or more deployment domains need SSL/DNS repair; HTTP routes stayed active and repair was queued where DNS is ready.";
      }
      const deferredHostSyncCount = Math.max(0, routeDomains.length - hostSyncDomains.length);
      if (deferredHostSyncCount > 0) {
        await writeLog(deployment.id, releaseId, "CONFIGURING_PROXY", "Secondary domain host SSL state sync deferred", {
          checkedNow: hostSyncDomains.map((routeDomain) => routeDomain.name),
          deferredCount: deferredHostSyncCount,
          reason: "Deploy only validates the active primary route inline. Full multi-domain SSL/DNS reconciliation runs through Guardian so deployments are not blocked by every secondary customer domain."
        }, "warn");
      }
    }

    if (await deploymentRunsLaravel(deployment.framework, appPath)) {
      const queueConfig = laravelWorkerConfig(deploymentProcessConfig(deployment.processConfig).laravelWorkers);
      await sysagent.deploymentLaravelWorkers({
        name: laravelWorkerProgramName(deployment.slug),
        rootPath: appPath,
        action: queueConfig.enabled && queueConfig.desiredWorkers > 0 ? "apply" : "stop",
        desiredWorkers: queueConfig.enabled ? queueConfig.desiredWorkers : 0,
        queueCommand: queueConfig.queueCommand,
        env: envVars,
        logDir: deploymentLogDir(deployment.slug)
      });
      await applyLaravelManagedProcesses(deployment, releaseId, appPath, envVars, "apply");
    }

    const { outcome: healthOutcome } = await runHealthCheckWithGuardianRecovery(
      deployment,
      releaseId,
      appPath,
      envVars,
      processManager,
      "Health check"
    );

    const publicRouteWarning = await optionalPublicRouteWarning(deployment.id, releaseId, "Public website check", { ...deployment, domain }, appPath, envVars, processManager, routeDomains);
    if (publicRouteWarning) {
      await writeLog(deployment.id, releaseId, "HEALTH_CHECK", "Public website check warning; keeping latest release active", {
        warning: publicRouteWarning,
        appPath,
        artifactRootPath
      }, "warn");
    }
    deployment = await activateDeploymentArtifact(deployment, releaseId, artifactRootPath, action === "rollback" ? "ROLLED_BACK" : "SUCCEEDED");
    const completedRelease = releaseId
      ? await prisma.deploymentRelease.findUnique({ where: { id: releaseId }, select: { commitSha: true } })
      : null;
    await markRelease(releaseId, action === "rollback" ? "ROLLED_BACK" : "SUCCEEDED", startedAt);
    const healthStatus = publicRouteWarning || healthOutcome.degraded || sslDeploymentWarning ? "DEGRADED" : "HEALTHY";
    await prisma.deployment.update({
      where: { id: deployment.id },
      data: {
        status: "RUNNING",
        healthStatus,
        lastHealthCheckAt: new Date(),
        lastDeployAt: new Date(),
        ...(completedRelease?.commitSha ? { commitSha: completedRelease.commitSha } : {})
      }
    });
    await pruneDeploymentReleaseArtifacts(deployment.id, releaseId, deployment.rootPath, deploymentArtifactRootPath(deployment));
    await writeLog(deployment.id, releaseId, action === "rollback" ? "ROLLBACK" : "SUCCEEDED", `${action} completed`, { dryRun: false, publicRouteWarning, sslDeploymentWarning });
    return { dryRun: false, completed: true, status: "RUNNING", healthStatus, publicRouteWarning, sslDeploymentWarning };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (isManualDeploymentStopError(error) || await deploymentIsManuallyStopped(deployment.id)) {
      await cancelReleaseForManualStop(deployment.id, releaseId, startedAt);
      await prisma.deployment.update({
        where: { id: deployment.id },
        data: { status: "STOPPED", healthStatus: "DOWN", lastHealthCheckAt: new Date() }
      });
      await writeLog(deployment.id, releaseId, "STARTING", "Deploy cancelled because the deployment was manually stopped", {
        error: message
      }, "warn");
      return { dryRun: false, completed: false, cancelled: true, status: "STOPPED", healthStatus: "DOWN" };
    }
    const cancelledRelease = releaseId ? await prisma.deploymentRelease.findUnique({ where: { id: releaseId }, select: { status: true } }) : null;
    if (cancelledRelease?.status === "CANCELLED" && !runtimeSwitchStarted) {
      if (action !== "rollback") await removeReleaseArtifactPath(artifactRootPath, deployment.rootPath).catch(() => false);
      await prisma.deployment.update({ where: { id: deployment.id }, data: {
        status: initialDeploymentStatus === "RUNNING" || initialHealthStatus === "HEALTHY" ? "RUNNING" : "FAILED",
        healthStatus: initialHealthStatus
      } });
      await writeLog(deployment.id, releaseId, "STARTING", "Release cancelled; existing runtime left untouched", {}, "warn");
      return { cancelled: true, completed: false, preservedActiveRelease: true };
    }
    await markRelease(releaseId, "FAILED", startedAt);
    const removedFailedArtifact = action === "rollback"
      ? false
      : await removeReleaseArtifactPath(artifactRootPath, deployment.rootPath).catch(() => false);
    await writeLog(deployment.id, releaseId, "FAILED", `${action} failed`, { error: message }, "error");
    if (removedFailedArtifact && releaseId) {
      await prisma.deploymentRelease.updateMany({
        where: { id: releaseId, deploymentId: deployment.id },
        data: { artifactPath: null }
      });
      await writeLog(deployment.id, releaseId, "FAILED", "Removed failed isolated release artifact folder", {
        artifactRootPath
      }, "warn");
    }
    // Source/build failures in isolated artifacts never touched the active process.
    // Check it before attempting any rollback, including jobs initially QUEUED.
    if (!runtimeSwitchStarted && artifactRootPath && deploymentUsesAtomicArtifact(deployment)) {
      const activePath = deploymentArtifactRootPath(deployment);
      const health = await sysagent.deploymentHealth({
        deploymentId: deployment.id, port: deployment.port,
        healthUrl: localRuntimeHealthUrl(deployment.healthUrl, deployment.port),
        processName: deployment.slug,
        processManager: deployment.processManager ?? defaultProcessManagerByFramework[deployment.framework],
        rootPath: deploymentAppPath(activePath, deployment.rootDirectory),
        framework: deployment.framework, logDir: deploymentLogDir(deployment.slug), strictHealth: false
      }).catch(() => null);
      if (health && !liveResultFailureMessage(health, "Existing release health")) {
        const retainedHealthStatus = initialHealthStatus === "HEALTHY" ? "HEALTHY" : "DEGRADED";
        await prisma.deployment.update({ where: { id: deployment.id }, data: { status: "RUNNING", healthStatus: retainedHealthStatus, lastHealthCheckAt: new Date() } });
        await writeLog(deployment.id, releaseId, "FAILED", "Deployment failed before runtime switch; healthy active release retained without restart", { error: message, activePath }, "warn");
        return { completed: false, preservedActiveRelease: true, failedReleaseId: releaseId, status: "RUNNING", healthStatus: retainedHealthStatus, error: message };
      }
    }
    if (action !== "rollback") {
      const previousReleases = await prisma.deploymentRelease.findMany({
        where: {
          deploymentId: deployment.id,
          status: { in: ["SUCCEEDED", "ROLLED_BACK"] },
          ...(releaseId ? { id: { not: releaseId } } : {})
        },
        orderBy: { createdAt: "desc" },
        take: 20
      });
      let previousRelease = null as (typeof previousReleases)[number] | null;
      let previousReleaseHasArtifact = false;
      for (const candidate of previousReleases) {
        const artifactReady = await releaseArtifactPathExists(candidate.artifactPath, deployment.framework, deployment.rootDirectory);
        if (deploymentUsesAtomicArtifact(deployment) ? artifactReady : (!deployment.gitUrl || Boolean(candidate.commitSha))) {
          previousRelease = candidate;
          previousReleaseHasArtifact = artifactReady;
          break;
        }
      }
      if (previousRelease) {
        await writeLog(deployment.id, releaseId, "ROLLBACK", "Auto rollback to last successful release started", {
          failedReleaseId: releaseId ?? null,
          rollbackReleaseId: previousRelease.id,
          commitSha: previousRelease.commitSha,
          artifactPath: previousRelease.artifactPath
        }, "warn");
        try {
          const rollback: Record<string, unknown> = await processDeploy("rollback", deployment.id, previousRelease.id);
          await writeLog(deployment.id, releaseId, "ROLLBACK", "Auto rollback to last successful release completed", {
            failedReleaseId: releaseId ?? null,
            rollbackReleaseId: previousRelease.id,
            rollback: rollback as Prisma.InputJsonValue
          });
          return { dryRun: false, completed: false, recovered: true, failedReleaseId: releaseId, rollbackReleaseId: previousRelease.id, rollback };
        } catch (rollbackError) {
          await writeLog(deployment.id, releaseId, "ROLLBACK", "Auto rollback to last successful release failed", {
            failedReleaseId: releaseId ?? null,
            rollbackReleaseId: previousRelease.id,
            error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          }, "error");
        }
      } else {
        const newestPreviousRelease = previousReleases[0];
        await writeLog(deployment.id, releaseId, "ROLLBACK", "Auto rollback skipped; no previous usable release snapshot", {
          failedReleaseId: releaseId ?? null,
          previousReleaseId: newestPreviousRelease?.id ?? null,
          previousReleaseStatus: newestPreviousRelease?.status ?? null,
          hasCommitSha: Boolean(newestPreviousRelease?.commitSha),
          hasArtifactPath: Boolean(newestPreviousRelease?.artifactPath),
          artifactPathExists: previousReleaseHasArtifact,
          gitUrl: Boolean(deployment.gitUrl)
        }, "warn");
      }
    }
    if (initialDeploymentStatus === "RUNNING") {
      await prisma.deployment.update({
        where: { id: deployment.id },
        data: {
          status: "RUNNING",
          healthStatus: initialHealthStatus === "HEALTHY" ? "DEGRADED" : initialHealthStatus
        }
      });
      await writeLog(deployment.id, releaseId, "FAILED", `${action} failed; preserved existing running release`, {
        error: message,
        previousStatus: initialDeploymentStatus,
        previousHealthStatus: initialHealthStatus
      }, "warn");
    } else {
      await prisma.deployment.update({ where: { id: deployment.id }, data: { status: "FAILED", healthStatus: "DOWN" } });
    }
    throw error;
  }
}

export const deployWorker = new Worker(
  "deploy",
  async (job) => {
    const data = job.data as DeployJobData;
    logger.info("deployment job received", { id: job.id, name: job.name, deploymentId: data.deploymentId });

    if (!data.deploymentId) {
      return { ignored: true, reason: "missing deployment id" };
    }

    return runDeploymentExclusive(data.deploymentId, async () => {
      if (["start", "stop", "restart"].includes(job.name)) {
        return processLifecycleAction(job.name, data.deploymentId!, data.releaseId);
      }

      return processDeploy(job.name, data.deploymentId!, data.releaseId);
    });
  },
  { connection: redis, concurrency: env.DEPLOY_WORKER_CONCURRENCY }
);
