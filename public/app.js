"use strict";

const $ = (selector) => document.querySelector(selector);
const form = $("#configForm");
const TABS = ["console", "files", "backups", "settings"];
const TEXT_FILE =
  /(^|\/)[^./]+$|\.(properties|ya?ml|json5?|txt|log|old|toml|conf|cfg|ini|md|sh|bat|mcmeta|mcfunction|csv|xml|html?|js|css|env|sk|secret)$/i;

let latestStatus = null;
let currentFilePath = "";
let currentEntries = [];
let editingPath = "";
let savedContent = "";
let configDirty = false;
let lastLogs = null;
let toastTimer = null;
const commandHistory = [];
let historyIndex = 0;

/* ── 共通 ── */

async function api(path, options = {}) {
  const isForm = options.body instanceof FormData;
  const response = await fetch(path, {
    ...options,
    headers: isForm ? {} : { "content-type": "application/json" },
    body: isForm
      ? options.body
      : options.body
        ? JSON.stringify(options.body)
        : undefined,
  });
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  if (!response.ok)
    throw new Error(payload.error || payload || `HTTP ${response.status}`);
  return payload;
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function button(label, onClick, className = "") {
  const node = el("button", { type: "button", className }, label);
  node.addEventListener("click", onClick);
  return node;
}

function showMessage(text, type = "info") {
  const toast = $("#toast");
  toast.textContent = text;
  toast.className = `toast ${type}`;
  toast.hidden = false;
  clearTimeout(toastTimer);
  if (type !== "busy")
    toastTimer = setTimeout(
      () => {
        toast.hidden = true;
      },
      type === "info" ? 4000 : 10000,
    );
}

function showError(error) {
  if (error.message === "Login required") {
    showApp(false);
    $("#toast").hidden = true;
    $("#loginMessage").textContent =
      "ログインの有効期限が切れました。もう一度ログインしてください。";
    return;
  }
  showMessage(error.message, "error");
}

function showApp(isAuthenticated) {
  $("#loginView").hidden = isAuthenticated;
  $("#appView").hidden = !isAuthenticated;
  if (!isAuthenticated) $("#passwordInput").focus();
}

// 確認と名前入力。キャンセル時は null を返す
function ask({ title, body = "", ok = "OK", danger = false, value }) {
  const dialog = $("#dialog");
  const input = $("#dialogInput");
  const hasInput = value !== undefined;
  $("#dialogTitle").textContent = title;
  $("#dialogBody").textContent = body;
  $("#dialogBody").hidden = !body;
  $("#dialogOk").textContent = ok;
  $("#dialogOk").className = danger ? "danger solid" : "primary";
  input.hidden = !hasInput;
  input.required = hasInput;
  input.value = value ?? "";
  dialog.returnValue = "";
  dialog.showModal();
  if (hasInput) {
    input.focus();
    const dot = input.value.lastIndexOf(".");
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  } else if (danger) $("#dialogCancel").focus();
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        if (dialog.returnValue !== "ok") resolve(null);
        else resolve(hasInput ? input.value.trim() || null : true);
      },
      { once: true },
    );
  });
}

