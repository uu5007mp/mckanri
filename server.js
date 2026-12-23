#!/usr/bin/env node
"use strict";

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const net = require("net");
const zlib = require("zlib");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { spawn } = require("child_process");

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const PUBLIC_DIR = path.join(ROOT, "public");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const STATE_PATH = path.join(DATA_DIR, "state.json");
const dotenvKeys = new Set();
function loadDotEnv() {
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const [rawKey, ...rest] = line.split("=");
    const key = rawKey.trim();
    if (!key) continue;
    if (!process.env[key]) {
      process.env[key] = rest
        .join("=")
        .trim()
        .replace(/^['\"]|['\"]$/g, "");
      dotenvKeys.add(key);
    }
  }
}

loadDotEnv();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = Number(
  process.env.MAX_UPLOAD_BYTES || 512 * 1024 * 1024,
);

const DEFAULT_CONFIG = {
  serverDir: path.join(ROOT, "minecraft-server"),
  jarPath: path.join(ROOT, "minecraft-server", "server.jar"),
  javaPath: "java",
  minMemory: "1G",
  maxMemory: "2G",
  backupDir: path.join(ROOT, "backups"),
  serverPort: "",
  jvmArgs: [],
  extraArgs: [],
  autoRestart: false,
  autoBackupHours: 0,
  maxAutoBackups: 7,
  adminPassword: process.env.MCKANRI_PASSWORD || "mckanri",
};

// 起動中でも安全に変更できる設定
const LIVE_CONFIG_KEYS = new Set([
  "adminPassword",
  "autoRestart",
  "autoBackupHours",
  "maxAutoBackups",
]);

const LOG_TAIL_BYTES = 512 * 1024;
const SAVE_TIMEOUT_MS = 60 * 1000;
const RESTART_DELAY_MS = 5000;
const RESTART_WINDOW_MS = 10 * 60 * 1000;
const RESTART_LIMIT = 3;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_LIMIT = 10;
const ARCHIVE_TOKEN_MS = 60 * 1000;
const UPLOAD_IDLE_MS = 2 * 60 * 1000;
const AUTO_BACKUP_PATTERN = /-auto(-\d+)?\.tar\.gz$/;

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml; charset=utf-8",
  ".jar": "application/java-archive",
  ".properties": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
};

let minecraft = null;
let currentLogPath = null;
let startedAt = null;
let lastExit = null;
let operation = null;
let stopRequested = false;
let shuttingDown = false;
let restartTimer = null;
let autoRestarts = [];
let lastAutoBackupAttempt = 0;
const loginFailures = new Map();
const archiveTokens = new Map();
let progress = null;
const sessions = new Map();
const PLAYER_PROFILE_TTL_MS = 1000 * 60 * 10;
const playerProfileCache = new Map();

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function text(
  res,
  status,
  body,
  type = "text/plain; charset=utf-8",
  extraHeaders = {},
) {
  res.writeHead(status, { "content-type": type, ...extraHeaders });
  res.end(body);
}

async function ensureDataFiles() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  if (!fs.existsSync(CONFIG_PATH)) {
    await saveConfig(DEFAULT_CONFIG);
  }
}

async function loadConfig() {
  await ensureDataFiles();
  const raw = await fsp.readFile(CONFIG_PATH, "utf8");
  const parsed = JSON.parse(raw);
  const config = {
    ...DEFAULT_CONFIG,
    ...parsed,
    jvmArgs: Array.isArray(parsed.jvmArgs) ? parsed.jvmArgs : [],
    extraArgs: Array.isArray(parsed.extraArgs) ? parsed.extraArgs : [],
  };
  if (process.env.MCKANRI_PASSWORD)
    config.adminPassword = process.env.MCKANRI_PASSWORD;
  return config;
}

