#!/usr/bin/env node
import { spawn } from "node:child_process";
import { connect as connectSocket } from "node:net";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const suitesRoot = join(repoRoot, "apps", "ai-gateway-service", "src");
const DEFAULT_ROLE = "gateway_test";
const RESERVED_POSTGRES_PORT = 5432;
const DEFAULT_MAX_WORKERS = "1";
const DEFAULT_RUNS = 2;

export function parseArgs(argv) {
  const options = {
    repo: repoRoot,
    dataDir: null,
    port: null,
    runs: DEFAULT_RUNS,
    role: DEFAULT_ROLE,
    dbPrefix: "gateway_test_f079",
    maxWorkers: DEFAULT_MAX_WORKERS,
    binDir: "",
    wslDistro: "",
    wslUser: "postgres",
    pnpm: process.platform === "win32" ? "node.exe" : "pnpm",
    pnpmEntrypoint: process.platform === "win32" ? "C:/Program Files/nodejs/node_modules/corepack/dist/pnpm.js" : "",
    selfTest: false,
  };
  const valueOptions = new Set([
    "repo", "data-dir", "port", "runs", "role", "db-prefix", "max-workers",
    "bin-dir", "wsl-distro", "wsl-user", "pnpm", "pnpm-entrypoint",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--self-test") { options.selfTest = true; continue; }
    if (!argument.startsWith("--")) throw new Error(`unknown argument: ${argument}`);
    const [name, inlineValue] = argument.slice(2).split("=", 2);
    if (!valueOptions.has(name)) throw new Error(`unknown option: --${name}`);
    const value = inlineValue ?? argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`missing value for --${name}`);
    const property = {
      "data-dir": "dataDir",
      "db-prefix": "dbPrefix",
      "max-workers": "maxWorkers",
      "bin-dir": "binDir",
      "wsl-distro": "wslDistro",
      "wsl-user": "wslUser",
      "pnpm-entrypoint": "pnpmEntrypoint",
    }[name] ?? name;
    options[property] = value;
  }
  options.repo = resolve(options.repo);
  options.runs = Number.parseInt(options.runs, 10);
  if (options.port !== null && !/^\d+$/.test(String(options.port))) throw new Error("--port must be an integer");
  options.port = options.port === null ? null : Number.parseInt(options.port, 10);
  if (!Number.isInteger(options.runs) || options.runs < 1 || options.runs > 10) throw new Error("--runs must be an integer from 1 to 10");
  if (options.port !== null && (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535)) throw new Error("--port must be a TCP port from 1024 to 65535");
  if (!/^[1-8]$/.test(options.maxWorkers)) throw new Error("--max-workers must be an integer from 1 to 8");
  if (!/^[A-Za-z0-9_]+$/.test(options.role)) throw new Error("--role must be an unquoted PostgreSQL identifier");
  if (options.dbPrefix.length + String(options.runs).length + 1 > 63) throw new Error("--db-prefix plus run suffix must fit a PostgreSQL identifier");
  if (options.dataDir && !options.wslDistro) options.dataDir = resolve(options.dataDir);
  return options;
}

function fail(message) {
  throw new Error(`F-079 fixture refused: ${message}`);
}

export function assertSafeOptions(options) {
  if (process.env.AI_GATEWAY_TEST_POSTGRES_URL) fail("AI_GATEWAY_TEST_POSTGRES_URL is already set; refusing to override an external target");
  if (options.port === RESERVED_POSTGRES_PORT) fail("port 5432 is reserved; the disposable fixture must never touch the development instance");
  if (options.wslDistro) {
    if (options.dataDir && (!options.dataDir.startsWith("/") || !/^\/(?:tmp|dev\/shm)\/uai-f079-postgres-[A-Za-z0-9-]+$/.test(options.dataDir))) {
      fail("WSL data directory must be a unique /tmp or /dev/shm/uai-f079-postgres-* path");
    }
  } else {
    if (!options.binDir && !["win32", "linux", "darwin"].includes(process.platform)) fail(`unsupported platform: ${process.platform}`);
    const dataDir = options.dataDir;
    if (dataDir) {
      const pathFromRepo = relative(options.repo, dataDir);
      if (pathFromRepo === "" || (pathFromRepo !== ".." && !pathFromRepo.startsWith(`..${sep}`))) fail(`data directory must be outside the repository: ${dataDir}`);
      if (existsSync(dataDir)) fail(`data directory already exists: ${dataDir}`);
    }
  }
}

export function collectIntegrationSuites(directory = suitesRoot) {
  const walk = (currentDirectory, relativeDirectory = "") => {
    const files = [];
    for (const entry of readdirSync(currentDirectory, { withFileTypes: true })) {
      const relativePath = join(relativeDirectory, entry.name).replaceAll("\\", "/");
      if (entry.isDirectory()) files.push(...walk(join(currentDirectory, entry.name), relativePath));
      else if (entry.isFile() && /\.postgres\.integration\.test\.ts$/.test(entry.name)) files.push(relativePath);
    }
    return files;
  };
  return walk(directory).sort().map((path) => `apps/ai-gateway-service/src/${path}`);
}

