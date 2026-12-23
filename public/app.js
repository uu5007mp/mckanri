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
let runningActions = 0;

/* ── 共通 ── */

// スリープ復帰後などに応答が来なくなっても、次の更新へ進めるようにする
const POLL_TIMEOUT_MS = 10000;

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

// 12x12 のドット絵。# が塗るマス
const ICONS = {
  folder: ["", " ####", " #####", " ##########", " ##########", " ##########", " ##########", " ##########", " ##########", " ##########"],
  file: ["  ######", "  #    ##", "  #    ###", "  #      #", "  # #### #", "  #      #", "  # #### #", "  #      #", "  # ##   #", "  #      #", "  ########"],
  chest: ["", " ##########", " #        #", " #        #", " ####  ####", " #  #  #  #", " #  ####  #", " #        #", " #        #", " #        #", " ##########"],
  image: ["", " ##########", " #        #", " # ##     #", " # ##  #  #", " #    ### #", " # # #### #", " ######## #", " #        #", " ##########"],
  console: ["", " ##", "  ##", "   ##", "    ##", "     ##", "    ##", "   ##", "  ##  #####", " ##   #####"],
  sliders: ["", "   ##", " ##########", "   ##", "", "       ##", " ##########", "       ##", "", "    ##", " ##########", "    ##"],
  exit: ["", " #####", " #", " #     ##", " #      ##", " #  #######", " #  #######", " #      ##", " #     ##", " #", " #####"],
  plus: ["", "", "     ##", "     ##", "     ##", "  ########", "  ########", "     ##", "     ##", "     ##"],
  up: ["", "     ##", "    ####", "   ######", "  ## ## ##", "     ##", "     ##", "     ##", "", " ##########", " ##########"],
  dots: ["", "", "", "", "", " ##  ##  ##", " ##  ##  ##"],
};

function pixelIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  const runs = ICONS[name].flatMap((row, y) =>
    [...row.matchAll(/#+/g)].map(
      (match) => `M${match.index} ${y}h${match[0].length}v1h-${match[0].length}z`,
    ),
  );
  path.setAttribute("d", runs.join(""));
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `icon icon-${name}`);
  svg.append(path);
  return svg;
}
for (const node of document.querySelectorAll("[data-icon]"))
  node.prepend(pixelIcon(node.dataset.icon));

// ratio が null のときは、量の分からない処理として動くバーにする
function setBar(node, ratio) {
  const known = ratio !== null;
  const value = known ? Math.min(Math.max(ratio, 0), 1) : 1;
  node.classList.toggle("unknown", !known);
  node.firstElementChild.style.clipPath = known
    ? `inset(0 ${100 - value * 100}% 0 0)`
    : "";
  if (known) node.setAttribute("aria-valuenow", Math.floor(value * 100));
  else node.removeAttribute("aria-valuenow");
}

let menuOpener = null;

function openMenu(x, y, items, opener = null) {
  const menu = $("#menu");
  menu.replaceChildren(
    ...items.map(({ label, key, danger, action }) => {
      const node = button(
        label,
        () => {
          closeMenu();
          action();
        },
        danger ? "danger" : "",
      );
      node.setAttribute("role", "menuitem");
      if (key) node.append(el("kbd", {}, key));
      return node;
    }),
  );
  menu.hidden = false;
  menuOpener = opener;
  // ボタンから開いたときは右端をそろえ、画面からはみ出さない位置に置く
  const left = opener ? x - menu.offsetWidth : x;
  menu.style.left = `${Math.max(8, Math.min(left, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y + 2, innerHeight - menu.offsetHeight - 8))}px`;
  menu.firstElementChild.focus({ preventScroll: true });
}

function closeMenu() {
  if ($("#menu").hidden) return;
  $("#menu").hidden = true;
  if (menuOpener?.isConnected) menuOpener.focus({ preventScroll: true });
  menuOpener = null;
}

$("#menu").addEventListener("keydown", (event) => {
  const items = [...$("#menu").children];
  const index = items.indexOf(document.activeElement);
  if (event.key === "ArrowDown") items[(index + 1) % items.length].focus();
  else if (event.key === "ArrowUp") items.at(index - 1).focus();
  else if (event.key === "Escape" || event.key === "Tab") closeMenu();
  else return;
  event.preventDefault();
  event.stopPropagation();
});
document.addEventListener("pointerdown", (event) => {
  if (!$("#menu").contains(event.target)) closeMenu();
});
window.addEventListener("resize", closeMenu);
document.addEventListener("scroll", closeMenu, true);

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
function ask({ title, body = "", ok = "OK", danger = false, value, alt }) {
  const dialog = $("#dialog");
  const input = $("#dialogInput");
  const hasInput = value !== undefined;
  $("#dialogTitle").textContent = title;
  $("#dialogBody").textContent = body;
  $("#dialogBody").hidden = !body;
  $("#dialogOk").textContent = ok;
  $("#dialogOk").className = danger ? "danger solid" : "primary";
  $("#dialogAlt").textContent = alt || "";
  $("#dialogAlt").hidden = !alt;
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
        if (dialog.returnValue === "alt") resolve("alt");
        else if (dialog.returnValue !== "ok") resolve(null);
        else resolve(hasInput ? input.value.trim() || null : true);
      },
      { once: true },
    );
  });
}