async function saveConfig(config) {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  // 書き込み中に落ちても設定が壊れないよう、別名で書いてから置き換える
  const temporary = `${CONFIG_PATH}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
  await fsp.rename(temporary, CONFIG_PATH);
}

function publicConfig(config) {
  const { adminPassword, ...safe } = config;
  return safe;
}

async function saveState(state) {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

async function readRawBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw Object.assign(new Error("Request body is too large"), {
        status: 413,
      });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const raw = await readRawBody(req, MAX_JSON_BYTES);
  if (raw.length === 0) return {};
  try {
    const body = JSON.parse(raw.toString("utf8"));
    if (body && typeof body === "object") return body;
  } catch { }
  throw httpError(400, "Invalid JSON");
}

function parseCookies(req) {
  return Object.fromEntries(
    String(req.headers.cookie || "")
      .split(";")
      .filter(Boolean)
      .map((part) => {
        const [key, ...rest] = part.trim().split("=");
        return [decodeURIComponent(key), decodeURIComponent(rest.join("="))];
      }),
  );
}

function makeSession() {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, Date.now() + 1000 * 60 * 60 * 12);
  return token;
}

function isAuthed(req) {
  const token = parseCookies(req).mckanri_session;
  const expires = token && sessions.get(token);
  if (!expires || expires < Date.now()) {
    if (token) sessions.delete(token);
    return false;
  }
  sessions.set(token, Date.now() + 1000 * 60 * 60 * 12);
  return true;
}

function passwordSource(config) {
  if (process.env.MCKANRI_PASSWORD)
    return dotenvKeys.has("MCKANRI_PASSWORD") ? ".env" : "MCKANRI_PASSWORD";
  if (config.adminPassword && config.adminPassword !== "mckanri")
    return "Web設定(data/config.json)";
  return "初期値(mckanri)";
}

function timingSafeEqualString(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function isRunning() {
  return (
    minecraft !== null &&
    minecraft.exitCode === null &&
    minecraft.signalCode === null
  );
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function consoleLogPath(config) {
  return path.join(config.serverDir, "logs", "mckanri-console.log");
}

function resolveLogPath(config) {
  if (currentLogPath) return currentLogPath;
  const own = consoleLogPath(config);
  return fs.existsSync(own)
    ? own
    : path.join(config.serverDir, "logs", "latest.log");
}

async function getStatus() {
  const config = await loadConfig();
  const running = isRunning();
  return {
    running,
    pid: running ? minecraft.pid : null,
    startedAt: running ? startedAt : null,
    operation,
    progress,
    uploadLimit: MAX_UPLOAD_BYTES,
    restartPending: Boolean(restartTimer) && config.autoRestart,
    lastExit,
    config: publicConfig(config),
    logPath: resolveLogPath(config),
  };
}

function parseArgs(value, key) {
  const args =
    typeof value === "string" ? value.split(/\s+/).filter(Boolean) : value;
  if (!Array.isArray(args) || args.some((item) => typeof item !== "string"))
    throw httpError(400, `${key} must be an array or a space-separated string`);
  return args;
}

function parseNumber(value, key, { min, max, integer = false }) {
  const number = Number(value);
  if (
    !Number.isFinite(number) ||
    number < min ||
    number > max ||
    (integer && !Number.isInteger(number))
  )
    throw httpError(400, `${key} must be between ${min} and ${max}`);
  return number;
}

function validateConfig(input) {
  const config = { ...DEFAULT_CONFIG, ...input };
  for (const key of [
    "serverDir",
    "jarPath",
    "javaPath",
    "minMemory",
    "maxMemory",
    "backupDir",
  ]) {
    if (typeof config[key] !== "string" || config[key].trim() === "")
      throw httpError(400, `${key} is required`);
    config[key] = config[key].trim();
  }
  for (const key of ["minMemory", "maxMemory"]) {
    if (!/^\d+[kmg]?$/i.test(config[key]))
      throw httpError(400, `${key} は 2G や 512M の形式で指定してください`);
  }
  config.serverPort = String(config.serverPort ?? "").trim();
  if (config.serverPort)
    parseNumber(config.serverPort, "serverPort", {
      min: 1,
      max: 65535,
      integer: true,
    });
  config.jvmArgs = parseArgs(config.jvmArgs, "jvmArgs");
  config.extraArgs = parseArgs(config.extraArgs, "extraArgs");
  config.autoRestart = config.autoRestart === true;
  config.autoBackupHours = parseNumber(config.autoBackupHours, "autoBackupHours", {
    min: 0,
    max: 8760,
  });
  config.maxAutoBackups = parseNumber(config.maxAutoBackups, "maxAutoBackups", {
    min: 0,
    max: 10000,
    integer: true,
  });
  if (typeof input.adminPassword === "string" && input.adminPassword.trim())
    config.adminPassword = input.adminPassword.trim();
  return config;
}

async function updateConfig(input) {
  const current = await loadConfig();
  const config = validateConfig({ ...current, ...input });
  const needsStop = Object.keys(config).some(
    (key) =>
      !LIVE_CONFIG_KEYS.has(key) &&
      JSON.stringify(config[key]) !== JSON.stringify(current[key]),
  );
  if (needsStop && (isRunning() || operation))
    throw httpError(
      409,
      "起動中・処理中に変更できるのは、自動再起動・自動バックアップ・管理パスワードだけです。サーバーを停止してから保存してください",
    );
  await saveConfig(config);
  return { config: publicConfig(config) };
}

async function initServer(acceptEula) {
  const config = await loadConfig();
  await fsp.mkdir(path.join(config.serverDir, "logs"), { recursive: true });
  const eulaPath = path.join(config.serverDir, "eula.txt");
  if (acceptEula) {
    await fsp.writeFile(eulaPath, "eula=true\n");
  } else if (!fs.existsSync(eulaPath)) {
    await fsp.writeFile(eulaPath, "eula=false\n");
  }
  return { serverDir: config.serverDir, eulaPath };
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// 起動・停止・バックアップ・復元が同時に走らないようにする
async function exclusive(name, action) {
  if (operation)
    throw httpError(409, `${operation}の処理中です。完了してから実行してください`);
  operation = name;
  try {
    return await action();
  } finally {
    operation = null;
    progress = null;
  }
}

async function rotateConsoleLog(logPath) {
  await fsp.rename(logPath, `${logPath}.old`).catch((error) => {
    // ログを退避できなくても、追記で起動を続ける
    if (error.code !== "ENOENT")
      console.error(`failed to rotate console log: ${error.message}`);
  });
}

async function startServer() {
  if (isRunning()) return getStatus();
  if (shuttingDown) throw httpError(503, "mckanri is shutting down");
  cancelAutoRestart();
  const config = await loadConfig();
  if (!fs.existsSync(config.jarPath))
    throw httpError(400, `Minecraft server jar not found: ${config.jarPath}`);

  const logPath = consoleLogPath(config);
  await fsp.mkdir(path.dirname(logPath), { recursive: true });
  await rotateConsoleLog(logPath);
  const logStream = fs.createWriteStream(logPath, { flags: "a" });
  logStream.on("error", (error) =>
    console.error(`console log error: ${error.message}`),
  );
  currentLogPath = logPath;

  const args = [
    `-Xms${config.minMemory}`,
    `-Xmx${config.maxMemory}`,
    ...config.jvmArgs,
    "-jar",
    config.jarPath,
    "nogui",
  ];
  if (config.serverPort) args.push("--server-port", String(config.serverPort));
  args.push(...config.extraArgs);

  const child = spawn(config.javaPath, args, {
    cwd: config.serverDir,
    stdio: ["pipe", "pipe", "pipe"],
    detached: false,
  });
  // 終了直後の書き込みで EPIPE になっても管理ツールを落とさない
  child.stdin.on("error", () => {});
  try {
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } catch (error) {
    logStream.end(`[mckanri] failed to start: ${error.message}\n`);
    throw httpError(
      400,
      error.code === "ENOENT"
        ? `Javaコマンドが見つかりません: ${config.javaPath}`
        : `サーバーを起動できませんでした: ${error.message}`,
    );
  }
  child.on("error", (error) =>
    console.error(`minecraft process error: ${error.message}`),
  );

  minecraft = child;
  stopRequested = false;
  startedAt = new Date().toISOString();
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  child.once("exit", (code, signal) => {
    if (minecraft === child) minecraft = null;
    startedAt = null;
    const crashed = !stopRequested && code !== 0;
    lastExit = { at: new Date().toISOString(), code, signal, crashed };
    if (crashed) scheduleAutoRestart();
    saveState({ pid: null, stoppedAt: lastExit.at, code, signal, logPath }).catch(
      (error) => console.error(`failed to save state: ${error.message}`),
    );
  });
  child.once("close", (code, signal) => {
    logStream.end(`\n[mckanri] server exited code=${code} signal=${signal}\n`);
  });
  await saveState({ pid: child.pid, startedAt, logPath }).catch((error) =>
    console.error(`failed to save state: ${error.message}`),
  );
  return getStatus();
}

function cancelAutoRestart() {
  clearTimeout(restartTimer);
  restartTimer = null;
}

function scheduleAutoRestart() {
  cancelAutoRestart();
  restartTimer = setTimeout(async () => {
    restartTimer = null;
    try {
      if (isRunning() || shuttingDown) return;
      if (operation) return scheduleAutoRestart();
      const config = await loadConfig();
      if (!config.autoRestart) return;
      const now = Date.now();
      autoRestarts = autoRestarts.filter((at) => now - at < RESTART_WINDOW_MS);
      if (autoRestarts.length >= RESTART_LIMIT) {
        console.error("auto restart stopped: the server keeps crashing");
        return;
      }
      autoRestarts.push(now);
      await exclusive("自動再起動", startServer);
    } catch (error) {
      console.error(`auto restart failed: ${error.message}`);
      // 一時的な失敗なら、上限回数まで再試行する
      if (!isRunning() && !shuttingDown) scheduleAutoRestart();
    }
  }, RESTART_DELAY_MS);
}

function isChildRunning(child) {
  return child && child.exitCode === null && child.signalCode === null;
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    function cleanup() {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("close", onExit);
    }
    function onExit() {
      cleanup();
      resolve(true);
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve(!isChildRunning(child));
    }, timeoutMs);
    child.once("exit", onExit);
    child.once("close", onExit);
    if (!isChildRunning(child)) {
      onExit();
    }
  });
}

async function stopServer() {
  cancelAutoRestart();
  if (!isRunning()) return getStatus();
  stopRequested = true;
  const child = minecraft;
  try {
    child.stdin.write("stop\n");
  } catch { }
  let stopped = await waitForExit(child, 30000);
  if (!stopped && isChildRunning(child)) {
    child.kill("SIGTERM");
    stopped = await waitForExit(child, 10000);
  }
  if (!stopped && isChildRunning(child)) {
    child.kill("SIGKILL");
    await waitForExit(child, 5000);
  }
  return getStatus();
}

async function restartServer() {
  await stopServer();
  if (isRunning())
    throw Object.assign(
      new Error("Failed to stop Minecraft server before restart"),
      { status: 500 },
    );
  return startServer();
}

function sendCommand(command) {
  if (!isRunning())
    throw Object.assign(new Error("Minecraft server is not running"), {
      status: 409,
    });
  const line = String(command || "").trim();
  if (!line) throw httpError(400, "command is required");
  if (/[\r\n]/.test(line)) throw httpError(400, "command must be a single line");
  // コンソールからの stop はクラッシュとして扱わない
  if (/^\/?stop$/i.test(line)) stopRequested = true;
  minecraft.stdin.write(`${line}\n`);
  return { sent: line };
}

function stripAnsi(str) {
  return String(str || "").replace(/\x1b\[[0-9;]*m|\[\d+m/g, "");
}

function normalizeUuid(uuidWithoutHyphen) {
  if (!/^[0-9a-fA-F]{32}$/.test(String(uuidWithoutHyphen || ""))) return null;
  const value = uuidWithoutHyphen.toLowerCase();
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

async function fetchJson(url, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    return response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 名前はすぐ返し、顔の画像は裏で問い合わせて次回の更新から付ける
function playerProfile(name) {
  const safeName = String(name || "").trim();
  const base = { name: safeName, uuid: null, skinUrl: null };
  if (!safeName) return base;
  const cacheKey = safeName.toLowerCase();
  const cached = playerProfileCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  // 期限切れなら前回の内容を出したまま問い合わせ直す
  const value = cached?.value || base;
  playerProfileCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + PLAYER_PROFILE_TTL_MS,
  });
  fetchMojangProfile(safeName, cacheKey, base).catch(() => {});
  return value;
}

async function fetchMojangProfile(safeName, cacheKey, base) {
  const profile = await fetchJson(
    `https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(safeName)}`,
  );
  if (!profile || !profile.id) {
    playerProfileCache.set(cacheKey, {
      value: base,
      expiresAt: Date.now() + PLAYER_PROFILE_TTL_MS,
    });
    return base;
  }

  const uuid = normalizeUuid(profile.id);
  const result = { name: profile.name || safeName, uuid, skinUrl: null };
  const sessionProfile = await fetchJson(
    `https://sessionserver.mojang.com/session/minecraft/profile/${profile.id}`,
  );
  const textureProperty = sessionProfile?.properties?.find(
    (prop) => prop?.name === "textures" && prop?.value,
  );
  if (textureProperty) {
    try {
      const textureJson = JSON.parse(
        Buffer.from(textureProperty.value, "base64").toString("utf8"),
      );
      if (textureJson?.textures?.SKIN?.url)
        result.skinUrl = textureJson.textures.SKIN.url;
    } catch { }
  }
  playerProfileCache.set(cacheKey, {
    value: result,
    expiresAt: Date.now() + PLAYER_PROFILE_TTL_MS,
  });
  return result;
}