async function run(busyLabel, action, busyButton = null) {
  busyButton?.classList.add("is-loading");
  if (busyButton) busyButton.disabled = true;
  showMessage(`${busyLabel}...`, "busy");
  try {
    showMessage((await action()) || "完了しました");
    await refreshStatus();
    return true;
  } catch (error) {
    showError(error);
    return false;
  } finally {
    if (busyButton) busyButton.disabled = false;
    busyButton?.classList.remove("is-loading");
    if (latestStatus) renderStatus();
  }
}

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatDate(value) {
  return new Date(value).toLocaleString("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/* ── サーバー状態 ── */

function formatUptime(startedAt) {
  const minutes = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(startedAt)) / 60000),
  );
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}日${hours}時間`;
  if (hours) return `${hours}時間${minutes % 60}分`;
  return `${minutes}分`;
}

function renderStatus() {
  const { running, pid, startedAt, operation, restartPending, lastExit } =
    latestStatus;
  const crashed = !running && lastExit?.crashed;
  const busy = Boolean(operation);

  let label = "停止中";
  let meta = "";
  if (running) {
    label = "起動中";
    meta = `稼働 ${formatUptime(startedAt)} / PID ${pid}`;
  } else if (crashed) {
    label = "異常終了";
    meta = restartPending
      ? "まもなく自動で再起動します"
      : `${formatDate(lastExit.at)} / code ${lastExit.code ?? lastExit.signal}`;
  }
  if (busy) meta = `${operation}の処理中`;
  $("#statusText").textContent = label;
  $("#statusMeta").textContent = meta;
  $("#statusBox").dataset.state = busy
    ? "busy"
    : running
      ? "running"
      : crashed
        ? "crashed"
        : "stopped";

  $("#startBtn").hidden = running;
  $("#restartBtn").hidden = !running;
  $("#stopBtn").hidden = !(running || restartPending);
  for (const id of ["#startBtn", "#restartBtn", "#stopBtn", "#backupBtn"])
    $(id).disabled = busy;
  for (const node of document.querySelectorAll(".restore-btn")) {
    node.disabled = busy || running;
    node.title = running ? "サーバーを停止すると復元できます" : "";
  }

  $("#commandInput").disabled = !running;
  $("#commandForm button").disabled = !running;
  $("#commandInput").placeholder = running
    ? "コマンドを入力（↑↓で履歴）"
    : "サーバーを起動すると入力できます";

  for (const node of form.querySelectorAll("[data-needs-stop]"))
    node.disabled = running;
  $("#lockedNote").hidden = !running;

  const { autoBackupHours, maxAutoBackups } = latestStatus.config;
  $("#backupPolicy").replaceChildren(
    autoBackupHours
      ? `自動バックアップ: ${autoBackupHours}時間ごと、${maxAutoBackups ? `最新${maxAutoBackups}件を保持` : "すべて保持"}`
      : "自動バックアップ: 無効",
    button("変更", () => showTab("settings"), "text-link"),
  );
}

async function loadStatus() {
  latestStatus = await api("/api/status");
  renderStatus();
}

async function refreshStatus() {
  await loadStatus();
  // 入力途中の設定を上書きしない
  if (!configDirty) fillConfig(latestStatus.config);
  await Promise.all([
    refreshLogs(),
    refreshFiles(currentFilePath),
    refreshPlayers(),
    refreshBackups(),
  ]);
}

async function confirmDisconnect(title, ok) {
  const count = Number($("#playersCount").dataset.online) || 0;
  return ask({
    title,
    body: count
      ? `参加中の${count}人が切断されます。`
      : "ワールドを保存してから停止します。",
    ok,
    danger: true,
  });
}

$("#startBtn").addEventListener("click", (event) =>
  run(
    "起動しています",
    async () => {
      await api("/api/start", { method: "POST" });
      return "起動しました";
    },
    event.currentTarget,
  ),
);
$("#stopBtn").addEventListener("click", async (event) => {
  const target = event.currentTarget;
  if (
    latestStatus.running &&
    !(await confirmDisconnect("サーバーを停止しますか？", "停止"))
  )
    return;
  run(
    "停止しています",
    async () => {
      await api("/api/stop", { method: "POST" });
      return "停止しました";
    },
    target,
  );
});
$("#restartBtn").addEventListener("click", async (event) => {
  const target = event.currentTarget;
  if (!(await confirmDisconnect("サーバーを再起動しますか？", "再起動")))
    return;
  run(
    "再起動しています",
    async () => {
      await api("/api/restart", { method: "POST" });
      return "再起動しました";
    },
    target,
  );
});

/* ── プレイヤー ── */

function renderPlayers(count, online, rows) {
  $("#playersCount").textContent = count;
  $("#playersCount").dataset.online = online;
  $("#playersList").replaceChildren(...rows);
}

async function refreshPlayers() {
  const note = (text) => el("p", { className: "hint" }, text);
  if (!latestStatus?.running)
    return renderPlayers("", 0, [note("サーバー停止中")]);
  try {
    const { online, max, players } = await api("/api/players");
    renderPlayers(
      `${online} / ${max ?? "?"}`,
      online,
      players.length
        ? players.map(playerRow)
        : [note(online ? "名前を取得できません" : "参加者はいません")],
    );
  } catch (error) {
    if (error.message === "Login required") throw error;
    // 起動直後はまだ応答がない
    renderPlayers("", 0, [note("サーバーの応答を待っています")]);
  }
}

function playerRow(player) {
  const face = el("div", { className: "player-face" });
  if (player.skinUrl)
    face.append(
      el("img", {
        src: player.skinUrl.replace(/^http:/, "https:"),
        alt: "",
        loading: "lazy",
      }),
    );
  return el(
    "div",
    { className: "player-row", title: player.uuid || "" },
    face,
    el("span", {}, player.name || "不明"),
  );
}

/* ── コンソール ── */

function logsAtBottom() {
  const logs = $("#logs");
  return logs.scrollHeight - logs.scrollTop - logs.clientHeight < 40;
}

function scrollLogsToEnd() {
  $("#logs").scrollTop = $("#logs").scrollHeight;
  $("#jumpBtn").hidden = true;
}

async function refreshLogs() {
  const { logs: text } = await api("/api/logs?lines=500");
  if (text === lastLogs) return;
  lastLogs = text;
  const logs = $("#logs");
  // 過去のログを読んでいる間は末尾へ飛ばさない
  const follow = logsAtBottom();
  const previousTop = logs.scrollTop;
  if (!text.trim())
    logs.replaceChildren("まだログはありません。起動するとここに表示されます。");
  else
    logs.replaceChildren(
      ...text.split("\n").map((line) => {
        let className = "";
        if (/\b(ERROR|FATAL|SEVERE)\b|^\s+at |^Caused by:|^[\w.$]+(Exception|Error)\b/.test(line))
          className = "log-error";
        else if (/\bWARN(ING)?\b/.test(line)) className = "log-warn";
        else if (line.startsWith("[mckanri]")) className = "log-note";
        return el("span", { className }, `${line}\n`);
      }),
    );
  if (follow) scrollLogsToEnd();
  else logs.scrollTop = previousTop;
}

$("#logs").addEventListener("scroll", () => {
  $("#jumpBtn").hidden = logsAtBottom();
});
$("#jumpBtn").addEventListener("click", scrollLogsToEnd);

$("#commandForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("#commandInput");
  const command = input.value.trim();
  if (!command) return;
  if (commandHistory.at(-1) !== command) commandHistory.push(command);
  historyIndex = commandHistory.length;
  input.value = "";
  scrollLogsToEnd();
  api("/api/command", { method: "POST", body: { command } })
    .then(() => setTimeout(() => refreshLogs().catch(() => {}), 300))
    .catch((error) => {
      if (!input.value) input.value = command;
      showError(error);
    });
});
$("#commandInput").addEventListener("keydown", (event) => {
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  event.preventDefault();
  const step = event.key === "ArrowUp" ? -1 : 1;
  historyIndex = Math.min(
    Math.max(historyIndex + step, 0),
    commandHistory.length,
  );
  event.target.value = commandHistory[historyIndex] || "";
});

/* ── ファイル ── */

function childPath(name) {
  return currentFilePath ? `${currentFilePath}/${name}` : name;
}

function openFolder(path) {
  refreshFiles(path).catch(showError);
}

function renderBreadcrumbs() {
  const parts = currentFilePath.split("/").filter(Boolean);
  const nodes = [button("サーバー", () => openFolder(""))];
  parts.forEach((part, index) => {
    const target = parts.slice(0, index + 1).join("/");
    nodes.push(
      el("span", { ariaHidden: "true" }, "/"),
      button(part, () => openFolder(target)),
    );
  });
  nodes.at(-1).setAttribute("aria-current", "page");
  $("#breadcrumbs").replaceChildren(...nodes);
}

function emptyRow(text) {
  return el("p", { className: "empty" }, text);
}

function fileRow(entry) {
  const isDirectory = entry.type === "directory";
  const download = () =>
    window.open(`/api/file?path=${encodeURIComponent(entry.path)}`, "_blank");
  const open = () => {
    if (isDirectory) openFolder(entry.path);
    // jar などを文字として開いて保存すると壊れるため、編集は文字ファイルだけ
    else if (TEXT_FILE.test(entry.path) && entry.size <= 1024 * 1024)
      openEditor(entry.path).catch(showError);
    else download();
  };
  const actions = el("div", { className: "row-actions" });
  if (!isDirectory) actions.append(button("ダウンロード", download, "quiet"));
  actions.append(
    button(
      "名前変更",
      async () => {
        const name = await ask({
          title: "名前を変更",
          value: entry.name,
          ok: "変更",
        });
        if (!name || name === entry.name) return;
        run("名前を変更しています", async () => {
          await api("/api/rename", {
            method: "POST",
            body: { from: entry.path, to: childPath(name) },
          });
          return `${name} に変更しました`;
        });
      },
      "quiet",
    ),
    button(
      "削除",
      async () => {
        const accepted = await ask({
          title: `${entry.name} を削除しますか？`,
          body: isDirectory
            ? "フォルダの中身もすべて削除されます。元に戻せません。"
            : "元に戻せません。",
          ok: "削除",
          danger: true,
        });
        if (!accepted) return;
        run("削除しています", async () => {
          await api(`/api/file?path=${encodeURIComponent(entry.path)}`, {
            method: "DELETE",
          });
          return `${entry.name} を削除しました`;
        });
      },
      "quiet danger",
    ),
  );
  return el(
    "div",
    { className: "row" },
    button(entry.name, open, `row-name ${isDirectory ? "folder" : "file"}`),
    el(
      "span",
      { className: "row-meta" },
      `${isDirectory ? "" : `${humanSize(entry.size)}　`}${formatDate(entry.modifiedAt)}`,
    ),
    actions,
  );
}

async function refreshFiles(targetPath = "") {
  const data = await api(`/api/files?path=${encodeURIComponent(targetPath)}`);
  currentFilePath = data.path || "";
  currentEntries = data.entries;
  renderBreadcrumbs();
  $("#fileList").replaceChildren(
    ...(data.entries.length
      ? data.entries.map(fileRow)
      : [emptyRow("このフォルダは空です。")]),
  );
}

async function uploadFiles(files, { setJarPath = false } = {}) {
  const list = [...files];
  if (!list.length) return;
  const targetPath = setJarPath ? "" : currentFilePath;
  const existing = setJarPath
    ? []
    : list.filter((file) =>
        currentEntries.some((entry) => entry.name === file.name),
      );
  if (
    existing.length &&
    !(await ask({
      title: "同じ名前のファイルを置き換えますか？",
      body: existing.map((file) => file.name).join("\n"),
      ok: "置き換える",
      danger: true,
    }))
  )
    return;
  run("アップロードしています", async () => {
    for (const file of list) {
      const body = new FormData();
      body.append("file", file);
      const query = new URLSearchParams({ path: targetPath });
      if (setJarPath) query.set("setJarPath", "1");
      await api(`/api/upload?${query}`, { method: "POST", body });
    }
    return list.length === 1
      ? `${list[0].name} をアップロードしました`
      : `${list.length}件をアップロードしました`;
  });
}

function bindUpload(buttonSelector, inputSelector, options) {
  const input = $(inputSelector);
  $(buttonSelector).addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    const files = [...input.files];
    input.value = "";
    uploadFiles(files, options);
  });
}
bindUpload("#uploadBtn", "#fileInput");
bindUpload("#jarUploadBtn", "#jarFileInput", { setJarPath: true });

$("#newFileBtn").addEventListener("click", async () => {
  const name = await ask({ title: "新規ファイル", value: "", ok: "作成" });
  if (!name) return;
  const path = childPath(name);
  const created = await run("作成しています", async () => {
    await api("/api/file", {
      method: "PUT",
      body: { path, content: "", createOnly: true },
    });
    return `${name} を作成しました`;
  });
  if (created) openEditor(path).catch(showError);
});
$("#newDirBtn").addEventListener("click", async () => {
  const name = await ask({ title: "新規フォルダ", value: "", ok: "作成" });
  if (!name) return;
  run("作成しています", async () => {
    await api("/api/mkdir", { method: "POST", body: { path: childPath(name) } });
    return `${name} を作成しました`;
  });
});

const browser = $("#fileBrowser");
const hasFiles = (event) => event.dataTransfer?.types.includes("Files");
browser.addEventListener("dragover", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  browser.classList.add("dragging");
});
browser.addEventListener("dragleave", (event) => {
  if (!browser.contains(event.relatedTarget))
    browser.classList.remove("dragging");
});
browser.addEventListener("drop", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  browser.classList.remove("dragging");
  uploadFiles(event.dataTransfer.files);
});

/* ── エディタ ── */

const editorDirty = () =>
  Boolean(editingPath) && $("#fileEditor").value !== savedContent;

function renderEditorState() {
  const dirty = editorDirty();
  $("#editorState").textContent = dirty ? "未保存" : "";
  $("#saveFileBtn").disabled = !dirty;
}

async function openEditor(filePath) {
  const { path, content } = await api(
    `/api/file-text?path=${encodeURIComponent(filePath)}`,
  );
  editingPath = path;
  $("#editorTitle").textContent = path;
  $("#fileEditor").value = content;
  // textarea が改行を LF にそろえるため、変更の判定は代入後の値で行う
  savedContent = $("#fileEditor").value;
  $("#fileEditor").dataset.crlf = content.includes("\r\n") ? "1" : "";
  $("#fileBrowser").hidden = true;
  $("#editorPanel").hidden = false;
  $("#fileEditor").setSelectionRange(0, 0);
  $("#fileEditor").scrollTop = 0;
  $("#fileEditor").focus();
  renderEditorState();
}

async function saveEditor() {
  if (!editorDirty()) return;
  const editor = $("#fileEditor");
  const path = editingPath;
  const value = editor.value;
  await run("保存しています", async () => {
    await api("/api/file", {
      method: "PUT",
      body: {
        path,
        content: editor.dataset.crlf ? value.replace(/\n/g, "\r\n") : value,
      },
    });
    if (editingPath === path) savedContent = value;
    return latestStatus?.running
      ? "保存しました。反映には再起動が必要な場合があります"
      : "保存しました";
  });
  renderEditorState();
}

$("#fileEditor").addEventListener("input", renderEditorState);
$("#saveFileBtn").addEventListener("click", saveEditor);
$("#closeEditorBtn").addEventListener("click", async () => {
  if (
    editorDirty() &&
    !(await ask({
      title: "変更を破棄しますか？",
      body: `${editingPath} の変更は保存されていません。`,
      ok: "破棄",
      danger: true,
    }))
  )
    return;
  editingPath = "";
  $("#editorPanel").hidden = true;
  $("#fileBrowser").hidden = false;
});
document.addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s")
    return;
  if (!$("#tab-files").classList.contains("active") || !editingPath) return;
  event.preventDefault();
  saveEditor();
});
window.addEventListener("beforeunload", (event) => {
  if (editorDirty() || configDirty) event.preventDefault();
});

/* ── バックアップ ── */

function backupKind(name) {
  if (/-pre-restore(-\d+)?\.tar\.gz$/.test(name)) return "復元前";
  if (/-auto(-\d+)?\.tar\.gz$/.test(name)) return "自動";
  return "手動";
}

function backupRow(backup) {
  const date = formatDate(backup.modifiedAt);
  return el(
    "div",
    { className: "row" },
    el(
      "div",
      { className: "backup-name" },
      el("strong", {}, date),
      el("span", { className: "tag" }, backupKind(backup.name)),
      el("small", {}, backup.name),
    ),
    el("span", { className: "row-meta" }, humanSize(backup.size)),
    el(
      "div",
      { className: "row-actions" },
      button(
        "復元",
        async () => {
          const accepted = await ask({
            title: `${date} の状態に戻しますか？`,
            body: "サーバーディレクトリ全体を置き換えます。現在のデータは先に自動でバックアップします。",
            ok: "復元",
            danger: true,
          });
          if (!accepted) return;
          run("復元しています", async () => {
            const { warning } = await api("/api/restore", {
              method: "POST",
              body: { file: backup.name },
            });
            return warning || `${date} の状態に復元しました`;
          });
        },
        "quiet restore-btn",
      ),
      button(
        "ダウンロード",
        () =>
          window.open(
            `/api/backup-dl?file=${encodeURIComponent(backup.name)}`,
            "_blank",
          ),
        "quiet",
      ),
      button(
        "削除",
        async () => {
          const accepted = await ask({
            title: "このバックアップを削除しますか？",
            body: `${date}（${humanSize(backup.size)}）\n元に戻せません。`,
            ok: "削除",
            danger: true,
          });
          if (!accepted) return;
          run("削除しています", async () => {
            await api(`/api/backup?file=${encodeURIComponent(backup.name)}`, {
              method: "DELETE",
            });
            return "バックアップを削除しました";
          });
        },
        "quiet danger",
      ),
    ),
  );
}

async function refreshBackups() {
  const { backups } = await api("/api/backups");
  $("#backupList").replaceChildren(
    ...(backups.length
      ? backups.map(backupRow)
      : [emptyRow("まだバックアップはありません。")]),
  );
  if (latestStatus) renderStatus();
}

$("#backupBtn").addEventListener("click", (event) =>
  run(
    "バックアップしています",
    async () => {
      const { warning } = await api("/api/backup", { method: "POST" });
      return warning || "バックアップを作成しました";
    },
    event.currentTarget,
  ),
);

/* ── 設定 ── */

function setConfigDirty(dirty) {
  configDirty = dirty;
  $("#saveBar").hidden = !dirty;
}

function fillConfig(config) {
  for (const [key, value] of Object.entries(config)) {
    const field = form.elements[key];
    if (!field) continue;
    if (field.type === "checkbox") field.checked = Boolean(value);
    else field.value = Array.isArray(value) ? value.join(" ") : value;
  }
  form.elements.adminPassword.value = "";
  setConfigDirty(false);
}

function collectConfig() {
  const fields = form.elements;
  const config = {
    autoRestart: fields.autoRestart.checked,
    autoBackupHours: fields.autoBackupHours.value || 0,
    maxAutoBackups: fields.maxAutoBackups.value || 0,
  };
  for (const key of [
    "serverDir",
    "jarPath",
    "javaPath",
    "minMemory",
    "maxMemory",
    "backupDir",
    "serverPort",
    "jvmArgs",
    "extraArgs",
  ])
    config[key] = fields[key].value;
  const password = fields.adminPassword.value.trim();
  if (password) config.adminPassword = password;
  return config;
}

form.addEventListener("input", () => setConfigDirty(true));
$("#resetConfigBtn").addEventListener("click", () =>
  fillConfig(latestStatus.config),
);
form.addEventListener("submit", (event) => {
  event.preventDefault();
  run("保存しています", async () => {
    await api("/api/config", { method: "POST", body: collectConfig() });
    setConfigDirty(false);
    return "設定を保存しました";
  });
});
$("#initBtn").addEventListener("click", async () => {
  const accepted = await ask({
    title: "Minecraft EULAに同意しますか？",
    body: "同意済みとして eula.txt を作成します。",
    ok: "同意する",
  });
  if (!accepted) return;
  run("作成しています", async () => {
    await api("/api/init", { method: "POST", body: { acceptEula: true } });
    return "EULAへの同意を記録しました";
  });
});
$("#systemdDetails").addEventListener("toggle", async (event) => {
  if (!event.target.open) return;
  try {
    $("#systemdOutput").textContent = await api("/api/systemd");
  } catch (error) {
    showError(error);
  }
});

/* ── 画面切り替えとログイン ── */

function showTab(name) {
  const tab = TABS.includes(name) ? name : TABS[0];
  for (const node of document.querySelectorAll(".tab-btn")) {
    if (node.dataset.tab === tab) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  }
  for (const node of document.querySelectorAll(".tab-content"))
    node.classList.toggle("active", node.id === `tab-${tab}`);
  history.replaceState(null, "", `#${tab}`);
  if (!latestStatus) return;
  if (tab === "console") scrollLogsToEnd();
  if (tab === "files") openFolder(currentFilePath);
  if (tab === "backups") refreshBackups().catch(showError);
}
for (const node of document.querySelectorAll(".tab-btn"))
  node.addEventListener("click", () => showTab(node.dataset.tab));
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