async function run(busyLabel, action, busyButton = null) {
  runningActions += 1;
  busyButton?.classList.add("is-loading");
  if (busyButton) busyButton.disabled = true;
  showMessage(`${busyLabel}...`, "busy");
  // 時間のかかる処理なら、すぐに進捗バーを出す
  setTimeout(() => runningActions && loadStatus().catch(() => {}), 250);
  try {
    showMessage((await action()) || "完了しました");
    await refreshStatus();
    return true;
  } catch (error) {
    showError(error);
    return false;
  } finally {
    runningActions -= 1;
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
  const {
    running,
    pid,
    startedAt,
    operation,
    progress,
    restartPending,
    lastExit,
  } = latestStatus;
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
  let ratio = null;
  if (busy) {
    meta = `${operation}の処理中`;
    if (progress?.total) {
      // 見積もりなので、終わるまでは100%と表示しない
      ratio = Math.min(progress.done / progress.total, 0.99);
      meta += `: ${progress.step} ${Math.floor(ratio * 100)}%（${humanSize(progress.done)}）`;
    }
  }
  $("#operationBar").hidden = !busy;
  setBar($("#operationBar"), ratio);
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
    button("変更", () => navigate("settings"), "text-link"),
  );
}

async function loadStatus() {
  latestStatus = await api("/api/status", {
    signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
  });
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

let lastPlayers = "";

function renderPlayers(count, online, rows) {
  // 変化がなければ作り直さず、顔の画像のちらつきを防ぐ
  const next = count + rows.map((row) => row.outerHTML).join("");
  if (next === lastPlayers) return;
  lastPlayers = next;
  $("#playersCount").textContent = count;
  $("#playersCount").dataset.online = online;
  $("#playersList").replaceChildren(...rows);
}

async function refreshPlayers() {
  const note = (text) => el("p", { className: "hint" }, text);
  if (!latestStatus?.running)
    return renderPlayers("", 0, [note("サーバー停止中")]);
  try {
    const { online, max, players } = await api("/api/players", {
      signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
    });
    // 問い合わせている間に停止していたら、古い一覧を出さない
    if (!latestStatus.running) return;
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
  const { logs: text } = await api("/api/logs?lines=500", {
    signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
  });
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

const DRAG_TYPE = "application/x-mckanri";
const selected = new Set();
let selectionAnchor = null;
let fileFilter = "";
let fileSort = { key: "name", direction: 1 };

const joinPath = (...parts) => parts.filter(Boolean).join("/");
const childPath = (name) => joinPath(currentFilePath, name);
const isDirectory = (entry) => entry.type === "directory";

function openFolder(path) {
  navigate("files", path);
}

function crumbs(path, onOpen) {
  const parts = path.split("/").filter(Boolean);
  const nodes = [button("サーバー", () => onOpen(""))];
  nodes[0].dataset.drop = "";
  parts.forEach((part, index) => {
    const target = parts.slice(0, index + 1).join("/");
    const crumb = button(part, () => onOpen(target));
    crumb.dataset.drop = target;
    nodes.push(el("span", { ariaHidden: "true" }, "/"), crumb);
  });
  nodes.at(-1).setAttribute("aria-current", "page");
  return nodes;
}

function emptyRow(text) {
  return el("p", { className: "empty" }, text);
}

function visibleEntries() {
  const { key, direction } = fileSort;
  const query = fileFilter.toLowerCase();
  return currentEntries
    .filter((entry) => entry.name.toLowerCase().includes(query))
    .sort((a, b) => {
      if (a.type !== b.type) return isDirectory(a) ? -1 : 1;
      const byName = a.name.localeCompare(b.name, "ja", { numeric: true });
      if (key === "name") return byName * direction;
      const difference =
        key === "size"
          ? isDirectory(a)
            ? 0
            : a.size - b.size
          : Date.parse(a.modifiedAt) - Date.parse(b.modifiedAt);
      return difference * direction || byName;
    });
}

function fileIcon(entry) {
  if (isDirectory(entry)) return "folder";
  if (/\.(jar|zip|gz|tar|tgz|rar|7z)$/i.test(entry.name)) return "chest";
  if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(entry.name)) return "image";
  return "file";
}

function openEntry(entry) {
  if (isDirectory(entry)) openFolder(entry.path);
  // jar などを文字として開いて保存すると壊れるため、編集は文字ファイルだけ
  else if (TEXT_FILE.test(entry.path) && entry.size <= 1024 * 1024)
    openEditor(entry.path).catch(showError);
  else downloadEntries([entry]);
}

function fileRow(entry) {
  const check = el("input", {
    type: "checkbox",
    ariaLabel: `${entry.name} を選択`,
  });
  const name = button(entry.name, () => openEntry(entry), "file-name");
  name.prepend(pixelIcon(fileIcon(entry)));
  const more = button(
    "",
    (event) => {
      if (!selected.has(entry.name)) selectOnly(entry.name);
      const box = event.currentTarget.getBoundingClientRect();
      openMenu(box.right, box.bottom, selectionMenu(), event.currentTarget);
    },
    "quiet more",
  );
  more.append(pixelIcon("dots"));
  more.setAttribute("aria-label", `${entry.name} の操作`);
  more.setAttribute("aria-haspopup", "menu");
  const row = el(
    "div",
    { className: `file-row ${entry.type}`, draggable: true },
    el("label", { className: "pick" }, check),
    name,
    el(
      "span",
      { className: "col-size" },
      isDirectory(entry) ? "" : humanSize(entry.size),
    ),
    el("span", { className: "col-date" }, formatDate(entry.modifiedAt)),
    more,
  );
  row.dataset.name = entry.name;
  if (isDirectory(entry)) row.dataset.drop = entry.path;
  return row;
}

function renderFiles() {
  const rows = visibleEntries();
  $("#breadcrumbs").replaceChildren(...crumbs(currentFilePath, openFolder));
  $("#fileList").replaceChildren(
    ...(rows.length
      ? rows.map(fileRow)
      : [
          emptyRow(
            fileFilter
              ? `「${fileFilter}」に一致する項目はありません。`
              : "このフォルダは空です。ここにファイルをドラッグすると追加できます。",
          ),
        ]),
  );
  for (const node of document.querySelectorAll("[data-sort]")) {
    const active = node.dataset.sort === fileSort.key;
    node.dataset.direction = active ? (fileSort.direction > 0 ? "▲" : "▼") : "";
    node.setAttribute("aria-pressed", String(active));
  }
  renderSelection();
}

function renderSelection() {
  const rows = visibleEntries();
  // 見えていない項目を誤って操作しないよう、選択は表示中のものに限る
  const names = new Set(rows.map((entry) => entry.name));
  for (const name of selected) if (!names.has(name)) selected.delete(name);
  for (const row of document.querySelectorAll("#fileList .file-row")) {
    const active = selected.has(row.dataset.name);
    row.classList.toggle("selected", active);
    row.querySelector("input").checked = active;
  }
  const entries = selectedEntries();
  const bytes = entries.reduce(
    (sum, entry) => sum + (isDirectory(entry) ? 0 : entry.size),
    0,
  );
  $("#selectAll").checked = rows.length > 0 && selected.size === rows.length;
  $("#selectAll").indeterminate =
    selected.size > 0 && selected.size < rows.length;
  $("#selectionBar").hidden = !selected.size;
  $("#fileFilter").hidden = $("#fileSummary").hidden = selected.size > 0;
  $("#selectionText").textContent =
    `${selected.size}件を選択${bytes ? `（${humanSize(bytes)}）` : ""}`;
  $("[data-act=rename]").hidden = selected.size !== 1;
  $("#fileSummary").textContent = `${rows.length}件`;
}

const selectedEntries = () =>
  currentEntries.filter((entry) => selected.has(entry.name));

function selectOnly(name) {
  selected.clear();
  selected.add(name);
  selectionAnchor = name;
  renderSelection();
}

function toggleSelection(name) {
  if (!selected.delete(name)) selected.add(name);
  selectionAnchor = name;
  renderSelection();
}

function selectRange(name) {
  const names = visibleEntries().map((entry) => entry.name);
  const from = Math.max(names.indexOf(selectionAnchor), 0);
  const to = names.indexOf(name);
  for (const item of names.slice(Math.min(from, to), Math.max(from, to) + 1))
    selected.add(item);
  renderSelection();
}

function clearSelection() {
  selected.clear();
  selectionAnchor = null;
  renderSelection();
}

function selectAllVisible() {
  for (const entry of visibleEntries()) selected.add(entry.name);
  renderSelection();
}

$("#fileList").addEventListener("click", (event) => {
  const name = event.target.closest(".file-row")?.dataset.name;
  if (name === undefined) return;
  const onCheckbox = event.target.matches("input");
  const modified = event.shiftKey || event.ctrlKey || event.metaKey;
  // ラベルを押すとチェックボックスにもクリックが届くので、そちらだけを使う
  if (!onCheckbox && event.target.closest(".pick")) {
    if (event.shiftKey) {
      event.preventDefault();
      selectRange(name);
    }
    return;
  }
  if (event.target.closest("button")) return;
  if (event.shiftKey) selectRange(name);
  else if (onCheckbox || modified || matchMedia("(pointer: coarse)").matches)
    toggleSelection(name);
  else if (selected.size === 1 && selected.has(name)) clearSelection();
  else selectOnly(name);
});
// 名前の上でも Ctrl / Shift を押していれば、開かずに選択する
$("#fileList").addEventListener(
  "click",
  (event) => {
    if (!event.target.closest(".file-name")) return;
    if (!(event.shiftKey || event.ctrlKey || event.metaKey)) return;
    event.stopPropagation();
    const { name } = event.target.closest(".file-row").dataset;
    if (event.shiftKey) selectRange(name);
    else toggleSelection(name);
  },
  true,
);
$("#selectAll").addEventListener("change", (event) =>
  event.target.checked ? selectAllVisible() : clearSelection(),
);
$("#fileHead").addEventListener("click", (event) => {
  const key = event.target.closest("[data-sort]")?.dataset.sort;
  if (!key) return;
  fileSort = {
    key,
    direction: fileSort.key === key ? -fileSort.direction : 1,
  };
  renderFiles();
});
$("#fileFilter").addEventListener("input", (event) => {
  fileFilter = event.target.value.trim();
  renderFiles();
});

let fileRequest = 0;
async function refreshFiles(targetPath = currentFilePath) {
  const request = ++fileRequest;
  const data = await api(`/api/files?path=${encodeURIComponent(targetPath)}`);
  // 続けて別のフォルダを開いたときは、古い応答を捨てる
  if (request !== fileRequest) return;
  if (data.path !== currentFilePath) {
    selected.clear();
    selectionAnchor = null;
    fileFilter = "";
    $("#fileFilter").value = "";
    $("#fileList").scrollTop = 0;
  }
  currentFilePath = data.path;
  currentEntries = data.entries;
  renderFiles();
}

/* ── ファイルの操作 ── */

function describe(entries) {
  return entries.length === 1 ? entries[0].name : `${entries.length}件`;
}

function startDownload(url) {
  const link = el("a", { href: url, download: "" });
  document.body.append(link);
  link.click();
  link.remove();
}

async function downloadEntries(entries) {
  if (entries.length === 1 && !isDirectory(entries[0]))
    return startDownload(
      `/api/file?path=${encodeURIComponent(entries[0].path)}`,
    );
  try {
    const { url } = await api("/api/archive", {
      method: "POST",
      body: {
        path: currentFilePath,
        names: entries.map((entry) => entry.name),
      },
    });
    startDownload(url);
    showMessage("まとめて tar.gz でダウンロードします");
  } catch (error) {
    showError(error);
  }
}

function transfer(mode, paths, to) {
  const verb = mode === "move" ? "移動" : "コピー";
  return run(`${verb}しています`, async () => {
    const { count } = await api("/api/files/transfer", {
      method: "POST",
      body: { mode, paths, to },
    });
    if (mode === "move") selected.clear();
    return count
      ? `${count}件を「${to || "サーバー"}」へ${verb}しました`
      : "既にそのフォルダにあります";
  });
}

async function transferTo(mode, entries) {
  const verb = mode === "move" ? "移動" : "コピー";
  const to = await pickFolder(
    `${describe(entries)} の${verb}先`,
    `ここに${verb}`,
    entries.map((entry) => entry.path),
  );
  if (to !== null)
    transfer(
      mode,
      entries.map((entry) => entry.path),
      to,
    );
}

async function renameEntry(entry) {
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
}

async function deleteEntries(entries) {
  const names = entries.slice(0, 8).map((entry) => entry.name);
  if (entries.length > 8) names.push(`ほか${entries.length - 8}件`);
  const lines = entries.length > 1 ? [...names, ""] : [];
  lines.push(
    entries.some(isDirectory)
      ? "フォルダの中身もすべて削除されます。元に戻せません。"
      : "元に戻せません。",
  );
  const accepted = await ask({
    title: `${describe(entries)}を削除しますか？`,
    body: lines.join("\n"),
    ok: "削除",
    danger: true,
  });
  if (!accepted) return;
  run("削除しています", async () => {
    await api("/api/files/delete", {
      method: "POST",
      body: { paths: entries.map((entry) => entry.path) },
    });
    return `${describe(entries)}を削除しました`;
  });
}

const FILE_ACTIONS = {
  download: () => downloadEntries(selectedEntries()),
  move: () => transferTo("move", selectedEntries()),
  copy: () => transferTo("copy", selectedEntries()),
  rename: () => renameEntry(selectedEntries()[0]),
  delete: () => deleteEntries(selectedEntries()),
  clear: clearSelection,
};

$("#selectionBar").addEventListener("click", (event) => {
  const action = event.target.closest("[data-act]")?.dataset.act;
  if (action) FILE_ACTIONS[action]();
});

function selectionMenu() {
  const entries = selectedEntries();
  const single = entries.length === 1 ? entries[0] : null;
  return [
    single && { label: "開く", action: () => openEntry(single) },
    { label: "ダウンロード", action: FILE_ACTIONS.download },
    { label: "移動", action: FILE_ACTIONS.move },
    { label: "コピー", action: FILE_ACTIONS.copy },
    single && { label: "名前変更", key: "F2", action: FILE_ACTIONS.rename },
    {
      label: "削除",
      key: "Delete",
      danger: true,
      action: FILE_ACTIONS.delete,
    },
  ].filter(Boolean);
}

const CREATE_MENU = [
  { label: "新規ファイル", action: () => createEntry("file") },
  { label: "新規フォルダ", action: () => createEntry("folder") },
];
const UPLOAD_MENU = [
  { label: "ファイルを選択", action: () => $("#fileInput").click() },
  { label: "フォルダを選択", action: () => $("#folderInput").click() },
];

async function createEntry(kind) {
  const isFile = kind === "file";
  const name = await ask({
    title: isFile ? "新規ファイル" : "新規フォルダ",
    value: "",
    ok: "作成",
  });
  if (!name) return;
  if (currentEntries.some((entry) => entry.name === name))
    return showMessage(`${name} は既に存在します`, "error");
  const path = childPath(name);
  const created = await run("作成しています", async () => {
    if (isFile)
      await api("/api/file", {
        method: "PUT",
        body: { path, content: "", createOnly: true },
      });
    else await api("/api/mkdir", { method: "POST", body: { path } });
    return `${name} を作成しました`;
  });
  if (created && isFile) openEditor(path).catch(showError);
}

function openMenuBelow(event, items) {
  const box = event.currentTarget.getBoundingClientRect();
  openMenu(box.right, box.bottom, items, event.currentTarget);
}
$("#newBtn").addEventListener("click", (event) =>
  openMenuBelow(event, CREATE_MENU),
);
$("#uploadBtn").addEventListener("click", (event) =>
  openMenuBelow(event, UPLOAD_MENU),
);

$(".file-panel").addEventListener("contextmenu", (event) => {
  if (event.target.closest(".file-tools, .file-head")) return;
  event.preventDefault();
  const name = event.target.closest(".file-row")?.dataset.name;
  if (name === undefined)
    return openMenu(event.clientX, event.clientY, [
      ...CREATE_MENU,
      ...UPLOAD_MENU.map((item) => ({
        ...item,
        label: `${item.label}してアップロード`,
      })),
    ]);
  if (!selected.has(name)) selectOnly(name);
  openMenu(event.clientX, event.clientY, selectionMenu());
});

document.addEventListener("keydown", (event) => {
  if (
    $("#appView").hidden ||
    !$("#tab-files").classList.contains("active") ||
    $("#fileBrowser").hidden ||
    document.querySelector("dialog[open]") ||
    !$("#menu").hidden ||
    event.target.matches?.("input:not([type=checkbox]), textarea")
  )
    return;
  const command = event.ctrlKey || event.metaKey;
  if (command && event.key.toLowerCase() === "a") selectAllVisible();
  else if (event.key === "Escape" && selected.size) clearSelection();
  else if (event.key === "Delete" && selected.size) FILE_ACTIONS.delete();
  else if (event.key === "F2" && selected.size === 1) FILE_ACTIONS.rename();
  else return;
  event.preventDefault();
});

/* ── 移動先の選択 ── */

function pickFolder(title, ok, excluded) {
  const dialog = $("#picker");
  let path = currentFilePath;
  let result = null;
  $("#pickerTitle").textContent = title;
  $("#pickerOk").textContent = ok;

  async function open(target) {
    try {
      const data = await api(`/api/files?path=${encodeURIComponent(target)}`);
      path = data.path;
      const folders = data.entries.filter(
        (entry) => isDirectory(entry) && !excluded.includes(entry.path),
      );
      $("#pickerPath").replaceChildren(...crumbs(path, open));
      $("#pickerList").replaceChildren(
        ...(folders.length
          ? folders.map((entry) => {
              const node = button(entry.name, () => open(entry.path));
              node.prepend(pixelIcon("folder"));
              return node;
            })
          : [emptyRow("この中にフォルダはありません。")]),
      );
    } catch (error) {
      dialog.close();
      showError(error);
    }
  }

  $("#pickerOk").onclick = () => {
    result = path;
    dialog.close();
  };
  $("#pickerCancel").onclick = () => dialog.close();
  $("#pickerList").replaceChildren();
  dialog.showModal();
  open(path);
  return new Promise((resolve) =>
    dialog.addEventListener("close", () => resolve(result), { once: true }),
  );
}

/* ── ドラッグ&ドロップ ── */

let draggedPaths = [];

$("#fileList").addEventListener("dragstart", (event) => {
  const name = event.target.closest?.(".file-row")?.dataset.name;
  if (name === undefined) return;
  if (!selected.has(name)) selectOnly(name);
  const entries = selectedEntries();
  draggedPaths = entries.map((entry) => entry.path);
  event.dataTransfer.setData(DRAG_TYPE, "1");
  event.dataTransfer.effectAllowed = "move";
  const ghost = el("div", { className: "drag-ghost" }, describe(entries));
  document.body.append(ghost);
  event.dataTransfer.setDragImage(ghost, -8, -8);
  setTimeout(() => ghost.remove());
});
document.addEventListener("dragend", () => {
  draggedPaths = [];
  showDropTarget(null);
});

function dropTarget(event) {
  const types = event.dataTransfer?.types || [];
  const node = event.target.closest?.("[data-drop]");
  if (types.includes(DRAG_TYPE)) {
    const path = node?.dataset.drop;
    const valid =
      path !== undefined &&
      path !== currentFilePath &&
      !draggedPaths.includes(path);
    return valid ? { kind: "move", node, path } : null;
  }
  if (types.includes("Files"))
    return { kind: "upload", node, path: node?.dataset.drop ?? currentFilePath };
  return null;
}

function showDropTarget(target) {
  for (const node of document.querySelectorAll(".drop-target"))
    node.classList.remove("drop-target");
  target?.node?.classList.add("drop-target");
  const uploading = target?.kind === "upload";
  $("#fileBrowser").classList.toggle("dragging", uploading);
  if (uploading)
    $("#dropText").textContent =
      `「${target.path || "サーバー"}」にアップロード`;
}

$("#fileBrowser").addEventListener("dragover", (event) => {
  const target = dropTarget(event);
  showDropTarget(target);
  if (!target) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = target.kind === "move" ? "move" : "copy";
});
$("#fileBrowser").addEventListener("dragleave", (event) => {
  if (!event.currentTarget.contains(event.relatedTarget)) showDropTarget(null);
});
$("#fileBrowser").addEventListener("drop", async (event) => {
  const target = dropTarget(event);
  showDropTarget(null);
  if (!target) return;
  event.preventDefault();
  if (target.kind === "move") return transfer("move", draggedPaths, target.path);
  try {
    startUploads(await droppedFiles(event.dataTransfer), target.path);
  } catch (error) {
    showError(error);
  }
});
// 一覧の外に落としたときに、ブラウザがそのファイルを開いてしまうのを防ぐ
for (const type of ["dragover", "drop"])
  window.addEventListener(type, (event) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });

async function droppedFiles(transferData) {
  // イベントが終わると読めなくなるため、最初にすべて取り出す
  const roots = [...transferData.items]
    .filter((item) => item.kind === "file")
    .map((item) => item.webkitGetAsEntry?.() || item.getAsFile())
    .filter(Boolean);
  const files = [];
  async function walk(entry, parent) {
    if (entry instanceof File)
      return files.push({ file: entry, name: entry.name });
    const name = joinPath(parent, entry.name);
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) =>
        entry.file(resolve, reject),
      );
      files.push({ file, name });
      return;
    }
    const reader = entry.createReader();
    // readEntries は一度に最大100件しか返さない
    for (;;) {
      const children = await new Promise((resolve, reject) =>
        reader.readEntries(resolve, reject),
      );
      if (!children.length) break;
      for (const child of children) await walk(child, name);
    }
  }
  for (const root of roots) await walk(root, "");
  return files;
}