function writeVarInt(val) {
  const bytes = [];
  let uval = val >>> 0;
  while (true) {
    if ((uval & ~0x7F) === 0) {
      bytes.push(uval);
      return Buffer.from(bytes);
    }
    bytes.push((uval & 0x7F) | 0x80);
    uval >>>= 7;
  }
}

// 途中までしか届いていなければ null
function readVarInt(buffer, offset) {
  let value = 0;
  for (let i = 0; i < 5; i += 1) {
    if (offset + i >= buffer.length) return null;
    const byte = buffer[offset + i];
    value |= (byte & 0x7f) << (7 * i);
    if (!(byte & 0x80)) return { value, end: offset + i + 1 };
  }
  throw new Error("Invalid VarInt");
}

function pingMinecraft(host, port, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port, timeout: timeoutMs });

    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error("Timeout"));
    });

    socket.on('error', (err) => {
      reject(err);
    });

    socket.on("close", () => reject(new Error("Connection closed")));

    socket.once('connect', () => {
      const hostBuf = Buffer.from(host, 'utf8');
      const hostLen = writeVarInt(hostBuf.length);
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);

      const packetId = Buffer.from([0x00]);
      const protocol = writeVarInt(47);
      const state = writeVarInt(1);

      const payload = Buffer.concat([packetId, protocol, hostLen, hostBuf, portBuf, state]);
      const handshake = Buffer.concat([writeVarInt(payload.length), payload]);

      const requestPayload = Buffer.from([0x00]);
      const request = Buffer.concat([writeVarInt(requestPayload.length), requestPayload]);

      socket.write(Buffer.concat([handshake, request]));
    });

    let data = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
      try {
        // パケット長、パケットID、文字列長、JSON の順に並んでいる
        const packetLength = readVarInt(data, 0);
        if (!packetLength || data.length < packetLength.end + packetLength.value)
          return;
        const packetId = readVarInt(data, packetLength.end);
        const textLength = readVarInt(data, packetId.end);
        const body = data.subarray(
          textLength.end,
          textLength.end + textLength.value,
        );
        resolve(JSON.parse(body.toString("utf8")));
      } catch (error) {
        reject(error);
      }
      socket.destroy();
    });
  });
}

