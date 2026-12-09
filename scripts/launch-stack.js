#!/usr/bin/env node
/**
 * launch-stack.js — the only supported entry point for the local stack.
 *
 * PRD: docs/prd/1_local-dev-launcher.md
 *
 * Resolves every deployment-specific value (production mode, per-checkout
 * id, app-name tag, ports, bind addresses, session API key, NODE_ENV,
 * workspace_dir and its derived paths) and hands the result to PM2 as
 * environment variables that `ecosystem.config.js` consumes. The ecosystem
 * derives NOTHING: it reads STACK_* / NODE_ENV and hard-errors if a required
 * value is absent (FR15).
 *
 * Responsibilities (FR1):
 *   - Parse flags (FR2).
 *   - Validate .dev-id: required for every checkout, incl. production;
 *     validate, never allocate (FR3).
 *   - Resolve ports: each of the eight port flags defaults independently;
 *     the computed default is base + id*10, plus 5 for production (FR5).
 *   - Compose the tag `dev-<id>` / `prod-<id>` (FR4), used verbatim as the
 *     app-name suffix, PM2 namespace, and log subdirectory.
 *   - Resolve the session API key: LOCAL_BACKEND_API_KEY env ->
 *     <workspace_dir>/dev-local-api-key -> generate + persist (FR8b).
 *   - Resolve bind addresses: flag -> legacy DEV_*_BIND env -> loopback (FR17).
 *   - Resolve the backend TLS trust bundle: SSL_CERT_FILE env -> the system
 *     CA bundle default (FR23).
 *   - Production preflight: abort if the prebuilt frontend is missing (FR8c).
 *   - Hand off to PM2: foreground (default) via `pm2-runtime start` with a
 *     throwaway PM2_HOME keyed on the tag; `--background` via `pm2 start`
 *     against the shared daemon (FR13). `--dry-run` prints the resolved env
 *     and starts nothing. `--stop` deletes the background stack namespace.
 *
 * No dependencies beyond Node (PM2 guarantees Node is present). Resolution
 * is a pure function (NFR6), separate from spawning, and testable without PM2.
 *
 * Usage:
 *   node scripts/launch-stack.js [--fe_port N] [--be_port N] \
 *     [--automation_port N] [--ingress_port N] [--fe_bind A] [--be_bind A] \
 *     [--automation_bind A] [--ingress_bind A] \
 *     [--workspace_dir PATH] [--background] [--production] [--dry-run] [--stop]
 *
 * --workspace_dir: base directory for all agent-server data (conversations,
 *   bash events, session API key). Defaults to <repo_root>/workspace.
 *   Can also be set via WORKSPACE_DIR env var. The session API key is
 *   persisted at <workspace_dir>/dev-local-api-key.
 *
 * --stop: stop and delete the background stack for this checkout. Respects
 *   --production: `--stop` alone stops dev-<id>; `--production --stop` stops
 *   prod-<id>. Reads .dev-id and deletes only the matching namespace from the
 *   shared PM2 daemon. Idempotent; ignores all other flags.
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn, execSync } = require("node:child_process");
const { parseArgs } = require("node:util");

const LAUNCHER_PATH = __filename;
// The launcher lives under scripts/, so the repo root is its parent.
const REPO_ROOT = path.dirname(__dirname);

const PORT_BASES = { fe: 3000, be: 18000, automation: 18100, ingress: 9000 };
const PORT_STEP = 10; // id multiplier — MUST stay larger than PROD_PORT_OFFSET.
const PROD_PORT_OFFSET = 5; // separates prod from dev of the same id.
const PORT_MIN = 1024;
const PORT_MAX = 65535;
const LOOPBACK = "127.0.0.1";
// System CA bundle the backend's TLS clients (LLM provider calls) trust by
// default. Overridable via the SSL_CERT_FILE env var (FR23).
const SSL_CERT_FILE_DEFAULT = "/etc/ssl/certs/ca-certificates.crt";

const DEV_ID_FILE = path.join(REPO_ROOT, ".dev-id");
const CANVAS_BUILD_DIR = path.join(REPO_ROOT, "packages", "OpenHands", "build");
const CANVAS_BUILD_INDEX = path.join(CANVAS_BUILD_DIR, "index.html");
const ECOSYSTEM_FILE = path.join(REPO_ROOT, "ecosystem.config.js");
const BUILD_CACHE_FILE = path.join(CANVAS_BUILD_DIR, ".build-cache.json");
// Canonical builder for the runtime_services block the frontend injects into
// agent system prompts (the <RUNTIME_SERVICES> section). Consumed, not
// patched: the launcher builds the JSON and hands it to the ecosystem, which
// passes it to the ingress app so /server_info advertises every local service
// (agent-server, ingress, frontend, automation) to agents.
const RUNTIME_SERVICES_BUILDER = path.join(
  REPO_ROOT,
  "packages",
  "OpenHands",
  "scripts",
  "runtime-services-info.mjs",
);
function loadRuntimeServicesBuilder() {
  const mod = require(RUNTIME_SERVICES_BUILDER);
  const fn = mod.buildRuntimeServicesInfo ?? mod?.default?.buildRuntimeServicesInfo;
  if (typeof fn !== "function") {
    throw new Error(
      `Could not load buildRuntimeServicesInfo from ${RUNTIME_SERVICES_BUILDER} ` +
        "(runtime_services advertisement is unavailable).",
    );
  }
  return fn;
}

const BUILD_COMMAND = "npm run build --prefix packages/OpenHands";

// ── Pure resolution ──────────────────────────────────────────────────────────

function parseCli(argv) {
  const { values, tokens } = parseArgs({
    args: argv,
    options: {
      fe_port: { type: "string", short: "F" },
      be_port: { type: "string", short: "B" },
      automation_port: { type: "string", short: "A" },
      ingress_port: { type: "string", short: "I" },
      fe_bind: { type: "string" },
      be_bind: { type: "string" },
      automation_bind: { type: "string" },
      ingress_bind: { type: "string" },
      workspace_dir: { type: "string" },
      background: { type: "boolean", default: false },
      production: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      stop: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  return values;
}

function readDevId(devIdFile) {
  if (!fs.existsSync(devIdFile)) {
    throw new Error(
      `No .dev-id file at ${devIdFile}. Every checkout — including ` +
        `production — now requires a .dev-id with a unique positive ` +
        `integer. Run 'just setup' (which allocates one), or create it ` +
        `manually, e.g.: echo 1 > ${devIdFile}.`,
    );
  }
  const raw = String(fs.readFileSync(devIdFile, "utf8")).trim();
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(
      `.dev-id must be a positive integer (got ${JSON.stringify(raw)} at ` +
        `${devIdFile}). The launcher validates .dev-id; it never allocates ` +
        `one.`,
    );
  }
  return id;
}

/**
 * Resolve the session API key. Precedence:
 *   (1) LOCAL_BACKEND_API_KEY env var;
 *   (2) the persisted key at <workspace_dir>/dev-local-api-key; if missing/empty,
 *   (3) generate a fresh 256-bit (64-hex-char) key with the CSPRNG and
 *       persist it mode 0600 under that workspace path (never committed).
 */