function commandSpec(options, command, asUser) {
  const postgresCommand = new Set(["initdb", "pg_ctl", "pg_isready", "createdb", "dropdb"]).has(command);
  const wslCommand = postgresCommand || new Set(["mkdir", "chown", "rm", "test"]).has(command);
  if (options.wslDistro && wslCommand) {
    const postgresBin = options.binDir ? `${options.binDir.replace(/[\\/]+$/, "")}/${command}` : `/usr/lib/postgresql/14/bin/${command}`;
    const prefix = ["-d", options.wslDistro, "--"];
    if (asUser && options.wslUser && postgresCommand) prefix.push("runuser", "-u", options.wslUser, "--");
    return { executable: "wsl.exe", prefix: [...prefix, postgresCommand ? postgresBin : command] };
  }
  const executable = options.binDir && postgresCommand
    ? join(options.binDir, process.platform === "win32" ? `${command}.exe` : command)
    : command;
  return { executable, prefix: [] };
}

function spawnCommand(options, command, args, { asUser = true, env = process.env, cwd, capture = true } = {}) {
  const spec = commandSpec(options, command, asUser);
  const childEnv = { ...env, ...(options.wslDistro ? { MSYS_NO_PATHCONV: "1" } : {}) };
  const child = spawn(spec.executable, [...spec.prefix, ...args], {
    cwd,
    env: childEnv,
    windowsHide: true,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    shell: process.platform === "win32" && !options.wslDistro && /\.cmd$/i.test(spec.executable),
  });
  let stdout = "";
  let stderr = "";
  if (capture) {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
  }
  return new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolvePromise({ code: code ?? 1, signal, stdout, stderr }));
  });
}

async function runChecked(options, command, args, context = {}) {
  const result = await spawnCommand(options, command, args, context);
  if (result.code !== 0) {
    const detail = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
    throw new Error(`${command} exited ${result.code}${result.signal ? ` (${result.signal})` : ""}${detail ? `: ${detail.slice(-2000)}` : ""}`);
  }
  return result;
}

function isPortReachable(port) {
  return new Promise((resolvePromise) => {
    const socket = connectSocket({ host: "127.0.0.1", port });
    const timer = setTimeout(() => { socket.destroy(); resolvePromise(false); }, 500);
    socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolvePromise(true); });
    socket.once("error", () => { clearTimeout(timer); socket.destroy(); resolvePromise(false); });
  });
}

export async function findFreePort(options) {
  if (options.port !== null) {
    if (await isPortReachable(options.port)) fail(`requested port ${options.port} is already listening`);
    return options.port;
  }
  for (let port = 55443; port < 55543; port += 1) {
    if (port !== RESERVED_POSTGRES_PORT && !(await isPortReachable(port))) return port;
  }
  fail("no free disposable port in 55443-55542");
}

function makeDataDir(options) {
  const suffix = `${Date.now()}-${process.pid}-${randomUUID()}`;
  if (options.wslDistro) return `/dev/shm/uai-f079-postgres-${suffix}`;
  if (options.dataDir) return options.dataDir;
  const parent = tmpdir();
  const path = join(parent, `uai-f079-postgres-${suffix}`);
  return path;
}

async function prepareDataDir(options, dataDir) {
  if (options.wslDistro) {
    await runChecked(options, "mkdir", ["-m", "0700", "--", dataDir], { asUser: false });
    await runChecked(options, "chown", [`${options.wslUser}:${options.wslUser}`, dataDir], { asUser: false });
    return;
  }
  mkdirSync(dataDir, { mode: 0o700 });
}

async function removeDataDir(options, dataDir) {
  if (options.wslDistro) {
    await runChecked(options, "rm", ["-rf", "--", dataDir], { asUser: false });
    return !await remotePathExists(options, dataDir);
  }
  rmSync(dataDir, { recursive: true, force: true });
  return !existsSync(dataDir);
}

async function remotePathExists(options, path) {
  const result = await spawnCommand(options, "test", ["-e", path], { asUser: false });
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new Error(`could not verify fixture path cleanup (${result.code})`);
}

async function waitForPortRelease(port) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!(await isPortReachable(port))) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  return false;
}