async function getServerPort(config) {
  if (config.serverPort) return Number(config.serverPort);
  const properties = await fsp
    .readFile(path.join(config.serverDir, "server.properties"), "utf8")
    .catch(() => "");
  return Number(/^server-port\s*=\s*(\d+)/m.exec(properties)?.[1]) || 25565;
}

async function getOnlinePlayers() {
  if (!isRunning()) return { online: 0, max: null, players: [] };
  const config = await loadConfig();
  const port = await getServerPort(config);
  try {
    const slp = await pingMinecraft("127.0.0.1", port);
    const online = slp.players?.online || 0;
    const max = slp.players?.max || 0;
    const sample = slp.players?.sample || [];
    return { online, max, players: sample.map((p) => playerProfile(p.name)) };
  } catch (error) {
    throw Object.assign(new Error("Failed to ping server: " + error.message), {
      status: 504,
    });
  }
}

async function readLogs(lines) {
  const count = Math.min(Math.max(Math.trunc(lines) || 120, 1), 5000);
  const { logPath } = await getStatus();
  const handle = await fsp.open(logPath, "r").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return "";
  try {
    // 巨大なログでも末尾だけを読む
    const { size } = await handle.stat();
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const rows = stripAnsi(buffer.subarray(0, bytesRead).toString("utf8")).split(
      /\r?\n/,
    );
    if (start > 0) rows.shift();
    return rows.slice(-count).join("\n");
  } finally {
    await handle.close();
  }
}

function spawnTar(args, cwd, stdio) {
  const child = spawn("tar", args, {
    cwd,
    stdio,
    env: { ...process.env, LC_ALL: "C" },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4000);
  });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      // GNU tar はログなどが読み取り中に変化しただけでも 1 を返す
      const onlyChanged =
        code === 1 &&
        /changed as we read it|removed before we read it/i.test(stderr);
      if (code === 0 || onlyChanged) resolve();
      else reject(httpError(500, stderr || `tar exited with code ${code}`));
    });
  });
  return { child, done };
}

// 通過したバイト数を、画面の進捗バー用に記録する
function trackProgress(step, total) {
  const state = { step, done: 0, total };
  progress = state;
  return new Transform({
    transform(chunk, _encoding, callback) {
      state.done += chunk.length;
      callback(null, chunk);
    },
  });
}

async function estimateTarSize(directory, excluded) {
  let total = 0;
  const pending = [path.resolve(directory)];
  while (pending.length) {
    const current = pending.pop();
    if (excluded.includes(current)) continue;
    const entries = await fsp
      .readdir(current, { withFileTypes: true })
      .catch(() => []);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      total += 512;
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) {
        const stat = await fsp.lstat(full).catch(() => null);
        // tar は 512 バイト単位で詰める
        if (stat) total += Math.ceil(stat.size / 512) * 512;
      }
    }
  }
  return total;
}