function resolveSessionApiKey(workspaceDir) {
  const fromEnv = (process.env.LOCAL_BACKEND_API_KEY || "").trim();
  if (fromEnv) return fromEnv;

  const persistedKeyPath = path.join(workspaceDir, "dev-local-api-key");

  try {
    const persisted = fs.readFileSync(persistedKeyPath, "utf8").trim();
    if (persisted) return persisted;
  } catch {
    /* file absent — fall through to generation */
  }

  const { randomBytes } = require("node:crypto");
  const generated = randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(persistedKeyPath), { recursive: true });
  // Write under a restrictive umask so the key file is mode 0600 (credential).
  const prevMask = process.umask(0o177);
  try {
    fs.writeFileSync(persistedKeyPath, generated, { mode: 0o600 });
  } finally {
    process.umask(prevMask);
  }
  return generated;
}

function computeDefaultPort(service, id, isProduction) {
  const base = PORT_BASES[service];
  const offset = id * PORT_STEP + (isProduction ? PROD_PORT_OFFSET : 0);
  return base + offset;
}

function validatePort(service, value, source) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < PORT_MIN || n > PORT_MAX) {
    throw new Error(
      `Invalid ${service} port from ${source}: ${JSON.stringify(value)}. ` +
        `Must be an integer in ${PORT_MIN}-${PORT_MAX}.`,
    );
  }
  return n;
}