$("#toast").addEventListener("click", () => {
  $("#toast").hidden = true;
});
$("#dialogCancel").addEventListener("click", () => $("#dialog").close(""));

$("#loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("#loginForm button");
  submit.disabled = true;
  $("#loginMessage").textContent = "";
  try {
    await api("/api/login", {
      method: "POST",
      body: { password: $("#passwordInput").value },
    });
    $("#passwordInput").value = "";
    showApp(true);
    await refreshStatus();
    scrollLogsToEnd();
  } catch (error) {
    if ($("#loginView").hidden) showError(error);
    else
      $("#loginMessage").textContent = error.message.startsWith(
        "Password is incorrect",
      )
        ? "パスワードが違います。"
        : error.message;
  } finally {
    submit.disabled = false;
  }
});

$("#logoutBtn").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" }).catch(() => {});
  showApp(false);
});

showTab(location.hash.slice(1));
api("/api/session")
  .then(async ({ authenticated, passwordSource }) => {
    $("#passwordSource").textContent = passwordSource
      ? `現在のパスワード指定: ${passwordSource}`
      : "";
    showApp(authenticated);
    if (!authenticated) return;
    await refreshStatus();
    scrollLogsToEnd();
  })
  .catch((error) => {
    if ($("#appView").hidden) showApp(false);
    showError(error);
  });

function poll(action, intervalMs) {
  setTimeout(async () => {
    if (!$("#appView").hidden && !document.hidden) {
      try {
        await action();
      } catch (error) {
        if (error.message === "Login required") showError(error);
        else {
          $("#statusBox").dataset.state = "crashed";
          $("#statusText").textContent = "接続できません";
          $("#statusMeta").textContent = "mckanriへの再接続を試しています";
        }
      }
    }
    poll(action, intervalMs);
  }, intervalMs);
}

// 停止中も見に行き、クラッシュや自動再起動を画面に反映する
poll(async () => {
  const wasRunning = latestStatus?.running;
  const previousOperation = latestStatus?.operation;
  await loadStatus();
  await refreshLogs();
  if (wasRunning !== latestStatus.running) await refreshPlayers();
  if (previousOperation && !latestStatus.operation) await refreshBackups();
}, 3000);
poll(async () => {
  if (latestStatus?.running) await refreshPlayers();
}, 15000);