function isInside(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function waitForOutput(child, pattern, timeoutMs) {
  return new Promise((resolve) => {
    let buffer = "";
    const finish = (found) => {
      clearTimeout(timer);
      child.stdout.removeListener("data", onData);
      child.removeListener("exit", onExit);
      resolve(found);
    };
    const onData = (chunk) => {
      buffer = (buffer + chunk.toString("utf8")).slice(-8192);
      if (pattern.test(buffer)) finish(true);
    };
    const onExit = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.stdout.on("data", onData);
    child.once("exit", onExit);
  });
}

async function createArchive(config, kind = "") {
  await fsp.mkdir(config.backupDir, { recursive: true });
  // 前回の強制終了などで残った書きかけを片付ける
  for (const entry of await fsp.readdir(config.backupDir)) {
    if (/^minecraft-.*\.tar\.gz\.partial$/.test(entry))
      await fsp.rm(path.join(config.backupDir, entry), { force: true });
  }
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const base = `minecraft-${stamp}${kind ? `-${kind}` : ""}`;
  let name = `${base}.tar.gz`;
  for (let i = 2; fs.existsSync(path.join(config.backupDir, name)); i += 1)
    name = `${base}-${i}.tar.gz`;
  const archivePath = path.join(config.backupDir, name);
  const partialPath = `${archivePath}.partial`;

  const excludes = [
    ".mckanri.pid",
    ".mckanri.stdin",
    "session.lock",
    "*.mckanri-upload",
  ];
  if (isInside(config.serverDir, config.backupDir)) {
    // バックアップの中に過去のバックアップを含めない
    const relative = toPosix(path.relative(config.serverDir, config.backupDir));
    if (relative) excludes.push(`./${relative}`);
    else excludes.push("./minecraft-*.tar.gz", "./minecraft-*.tar.gz.partial");
  }
  const total = await estimateTarSize(config.serverDir, [
    path.resolve(config.backupDir),
  ]);
  // 標準出力経由にして、失敗した書きかけのファイルが一覧に残らないようにする
  const { child, done } = spawnTar(
    [...excludes.flatMap((item) => ["--exclude", item]), "-cf", "-", "."],
    config.serverDir,
    ["ignore", "pipe", "pipe"],
  );
  try {
    await Promise.all([
      pipeline(
        child.stdout,
        trackProgress("圧縮", total),
        zlib.createGzip(),
        fs.createWriteStream(partialPath),
      ),
      done,
    ]);
    await fsp.rename(partialPath, archivePath);
  } catch (error) {
    child.kill();
    await fsp.rm(partialPath, { force: true }).catch(() => {});
    throw error;
  }
  return { name, archivePath };
}

async function backupServer(kind = "") {
  const config = await loadConfig();
  if (!fs.existsSync(config.serverDir))
    throw httpError(400, `Server directory not found: ${config.serverDir}`);

  const child = isRunning() ? minecraft : null;
  let warning;
  let result;
  try {
    if (child) {
      // ワールドの書き込みを止め、保存を終えてから固める
      const saved = waitForOutput(child, /Saved the (game|world)/i, SAVE_TIMEOUT_MS);
      child.stdin.write("save-off\nsave-all flush\n");
      if (!(await saved))
        warning =
          "ワールド保存の完了を確認できないままバックアップしました。内容が古い可能性があります";
    }
    result = await createArchive(config, kind);
  } finally {
    if (child && isChildRunning(child)) child.stdin.write("save-on\n");
  }
  return { ...result, warning };
}

async function pruneAutoBackups() {
  const config = await loadConfig();
  if (!config.maxAutoBackups) return;
  const { backups } = await listBackups();
  const old = backups
    .filter((backup) => AUTO_BACKUP_PATTERN.test(backup.name))
    .slice(config.maxAutoBackups);
  for (const backup of old) await deleteBackup(backup.name);
}

async function runAutoBackup() {
  if (!isRunning() || operation || shuttingDown) return;
  const config = await loadConfig();
  if (!config.autoBackupHours) return;
  const interval = config.autoBackupHours * 60 * 60 * 1000;
  const { backups } = await listBackups();
  const newest = backups.find((backup) => AUTO_BACKUP_PATTERN.test(backup.name));
  const last = Math.max(
    newest ? Date.parse(newest.modifiedAt) : 0,
    lastAutoBackupAttempt,
  );
  if (Date.now() - last < interval) return;
  lastAutoBackupAttempt = Date.now();
  const result = await exclusive("自動バックアップ", () => backupServer("auto"));
  if (result.warning) console.warn(result.warning);
  await pruneAutoBackups();
}

async function restoreBackup(name) {
  if (isRunning())
    throw httpError(409, "復元する前にサーバーを停止してください");
  const config = await loadConfig();
  const archivePath = backupPath(config, name);
  if (!fs.existsSync(archivePath)) throw httpError(404, "File not found");
  cancelAutoRestart();

  const exists = fs.existsSync(config.serverDir);
  const serverDir = exists
    ? await fsp.realpath(config.serverDir)
    : path.resolve(config.serverDir);
  const backupDir = await fsp.realpath(config.backupDir);
  if (isInside(serverDir, backupDir) || isInside(serverDir, ROOT))
    throw httpError(
      400,
      "サーバーディレクトリの中にバックアップ先またはmckanri本体があるため復元できません。別の場所に設定してください",
    );

  // 展開に成功してから入れ替えるので、途中で失敗しても現在のデータは残る
  const suffix = Date.now();
  const archiveSize = (await fsp.stat(archivePath)).size;
  const staging = `${serverDir}.restore-${suffix}`;
  const previous = `${serverDir}.old-${suffix}`;
  let safety = null;
  await fsp.mkdir(staging, { recursive: true });
  try {
    const { child, done } = spawnTar(["-xzf", "-"], staging, [
      "pipe",
      "ignore",
      "pipe",
    ]);
    // tar の失敗理由を優先して返す
    const [, extracted] = await Promise.allSettled([
      pipeline(
        fs.createReadStream(archivePath),
        trackProgress("展開", archiveSize),
        child.stdin,
      ).catch((error) => {
        child.kill();
        throw error;
      }),
      done,
    ]);
    if (extracted.status === "rejected") throw extracted.reason;
    if ((await fsp.readdir(staging)).length === 0)
      throw httpError(400, "バックアップの中身が空です");
    if (exists) {
      safety = await createArchive(config, "pre-restore");
      await fsp.rename(serverDir, previous);
    }
    try {
      await fsp.rename(staging, serverDir);
    } catch (error) {
      if (exists) await fsp.rename(previous, serverDir);
      throw error;
    }
  } catch (error) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  let warning;
  await fsp.rm(previous, { recursive: true, force: true }).catch(() => {
    warning = `復元は完了しましたが、古いデータを削除できませんでした: ${previous}`;
  });
  return { restored: name, safetyBackup: safety?.name, warning };
}

async function listBackups() {
  const config = await loadConfig();
  await fsp.mkdir(config.backupDir, { recursive: true }).catch(() => {});
  let entries = [];
  try {
    entries = await fsp.readdir(config.backupDir);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const backups = [];
  for (const name of entries) {
    if (name.startsWith("minecraft-") && name.endsWith(".tar.gz")) {
      try {
        const stat = await fsp.stat(path.join(config.backupDir, name));
        backups.push({
          name,
          size: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        });
      } catch (e) {}
    }
  }
  backups.sort((a, b) => b.name.localeCompare(a.name));
  return { backups };
}

function backupPath(config, name) {
  if (
    typeof name !== "string" ||
    !name.startsWith("minecraft-") ||
    !name.endsWith(".tar.gz") ||
    /[\\/]/.test(name)
  )
    throw httpError(400, "Invalid backup name");
  return path.join(config.backupDir, name);
}

async function deleteBackup(name) {
  const target = backupPath(await loadConfig(), name);
  await fsp.rm(target, { force: true });
  return { deleted: name };
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

async function resolveServerPath(relativePath = "") {
  const config = await loadConfig();
  const root = path.resolve(config.serverDir);
  const target = path.resolve(root, String(relativePath || "."));
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw Object.assign(new Error("Invalid path"), { status: 400 });
  }
  return { config, root, target, relative: toPosix(path.relative(root, target)) };
}

async function listFiles(relativePath = "") {
  const { target, relative } = await resolveServerPath(relativePath);
  const stat = await fsp.stat(target).catch(() => null);
  if (!stat || !stat.isDirectory())
    throw Object.assign(new Error("Directory not found"), { status: 404 });
  const entries = await Promise.all(
    (await fsp.readdir(target)).map(async (name) => {
      const full = path.join(target, name);
      // リンク切れが1つあっても一覧全体を失敗させない
      const itemStat = await fsp.stat(full).catch(() => fsp.lstat(full));
      return {
        name,
        path: toPosix(path.join(relative, name)),
        type: itemStat.isDirectory() ? "directory" : "file",
        size: itemStat.size,
        modifiedAt: itemStat.mtime.toISOString(),
      };
    }),
  );
  entries.sort((a, b) =>
    a.type === b.type
      ? a.name.localeCompare(b.name)
      : a.type === "directory"
        ? -1
        : 1,
  );
  return {
    path: relative,
    parent:
      relative && path.dirname(relative) !== "." ? path.dirname(relative) : "",
    entries,
  };
}

async function deleteFile(relativePath) {
  const { target, relative } = await resolveServerPath(relativePath);
  if (!relative)
    throw Object.assign(new Error("Cannot delete server root"), {
      status: 400,
    });
  await fsp.rm(target, { recursive: true, force: true });
  return { deleted: relative };
}

async function makeDirectory(relativePath) {
  const { target, relative } = await resolveServerPath(relativePath);
  if (!relative)
    throw Object.assign(new Error("Directory name is required"), {
      status: 400,
    });
  await fsp.mkdir(target, { recursive: true });
  return { created: relative };
}

async function readTextFile(relativePath) {
  const { target, relative } = await resolveServerPath(relativePath);
  const stat = await fsp.stat(target).catch(() => null);
  if (!stat || !stat.isFile())
    throw Object.assign(new Error("File not found"), { status: 404 });
  if (stat.size > 1024 * 1024)
    throw Object.assign(new Error("Text editor supports files up to 1 MB"), {
      status: 413,
    });
  return { path: relative, content: await fsp.readFile(target, "utf8") };
}

async function writeTextFile(relativePath, content = "", createOnly = false) {
  const { target, relative } = await resolveServerPath(relativePath);
  if (!relative)
    throw Object.assign(new Error("File path is required"), { status: 400 });
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp
    .writeFile(target, String(content), {
      encoding: "utf8",
      flag: createOnly ? "wx" : "w",
    })
    .catch((error) => {
      if (error.code === "EEXIST")
        throw httpError(409, `${relative} は既に存在します`);
      throw error;
    });
  return { saved: relative };
}

async function renamePath(fromPath, toPath) {
  const from = await resolveServerPath(fromPath);
  const to = await resolveServerPath(toPath);
  if (!from.relative || !to.relative)
    throw Object.assign(new Error("Source and destination are required"), {
      status: 400,
    });
  const existing = await fsp.lstat(to.target).catch(() => null);
  const source = await fsp.lstat(from.target).catch(() => null);
  if (!source) throw httpError(404, "File not found");
  // 大文字小文字だけの変更は、環境によって同じファイルを指すので許可する
  if (existing && (existing.ino !== source.ino || existing.dev !== source.dev))
    throw httpError(409, `${to.relative} は既に存在します`);
  await fsp.mkdir(path.dirname(to.target), { recursive: true });
  await fsp.rename(from.target, to.target);
  return { renamed: from.relative, to: to.relative };
}

function requireNames(value) {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== "string" || !item)
  )
    throw httpError(400, "ファイルを選択してください");
  return value;
}