/**
 * Resolve one service's port. The flag value wins; otherwise the formula
 * default is used (each of the eight port flags defaults independently).
 */
function resolvePort(service, flagValue, id, isProduction) {
  if (flagValue !== undefined) {
    return validatePort(service, flagValue, `--${service}_port`);
  }
  const computed = computeDefaultPort(service, id, isProduction);
  return validatePort(service, computed, `default (base+id*step${isProduction ? "+prod-offset" : ""})`);
}

function resolveBind(service, flagValue) {
  // Precedence: flag, then the legacy DEV_*_BIND env (kept for continuity
  // with existing shell profiles), then loopback (a security property).
  if (flagValue !== undefined && flagValue !== "") return flagValue;
  const legacyEnvName = `DEV_${service.toUpperCase()}_BIND`;
  const fromLegacy = process.env[legacyEnvName];
  if (fromLegacy && fromLegacy.trim()) return fromLegacy.trim();
  return LOOPBACK;
}

function productionPreflight(isProduction, viteWorkingDir) {
  if (!isProduction) return;
  
  // Check if build is valid or needs rebuild
  const buildCheck = checkBuildCache(viteWorkingDir);
  if (!buildCheck.valid) {
    console.log(`[run-stack] ${buildCheck.reason}`);
    console.log(`[run-stack] Building production frontend...`);
    runBuild(viteWorkingDir);
  }
  
  if (!fs.existsSync(CANVAS_BUILD_INDEX)) {
    throw new Error(
      `Production requires a built frontend SPA at ` +
        `${path.dirname(CANVAS_BUILD_INDEX)} (missing ${CANVAS_BUILD_INDEX}). ` +
        `Build failed or was not executed.`,
    );
  }
}

/**
 * Check if the build cache is valid.
 * Returns { valid: boolean, reason: string }.
 * Cache is invalid if:
 * - No cache file exists
 * - Git SHA has changed (new commits or dirty state)
 * - VITE_WORKING_DIR has changed since last build
 * - Build command has changed
 */
