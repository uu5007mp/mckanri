"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test, before, after } = require("node:test");

const PASSWORD = "test-password";
let root;
let manager;
let base;
let cookie;

const file = (...parts) => path.join(root, "minecraft-server", ...parts);

async function until(check, label) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`timeout: ${typeof label === "function" ? label() : label}`);
}

async function call(method, route, body) {
  const response = await fetch(base + route, {
    method,
    headers: { cookie: cookie || "" },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, body: await response.json(), response };
}

async function ok(method, route, body) {
  const result = await call(method, route, body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

before(async () => {
  // 実際のサーバーデータに触れないよう、一時フォルダにコピーして動かす
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mckanri-test-"));
  fs.copyFileSync(
    path.join(__dirname, "..", "server.js"),
    path.join(root, "server.js"),
  );
  fs.mkdirSync(file(), { recursive: true });
  fs.writeFileSync(file("server.jar"), "jar");
  const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  base = `http://127.0.0.1:${port}`;
  manager = spawn(
    process.execPath,
    ["-r", path.join(__dirname, "fixtures", "fake-java.js"), "server.js"],
    {
      cwd: root,
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        MCKANRI_PASSWORD: PASSWORD,
      },
    },
  );
  await until(
    () => fetch(`${base}/api/session`).then(() => true, () => false),
    "manager start",
  );
  const login = await call("POST", "/api/login", { password: PASSWORD });
  cookie = login.response.headers.get("set-cookie").split(";")[0];
});

after(async () => {
  await call("POST", "/api/stop").catch(() => {});
  manager.kill();
  await new Promise((resolve) => manager.once("exit", resolve));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

test("不正なURLで管理ツールが落ちない", async () => {
  const { port } = new URL(base);
  const reply = await new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () =>
      socket.write("GET // HTTP/1.1\r\nHost: x\r\n\r\n"),
    );
    socket.once("data", (data) => {
      socket.destroy();
      resolve(String(data));
    });
    socket.once("error", reject);
  });
  assert.match(reply, /^HTTP\/1\.1 400/);
  await ok("GET", "/api/status");
});

test("Javaが見つからなくても管理ツールが落ちない", async () => {
  await ok("POST", "/api/config", { javaPath: "no-such-java-command" });
  const result = await call("POST", "/api/start");
  assert.equal(result.status, 400);
  assert.match(result.body.error, /no-such-java-command/);
  assert.equal((await ok("GET", "/api/status")).running, false);
  await ok("POST", "/api/config", { javaPath: "fake-java" });
});

test("新規作成と名前変更で既存ファイルを上書きしない", async () => {
  fs.writeFileSync(file("a.txt"), "a");
  fs.writeFileSync(file("b.txt"), "b");
  const created = await call("PUT", "/api/file", {
    path: "a.txt",
    content: "",
    createOnly: true,
  });
  assert.equal(created.status, 409);
  const renamed = await call("POST", "/api/rename", {
    from: "a.txt",
    to: "b.txt",
  });
  assert.equal(renamed.status, 409);
  assert.equal(fs.readFileSync(file("a.txt"), "utf8"), "a");
  assert.equal(fs.readFileSync(file("b.txt"), "utf8"), "b");
});

test("不正な設定を拒否する", async () => {
  for (const body of [
    { maxMemory: "lots" },
    { serverPort: "99999" },
    { autoBackupHours: -1 },
  ])
    assert.equal((await call("POST", "/api/config", body)).status, 400);
});

test("起動ボタンを連打しても1つしか起動せず、JVM引数は-jarの前に入る", async () => {
  await ok("POST", "/api/config", { jvmArgs: "-Dx=1", extraArgs: "--extra" });
  const results = await Promise.all([
    call("POST", "/api/start"),
    call("POST", "/api/start"),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  await until(
    async () =>
      /args .*-Dx=1 -jar .*nogui --extra/.test(
        (await ok("GET", "/api/logs")).logs,
      ),
    "console log",
  );
});

test("起動中は安全な設定だけ変更できる", async () => {
  await ok("POST", "/api/config", { maxAutoBackups: 3 });
  const result = await call("POST", "/api/config", { maxMemory: "3G" });
  assert.equal(result.status, 409);
});

test("ワールドを保存してからバックアップし、復元できる", async () => {
  const { name, warning } = await ok("POST", "/api/backup");
  assert.equal(warning, undefined);
  await until(
    () => /save-on/.test(fs.readFileSync(file("commands.txt"), "utf8")),
    "save-on",
  );
  assert.match(
    fs.readFileSync(file("commands.txt"), "utf8"),
    /^save-off\r?\nsave-all flush\r?\nsave-on/,
  );
  assert.equal((await call("POST", "/api/restore", { file: name })).status, 409);

  await ok("POST", "/api/stop");
  fs.writeFileSync(file("world.txt"), "broken");
  fs.writeFileSync(file("added-later.txt"), "x");
  const { safetyBackup } = await ok("POST", "/api/restore", { file: name });
  assert.equal(fs.readFileSync(file("world.txt"), "utf8"), "saved");
  assert.equal(fs.existsSync(file("added-later.txt")), false);

  await ok("POST", "/api/restore", { file: safetyBackup });
  assert.equal(fs.readFileSync(file("world.txt"), "utf8"), "broken");
  assert.deepEqual(
    fs.readdirSync(root).filter((entry) => /\.(old|restore)-/.test(entry)),
    [],
  );
});

test("壊れたバックアップを復元しても現在のデータが残る", async () => {
  const name = "minecraft-broken.tar.gz";
  fs.writeFileSync(path.join(root, "backups", name), "not a tar");
  assert.equal((await call("POST", "/api/restore", { file: name })).status, 500);
  assert.equal(fs.readFileSync(file("world.txt"), "utf8"), "broken");
  const outside = await call("POST", "/api/restore", {
    file: "minecraft-/../../x.tar.gz",
  });
  assert.equal(outside.status, 400);
});

test("クラッシュ時だけ自動で再起動する", async () => {
  await ok("POST", "/api/config", { autoRestart: true });
  let last;
  const { startedAt } = await ok("POST", "/api/start");
  await ok("POST", "/api/command", { command: "crash" });
  await until(async () => {
    const status = await ok("GET", "/api/status");
    last = status;
    return (
      status.running && status.startedAt !== startedAt && !status.operation
    );
  }, () => `auto restart ${JSON.stringify(last)}`);
  const stopped = await ok("POST", "/api/stop");
  assert.equal(stopped.running, false);
  assert.equal(stopped.restartPending, false);
});

test("ログイン失敗が続くと制限する", async () => {
  for (let i = 0; i < 10; i += 1)
    assert.equal(
      (await call("POST", "/api/login", { password: "wrong" })).status,
      401,
    );
  const result = await call("POST", "/api/login", { password: PASSWORD });
  assert.equal(result.status, 429);
});