export async function selfTest() {
  const checks = [];
  const expectReject = (name, fn) => {
    try { fn(); checks.push(`${name}: FAIL (accepted unsafe input)`); }
    catch { checks.push(`${name}: PASS`); }
  };
  expectReject("reserved development port", () => assertSafeOptions({ repo: repoRoot, port: 5432, dataDir: null, wslDistro: "" }));
  expectReject("repository data directory", () => assertSafeOptions({ repo: repoRoot, port: 55443, dataDir: join(repoRoot, ".pm", "fixture-data"), wslDistro: "" }));
  expectReject("non-isolated WSL data directory", () => assertSafeOptions({ repo: repoRoot, port: 55443, dataDir: "/etc/postgresql", wslDistro: "Ubuntu-Rattle" }));
  expectReject("malformed PostgreSQL port", () => parseArgs(["--port", "5432x"]));
  expectReject("unbounded run count", () => parseArgs(["--runs", "11"]));
  const suites = collectIntegrationSuites();
  if (suites.length === 0) throw new Error("no PostgreSQL integration suites were discovered");
  checks.push(`source suite discovery: PASS (${suites.length})`);
  console.log(checks.join("\n"));
}

export async function runFixture(options) {
  assertSafeOptions(options);
  const suites = collectIntegrationSuites();
  if (suites.length === 0) fail("no PostgreSQL integration suites were discovered");
  const results = [];
  for (let runNumber = 1; runNumber <= options.runs; runNumber += 1) {
    const dataDir = makeDataDir(options);
    const port = await findFreePort(options);
    const serverLog = options.wslDistro ? `${dataDir}/server.log` : join(dataDir, "server.log");
    let dataDirCreated = false;
    let started = false;
    let portReleased = false;
    let dataDirRemoved = false;
    try {
      await prepareDataDir(options, dataDir);
      dataDirCreated = true;
      await runChecked(options, "initdb", ["-D", dataDir, "-U", options.role, "--auth=trust", "--no-locale", "--no-sync"]);
      const postgresOptions = `-h 127.0.0.1 -p ${port} -c unix_socket_directories=${dataDir} -c fsync=off -c synchronous_commit=off -c full_page_writes=off`;
      await runChecked(options, "pg_ctl", ["-D", dataDir, "-l", serverLog, "-o", postgresOptions, "-w", "start"]);
      started = true;
      await runChecked(options, "pg_isready", ["-h", "127.0.0.1", "-p", String(port)]);
      const database = "postgres";
      const startedAt = new Date().toISOString();
      const url = `postgresql://${options.role}@127.0.0.1:${port}/${database}`;
      const result = await spawnCommand(options, options.pnpm, [
        ...(options.pnpmEntrypoint ? [options.pnpmEntrypoint] : []),
        "exec", "vitest", "run", "--maxWorkers=1", ...suites,
      ], {
        asUser: false,
        cwd: options.repo,
        env: {
          ...process.env,
          AI_GATEWAY_TEST_POSTGRES_URL: url,
          AI_GATEWAY_TEST_MAX_WORKERS: options.maxWorkers,
          AI_GATEWAY_TEST_POSTGRES_STATEMENT_TIMEOUT_MS: "30000",
          AI_GATEWAY_TEST_POSTGRES_TEST_TIMEOUT_MS: "180000",
        },
      });
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      results.push({ run: runNumber, database, startedAt, finishedAt: new Date().toISOString(), exitCode: result.code, suiteCount: suites.length, freshCluster: true });
      if (result.code !== 0) throw new Error(`Vitest run ${runNumber} failed with exit code ${result.code}`);
    } finally {
      if (started) await runChecked(options, "pg_ctl", ["-D", dataDir, "-m", "fast", "-w", "stop"]).catch((error) => process.stderr.write(`F-079 shutdown warning: ${error.message}\n`));
      portReleased = await waitForPortRelease(port).catch(() => false);
      if (portReleased && dataDirCreated) dataDirRemoved = await removeDataDir(options, dataDir).catch((error) => {
        process.stderr.write(`F-079 data cleanup warning: ${error.message}\n`);
        return false;
      });
      if (!portReleased) throw new Error(`disposable port ${port} was not released after run ${runNumber}`);
      if (!dataDirRemoved) throw new Error(`disposable cluster directory was not removed after run ${runNumber}: ${dataDir}`);
    }
    results[results.length - 1].port = port;
    results[results.length - 1].portReleased = portReleased;
    results[results.length - 1].dataDirRemoved = dataDirRemoved;
  }
  const passedRuns = results.filter((result) => result.exitCode === 0).length;
  if (passedRuns !== options.runs) throw new Error(`expected ${options.runs} passing runs, got ${passedRuns}`);
  const report = {
    fixture: "F-079",
    runs: results,
    suiteCount: suites.length,
    databaseLifecycle: "fresh disposable cluster/default database per run; cluster removal is the database cleanup boundary",
    databaseConnectionScope: "disposable loopback cluster only",
    postgresVersion: options.wslDistro ? "Ubuntu package PostgreSQL 14; CI uses PostgreSQL 17" : "see installed server version",
    externalEvidence: false,
  };
  console.log(JSON.stringify(report, null, 2));
  return report;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.selfTest) { await selfTest(); return; }
  const report = await runFixture(options);
  if (report.runs.some((run) => !run.portReleased || !run.dataDirRemoved)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
}