/* ── アップロード ── */

const UPLOAD_CONCURRENCY = 2;
const UPLOAD_ROWS = 60;
let uploads = [];
let uploadSamples = [];
let uploadFrame = 0;
let uploadHideTimer = null;
let uploadRefreshTimer = null;

const uploadsActive = () =>
  uploads.some((item) => item.status === "waiting" || item.status === "sending");

async function startUploads(files, dir, { setJarPath = false } = {}) {
  if (!files.length)
    return showMessage("アップロードできるファイルがありません", "error");
  let accepted = files;
  let overwrite = false;
  try {
    const { entries } = await api(`/api/files?path=${encodeURIComponent(dir)}`);
    const names = new Set(entries.map((entry) => entry.name));
    const top = (item) => item.name.split("/")[0];
    const existing = [...new Set(files.map(top))].filter((name) =>
      names.has(name),
    );
    if (existing.length) {
      const shown = existing.slice(0, 8);
      if (existing.length > 8) shown.push(`ほか${existing.length - 8}件`);
      const answer = await ask({
        title: "同じ名前の項目があります",
        body: `${shown.join("\n")}\n\n置き換えると元に戻せません。フォルダは中身を統合し、同じファイルだけを置き換えます。`,
        ok: "置き換える",
        alt: existing.length < new Set(files.map(top)).size && "それ以外だけ",
        danger: true,
      });
      if (!answer) return;
      if (answer === "alt")
        accepted = files.filter((item) => !names.has(top(item)));
      else overwrite = true;
    }
  } catch (error) {
    return showError(error);
  }
  // 終わった分は片付けて、新しい一覧として始める
  if (!uploadsActive()) {
    uploads = [];
    uploadSamples = [];
    $("#uploadsList").replaceChildren();
  }
  const limit = latestStatus?.uploadLimit || Infinity;
  for (const { file, name } of accepted) {
    const item = { file, name, dir, overwrite, setJarPath, loaded: 0 };
    item.status = "waiting";
    if (file.size > limit) {
      item.status = "failed";
      item.error = `上限の${humanSize(limit)}を超えています`;
    }
    uploads.push(item);
  }
  clearTimeout(uploadHideTimer);
  $("#uploads").hidden = false;
  pumpUploads();
}