async function deleteFiles(paths) {
  const targets = await Promise.all(
    requireNames(paths).map((item) => resolveServerPath(item)),
  );
  if (targets.some(({ relative }) => !relative))
    throw httpError(400, "Cannot delete server root");
  const failed = [];
  for (const { target, relative } of targets)
    await fsp
      .rm(target, { recursive: true, force: true })
      .catch((error) => failed.push(`${relative} (${error.code})`));
  if (failed.length)
    throw httpError(500, `削除できませんでした: ${failed.join(", ")}`);
  return { deleted: targets.length };
}

function copyName(name, attempt) {
  const { name: base, ext } = path.parse(name);
  return `${base} - コピー${attempt > 1 ? ` ${attempt}` : ""}${ext}`;
}

async function transferFiles({ mode, paths, to }) {
  if (mode !== "move" && mode !== "copy")
    throw httpError(400, "mode must be move or copy");
  const destination = await resolveServerPath(to);
  const stat = await fsp.stat(destination.target).catch(() => null);
  if (!stat?.isDirectory()) throw httpError(404, "移動先のフォルダがありません");

  // 途中で止まらないよう、すべて確認してから実行する
  const plan = [];
  const conflicts = [];
  const taken = new Set();
  for (const item of requireNames(paths)) {
    const source = await resolveServerPath(item);
    if (!source.relative) throw httpError(400, "Invalid path");
    if (!(await fsp.lstat(source.target).catch(() => null)))
      throw httpError(404, `${source.relative} が見つかりません`);
    if (isInside(source.target, destination.target))
      throw httpError(400, "フォルダを自分自身の中には移動・コピーできません");
    let name = path.basename(source.target);
    const sameFolder = path.dirname(source.target) === destination.target;
    if (sameFolder && mode === "move") continue;
    const used = () =>
      taken.has(name) || fs.existsSync(path.join(destination.target, name));
    if (sameFolder) {
      const original = name;
      for (let i = 1; used(); i += 1) name = copyName(original, i);
    } else if (used()) conflicts.push(name);
    taken.add(name);
    plan.push([source.target, path.join(destination.target, name)]);
  }
  if (conflicts.length)
    throw httpError(409, `同じ名前が既に存在します: ${conflicts.join(", ")}`);

  for (const [source, target] of plan) {
    if (mode === "copy") {
      await fsp.cp(source, target, { recursive: true, verbatimSymlinks: true });
      continue;
    }
    try {
      await fsp.rename(source, target);
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
      // 別のディスクへは rename できない
      await fsp.cp(source, target, { recursive: true, verbatimSymlinks: true });
      await fsp.rm(source, { recursive: true, force: true });
    }
  }
  return { count: plan.length };
}

