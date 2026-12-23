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

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

before(async () => {
  // 実際のサーバーデータに触れないよう、一時フォルダにコピーして動かす
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mckanri-test-"));
  fs.copyFileSync(
    path.join(__dirname, "..", "server.js"),
    path.join(root, "server.js"),
  );
  fs.mkdirSync(file(), { recursive: true });
  fs.writeFileSync(file("server.jar"), "jar");
  const port = await freePort();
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

async function upload(params, body) {
  const response = await fetch(
    `${base}/api/upload?${new URLSearchParams(params)}`,
    { method: "POST", headers: { cookie }, body },
  );
  return { status: response.status, body: await response.json() };
}

test("アップロードはサブフォルダを作り、確認なしに上書きしない", async () => {
  const data = require("node:crypto").randomBytes(3 * 1024 * 1024);
  const params = { path: "up", name: "sub/日本語 ファイル.bin" };
  assert.equal((await upload(params, data)).status, 200);
  const saved = file("up", "sub", "日本語 ファイル.bin");
  assert.deepEqual(fs.readFileSync(saved), data);
  assert.equal((await upload(params, "new")).status, 409);
  assert.deepEqual(fs.readFileSync(saved), data);
  assert.equal(
    (await upload({ ...params, overwrite: "1" }, "new")).status,
    200,
  );
  assert.equal(fs.readFileSync(saved, "utf8"), "new");
  assert.equal((await upload({ name: "../../evil.txt" }, "x")).status, 400);
  assert.equal(fs.readdirSync(file("up", "sub")).length, 1);
});

test("アップロードを中断すると書きかけが残らない", async () => {
  const request = require("node:http").request(
    `${base}/api/upload?path=up&name=partial.bin`,
    { method: "POST", headers: { cookie, "content-length": 1000000 } },
  );
  request.on("error", () => {});
  request.write("x".repeat(1000));
  await until(
    () => fs.readdirSync(file("up")).some((name) => /upload$/.test(name)),
    "upload start",
  );
  request.destroy();
  await until(
    () => fs.readdirSync(file("up")).join() === "sub",
    "partial cleanup",
  );
});

test("複数のファイルをコピー・移動・削除できる", async () => {
  fs.mkdirSync(file("many", "dest"), { recursive: true });
  for (const name of ["1.txt", "2.txt"])
    fs.writeFileSync(file("many", name), name);
  const paths = ["many/1.txt", "many/2.txt"];
  const transfer = (mode, to, items = paths) =>
    call("POST", "/api/files/transfer", { mode, to, paths: items });

  assert.equal((await transfer("copy", "many")).status, 200);
  assert.equal(
    fs.readFileSync(file("many", "1 - コピー.txt"), "utf8"),
    "1.txt",
  );
  assert.equal((await transfer("move", "many/dest")).status, 200);
  assert.deepEqual(fs.readdirSync(file("many", "dest")).sort(), [
    "1.txt",
    "2.txt",
  ]);
  // 1つでも重複があれば、何も動かさない
  fs.writeFileSync(file("many", "1.txt"), "other");
  fs.writeFileSync(file("many", "3.txt"), "3");
  const conflict = await transfer("move", "many/dest", [
    "many/3.txt",
    "many/1.txt",
  ]);
  assert.equal(conflict.status, 409);
  assert.equal(fs.existsSync(file("many", "3.txt")), true);
  assert.equal((await transfer("move", "many/dest", ["many"])).status, 400);

  await ok("POST", "/api/files/delete", {
    paths: ["many/3.txt", "many/dest"],
  });
  assert.equal(fs.existsSync(file("many", "dest")), false);
  for (const bad of [[""], ["."], ["../data"], []])
    assert.equal(
      (await call("POST", "/api/files/delete", { paths: bad })).status,
      400,
    );
});

test("選んだファイルをまとめてダウンロードできる", async () => {
  const { url } = await ok("POST", "/api/archive", {
    path: "",
    names: ["many", "a.txt"],
  });
  const response = await fetch(base + url, { headers: { cookie } });
  assert.match(response.headers.get("content-disposition"), /files\.tar\.gz/);
  const tar = require("node:zlib").gunzipSync(
    Buffer.from(await response.arrayBuffer()),
  );
  assert.ok(tar.includes("./a.txt"));
  assert.ok(tar.includes("./many/1.txt"));
  assert.equal(
    (await call("POST", "/api/archive", { path: "", names: ["../data"] }))
      .status,
    400,
  );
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

test("プレイヤーの出入りがすぐ一覧に出る", async () => {
  fs.writeFileSync(
    file("server.properties"),
    `server-port=${await freePort()}\n`,
  );
  await ok("POST", "/api/start");
  const send = (command) => ok("POST", "/api/command", { command });
  const names = async () => {
    const { status, body } = await call("GET", "/api/players");
    return status === 200 ? body.players.map(({ name }) => name).join() : null;
  };
  await until(async () => (await names()) === "", "ping");

  // 顔の画像の問い合わせ (テストでは計4秒) を待たずに名前を返す
  await send("join Alice");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const askedAt = Date.now();
  assert.equal(await names(), "Alice");
  assert.ok(Date.now() - askedAt < 1500, `${Date.now() - askedAt}ms`);
  await until(
    async () => (await ok("GET", "/api/players")).players[0].skinUrl,
    "skin",
  );

  // 長さを表すバイトに「{」と同じ値が入っても読める
  await send("packet 15750");
  await send("join Bob");
  await until(async () => (await names()) === "Alice,Bob", "long packet");

  await send("leave Alice");
  await until(async () => (await names()) === "Bob", "leave");
  await ok("POST", "/api/stop");
  fs.rmSync(file("server.properties"));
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