function pumpUploads() {
  let sending = uploads.filter((item) => item.status === "sending").length;
  for (const item of uploads) {
    if (sending >= UPLOAD_CONCURRENCY) break;
    if (item.status !== "waiting") continue;
    sending += 1;
    sendUpload(item);
  }
  layoutUploads();
}

function sendUpload(item) {
  const query = new URLSearchParams({ path: item.dir, name: item.name });
  if (item.overwrite) query.set("overwrite", "1");
  if (item.setJarPath) query.set("setJarPath", "1");
  const xhr = new XMLHttpRequest();
  item.xhr = xhr;
  item.status = "sending";
  item.loaded = 0;
  xhr.upload.addEventListener("progress", (event) => {
    item.loaded = Math.min(event.loaded, item.file.size);
    drawUploadsSoon();
  });
  xhr.addEventListener("loadend", () => {
    if (item.status === "sending") {
      if (xhr.status === 200) {
        item.status = "done";
        item.loaded = item.file.size;
      } else {
        item.status = "failed";
        item.error = "通信が切れました";
        try {
          item.error = JSON.parse(xhr.responseText).error || item.error;
        } catch {}
        if (xhr.status === 401) showError(new Error("Login required"));
      }
    }
    item.xhr = null;
    pumpUploads();
    if (!uploadsActive()) finishUploads();
    else if (item.status === "done" && item.dir === currentFilePath)
      refreshListSoon();
  });
  xhr.open("POST", `/api/upload?${query}`);
  xhr.setRequestHeader("content-type", "application/octet-stream");
  xhr.send(item.file);
}