function checkBuildCache(viteWorkingDir) {
  if (!fs.existsSync(BUILD_CACHE_FILE)) {
    return { valid: false, reason: "No build cache found. First production run." };
  }

  let cache;
  try {
    cache = JSON.parse(fs.readFileSync(BUILD_CACHE_FILE, "utf8"));
  } catch {
    return { valid: false, reason: "Build cache corrupted. Rebuilding." };
  }

  // Get current git SHA with dirty check
  let currentSha;
  try {
    currentSha = execSync("git rev-parse HEAD", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return { valid: false, reason: "Failed to get git SHA. Rebuilding." };
  }

  // Check for uncommitted changes in packages/OpenHands
  let hasUncommitted;
  try {
    const status = execSync("git status --porcelain packages/OpenHands", { cwd: REPO_ROOT, encoding: "utf8" });
    hasUncommitted = status.trim().length > 0;
  } catch {
    return { valid: false, reason: "Failed to check git status. Rebuilding." };
  }

  // Append -dirty suffix if there are uncommitted changes
  const effectiveSha = hasUncommitted ? `${currentSha}-dirty` : currentSha;

  if (cache.gitSha !== effectiveSha) {
    return { valid: false, reason: `Git SHA changed (${cache.gitSha.substring(0, 8)} -> ${effectiveSha.substring(0, 8)}). Rebuilding.` };
  }

  // Check if VITE_WORKING_DIR has changed
  if (cache.viteWorkingDir !== viteWorkingDir) {
    return { valid: false, reason: `VITE_WORKING_DIR changed (${cache.viteWorkingDir} -> ${viteWorkingDir}). Rebuilding.` };
  }

  // Check if build command has changed
  if (cache.buildCommand !== BUILD_COMMAND) {
    return { valid: false, reason: `Build command changed. Rebuilding.` };
  }

  return { valid: true, reason: "Build cache valid." };
}

/**
 * Run the production build with the correct VITE_WORKING_DIR.
 */
function runBuild(viteWorkingDir) {
  
  // Delete old build directory if it exists
  if (fs.existsSync(CANVAS_BUILD_DIR)) {
    console.log(`[run-stack] Removing old build directory: ${CANVAS_BUILD_DIR}`);
    fs.rmSync(CANVAS_BUILD_DIR, { recursive: true, force: true });
  }
  
  // Ensure the build directory exists
  fs.mkdirSync(CANVAS_BUILD_DIR, { recursive: true });

  // Run the build
  try {
    execSync(BUILD_COMMAND, {
      cwd: REPO_ROOT,
      env: { ...process.env, VITE_WORKING_DIR: viteWorkingDir },
      stdio: "inherit",
    });
  } catch (err) {
    throw new Error(`Build failed: ${err.message}`);
  }

  // Write cache after successful build
  writeBuildCache(viteWorkingDir);
}

/**
 * Write the build cache with current state.
 */
function writeBuildCache(viteWorkingDir) {
  let currentSha;
  try {
    currentSha = execSync("git rev-parse HEAD", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    // If we can't get SHA, write cache anyway without it
    currentSha = "unknown";
  }

  // Check for uncommitted changes in packages/OpenHands
  let hasUncommitted;
  try {
    const status = execSync("git status --porcelain packages/OpenHands", { cwd: REPO_ROOT, encoding: "utf8" });
    hasUncommitted = status.trim().length > 0;
  } catch {
    hasUncommitted = false;
  }

  // Append -dirty suffix if there are uncommitted changes
  const effectiveSha = hasUncommitted ? `${currentSha}-dirty` : currentSha;

  const cache = {
    gitSha: effectiveSha,
    viteWorkingDir,
    buildCommand: BUILD_COMMAND,
    builtAt: new Date().toISOString(),
  };

  fs.writeFileSync(BUILD_CACHE_FILE, JSON.stringify(cache, null, 2));
}

/**
 * Pure resolution of everything the stack needs. Imported/exported so it is
 * testable without PM2 (NFR6).
 * @returns {{fePort:number,bePort:number,ingressPort:number,
 *   feBind:string,beBind:string,ingressBind:string,
 *   tag:string,namespace:string,sessionApiKey:string,
 *   nodeEnv:string,isProduction:boolean,background:boolean,dryRun:boolean,
 *   pm2Home:(string|undefined),workspaceDir:string,conversationsDir:string,
 *   bashEventsDir:string,conversationWorkingDir:string}}
 */
function resolve(values) {
  const isProduction = values.production === true;
  const background = values.background === true;
  const dryRun = values["dry-run"] === true;

  const id = readDevId(DEV_ID_FILE);
  const tag = `${isProduction ? "prod" : "dev"}-${id}`;
  const nodeEnv = isProduction ? "production" : "development";

  const fePort = resolvePort("fe", values.fe_port, id, isProduction);
  const bePort = resolvePort("be", values.be_port, id, isProduction);
  const automationPort = resolvePort("automation", values.automation_port, id, isProduction);
  const ingressPort = resolvePort("ingress", values.ingress_port, id, isProduction);

  const feBind = resolveBind("fe", values.fe_bind);
  const beBind = resolveBind("be", values.be_bind);
  const automationBind = resolveBind("automation", values.automation_bind);
  const ingressBind = resolveBind("ingress", values.ingress_bind);

  // Resolve workspace directory: flag -> env var -> default (repo_root/workspace)
  const workspaceDirFlag = values.workspace_dir;
  let workspaceDir;
  let conversationsDir;
  let bashEventsDir;
  let automationDbPath;
  let automationStorageDir;
  let automationWorkspaceDir;
  if (workspaceDirFlag !== undefined) {
    if (workspaceDirFlag === "") {
      throw new Error("Workspace directory cannot be empty");
    }
    workspaceDir = path.resolve(workspaceDirFlag);
  } else {
    const fromEnv = process.env.WORKSPACE_DIR;
    if (fromEnv && fromEnv.trim()) {
      workspaceDir = path.resolve(fromEnv.trim());
    } else {
      workspaceDir = path.join(REPO_ROOT, "workspace");
    }
  }
  conversationsDir = path.join(workspaceDir, 'conversations');
  bashEventsDir = path.join(workspaceDir, 'bash_events');
  // Automation service data, kept under the workspace dir like the other
  // agent-server data: the SQLite DB file, the local file-store base
  // (uploaded tarballs), and the base dir for per-run workspaces.
  automationDbPath = path.join(workspaceDir, 'automation', 'automations.db');
  automationStorageDir = path.join(workspaceDir, 'automation', 'storage');
  automationWorkspaceDir = path.join(workspaceDir, 'automation', 'workspaces');

  // Resolve session API key using the workspace directory for persistence
  const sessionApiKey = resolveSessionApiKey(workspaceDir);

  // Per-conversation working dir base for conversations started without an
  // explicit workspace. The frontend reads it via import.meta.env.VITE_WORKING_DIR.
  // Defaults to "workspace/project" relative to agent-server home dir.
  // DEV honors this at serve time (Vite exposes VITE_* to import.meta.env).
  // PROD bakes it at build time — the served bundle must be rebuilt with the
  // env set (e.g., via `just setup --production`).
  const conversationWorkingDir = path.join(workspaceDir, 'project');

  // TLS trust bundle for the backend's outbound HTTPS calls (local LLM
  // providers, registries): the operator's SSL_CERT_FILE env var when set,
  // otherwise the system CA bundle (FR23).
  const sslCertFile =
    (process.env.SSL_CERT_FILE || "").trim() || SSL_CERT_FILE_DEFAULT;

  // Runtime-services advertisement (FR22): build the runtime_services block the
  // frontend renders into agent system prompts, so agents know every local
  // service (agent-server, ingress, frontend, automation) and how to reach the
  // automation API. Uses the canonical upstream builder; the mode label and
  // frontend kind mirror the reference agent-canvas launcher. Never fatal: if
  // the builder can't be loaded the stack still starts (agents just don't get
  // the advertisement).
  let runtimeServicesInfo;
  try {
    runtimeServicesInfo = JSON.stringify(
      loadRuntimeServicesBuilder()({
        mode: `${isProduction ? "prod" : "dev"}:automation`,
        agentServerPort: bePort,
        ingressPort,
        frontendPort: fePort,
        frontendKind: isProduction ? "static" : "vite",
        automation: { port: automationPort },
      }),
    );
  } catch (err) {
    console.error(`[run-stack] warning: runtime_services advertisement unavailable: ${err.message}`);
    runtimeServicesInfo = undefined;
  }

  // Foreground uses a throwaway PM2_HOME keyed on the tag so it never touches
  // the shared ~/.pm2 daemon. Background uses the shared daemon.
  const pm2Home = background ? undefined : `/tmp/pm2-fg-${tag}`;

  productionPreflight(isProduction, conversationWorkingDir);

  return {
    fePort,
    bePort,
    automationPort,
    ingressPort,
    feBind,
    beBind,
    automationBind,
    ingressBind,
    tag,
    namespace: tag,
    sessionApiKey,
    nodeEnv,
    isProduction,
    background,
    dryRun,
    pm2Home,
    workspaceDir,
    conversationsDir,
    bashEventsDir,
    automationDbPath,
    automationStorageDir,
    automationWorkspaceDir,
    conversationWorkingDir,
    sslCertFile,
    runtimeServicesInfo,
  };
}

/**
 * The environment the ecosystem consumes (FR interface). All required
 * vars are emitted; the ecosystem hard-errors if any required one is missing
 * (naming this launcher). NODE_ENV is always set (defaults to development).
 */
function buildStackEnv(r) {
  return {
    STACK_FE_PORT: String(r.fePort),
    STACK_BE_PORT: String(r.bePort),
    STACK_AUTOMATION_PORT: String(r.automationPort),
    STACK_INGRESS_PORT: String(r.ingressPort),
    STACK_FE_BIND: r.feBind,
    STACK_BE_BIND: r.beBind,
    STACK_AUTOMATION_BIND: r.automationBind,
    STACK_INGRESS_BIND: r.ingressBind,
    STACK_TAG: r.tag,
    STACK_SESSION_API_KEY: r.sessionApiKey,
    STACK_WORKSPACE_DIR: r.workspaceDir,
    STACK_CONVERSATIONS_DIR: r.conversationsDir,
    STACK_BASH_EVENTS_DIR: r.bashEventsDir,
    STACK_AUTOMATION_DB: r.automationDbPath,
    STACK_AUTOMATION_STORAGE_DIR: r.automationStorageDir,
    STACK_AUTOMATION_WORKSPACE_DIR: r.automationWorkspaceDir,
    STACK_VITE_WORKING_DIR: r.conversationWorkingDir,
    STACK_RUNTIME_SERVICES_INFO: r.runtimeServicesInfo ?? "",
    STACK_SSL_CERT_FILE: r.sslCertFile,
    NODE_ENV: r.nodeEnv,
  };
}

/**
 * Create the on-disk data directories the stack's services write to.
 *
 * `resolve()` stays pure (NFR6) and only *computes* these paths; this is the
 * single place the launcher materialises them. It runs only for real launches
 * (never on `--dry-run`). The automation SQLite DB is the hard dependency:
 * SQLite will not create its own parent directory, so a fresh checkout would
 * crash the automation app's migration step without this. The agent-server
 * creates its own conversations/bash_events dirs, and the automation storage
 * dir self-creates, but we create all of these up front so the services never
 * have to race to build them.
 */
function createRuntimeDirs(r) {
  const dirs = [
    path.dirname(r.automationDbPath),
    r.automationStorageDir,
    r.automationWorkspaceDir,
    r.conversationsDir,
    r.bashEventsDir,
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

// ── Spawning ─────────────────────────────────────────────────────────────────

function describeLaunch(r) {
  const runner = r.background ? "pm2" : "pm2-runtime";
  const envLines = Object.entries(buildStackEnv(r))
    .map(([k, v]) => `  ${k}=${v}`)
    .join("\n");
  const pm2HomeLine = r.pm2Home ? `  PM2_HOME=${r.pm2Home} (throwaway)` : `  PM2_HOME=<shared ~/.pm2>`;
  return [
    `[run-stack] runner: ${runner} start ecosystem.config.js`,
    `[run-stack] mode: ${r.isProduction ? "production" : "development"} / ${r.background ? "background" : "foreground"}`,
    `[run-stack] tag:  ${r.tag}`,
    `[run-stack] env:`,
    envLines,
    pm2HomeLine,
  ].join("\n");
}

function spawnPm2(r) {
  const runner = r.background ? "pm2" : "pm2-runtime";
  const childEnv = { ...process.env, ...buildStackEnv(r) };
  if (r.pm2Home) childEnv.PM2_HOME = r.pm2Home;

  const child = spawn(runner, ["start", ECOSYSTEM_FILE], {
    stdio: "inherit",
    env: childEnv,
  });
  child.on("error", (err) => {
    console.error(`[run-stack] failed to spawn ${runner}: ${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      console.error(`[run-stack] ${runner} stopped by ${signal}`);
      process.exit(1);
    }
    process.exit(code ?? 1);
  });
}

// ── Entry ────────────────────────────────────────────────────────────────────

/**
 * Stop and delete all background stack processes for this checkout.
 *
 * Reads .dev-id and the --production flag to select the matching namespace
 * (dev-<id> or prod-<id>) and deletes it from the shared PM2 daemon.
 * Idempotent: exits 0 if nothing was running. Respects --production so the
 * operator can stop one while leaving the other running.
 */
function stopBackgroundStack(id, production) {
  const ns = production ? `prod-${id}` : `dev-${id}`;
  let anyStopped = false;

  const promiseChain = Promise.resolve();
  return promiseChain.then(() => {
    return new Promise((resolve, reject) => {
      const child = spawn("pm2", ["delete", ns], { stdio: ["inherit", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", (err) => {
        if (err.code === "ENOENT") {
          console.error("[stop] pm2 is not installed. Cannot stop background processes.");
          return reject(new Error("pm2 not found"));
        }
        return reject(err);
      });
      child.on("exit", (code) => {
        const out = (stdout + stderr).trim();
        if (code === 0 && out.includes("delete")) {
          console.log(`[stop] namespace removed: ${ns}`);
          anyStopped = true;
        } else if (out.includes("not found") || out.includes("No process")) {
          // Normal: namespace exists but empty, or namespace absent
          console.log(`[stop] nothing stopped in namespace: ${ns}`);
        } else if (code === 0) {
          console.log(`[stop] nothing stopped in namespace: ${ns}`);
        } else {
          // pm2 could be down, etc. — not fatal
          console.log(`[stop] ${ns}: ${out || "pm2 may not be running"}`);
        }
        resolve();
      });
    });
  }).then(() => {
    if (anyStopped) {
      console.log("[stop] done — background processes for id " + id + " removed.");
    } else {
      console.log(`[stop] no background processes to stop for id ${id}.`);
    }
  });
}

function main() {
  let values;
  try {
    values = parseCli(process.argv.slice(2));
  } catch (err) {
    console.error(`[run-stack] flag error: ${err.message}`);
    console.error(
      `Usage: node scripts/launch-stack.js [--fe_port N] [--be_port N] ` +
        `[--automation_port N] [--ingress_port N] [--fe_bind A] [--be_bind A] ` +
        `[--automation_bind A] [--ingress_bind A] ` +
        `[--workspace_dir PATH] [--background] [--production] [--dry-run] [--stop]`,
    );
    process.exit(2);
  }

  // --stop bypasses all port/mode resolution; it only needs .dev-id + mode
  if (values.stop) {
    let id;
    try {
      id = readDevId(DEV_ID_FILE);
    } catch (err) {
      console.error(`[stop] ${err.message}`);
      process.exit(1);
    }
    stopBackgroundStack(id, values.production).catch(() => { process.exit(1); });
    return;
  }

  let r;
  try {
    r = resolve(values);
  } catch (err) {
    console.error(`[run-stack] ${err.message}`);
    process.exit(1);
  }

  if (r.dryRun) {
    console.log(describeLaunch(r));
    return;
  }

  console.error(describeLaunch(r));
  createRuntimeDirs(r);
  spawnPm2(r);

  if (r.background) {
    console.log(`\n  ✓ Stack started in background (namespace: ${r.tag})`);
    console.log(`    View logs: pm2 logs ${r.tag}\n`);
  }
}

module.exports = {
  resolve,
  buildStackEnv,
  computeDefaultPort,
  validatePort,
  resolveBind,
  PORT_BASES,
  PORT_STEP,
  PROD_PORT_OFFSET,
  PORT_MIN,
  PORT_MAX,
};

if (require.main === module) {
  main();
}