async function prepareArchive({ path: folder, names }) {
  const { target } = await resolveServerPath(folder);
  for (const name of requireNames(names)) {
    if (path.basename(name) !== name || name === "." || name === "..")
      throw httpError(400, "Invalid path");
    if (!(await fsp.lstat(path.join(target, name)).catch(() => null)))
      throw httpError(404, `${name} が見つかりません`);
  }
  const now = Date.now();
  for (const [key, value] of archiveTokens)
    if (value.expires < now) archiveTokens.delete(key);
  const token = crypto.randomBytes(16).toString("hex");
  archiveTokens.set(token, { target, names, expires: now + ARCHIVE_TOKEN_MS });
  return { url: `/api/archive?token=${token}` };
}

async function sendArchive(res, token) {
  const entry = archiveTokens.get(token);
  if (!entry || entry.expires < Date.now())
    throw httpError(404, "ダウンロードの期限が切れました。もう一度選んでください");
  const base = entry.names.length === 1 ? entry.names[0] : "files";
  const { child, done } = spawnTar(
    ["-czf", "-", ...entry.names.map((name) => `./${name}`)],
    entry.target,
    ["ignore", "pipe", "pipe"],
  );
  res.writeHead(200, {
    "content-type": "application/gzip",
    "content-disposition": attachment(`${base}.tar.gz`),
  });
  try {
    // 失敗したときに完了扱いにならないよう、tar の終了を確かめてから閉じる
    await Promise.all([pipeline(child.stdout, res, { end: false }), done]);
    res.end();
  } catch {
    child.kill();
    res.destroy();
  }
}

// 本文をメモリにためず、一時ファイルへ直接書き込む
async function uploadFile(req, params) {
  const name = params.get("name") || "";
  if (!name) throw httpError(400, "name is required");
  const tooLarge = () =>
    httpError(
      413,
      `アップロードできるのは${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)}MBまでです`,
    );
  if (Number(req.headers["content-length"]) > MAX_UPLOAD_BYTES)
    throw tooLarge();
  const { root, target } = await resolveServerPath(
    [params.get("path"), name].filter(Boolean).join("/"),
  );
  if (target === root) throw httpError(400, "Invalid upload path");
  const relative = toPosix(path.relative(root, target));
  const existing = await fsp.stat(target).catch(() => null);
  if (existing?.isDirectory())
    throw httpError(409, `${relative} という名前のフォルダがあります`);
  if (existing && params.get("overwrite") !== "1")
    throw httpError(409, `${relative} は既に存在します`);

  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${crypto.randomBytes(4).toString("hex")}.mckanri-upload`;
  let size = 0;
  req.setTimeout(UPLOAD_IDLE_MS, () => req.destroy());
  try {
    await pipeline(
      req,
      new Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          if (size > MAX_UPLOAD_BYTES) callback(tooLarge());
          else callback(null, chunk);
        },
      }),
      fs.createWriteStream(temporary, { flags: "wx" }),
    );
    await fsp.rename(temporary, target);
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    throw error;
  } finally {
    req.setTimeout(0);
  }
  const isJar = path.extname(target).toLowerCase() === ".jar";
  if (isJar && params.get("setJarPath") === "1")
    await saveConfig({ ...(await loadConfig()), jarPath: target });
  return { uploaded: relative, size };
}

function systemdUnit() {
  return `[Unit]\nDescription=mckanri Minecraft web manager\nAfter=network.target\n\n[Service]\nType=simple\nWorkingDirectory=${ROOT}\nExecStart=/usr/bin/node ${path.join(ROOT, "server.js")}\nRestart=on-failure\nEnvironment=HOST=0.0.0.0\nEnvironment=PORT=${PORT}\n# Put MCKANRI_PASSWORD=change-me in the .env file below.\nEnvironmentFile=-${path.join(ROOT, ".env")}\n\n[Install]\nWantedBy=multi-user.target\n`;
}

async function serveStatic(req, res, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, requested));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) return text(res, 403, "Forbidden");
  try {
    const data = await fsp.readFile(filePath);
    text(
      res,
      200,
      data,
      CONTENT_TYPES[path.extname(filePath)] || "application/octet-stream",
    );
  } catch (error) {
    text(
      res,
      error.code === "ENOENT" ? 404 : 500,
      error.code === "ENOENT" ? "Not found" : "Server error",
    );
  }
}

function attachment(fileName) {
  const name = encodeURIComponent(fileName);
  return `attachment; filename="${name}"; filename*=UTF-8''${name}`;
}

async function sendFile(res, target, headers) {
  const stat = await fsp.stat(target).catch(() => null);
  if (!stat || !stat.isFile()) throw httpError(404, "File not found");
  // 稼働中に伸び続けるログでも content-length を超えないよう範囲を固定する
  const stream = fs.createReadStream(target, {
    start: 0,
    end: Math.max(stat.size - 1, 0),
  });
  res.writeHead(200, {
    ...headers,
    "content-length": stat.size,
    "content-disposition": attachment(path.basename(target)),
  });
  // ダウンロードを中断されても例外にしない
  await pipeline(stream, res).catch(() => res.destroy());
}

function recentLoginFailures(ip) {
  const now = Date.now();
  for (const [key, times] of loginFailures) {
    const recent = times.filter((at) => now - at < LOGIN_WINDOW_MS);
    if (recent.length) loginFailures.set(key, recent);
    else loginFailures.delete(key);
  }
  return loginFailures.get(ip) || [];
}

async function handleLogin(req, res) {
  const ip = req.socket.remoteAddress || "";
  if (recentLoginFailures(ip).length >= LOGIN_LIMIT)
    throw httpError(
      429,
      "ログイン失敗が続いたため一時的に制限しています。5分ほど待ってください",
    );
  const config = await loadConfig();
  const body = await readJson(req);
  if (!timingSafeEqualString(body.password || "", config.adminPassword)) {
    loginFailures.set(ip, [...recentLoginFailures(ip), Date.now()]);
    return json(res, 401, {
      error: `Password is incorrect. Current password source: ${passwordSource(config)}`,
    });
  }
  loginFailures.delete(ip);
  const token = makeSession();
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "set-cookie": `mckanri_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200`,
  });
  res.end(JSON.stringify({ ok: true }));
}