// 小さなファイルが続くときに、一覧の取得を繰り返さない
function refreshListSoon() {
  if (uploadRefreshTimer) return;
  uploadRefreshTimer = setTimeout(() => {
    uploadRefreshTimer = null;
    refreshFiles().catch(() => {});
  }, 1000);
}

function finishUploads() {
  refreshStatus().catch(showError);
  if (uploads.every((item) => item.status === "done"))
    uploadHideTimer = setTimeout(closeUploads, 6000);
}

function cancelUpload(item) {
  if (item.status !== "waiting" && item.status !== "sending") return;
  item.status = "canceled";
  item.xhr?.abort();
}

function closeUploads() {
  $("#uploads").hidden = true;
}

function uploadRow(item) {
  if (item.node) return item.node;
  item.bar = el("div", { className: "bar" }, el("i"));
  item.state = el("span", { className: "hint" });
  item.button = button(
    "",
    () => {
      if (item.status === "failed" || item.status === "canceled") {
        item.status = "waiting";
        item.error = "";
        clearTimeout(uploadHideTimer);
      } else cancelUpload(item);
      pumpUploads();
      if (!uploadsActive()) finishUploads();
    },
    "quiet",
  );
  item.node = el(
    "div",
    { className: "upload-row" },
    el("span", { className: "upload-name", title: item.name }, item.name),
    item.button,
    item.bar,
    item.state,
  );
  return item.node;
}

// 状態が変わったときだけ並べ直し、進み具合は同じ要素を書き換える
function layoutUploads() {
  const order = { sending: 0, failed: 1, waiting: 2, canceled: 3, done: 4 };
  const rows = [...uploads]
    .sort((a, b) => order[a.status] - order[b.status])
    .slice(0, UPLOAD_ROWS);
  const nodes = rows.map(uploadRow);
  if (uploads.length > rows.length)
    nodes.push(
      el("p", { className: "hint" }, `ほか${uploads.length - rows.length}件`),
    );
  const list = $("#uploadsList");
  const focused = document.activeElement;
  list.replaceChildren(...nodes);
  if (focused !== document.activeElement && list.contains(focused))
    focused.focus();
  drawUploads();
}

function drawUploadsSoon() {
  if (!uploadFrame) uploadFrame = requestAnimationFrame(drawUploads);
}

function drawUploads() {
  cancelAnimationFrame(uploadFrame);
  uploadFrame = 0;
  for (const item of uploads) {
    if (!item.node?.isConnected) continue;
    const { size } = item.file;
    const sent = item.status === "sending" && item.loaded >= size;
    item.node.dataset.status = item.status;
    setBar(item.bar, item.status === "done" ? 1 : size ? item.loaded / size : 0);
    item.state.textContent = {
      waiting: `待機中（${humanSize(size)}）`,
      sending: sent
        ? "保存しています"
        : `${humanSize(item.loaded)} / ${humanSize(size)}`,
      done: `完了（${humanSize(size)}）`,
      failed: item.error,
      canceled: "中止しました",
    }[item.status];
    const retry = item.status === "failed" || item.status === "canceled";
    item.button.hidden = item.status === "done";
    item.button.textContent = retry ? "再試行" : "中止";
  }

  const counted = uploads.filter(
    (item) => item.status !== "canceled" && item.status !== "failed",
  );
  const total = counted.reduce((sum, item) => sum + item.file.size, 0);
  const loaded = counted.reduce((sum, item) => sum + item.loaded, 0);
  const done = uploads.filter((item) => item.status === "done").length;
  const failed = uploads.filter((item) => item.status === "failed").length;
  const canceled = uploads.filter((item) => item.status === "canceled").length;
  const active = uploadsActive();
  const ratio = total ? loaded / total : counted.length ? done / counted.length : 0;
  setBar($("#uploadsBar"), ratio);
  $("#uploads").dataset.state = active ? "active" : failed ? "failed" : "done";
  $("#uploadsClose").textContent = active ? "すべて中止" : "閉じる";

  if (active) {
    $("#uploadsTitle").textContent =
      `アップロード中 ${Math.floor(ratio * 100)}%`;
    const now = performance.now();
    if (!uploadSamples.length || now - uploadSamples.at(-1).at > 250)
      uploadSamples.push({ at: now, loaded });
    uploadSamples = uploadSamples.filter((sample) => now - sample.at < 5000);
    const [first] = uploadSamples;
    const seconds = (now - first.at) / 1000;
    const speed = seconds > 0.5 ? (loaded - first.loaded) / seconds : 0;
    const parts = [
      `${done} / ${counted.length}件`,
      `${humanSize(loaded)} / ${humanSize(total)}`,
    ];
    if (speed > 0)
      parts.push(
        `${humanSize(Math.round(speed))}/秒`,
        `残り${formatDuration((total - loaded) / speed)}`,
      );
    $("#uploadsMeta").textContent = parts.join("　");
  } else {
    $("#uploadsTitle").textContent = failed
      ? `${failed}件をアップロードできませんでした`
      : done
        ? "アップロードが完了しました"
        : "アップロードを中止しました";
    $("#uploadsMeta").textContent = [
      done && `完了 ${done}件`,
      canceled && `中止 ${canceled}件`,
      failed && `失敗 ${failed}件`,
    ]
      .filter(Boolean)
      .join("　");
  }
}