async function handleApi(req, res, pathname) {
  if (req.method === "POST" && pathname === "/api/login")
    return handleLogin(req, res);
  if (req.method === "POST" && pathname === "/api/logout") {
    const token = parseCookies(req).mckanri_session;
    if (token) sessions.delete(token);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "set-cookie":
        "mckanri_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
    });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.method === "GET" && pathname === "/api/session") {
    const config = await loadConfig();
    return json(res, 200, {
      authenticated: isAuthed(req),
      passwordSource: passwordSource(config),
    });
  }
  if (!isAuthed(req)) return json(res, 401, { error: "Login required" });

  if (req.method === "GET" && pathname === "/api/status")
    return json(res, 200, await getStatus());
  if (req.method === "GET" && pathname === "/api/players")
    return json(res, 200, await getOnlinePlayers());
  if (req.method === "GET" && pathname === "/api/logs") {
    const url = new URL(req.url, `http://${req.headers.host}`);
    return json(res, 200, {
      logs: await readLogs(Number(url.searchParams.get("lines") || 120)),
    });
  }
  if (req.method === "GET" && pathname === "/api/systemd")
    return text(res, 200, systemdUnit());
  if (req.method === "GET" && pathname === "/api/files") {
    const url = new URL(req.url, `http://${req.headers.host}`);
    return json(res, 200, await listFiles(url.searchParams.get("path") || ""));
  }
  if (req.method === "GET" && pathname === "/api/file-text") {
    const url = new URL(req.url, `http://${req.headers.host}`);
    return json(
      res,
      200,
      await readTextFile(url.searchParams.get("path") || ""),
    );
  }
  if (req.method === "GET" && pathname === "/api/file") {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const { target } = await resolveServerPath(
      url.searchParams.get("path") || "",
    );
    return sendFile(res, target, {
      "content-type":
        CONTENT_TYPES[path.extname(target)] || "application/octet-stream",
    });
  }
  if (req.method === "POST" && pathname === "/api/config")
    return json(res, 200, await updateConfig(await readJson(req)));
  if (req.method === "POST" && pathname === "/api/init")
    return json(
      res,
      200,
      await initServer(Boolean((await readJson(req)).acceptEula)),
    );
  if (req.method === "POST" && pathname === "/api/start")
    return json(res, 200, await exclusive("起動", startServer));
  if (req.method === "POST" && pathname === "/api/stop")
    return json(res, 200, await exclusive("停止", stopServer));
  if (req.method === "POST" && pathname === "/api/restart")
    return json(res, 200, await exclusive("再起動", restartServer));
  if (req.method === "POST" && pathname === "/api/command")
    return json(res, 200, sendCommand((await readJson(req)).command));
  if (req.method === "POST" && pathname === "/api/backup")
    return json(res, 200, await exclusive("バックアップ", () => backupServer()));
  if (req.method === "POST" && pathname === "/api/restore") {
    const { file } = await readJson(req);
    return json(res, 200, await exclusive("復元", () => restoreBackup(file)));
  }
  if (req.method === "GET" && pathname === "/api/backups")
    return json(res, 200, await listBackups());
  if (req.method === "GET" && pathname === "/api/backup-dl") {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const target = backupPath(
      await loadConfig(),
      url.searchParams.get("file") || "",
    );
    return sendFile(res, target, { "content-type": "application/gzip" });
  }
  if (req.method === "DELETE" && pathname === "/api/backup") {
    const url = new URL(req.url, `http://${req.headers.host}`);
    return json(res, 200, await deleteBackup(url.searchParams.get("file") || ""));
  }
  if (req.method === "POST" && pathname === "/api/upload") {
    const url = new URL(req.url, `http://${req.headers.host}`);
    return json(res, 200, await uploadFile(req, url.searchParams));
  }
  if (req.method === "POST" && pathname === "/api/files/delete")
    return json(res, 200, await deleteFiles((await readJson(req)).paths));
  if (req.method === "POST" && pathname === "/api/files/transfer")
    return json(res, 200, await transferFiles(await readJson(req)));
  if (req.method === "POST" && pathname === "/api/archive")
    return json(res, 200, await prepareArchive(await readJson(req)));
  if (req.method === "GET" && pathname === "/api/archive") {
    const url = new URL(req.url, `http://${req.headers.host}`);
    return sendArchive(res, url.searchParams.get("token") || "");
  }
  if (req.method === "POST" && pathname === "/api/mkdir")
    return json(res, 200, await makeDirectory((await readJson(req)).path));
  if (req.method === "PUT" && pathname === "/api/file") {
    const body = await readJson(req);
    return json(res, 200, await writeTextFile(body.path, body.content, body.createOnly === true));
  }
  if (req.method === "POST" && pathname === "/api/rename") {
    const body = await readJson(req);
    return json(res, 200, await renamePath(body.from, body.to));
  }
  if (req.method === "DELETE" && pathname === "/api/file") {
    const url = new URL(req.url, `http://${req.headers.host}`);
    return json(res, 200, await deleteFile(url.searchParams.get("path") || ""));
  }
  return json(res, 404, { error: "API route not found" });
}

const server = http.createServer(async (req, res) => {
  try {
    let pathname;
    try {
      pathname = decodeURIComponent(
        new URL(req.url, `http://${req.headers.host}`).pathname,
      );
    } catch {
      return text(res, 400, "Bad request");
    }
    if (pathname.startsWith("/api/")) await handleApi(req, res, pathname);
    else await serveStatic(req, res, pathname);
  } catch (error) {
    if (res.headersSent) return res.destroy();
    json(res, error.status || 500, { error: error.message || "Server error" });
  }
});

// 既定の5分では、大きなファイルのアップロードが途中で切られる
server.requestTimeout = 6 * 60 * 60 * 1000;

ensureDataFiles().then(() => {
  server.listen(PORT, HOST, () =>
    console.log(`mckanri web is running at http://${HOST}:${PORT}`),
  );
});

setInterval(() => {
  runAutoBackup().catch((error) =>
    console.error(`auto backup failed: ${error.message}`),
  );
}, 60 * 1000).unref();

// ワールドの保存が終わるまで待ってから終了する
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  try {
    await stopServer();
  } finally {
    process.exit(0);
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