function formatDuration(seconds) {
  if (seconds < 60) return `約${Math.max(1, Math.ceil(seconds))}秒`;
  if (seconds < 3600) return `約${Math.ceil(seconds / 60)}分`;
  return `約${(seconds / 3600).toFixed(1)}時間`;
}

$("#uploadsClose").addEventListener("click", () => {
  if (!uploadsActive()) return closeUploads();
  for (const item of uploads) cancelUpload(item);
  layoutUploads();
});
$("#uploadsToggle").addEventListener("click", (event) => {
  const hidden = ($("#uploadsList").hidden = !$("#uploadsList").hidden);
  event.currentTarget.textContent = hidden ? "詳細" : "隠す";
  event.currentTarget.setAttribute("aria-expanded", String(!hidden));
});

function bindFileInput(selector, start) {
  const input = $(selector);
  input.addEventListener("change", () => {
    const files = [...input.files].map((file) => ({
      file,
      name: file.webkitRelativePath || file.name,
    }));
    input.value = "";
    if (files.length) start(files);
  });
}
bindFileInput("#fileInput", (files) => startUploads(files, currentFilePath));
bindFileInput("#folderInput", (files) => startUploads(files, currentFilePath));
bindFileInput("#jarFileInput", (files) =>
  startUploads(files, "", { setJarPath: true }),
);
$("#jarUploadBtn").addEventListener("click", () => $("#jarFileInput").click());

/* ── エディタ ── */

const editorDirty = () =>
  Boolean(editingPath) && $("#fileEditor").value !== savedContent;

function renderEditorState() {
  const dirty = editorDirty();
  $("#editorState").textContent = dirty ? "未保存" : "";
  $("#saveFileBtn").disabled = !dirty;
}

function hideEditor() {
  editingPath = "";
  $("#editorPanel").hidden = true;
  $("#fileBrowser").hidden = false;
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
  hideEditor();
});
document.addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s")
    return;
  if (!$("#tab-files").classList.contains("active") || !editingPath) return;
  event.preventDefault();
  saveEditor();
});
window.addEventListener("beforeunload", (event) => {
  if (editorDirty() || configDirty || uploadsActive()) event.preventDefault();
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

// 開いているフォルダもURLに残し、ブラウザの「戻る」で移動できるようにする
function readRoute() {
  const [tab, ...rest] = location.hash.slice(1).split("/");
  let path = "";
  try {
    path = rest.map(decodeURIComponent).join("/");
  } catch {}
  return { tab: TABS.includes(tab) ? tab : TABS[0], path };
}

function navigate(tab, path = "") {
  const hash = `#${[tab, ...path.split("/").filter(Boolean).map(encodeURIComponent)].join("/")}`;
  if (location.hash === hash) applyRoute();
  else location.hash = hash;
}

function applyRoute() {
  const { tab, path } = readRoute();
  for (const node of document.querySelectorAll(".tab-btn")) {
    if (node.dataset.tab === tab) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  }
  for (const node of document.querySelectorAll(".tab-content"))
    node.classList.toggle("active", node.id === `tab-${tab}`);
  if (tab === "files" && !latestStatus) currentFilePath = path;
  if (!latestStatus) return;
  if (tab === "console") scrollLogsToEnd();
  if (tab === "files") {
    if (path !== currentFilePath && !editorDirty()) hideEditor();
    refreshFiles(path).catch(showError);
  }
  if (tab === "backups") refreshBackups().catch(showError);
}
for (const node of document.querySelectorAll(".tab-btn"))
  node.addEventListener("click", () =>
    navigate(
      node.dataset.tab,
      node.dataset.tab === "files" ? currentFilePath : "",
    ),
  );
window.addEventListener("hashchange", applyRoute);

$("#toast").addEventListener("click", () => {
  $("#toast").hidden = true;
});
$("#dialogCancel").addEventListener("click", () => $("#dialog").close(""));
$("#dialogAlt").addEventListener("click", () => $("#dialog").close("alt"));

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

applyRoute();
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

function poll(action, interval) {
  let timer;
  let busy = false;
  const schedule = () => {
    timer = setTimeout(
      tick,
      typeof interval === "function" ? interval() : interval,
    );
  };
  async function tick() {
    if (busy) return;
    busy = true;
    clearTimeout(timer);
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
    busy = false;
    schedule();
  }
  // 別のタブから戻ったら、次の回を待たずに更新する
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) tick();
  });
  schedule();
}

// 停止中も見に行き、クラッシュや自動再起動を画面に反映する
poll(async () => {
  const wasRunning = latestStatus?.running;
  const previousOperation = latestStatus?.operation;
  await loadStatus();
  await refreshLogs();
  if (wasRunning !== latestStatus.running) await refreshPlayers();
  if (previousOperation && !latestStatus.operation) await refreshBackups();
  // 処理中は進み具合が分かるように、短い間隔で確かめる
}, () => (runningActions || latestStatus?.operation ? 700 : 3000));
poll(refreshPlayers, 3000);
