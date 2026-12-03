"use strict";
const $ = (selector) => document.querySelector(selector);
// getRandomValues also works on LAN HTTP; randomUUID requires a secure context.
const uniqueId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
const VALID_TABS = ["search", "jobs", "settings", "tokens"];
const SITE_STORAGE_KEY = "mtd-site";
const RECENT_STORAGE_KEY = "mtd-recent-searches";
const MAX_RECENT_SEARCHES = 6;
let searchState = null;
let lastSearchResult = null;
let searchSort = { field: null, dir: "desc" };
let page = 1;
let selection = null;
let searchLoading = false;
let highlightedJobId = null;
let pendingHighlight = false;
let settingsSnapshot = null;
let locationsSnapshot = null;
let lastJobsUpdate = null;
let tokenValue = "";
let settingsRevision = 0;
let sessionGeneration = 0;
const configuredSites = { mteam: null, pttime: null };
const secretConfigured = {
  site_api_key: false,
  pttime_cookie: false,
  pttime_passkey: false,
  qb_password: false,
};
const secretsToClear = new Set();
const scopeNames = {
  "search:read": "搜索资源",
  "downloads:read": "目录与状态查询",
  "downloads:create": "添加下载",
  "downloads:delete": "删除记录与文件",
};
const fieldLabels = {
  site_url: "M-Team 网页地址",
  site_api_url: "M-Team API 地址",
  site_api_key: "M-Team API Key",
  pttime_url: "PTTime 网页地址",
  pttime_cookie: "PTTime Cookie",
  pttime_passkey: "PTTime Passkey",
  pttime_user_agent: "PTTime User-Agent",
  qb_url: "qBittorrent WebUI 地址",
  qb_username: "qBittorrent 用户名",
  qb_password: "qBittorrent 密码",
  download_tag: "下载标签",
  path: "容器内路径",
  name: "名称",
  id: "目录 ID",
  items: "目录预设",
  scopes: "权限",
  expires_in_days: "有效天数",
  keyword: "搜索关键词",
};
const secretLabels = {
  site_api_key: "API Key",
  pttime_cookie: "Cookie",
  pttime_passkey: "Passkey",
  qb_password: "密码",
};

function settingsFingerprint() {
  return JSON.stringify({
    form: [...new FormData($("#settings-form"))],
    clear: [...secretsToClear].sort(),
  });
}
function settingsDirty() {
  return (
    settingsSnapshot !== null && settingsSnapshot !== settingsFingerprint()
  );
}
function locationFingerprint() {
  return JSON.stringify(
    [...document.querySelectorAll(".location-row input")].map((input) => [
      input.name,
      input.value,
      input.checked,
    ]),
  );
}
function locationsDirty() {
  return (
    locationsSnapshot !== null && locationsSnapshot !== locationFingerprint()
  );
}
function updateDirty() {
  $("#settings-dirty").hidden = !settingsDirty();
  for (const id of ["#test-mteam", "#test-pttime", "#test-qb"])
    $(id).disabled = settingsDirty();
}
function updateLocationsDirty() {
  $("#locations-dirty").hidden = !locationsDirty();
  const rows = [...document.querySelectorAll(".location-row")];
  for (const row of rows) {
    const removeBtn = row.querySelector(".location-remove");
    if (removeBtn) {
      removeBtn.disabled = rows.length <= 1;
      removeBtn.title = rows.length <= 1 ? "至少保留一个保存目录" : "";
    }
  }
}
$("#settings-form").addEventListener("input", (event) => {
  const name = event.target?.name;
  if (name && secretsToClear.has(name) && event.target.value) {
    secretsToClear.delete(name);
    syncSecretControls();
  }
  updateDirty();
});
$("#locations-form").addEventListener("input", updateLocationsDirty);
$("#locations-form").addEventListener("change", updateLocationsDirty);
window.addEventListener("beforeunload", (event) => {
  if (settingsDirty() || locationsDirty()) {
    event.preventDefault();
    event.returnValue = "";
  }
});

// Custom accessible confirmation dialog replacing native window.confirm().
let confirmResolve = null;
let confirmReturnFocus = null;
function finishConfirm(accepted) {
  const dialog = $("#confirm-dialog");
  if (dialog.open) dialog.close();
  const resolve = confirmResolve;
  const target = confirmReturnFocus;
  confirmResolve = null;
  confirmReturnFocus = null;
  if (target && document.contains(target)) target.focus();
  if (resolve) resolve(accepted);
}
function confirmAction({
  title = "确认操作",
  message,
  confirmText = "确定",
  cancelText = "取消",
  danger = false,
}) {
  if (confirmResolve) finishConfirm(false);
  confirmReturnFocus = document.activeElement;
  $("#confirm-title").textContent = title;
  $("#confirm-message").textContent = message;
  const ok = $("#confirm-ok");
  const cancel = $("#confirm-cancel");
  ok.textContent = confirmText;
  cancel.textContent = cancelText;
  ok.classList.toggle("danger", danger);
  const dialog = $("#confirm-dialog");
  dialog.showModal();
  (danger ? cancel : ok).focus();
  return new Promise((resolve) => {
    confirmResolve = resolve;
  });
}
$("#confirm-ok").addEventListener("click", () => finishConfirm(true));
$("#confirm-cancel").addEventListener("click", () => finishConfirm(false));
$("#confirm-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  finishConfirm(false);
});

function technicalDetails(data) {
  const details = element("details");
  details.append(
    element("summary", "技术详情"),
    element("pre", JSON.stringify(data, null, 2)),
  );
  return details;
}
function svgEl(tag, attrs = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs))
    node.setAttribute(key, String(value));
  return node;
}
function createIcon(kind) {
  const svg = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
  if (kind === "check") {
    svg.append(svgEl("path", { d: "M5 13l4 4L19 7" }));
  } else if (kind === "alert") {
    svg.append(
      svgEl("circle", { cx: 12, cy: 12, r: 9 }),
      svgEl("path", { d: "M12 8v5M12 16.5h.01" }),
    );
  } else if (kind === "copy") {
    svg.append(
      svgEl("rect", { x: 9, y: 9, width: 11, height: 11, rx: 2 }),
      svgEl("path", {
        d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1",
      }),
    );
  } else if (kind === "check-circle") {
    svg.append(
      svgEl("circle", { cx: 12, cy: 12, r: 9 }),
      svgEl("path", { d: "M8.5 12.5 11 15l4.5-5" }),
    );
  }
  return svg;
}
function setRadio(form, name, value) {
  const inputs = form.querySelectorAll(`input[name="${name}"]`);
  for (const input of inputs) input.checked = input.value === value;
}
function updateSiteOptions() {
  const form = $("#search-form");
  if (!form) return;
  for (const [site, label] of Object.entries(siteNames)) {
    const dot = form.querySelector(`[data-site-dot="${site}"]`);
    const option = dot?.closest(".seg-option");
    const configured = configuredSites[site];
    if (dot) dot.classList.toggle("is-ready", configured === true);
    if (option)
      option.title =
        configured === true
          ? `${label} · 已配置`
          : configured === false
            ? `${label} · 尚未配置凭据`
            : label;
  }
  let saved = null;
  try {
    saved = localStorage.getItem(SITE_STORAGE_KEY);
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  if (saved && Object.hasOwn(siteNames, saved)) {
    setRadio(form, "site", saved);
  } else if (
    configuredSites.mteam === false &&
    configuredSites.pttime === true
  ) {
    setRadio(form, "site", "pttime");
  }
}
document
  .querySelectorAll('#search-form input[name="site"]')
  .forEach((input) =>
    input.addEventListener("change", (event) => {
      try {
        localStorage.setItem(SITE_STORAGE_KEY, event.target.value);
      } catch {
        // Ignore storage errors.
      }
    }),
  );

// Recent search history persisted locally.
function loadRecentSearches() {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.slice(0, MAX_RECENT_SEARCHES) : [];
  } catch {
    return [];
  }
}
function saveRecentSearches(items) {
  try {
    localStorage.setItem(
      RECENT_STORAGE_KEY,
      JSON.stringify(items.slice(0, MAX_RECENT_SEARCHES)),
    );
  } catch {
    // Ignore storage restrictions.
  }
}
function recordRecentSearch(criteria) {
  if (!criteria?.keyword) return;
  const entry = {
    keyword: criteria.keyword,
    site: criteria.site,
    mode: criteria.mode,
    free_only: Boolean(criteria.free_only),
  };
  const next = [
    entry,
    ...loadRecentSearches().filter(
      (item) =>
        !(
          item.keyword === entry.keyword &&
          item.site === entry.site &&
          item.mode === entry.mode
        ),
    ),
  ].slice(0, MAX_RECENT_SEARCHES);
  saveRecentSearches(next);
  renderRecentSearches();
}
function renderRecentSearches() {
  const items = loadRecentSearches();
  const wrap = $("#recent-searches");
  const container = $("#recent-chips");
  wrap.hidden = !items.length;
  container.replaceChildren();
  for (const item of items) {
    const chip = element("span", undefined, "recent-chip");
    const suffix =
      item.mode === "adult"
        ? ` · ${siteNames[item.site] || item.site}/成人`
        : item.site === "pttime"
          ? " · PTTime"
          : "";
    const run = element("button", `${item.keyword}${suffix}`, "recent-chip-run");
    run.type = "button";
    run.addEventListener("click", () => {
      const form = $("#search-form");
      form.elements.keyword.value = item.keyword;
      setRadio(form, "site", item.site);
      setRadio(form, "mode", item.mode);
      form.elements.free_only.checked = Boolean(item.free_only);
      syncSearchClear();
      search(1, item).catch((err) => notice(err.message, true));
    });
    const del = element("button", "×", "recent-chip-del");
    del.type = "button";
    del.setAttribute("aria-label", `移除最近搜索 ${item.keyword}`);
    del.addEventListener("click", () => {
      saveRecentSearches(
        loadRecentSearches().filter(
          (entry) =>
            !(
              entry.keyword === item.keyword &&
              entry.site === item.site &&
              entry.mode === item.mode
            ),
        ),
      );
      renderRecentSearches();
    });
    chip.append(run, del);
    container.append(chip);
  }
}
$("#clear-recent").addEventListener("click", () => {
  saveRecentSearches([]);
  renderRecentSearches();
});
renderRecentSearches();
async function loadSetupGuide() {
  const data = await api("/admin/settings");
  const mteam = Boolean(data.site_api_key_configured);
  const pttime = Boolean(
    data.pttime_cookie_configured && data.pttime_passkey_configured,
  );
  configuredSites.mteam = mteam;
  configuredSites.pttime = pttime;
  updateSiteOptions();
  const site = mteam || pttime;
  const qb = Boolean(
    data.qb_url && data.qb_username && data.qb_password_configured,
  );
  $("#setup-guide").hidden = site && qb;
  $("#setup-steps").replaceChildren(
    element(
      "li",
      `${site ? "已保存" : "待配置"} · 至少一个站点：M-Team API Key，或 PTTime Cookie 与 Passkey`,
      site ? "done" : "",
    ),
    element(
      "li",
      `${qb ? "已保存" : "待配置"} · qBittorrent WebUI 连接`,
      qb ? "done" : "",
    ),
    element("li", "确认保存目录 · 使用下载器容器内路径"),
  );
}
$("#setup-open").addEventListener("click", () =>
  busy($("#setup-open"), () => tab("settings")),
);
$("#jobs-search").addEventListener("click", () => tab("search"));
const statusNames = {
  queued: "排队中",
  processing: "处理中",
  added: "已添加",
  exists: "已存在",
  failed: "失败",
  uncertain: "待确认",
};
const NOTICE_MS = { info: 5000, error: 10000 };
const MAX_TOASTS = 3;
function dismissToast(toast) {
  if (!toast || toast.dataset.leaving === "1") return;
  toast.dataset.leaving = "1";
  clearTimeout(toast._timer);
  toast.classList.add("is-leaving");
  setTimeout(() => toast.remove(), 160);
}
function notice(message, error = false) {
  const stack = $("#notice");
  const delay = error ? NOTICE_MS.error : NOTICE_MS.info;
  const toast = element("div", undefined, error ? "toast error" : "toast");
  toast.setAttribute("role", error ? "alert" : "status");
  toast.style.setProperty("--toast-ms", `${delay}ms`);
  const icon = element("span", undefined, "toast-icon");
  icon.append(createIcon(error ? "alert" : "check-circle"));
  const text = element("span", message, "toast-text");
  const close = element("button", "×", "toast-close");
  close.type = "button";
  close.setAttribute("aria-label", "关闭提示");
  close.title = "关闭";
  close.addEventListener("click", () => dismissToast(toast));
  const bar = element("span", undefined, "toast-bar");
  bar.setAttribute("aria-hidden", "true");
  toast.append(icon, text, close, bar);
  stack.append(toast);

  // Cap stack height to avoid covering the workspace.
  const active = [...stack.querySelectorAll(".toast:not(.is-leaving)")];
  while (active.length > MAX_TOASTS) dismissToast(active.shift());

  let remainingMs = delay;
  let startedAt = Date.now();
  const startTimer = () => {
    clearTimeout(toast._timer);
    startedAt = Date.now();
    toast._timer = setTimeout(() => dismissToast(toast), remainingMs);
  };
  const pauseTimer = () => {
    clearTimeout(toast._timer);
    remainingMs = Math.max(400, remainingMs - (Date.now() - startedAt));
  };
  toast.addEventListener("mouseenter", pauseTimer);
  toast.addEventListener("mouseleave", startTimer);
  toast.addEventListener("focusin", pauseTimer);
  toast.addEventListener("focusout", (event) => {
    if (!toast.contains(event.relatedTarget)) startTimer();
  });
  startTimer();
}

function formatValidationError(errorBody, status) {
  const base = errorBody?.message || `请求失败 (${status})`;
  const fields = errorBody?.fields;
  if (!Array.isArray(fields) || !fields.length) return base;
  const details = fields.slice(0, 3).map((item) => {
    const parts = String(item.field || "").split(".");
    const leaf = parts.at(-1);
    const label = fieldLabels[leaf] || (leaf && leaf !== "body" ? leaf : "");
    const cleanMsg = String(item.message || "").replace(/^Value error,\s*/i, "");
    return label ? `${label}：${cleanMsg}` : cleanMsg;
  });
  return `${base}：${details.join("；")}`;
}
async function apiRequest(path, options = {}) {
  const response = await fetch("/api/v1" + path, {
    credentials: "same-origin",
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers },
  });
  let data = null;
  if (response.status !== 204) {
    const raw = await response.text();
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        if (!response.ok) {
          if (response.status === 401) showLogin();
          throw new Error(`服务响应异常 (${response.status})`);
        }
        throw new Error("服务返回了无法解析的数据");
      }
    }
  }
  if (!response.ok) {
    if (response.status === 401) showLogin();
    throw new Error(formatValidationError(data?.error, response.status));
  }
  return { data, headers: response.headers };
}
async function api(path, options = {}) {
  return (await apiRequest(path, options)).data;
}
function showLogin() {
  sessionGeneration++;
  settingsRevision++;
  jobsData = { items: [], total: 0 };
  jobsOffset = 0;
  jobsPage = 1;
  jobsFilter = "all";
  lastJobsUpdate = null;
  updateTelemetry([], { all: 0, active: 0, attention: 0, completed: 0 });
  secretsToClear.clear();
  if (confirmResolve) finishConfirm(false);
  closeJobDetail(false);
  for (const service of Object.keys(connectionTests))
    connectionTests[service] = null;
  renderServiceStatus();
  settingsSnapshot = locationsSnapshot = null;
  for (const id of [
    "#download-dialog",
    "#delete-job-dialog",
    "#token-edit-dialog",
  ]) {
    if ($(id).open) $(id).close();
  }
  deletingJob = null;
  editingToken = null;
  $("#new-token").textContent = "";
  tokenValue = "";
  $("#token-reveal").hidden = true;
  $("#new-token").hidden = true;
  $("#application").hidden = true;
  $("#login-panel").hidden = false;
}
function showApplication() {
  $("#login-panel").hidden = true;
  $("#application").hidden = false;
}
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action, className = "secondary") {
  const node = element("button", text, className);
  node.type = "button";
  node.addEventListener("click", () => busy(node, action));
  return node;
}
async function busy(node, action) {
  node.disabled = true;
  node.classList.add("is-loading");
  node.setAttribute("aria-busy", "true");
  try {
    await action();
  } catch (err) {
    notice(err.message, true);
  } finally {
    node.classList.remove("is-loading");
    node.removeAttribute("aria-busy");
    node.disabled = false;
  }
}
function formAction(selector, action) {
  $(selector).addEventListener("submit", (event) => {
    event.preventDefault();
    busy(event.submitter, () => action(event.target));
  });
}
function size(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes,
    index = 0;
  while (value >= 1024 && index < 4) {
    value /= 1024;
    index++;
  }
  return `${value.toFixed(index ? 2 : 0)} ${units[index]}`;
}
function date(seconds) {
  return new Date(seconds * 1000).toLocaleString();
}
function relativeTime(value) {
  const ms = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(ms)) return null;
  if (ms < 60_000) return "刚刚";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(ms / 3_600_000);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(ms / 86_400_000);
  if (days < 30) return `${days} 天前`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.round(days / 365)} 年前`;
}
// Seeders on a log-like scale: 0 → no signal, 200+ → full bars.
function swarm(item) {
  const seeders = Number(item.seeders) || 0;
  const level = [1, 3, 10, 50, 200].filter((min) => seeders >= min).length;
  const box = element("div", undefined, "swarm");
  box.dataset.health = level === 0 ? "none" : level < 3 ? "low" : "good";
  box.title = `做种 ${item.seeders} · 下载 ${item.leechers}`;
  const bars = element("span", undefined, "signal");
  bars.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 5; i++)
    bars.append(element("i", undefined, i < level ? "on" : ""));
  const counts = element("span", undefined, "num");
  counts.append(
    element("strong", String(item.seeders)),
    element("span", ` / ${item.leechers}`, "muted"),
  );
  box.append(bars, counts);
  if (seeders === 0) box.append(element("span", " · 暂无做种", "swarm-empty"));
  return box;
}
function remaining(value) {
  const ms = new Date(value).getTime() - Date.now();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return "优惠已到期";
  const hours = ms / 3_600_000;
  if (hours < 1) return `剩 ${Math.max(1, Math.round(ms / 60_000))} 分钟`;
  if (hours < 48) return `剩 ${Math.round(hours)} 小时`;
  return `剩 ${Math.round(hours / 24)} 天`;
}
function promoRank(promo) {
  if (!promo) return 0;
  const up = Number.isFinite(promo.upload_factor) ? promo.upload_factor : 1;
  if (promo.type === "free") return 300 + up;
  if (promo.type === "discount") {
    const factor = Number.isFinite(promo.download_factor)
      ? promo.download_factor
      : 1;
    return 200 + (1 - factor) * 100 + up;
  }
  if (promo.type === "normal") return 100 + up;
  return 0;
}
function promoCell(promo) {
  const cell = element("td", undefined, "promo-cell");
  const kind = ["free", "discount", "normal"].includes(promo.type)
    ? promo.type
    : "unknown";
  const text =
    kind === "free"
      ? "免费"
      : kind === "discount"
        ? `${promo.download_factor * 100}% 计费`
        : kind === "normal"
          ? "普通"
          : "待核对";
  const chips = element("div", undefined, "promo-chips");
  chips.append(element("span", text, `badge promo promo-${kind}`));
  if (Number.isFinite(promo.upload_factor) && promo.upload_factor > 1)
    chips.append(
      element("span", `${promo.upload_factor}x 上传`, "badge promo promo-up"),
    );
  cell.append(chips);
  if (promo.expires_at) {
    const until = "截至 " + new Date(promo.expires_at).toLocaleString();
    const left = element(
      "p",
      remaining(promo.expires_at) || until,
      "muted promo-expiry",
    );
    left.title = until;
    cell.append(left);
  }
  return cell;
}
function tabFromHash() {
  const candidate = location.hash.replace(/^#/, "");
  return VALID_TABS.includes(candidate) ? candidate : null;
}
async function tab(name, { syncHash = true } = {}) {
  if (!VALID_TABS.includes(name)) name = "search";
  if (
    !$("#settings-panel").hidden &&
    name !== "settings" &&
    (settingsDirty() || locationsDirty())
  ) {
    const leave = await confirmAction({
      title: "放弃未保存修改？",
      message: "连接设置或保存目录有未保存的修改，离开将放弃这些修改。",
      confirmText: "放弃并离开",
      danger: true,
    });
    if (!leave) {
      if (!syncHash) history.replaceState(null, "", "#settings");
      return;
    }
    settingsSnapshot = null;
    locationsSnapshot = null;
    secretsToClear.clear();
  }
  if (
    name === "settings" &&
    !$("#settings-panel").hidden &&
    (settingsDirty() || locationsDirty())
  )
    return;
  if (name !== "jobs" && selectedJobId) closeJobDetail(false);
  document.querySelectorAll(".tab-panel").forEach((node) => {
    node.hidden = node.id !== name + "-panel";
  });
  document.querySelectorAll("[data-tab]").forEach((node) => {
    const active = node.dataset.tab === name;
    node.classList.toggle("active", active);
    if (active) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  });
  if (syncHash && location.hash !== "#" + name) {
    try {
      history.pushState(null, "", "#" + name);
    } catch {
      location.hash = name;
    }
  }
  if (name === "settings") await loadSettings();
  if (name === "jobs") await loadJobs();
  if (name === "tokens") await loadTokens();
}
document
  .querySelectorAll("[data-tab]")
  .forEach((node) =>
    node.addEventListener("click", () =>
      busy(node, () => tab(node.dataset.tab)),
    ),
  );
window.addEventListener("popstate", () => {
  if ($("#application").hidden) return;
  const next = tabFromHash() || "search";
  tab(next, { syncHash: false }).catch((err) => notice(err.message, true));
});

formAction("#login-form", async (form) => {
  await api("/auth/login", {
    method: "POST",
    body: JSON.stringify({ password: form.password.value }),
  });
  form.reset();
  showApplication();
  await loadSetupGuide();
  const initial = tabFromHash();
  if (initial && initial !== "search")
    await tab(initial, { syncHash: false });
});
$("#logout").addEventListener("click", () =>
  busy($("#logout"), async () => {
    if (
      (settingsDirty() || locationsDirty()) &&
      !(await confirmAction({
        title: "确定退出登录？",
        message: "当前有未保存的修改，退出登录将丢失这些修改。",
        confirmText: "退出登录",
        danger: true,
      }))
    )
      return;
    await api("/auth/logout", { method: "POST" });
    $("#new-token").textContent = "";
    tokenValue = "";
    $("#token-reveal").hidden = true;
    showLogin();
  }),
);

// Search field clear button
const keywordInput = $("#search-form").elements.keyword;
const searchClear = $("#search-clear");
function syncSearchClear() {
  searchClear.hidden = !keywordInput.value;
}
keywordInput.addEventListener("input", syncSearchClear);
searchClear.addEventListener("click", () => {
  keywordInput.value = "";
  syncSearchClear();
  keywordInput.focus();
});

// Page-level column sorting for search results
function syncSortHeaders() {
  document.querySelectorAll(".results-table th[aria-sort]").forEach((th) => {
    const field = th.querySelector(".sort-btn")?.dataset.sort;
    th.setAttribute(
      "aria-sort",
      searchSort.field === field
        ? searchSort.dir === "asc"
          ? "ascending"
          : "descending"
        : "none",
    );
  });
}
document.querySelectorAll(".sort-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const field = btn.dataset.sort;
    if (searchSort.field !== field) {
      searchSort = { field, dir: "desc" };
    } else if (searchSort.dir === "desc") {
      searchSort = { field, dir: "asc" };
    } else {
      searchSort = { field: null, dir: "desc" };
    }
    syncSortHeaders();
    if (lastSearchResult) renderSearchResults(lastSearchResult);
  });
});

function renderSearchResults(result) {
  const items = [...result.items];
  if (searchSort.field) {
    const sign = searchSort.dir === "asc" ? 1 : -1;
    items.sort((a, b) => {
      if (searchSort.field === "size_bytes")
        return sign * ((a.size_bytes || 0) - (b.size_bytes || 0));
      if (searchSort.field === "seeders")
        return (
          sign * ((a.seeders || 0) - (b.seeders || 0)) ||
          sign * ((a.leechers || 0) - (b.leechers || 0))
        );
      if (searchSort.field === "promotion")
        return sign * (promoRank(a.promotion) - promoRank(b.promotion));
      return 0;
    });
  }
  $("#results").replaceChildren();
  for (const item of items) {
    const row = element("tr");
    const title = element("td");
    title.className = "resource-cell";
    const link = element("a", item.title, "resource-title");
    link.href = item.detail_url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    title.append(link);
    if (item.description) {
      const description = element(
        "p",
        item.description,
        "muted resource-description",
      );
      description.title = item.description;
      title.append(description);
    }
    const published = item.published_at ? relativeTime(item.published_at) : null;
    if (item.category || published) {
      const meta = element("p", undefined, "resource-meta");
      if (item.category)
        meta.append(element("span", item.category, "resource-category"));
      if (published) {
        const time = element("span", `发布于 ${published}`, "num");
        time.title = new Date(item.published_at).toLocaleString();
        meta.append(time);
      }
      title.append(meta);
    }
    if (item.labels.length) {
      const tags = element("p", undefined, "tags");
      for (const label of item.labels)
        tags.append(element("span", label, "tag"));
      title.append(tags);
    }
    const action = element("td", undefined, "row-action");
    const get = button("下载", () => openDownload(item), "primary");
    get.setAttribute("aria-label", `下载 ${item.title}`);
    action.append(get);
    const seeds = element("td");
    seeds.append(swarm(item));
    row.append(
      title,
      element("td", size(item.size_bytes), "num size-cell"),
      seeds,
      promoCell(item.promotion),
      action,
    );
    $("#results").append(row);
  }
  if (!items.length) {
    const row = element("tr");
    const cell = element(
      "td",
      "未找到资源。试试更短的关键词、切换站点或综合 / 成人分区，或取消免费筛选。",
      "muted empty-state",
    );
    cell.colSpan = 5;
    row.append(cell);
    $("#results").append(row);
  }
  labelCells($("#results"));
}

// Empty-state syntax example chips fill the search input.
$("#results").addEventListener("click", (event) => {
  const chip = event.target.closest(".example-chip[data-example]");
  if (!chip) return;
  keywordInput.value = chip.dataset.example;
  syncSearchClear();
  keywordInput.focus();
  keywordInput.select();
});
function renderSearchSkeleton() {
  const rows = [];
  for (let i = 0; i < 5; i++) {
    const row = element("tr", undefined, "skeleton-row");
    const c1 = element("td");
    c1.append(
      element("span", undefined, "skeleton-line lg"),
      element("span", undefined, "skeleton-line md"),
    );
    const c2 = element("td");
    c2.append(element("span", undefined, "skeleton-line sm"));
    const c3 = element("td");
    c3.append(element("span", undefined, "skeleton-line sm"));
    const c4 = element("td");
    c4.append(element("span", undefined, "skeleton-line pill"));
    const c5 = element("td");
    c5.append(element("span", undefined, "skeleton-line pill"));
    row.append(c1, c2, c3, c4, c5);
    rows.push(row);
  }
  $("#results").replaceChildren(...rows);
}

formAction("#search-form", async (form) => {
  if (searchLoading) return;
  const criteria = {
    keyword: form.keyword.value.trim(),
    site: form.site.value,
    mode: form.mode.value,
    free_only: form.free_only.checked,
  };
  await search(1, criteria);
});
async function search(targetPage = page, criteria = searchState) {
  if (searchLoading) return;
  searchLoading = true;
  const feedback = $("#search-feedback");
  const submit = $("#search-form button[type=submit]");
  const previousText = submit.textContent;
  submit.disabled = true;
  submit.textContent = "搜索中…";
  $("#results").setAttribute("aria-busy", "true");
  const previousRows = !lastSearchResult ? [...$("#results").childNodes] : null;
  if (previousRows) renderSearchSkeleton();
  feedback.hidden = false;
  feedback.classList.remove("error-text");
  feedback.textContent = "正在搜索，下面的已有结果将在完成后更新…";
  $("#prev-page").disabled = $("#next-page").disabled = true;
  try {
    const params = new URLSearchParams({
      ...criteria,
      page: targetPage,
      page_size: 20,
    });
    const result = await api("/torrents/search?" + params);
    page = result.page;
    searchState = criteria;
    lastSearchResult = result;
    recordRecentSearch(criteria);
    renderSearchResults(result);
    feedback.textContent = `“${searchState.keyword}” · ${siteNames[searchState.site] || searchState.site} · ${searchState.mode === "adult" ? "成人" : "综合"}${searchState.free_only ? " · 免费筛选" : ""} · 本页 ${result.items.length} 条${Number.isFinite(result.total) ? ` / 共 ${result.total} 条` : ""}`;
    $("#page-label").textContent = `第 ${result.page} 页`;
    $("#prev-page").disabled = result.page <= 1;
    $("#next-page").disabled = !result.has_more;
  } catch (err) {
    if (previousRows) $("#results").replaceChildren(...previousRows);
    feedback.textContent = `搜索失败：${err.message}。下方保留上次结果，请重试。`;
    feedback.classList.add("error-text");
    $("#prev-page").disabled = !searchState || page <= 1;
    $("#next-page").disabled = true;
  } finally {
    searchLoading = false;
    submit.disabled = false;
    submit.textContent = previousText;
    $("#results").removeAttribute("aria-busy");
  }
}
for (const [selector, delta] of [
  ["#prev-page", -1],
  ["#next-page", 1],
])
  $(selector).addEventListener("click", async () => {
    if (searchLoading) return;
    try {
      await search(page + delta);
    } catch (err) {
      notice(err.message, true);
    }
  });
async function openDownload(item) {
  const data = await api("/download-locations");
  const select = $("#download-form").location_id;
  const picker = $("#download-location-picker");
  select.replaceChildren();
  picker.replaceChildren();
  const useCards = data.items.length <= 6;
  select.hidden = useCards;
  picker.hidden = !useCards;
  for (const location of data.items) {
    const option = element("option", `${location.name} — ${location.path}`);
    option.value = location.id;
    option.selected = location.is_default;
    select.append(option);
    if (useCards) {
      const card = element("button", undefined, "location-card");
      card.type = "button";
      card.setAttribute("role", "radio");
      card.setAttribute("aria-checked", String(location.is_default));
      card.dataset.locationId = location.id;
      const head = element("span", undefined, "location-card-head");
      head.append(element("span", location.name));
      if (location.is_default)
        head.append(element("span", "默认", "badge promo-free"));
      card.append(head, element("span", location.path, "location-card-path num"));
      card.addEventListener("click", () => {
        select.value = location.id;
        picker.querySelectorAll(".location-card").forEach((node) => {
          node.setAttribute(
            "aria-checked",
            String(node.dataset.locationId === location.id),
          );
        });
      });
      picker.append(card);
    }
  }
  selection = { id: item.id, key: uniqueId() };
  $("#download-title").textContent = item.title;
  const summary = $("#download-summary");
  summary.replaceChildren(element("span", size(item.size_bytes), "num"));
  const promoChips = promoCell(item.promotion).querySelector(".promo-chips");
  if (promoChips) summary.append(promoChips);
  summary.append(swarm(item));
  $("#download-form button[type=submit]").textContent = "添加到 qBittorrent";
  $("#download-form").start_paused.checked = false;
  $("#download-dialog").showModal();
}
$("#cancel-download").addEventListener("click", () =>
  $("#download-dialog").close(),
);
formAction("#download-form", async (form) => {
  const body = {
    torrent_id: selection.id,
    location_id: form.location_id.value,
    start_paused: form.start_paused.checked,
  };
  // Bind a key to the exact payload. Keep it on transport failure for safe retry.
  const fingerprint = JSON.stringify(body);
  if (selection.fingerprint && selection.fingerprint !== fingerprint)
    selection.key = uniqueId();
  selection.fingerprint = fingerprint;
  const submit = form.querySelector("button[type=submit]");
  submit.textContent = "正在提交…";
  let result;
  const controls = [
    ...form.querySelectorAll("select, input, .location-card, #cancel-download"),
  ];
  controls.forEach((node) => {
    node.disabled = true;
  });
  const preventClose = (event) => event.preventDefault();
  $("#download-dialog").addEventListener("cancel", preventClose);
  try {
    result = await api("/downloads", {
      method: "POST",
      headers: { "Idempotency-Key": selection.key },
      body: fingerprint,
    });
  } catch (err) {
    submit.textContent = "重试本次提交";
    throw err;
  } finally {
    controls.forEach((node) => {
      node.disabled = false;
    });
    $("#download-dialog").removeEventListener("cancel", preventClose);
  }
  if (jobsLoading) await jobsLoading;
  jobsOffset = 0;
  jobsPage = 1;
  highlightedJobId = result.id;
  pendingHighlight = true;
  $("#download-dialog").close();
  notice(result.message);
  await tab("jobs");
});
let jobsLoading = null;
function loadJobs() {
  // Slow downloader requests must not overlap on the five-second timer.
  if (!jobsLoading)
    jobsLoading = fetchJobs().finally(() => {
      jobsLoading = null;
    });
  return jobsLoading;
}
function downloadProgress(job) {
  const cell = element("td", undefined, "download-progress");
  const live = job.download_status;
  const phase = progressPhase(live);
  cell.dataset.phase = phase;
  if (!live) {
    cell.append(element("span", job.live_error ? "进度暂不可用" : "—"));
    if (job.live_error)
      cell.append(element("p", job.live_error.message, "muted"));
    return cell;
  }
  const states = {
    downloading: "下载中",
    stalledDL: "等待下载",
    metaDL: "获取元数据",
    queuedDL: "等待下载",
    forcedDL: "强制下载中",
    allocating: "分配空间",
    pausedDL: "已暂停",
    stoppedDL: "已暂停",
    checkingDL: "校验中",
    uploading: "做种中",
    stalledUP: "做种中",
    forcedUP: "强制做种中",
    pausedUP: "已完成（暂停）",
    stoppedUP: "已完成（暂停）",
    queuedUP: "等待做种",
    checkingUP: "校验中",
    checkingResumeData: "检查恢复数据",
    moving: "移动文件中",
    error: "下载器错误",
    missingFiles: "文件缺失",
  };
  cell.append(
    element("span", states[live.state] || live.state || "状态未知", "phase"),
  );
  if (Number.isFinite(live.progress)) {
    const fraction = Math.max(0, Math.min(1, live.progress));
    cell.append(
      element("span", ` · ${(fraction * 100).toFixed(1)}%`, "num percent"),
    );
    const bar = element("progress");
    bar.max = 1;
    bar.value = fraction;
    bar.setAttribute("aria-label", "下载进度");
    cell.append(bar);
  }
  const summary = [];
  if (phase === "seed") {
    if (Number.isFinite(live.upspeed))
      summary.push("↑ " + size(live.upspeed) + "/s");
    if (Number.isFinite(live.size)) summary.push("共 " + size(live.size));
  } else {
    if (Number.isFinite(live.dlspeed))
      summary.push("↓ " + size(live.dlspeed) + "/s");
    if (Number.isFinite(live.amount_left)) {
      const leftText =
        Number.isFinite(live.size) && live.size > 0
          ? `剩余 ${size(live.amount_left)} / ${size(live.size)}`
          : `剩余 ${size(live.amount_left)}`;
      summary.push(leftText);
    } else if (Number.isFinite(live.size)) {
      summary.push("共 " + size(live.size));
    }
  }
  if (summary.length)
    cell.append(element("p", summary.join(" · "), "muted num"));
  const finish = phase === "seed" ? "" : completionEstimate(live.eta);
  if (finish) cell.append(element("p", finish, "muted num eta"));
  return cell;
}
// qBittorrent ETA (seconds) → "预计 1 小时 5 分 · 今天 14:32 完成".
function duration(seconds) {
  if (seconds < 60) return "不到 1 分钟";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days} 天${hours ? ` ${hours} 小时` : ""}`;
  if (hours) return `${hours} 小时${minutes ? ` ${minutes} 分` : ""}`;
  return `${minutes} 分钟`;
}
function completionEstimate(eta) {
  if (!Number.isFinite(eta) || eta < 0) return "";
  const done = new Date(Date.now() + eta * 1000);
  const today = new Date();
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const time = done.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const day =
    done.toDateString() === today.toDateString()
      ? "今天"
      : done.toDateString() === tomorrow.toDateString()
        ? "明天"
        : done.toLocaleDateString([], { month: "numeric", day: "numeric" });
  return `预计 ${duration(eta)} · ${day} ${time} 完成`;
}
// Colour and motion of the progress bar follow the downloader state.
function progressPhase(live) {
  if (!live) return "none";
  const state = String(live.state || "");
  if (["error", "missingFiles"].includes(state)) return "error";
  if (/^(paused|stopped)/.test(state)) return "paused";
  if (/UP$/.test(state) || live.progress >= 1) return "seed";
  if (
    [
      "stalledDL",
      "queuedDL",
      "checkingDL",
      "checkingResumeData",
      "moving",
    ].includes(state)
  )
    return "wait";
  return "down";
}
const JOB_BATCH_SIZE = 100;
const JOB_PAGE_SIZE = 10;
let jobsData = { items: [], total: 0 };
let jobsOffset = 0;
let jobsPage = 1;
let jobsFilter = "all";
let selectedJobId = null;
let drawerRequest = 0;
let drawerReturnFocus = null;
const mobileDrawer = window.matchMedia("(max-width: 900px)");
const siteNames = { mteam: "M-Team", pttime: "PTTime" };
const serviceNames = { ...siteNames, qbittorrent: "qBittorrent" };
const connectionTests = { mteam: null, pttime: null, qbittorrent: null };

function currentSavePath(job) {
  return job.download_status?.save_path || job.actual_save_path;
}
function jobGroup(job) {
  if (["failed", "uncertain"].includes(job.submission_status))
    return "attention";
  if (["queued", "processing"].includes(job.submission_status)) return "active";
  const live = job.download_status;
  if (
    job.live_error ||
    !live ||
    !Number.isFinite(live.progress) ||
    ["error", "missingFiles"].includes(live.state)
  )
    return "attention";
  if (
    currentSavePath(job) &&
    currentSavePath(job).replace(/\/+$/, "") !==
      job.save_path.replace(/\/+$/, "")
  )
    return "attention";
  return Number.isFinite(live.progress) && live.progress >= 1
    ? "completed"
    : "active";
}
function filterJobs(filter) {
  jobsFilter = filter;
  jobsPage = 1;
  renderJobs();
}
$("#job-filters").addEventListener("click", (event) => {
  const target = event.target.closest("[data-job-filter]");
  if (target) filterJobs(target.dataset.jobFilter);
});
$("#metric-attention-card").addEventListener("click", () => {
  const hasAttention = $("#metric-attention-card").classList.contains(
    "has-attention",
  );
  filterJobs(hasAttention && jobsFilter !== "attention" ? "attention" : "all");
});
function renderJobsSkeleton() {
  const rows = [];
  for (let i = 0; i < 4; i++) {
    const row = element("tr", undefined, "skeleton-row");
    for (let c = 0; c < 5; c++) {
      const td = element("td");
      td.append(
        element("span", undefined, c === 0 ? "skeleton-line lg" : "skeleton-line sm"),
      );
      if (c === 0 || c === 3)
        td.append(element("span", undefined, "skeleton-line md"));
      row.append(td);
    }
    rows.push(row);
  }
  $("#jobs").replaceChildren(...rows);
}
function updateTelemetry(items, counts) {
  let totalDl = 0;
  let totalUl = 0;
  let remainingBytes = 0;
  let downloadingCount = 0;
  let seedingCount = 0;
  for (const job of items) {
    const live = job.download_status;
    if (!live) continue;
    if (Number.isFinite(live.dlspeed) && live.dlspeed > 0) {
      totalDl += live.dlspeed;
      downloadingCount++;
    }
    if (Number.isFinite(live.upspeed) && live.upspeed > 0) {
      totalUl += live.upspeed;
      seedingCount++;
    }
    if (
      jobGroup(job) === "active" &&
      Number.isFinite(live.amount_left) &&
      live.amount_left > 0
    ) {
      remainingBytes += live.amount_left;
    }
  }
  $("#metric-dl").textContent = size(totalDl) + "/s";
  $("#metric-dl-sub").textContent = downloadingCount
    ? `${downloadingCount} 个任务下载中`
    : "当前无下载流量";
  $("#metric-dl-card").classList.toggle("is-active", totalDl > 0);
  $("#metric-ul").textContent = size(totalUl) + "/s";
  $("#metric-ul-sub").textContent = seedingCount
    ? `${seedingCount} 个任务上传中`
    : "当前无上传流量";
  $("#metric-ul-card").classList.toggle("is-active", totalUl > 0);
  $("#metric-active").textContent = String(counts.active);
  $("#metric-remaining").textContent = counts.active
    ? `剩余 ${size(remainingBytes)}`
    : `已完成 ${counts.completed} 项`;
  $("#metric-attention").textContent = String(counts.attention);
  $("#metric-attention-sub").textContent = counts.attention
    ? "点击立即筛选排查"
    : "全部状态正常";
  $("#metric-attention-card").classList.toggle(
    "has-attention",
    counts.attention > 0,
  );
}
$("#jobs-clear-filter").addEventListener("click", () => filterJobs("all"));
for (const [id, delta] of [
  ["#jobs-prev", -1],
  ["#jobs-next", 1],
]) {
  $(id).addEventListener("click", () => {
    jobsPage += delta;
    renderJobs();
  });
}
for (const [id, delta] of [
  ["#jobs-newer", -1],
  ["#jobs-older", 1],
]) {
  $(id).addEventListener("click", () =>
    busy($(id), async () => {
      if (jobsLoading) await jobsLoading;
      const previousOffset = jobsOffset;
      jobsOffset = Math.max(0, jobsOffset + delta * JOB_BATCH_SIZE);
      jobsPage = 1;
      closeJobDetail(false);
      if (!(await loadJobs())) jobsOffset = previousOffset;
    }).then(() => renderJobs()),
  );
}
async function fetchJobs() {
  const generation = sessionGeneration;
  const refresh = $("#jobs-refresh-state");
  if (lastJobsUpdate === null && !jobsData.items.length) renderJobsSkeleton();
  try {
    let data = await api(
      `/downloads?limit=${JOB_BATCH_SIZE}&offset=${jobsOffset}&include_live=true`,
    );
    if (jobsOffset > 0 && !data.items.length) {
      const previousOffset = jobsOffset;
      const fallbackOffset = Math.max(
        0,
        Math.floor(Math.max(0, data.total - 1) / JOB_BATCH_SIZE) *
          JOB_BATCH_SIZE,
      );
      data = await api(
        `/downloads?limit=${JOB_BATCH_SIZE}&offset=${fallbackOffset}&include_live=true`,
      );
      // Commit the fallback only after the replacement request succeeds.
      if (jobsOffset === previousOffset) jobsOffset = fallbackOffset;
    }
    if (generation !== sessionGeneration) return false;
    jobsData = data;
    lastJobsUpdate = new Date().toLocaleTimeString();
    refresh.classList.remove("error-text");
    refresh.textContent = `最后更新 ${lastJobsUpdate} · 每 5 秒自动刷新`;
    if (pendingHighlight) {
      jobsFilter = "all";
      const index = data.items.findIndex((job) => job.id === highlightedJobId);
      if (index >= 0) jobsPage = Math.floor(index / JOB_PAGE_SIZE) + 1;
    }
    renderJobs();
    // Keep an already-open detail drawer synchronized with live polling data.
    if (selectedJobId && !$("#job-detail").hidden && !$("#job-detail").hasAttribute("aria-busy")) {
      const updated = data.items.find((job) => job.id === selectedJobId);
      if (updated) renderJobDetail(updated, { preserveOpenDetails: true });
    }
    return true;
  } catch (err) {
    if (lastJobsUpdate === null) $("#jobs").replaceChildren();
    refresh.classList.add("error-text");
    refresh.textContent = `刷新失败：${err.message}。${lastJobsUpdate ? `当前为 ${lastJobsUpdate} 的结果。` : "尚无可显示的结果。"}点击“刷新”重试。`;
    return false;
  }
}
function renderJobs() {
  const focusedJob = $("#jobs").contains(document.activeElement)
    ? document.activeElement.closest("tr")?.dataset.jobId
    : null;
  const data = jobsData;
  const counts = {
    all: data.items.length,
    active: 0,
    attention: 0,
    completed: 0,
  };
  for (const job of data.items) counts[jobGroup(job)]++;
  updateTelemetry(data.items, counts);
  for (const node of document.querySelectorAll("[data-job-filter]")) {
    node.setAttribute(
      "aria-pressed",
      String(node.dataset.jobFilter === jobsFilter),
    );
    node.querySelector("span").textContent = counts[node.dataset.jobFilter];
  }
  const filtered = data.items.filter(
    (job) => jobsFilter === "all" || jobGroup(job) === jobsFilter,
  );
  const pages = Math.max(1, Math.ceil(filtered.length / JOB_PAGE_SIZE));
  jobsPage = Math.max(1, Math.min(jobsPage, pages));
  const visible = filtered.slice(
    (jobsPage - 1) * JOB_PAGE_SIZE,
    jobsPage * JOB_PAGE_SIZE,
  );
  $("#jobs-empty").hidden = filtered.length > 0;
  $("#jobs-empty-text").textContent =
    data.total === 0 ? "还没有提交记录" : "当前范围内没有符合条件的记录";
  $("#jobs-search").hidden = data.total > 0;
  $("#jobs-clear-filter").hidden = jobsFilter === "all";
  $("#jobs-scope").textContent =
    data.total > JOB_BATCH_SIZE
      ? `筛选范围：全部 ${data.total} 条中的第 ${jobsOffset + 1}–${jobsOffset + data.items.length} 条。可在下方切换较新 / 更早记录。`
      : "筛选范围：全部提交记录。需关注包含提交失败、待确认、进度不可用及目录不一致。";
  $("#jobs-count").textContent =
    `共 ${data.total} 条记录 · 当前筛选 ${filtered.length} 条`;
  $("#jobs-page-label").textContent = `第 ${jobsPage} / ${pages} 页`;
  $("#jobs-prev").disabled = jobsPage <= 1;
  $("#jobs-next").disabled = jobsPage >= pages;
  $("#jobs-batches").hidden = data.total <= JOB_BATCH_SIZE;
  $("#jobs-newer").disabled = jobsOffset === 0;
  $("#jobs-older").disabled = jobsOffset + JOB_BATCH_SIZE >= data.total;
  $("#jobs").replaceChildren();
  for (const job of visible) {
    const row = element("tr");
    row.dataset.jobId = job.id;
    row.classList.toggle("highlighted-job", job.id === highlightedJobId);
    row.classList.toggle("selected-job", job.id === selectedJobId);
    const title = element("td");
    const name = element(
      "p",
      job.download_status?.name || job.torrent_id,
      "job-name",
    );
    name.title = name.textContent;
    title.append(name, element("p", date(job.created_at), "muted num"));
    if (job.id === highlightedJobId)
      title.append(element("p", "本次提交", "current-job"));
    const path = element(
      "td",
      currentSavePath(job) || job.save_path,
      "job-path num",
    );
    if (currentSavePath(job) && currentSavePath(job) !== job.save_path)
      path.append(element("p", "请求：" + job.save_path, "unsaved"));
    const state = element("td");
    state.append(
      element(
        "span",
        statusNames[job.submission_status] || job.submission_status,
        "badge status-" + job.submission_status,
      ),
    );
    if (jobGroup(job) === "attention")
      state.append(element("p", "需关注", "attention-label"));
    const action = element("td");
    const view = button("查看", () => openJobDetail(job.id));
    view.setAttribute("aria-label", `查看 ${name.textContent}`);
    view.setAttribute("aria-controls", "job-detail");
    action.append(view);
    row.append(title, path, state, downloadProgress(job), action);
    $("#jobs").append(row);
    if (job.id === highlightedJobId && pendingHighlight) {
      pendingHighlight = false;
      row.scrollIntoView({
        block: "nearest",
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
      });
    }
  }
  labelCells($("#jobs"));
  if (focusedJob) {
    const focusedRow = [...$("#jobs").rows].find(
      (node) => node.dataset.jobId === focusedJob,
    );
    (focusedRow?.querySelector("button") || $("#refresh-jobs")).focus({
      preventScroll: true,
    });
  }
}
// Allow clicking anywhere on a job row to inspect or toggle its detail drawer.
$("#jobs").addEventListener("click", (event) => {
  if (event.target.closest("button, a, input, label, summary, details")) return;
  if (window.getSelection()?.toString()) return;
  const row = event.target.closest("tr[data-job-id]");
  if (!row) return;
  const id = row.dataset.jobId;
  if (selectedJobId === id && !mobileDrawer.matches) {
    closeJobDetail(false);
    return;
  }
  openJobDetail(id, false).catch((err) => notice(err.message, true));
});
function syncDrawerLayout() {
  const box = $("#job-detail");
  const dialog = $("#job-mobile-dialog");
  if (mobileDrawer.matches && selectedJobId) {
    if (box.parentElement !== dialog) dialog.append(box);
    if (!dialog.open) dialog.showModal();
    $("#jobs-workspace").classList.remove("has-detail");
  } else {
    if (dialog.open) dialog.close();
    if (box.parentElement !== $("#jobs-workspace"))
      $("#jobs-workspace").append(box);
    $("#jobs-workspace").classList.toggle("has-detail", Boolean(selectedJobId));
  }
}
mobileDrawer.addEventListener("change", syncDrawerLayout);
function closeJobDetail(restoreFocus = true) {
  selectedJobId = null;
  drawerRequest++;
  $("#job-detail").hidden = true;
  syncDrawerLayout();
  renderJobs();
  if (restoreFocus) {
    const row = [...$("#jobs").rows].find(
      (node) => node.dataset.jobId === drawerReturnFocus,
    );
    (row?.querySelector("button") || $("#refresh-jobs")).focus();
  }
}
$("#job-mobile-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  closeJobDetail();
});
document.addEventListener("keydown", (event) => {
  if (
    event.key === "Escape" &&
    selectedJobId &&
    !mobileDrawer.matches &&
    !$("#download-dialog").open &&
    !$("#confirm-dialog").open &&
    !$("#delete-job-dialog").open &&
    !$("#token-edit-dialog").open
  )
    closeJobDetail();
});
function drawerHeader() {
  const header = element("div", undefined, "drawer-heading");
  const title = element("h2", "任务详情");
  title.id = "job-drawer-title";
  const close = button("×", () => closeJobDetail(), "secondary drawer-close");
  close.setAttribute("aria-label", "关闭任务详情");
  header.append(title, close);
  return header;
}
function copyMiniButton(value, label) {
  const btn = element("button", undefined, "quiet copy-mini");
  btn.type = "button";
  btn.setAttribute("aria-label", `复制${label}`);
  btn.title = `复制${label}`;
  btn.append(createIcon("copy"));
  let resetTimer;
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(value);
      btn.classList.add("is-copied");
      btn.replaceChildren(createIcon("check"));
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        btn.classList.remove("is-copied");
        btn.replaceChildren(createIcon("copy"));
      }, 1600);
      notice(`已复制${label}`);
    } catch {
      notice(`浏览器不支持自动复制，请手动复制${label}`, true);
    }
  });
  return btn;
}
async function openJobDetail(id, focus = true) {
  const version = ++drawerRequest;
  drawerReturnFocus = id;
  selectedJobId = id;
  const box = $("#job-detail");
  const skel = element("div");
  skel.append(
    element("span", undefined, "skeleton-line lg"),
    element("span", undefined, "skeleton-line md"),
    element("span", undefined, "skeleton-line md"),
  );
  box.replaceChildren(drawerHeader(), skel);
  box.hidden = false;
  box.setAttribute("aria-busy", "true");
  syncDrawerLayout();
  renderJobs();
  if (focus) box.querySelector("button").focus();
  try {
    const detail = await api("/downloads/" + encodeURIComponent(id));
    if (version !== drawerRequest) return;
    const index = jobsData.items.findIndex((job) => job.id === id);
    if (index >= 0) jobsData.items[index] = detail;
    renderJobDetail(detail);
    renderJobs();
    if (focus) box.querySelector(".drawer-close").focus();
    else box.querySelector(".drawer-refresh").focus();
  } catch (err) {
    if (version !== drawerRequest) return;
    box.replaceChildren(
      drawerHeader(),
      element("p", `查询失败：${err.message}`, "error-text"),
      button("重试查询", () => openJobDetail(id, false)),
    );
    box.querySelector("button:last-child").focus();
  } finally {
    if (version === drawerRequest) box.removeAttribute("aria-busy");
  }
}
function renderJobDetail(job, { preserveOpenDetails = false } = {}) {
  const box = $("#job-detail");
  const wasDetailsOpen =
    preserveOpenDetails && Boolean(box.querySelector("details")?.open);
  const prevScrollTop = preserveOpenDetails ? box.scrollTop : 0;
  const idRow = element("div", undefined, "drawer-id-row");
  idRow.append(
    element("p", "提交 ID " + job.id, "muted num"),
    copyMiniButton(job.id, "提交 ID"),
  );
  box.replaceChildren(
    drawerHeader(),
    element(
      "h3",
      job.download_status?.name || job.torrent_id,
      "drawer-resource",
    ),
    idRow,
  );
  const needsAttention = jobGroup(job) === "attention";
  if (needsAttention) {
    const warning = element("div", undefined, "job-warning");
    warning.append(
      element(
        "strong",
        job.submission_status === "uncertain"
          ? "提交结果待确认"
          : "此任务需要关注",
      ),
      element("p", job.message),
    );
    if (job.submission_status === "uncertain")
      warning.append(
        element(
          "p",
          "先按 hash 核对下载器，避免重复提交。未找到任务不代表提交失败。",
        ),
      );
    if (job.live_error) warning.append(element("p", job.live_error.message));
    if (
      currentSavePath(job) &&
      currentSavePath(job).replace(/\/+$/, "") !==
        job.save_path.replace(/\/+$/, "")
    )
      warning.append(
        element("p", "实际保存目录与请求目录不一致，请检查下载器设置。"),
      );
    if (
      !["uncertain", "failed"].includes(job.submission_status) &&
      !job.live_error &&
      (!job.download_status || !Number.isFinite(job.download_status.progress))
    )
      warning.append(
        element("p", "下载进度暂不可用，请重新查询并检查下载器状态。"),
      );
    if (
      job.download_status &&
      ["error", "missingFiles"].includes(job.download_status.state)
    )
      warning.append(element("p", "请到 qBittorrent 检查文件与下载器状态。"));
    if (job.submission_status === "failed")
      warning.append(
        element("p", "请先检查连接设置与失败原因，本页不会自动重新提交。"),
      );
    box.append(warning);
  }
  box.append(
    button(
      job.submission_status === "uncertain" ? "重新核对下载器" : "刷新任务详情",
      () => openJobDetail(job.id, false),
      "primary drawer-refresh",
    ),
  );
  if (needsAttention)
    box.append(
      button("前往连接设置", () => {
        closeJobDetail(false);
        return tab("settings");
      }),
    );
  const facts = element("dl", undefined, "job-facts");
  const actualPath = currentSavePath(job);
  const factRows = [
    ["提交状态", statusNames[job.submission_status], null],
    ...(job.info_hash ? [["Info Hash", job.info_hash, job.info_hash]] : []),
    ["请求目录", job.save_path, job.save_path],
    ["实际目录", actualPath || "尚未获取", actualPath || null],
    ["初始状态", job.start_paused ? "添加后暂停" : "添加后开始", null],
    ["提交时间", date(job.created_at), null],
    ["记录更新", date(job.updated_at), null],
    ["详情查询", new Date().toLocaleString(), null],
  ];
  for (const [label, value, copyValue] of factRows) {
    facts.append(element("dt", label));
    if (copyValue) {
      const dd = element("dd", undefined, "fact-copyable");
      dd.append(element("span", value, "num"), copyMiniButton(copyValue, label));
      facts.append(dd);
    } else {
      facts.append(element("dd", value));
    }
  }
  box.append(facts);
  if (job.download_status) {
    box.append(element("h3", "实际下载状态"));
    const progress = downloadProgress(job);
    const wrap = element("div", undefined, "drawer-progress");
    wrap.dataset.phase = progress.dataset.phase;
    wrap.append(...progress.childNodes);
    box.append(wrap);
  }
  const timeline = element("ol", undefined, "job-timeline");
  timeline.append(
    element("li", `请求已接收 · ${date(job.created_at)}`),
    element(
      "li",
      `${statusNames[job.submission_status]} · 记录更新于 ${date(job.updated_at)}`,
    ),
  );
  const tech = technicalDetails(job);
  if (wasDetailsOpen) tech.open = true;
  box.append(
    element("h3", "处理记录"),
    timeline,
    element("p", "仅显示已记录的状态；详情为本次查询结果。", "muted"),
    tech,
  );
  const remove = button(
    "删除提交记录",
    () => openDeleteJobDialog(job),
    "secondary danger drawer-delete",
  );
  remove.disabled = ["queued", "processing"].includes(job.submission_status);
  if (remove.disabled) remove.title = "排队或提交中的记录暂不能删除";
  box.append(
    remove,
    element(
      "p",
      "可选择仅清理记录，或联动删除 qBittorrent 任务与本地文件。",
      "muted",
    ),
  );
  if (preserveOpenDetails) box.scrollTop = prevScrollTop;
}
let deletingJob = null;
function syncDeleteJobForm() {
  const form = $("#delete-job-form");
  const mode = form.elements.delete_mode.value;
  const isFiles = mode === "files";
  $("#delete-files-guard").hidden = !isFiles;
  const submit = $("#delete-job-submit");
  submit.textContent = isFiles ? "删除记录与本地文件" : "仅删除记录";
  submit.disabled = isFiles && !$("#delete-files-ack").checked;
}
function openDeleteJobDialog(job) {
  deletingJob = job;
  const form = $("#delete-job-form");
  const name = job.download_status?.name || job.torrent_id;
  const path = currentSavePath(job) || job.save_path;
  $("#delete-job-name").textContent = name;
  $("#delete-job-path").textContent = `保存目录：${path}`;
  $("#delete-files-target").textContent = `即将永久删除路径中的对应任务文件：${path}`;

  const warning = $("#delete-job-warning");
  warning.replaceChildren();
  if (job.submission_status === "exists") {
    warning.append(
      element("strong", "强警告：该任务在提交前已存在于 qBittorrent"),
      element(
        "p",
        "此记录匹配到下载器中原有的同 hash 任务（可能是此前手动添加或正在保种的资源）。若选择“同时删除任务与本地文件”，将永久移除原有任务及磁盘文件！",
      ),
    );
    warning.hidden = false;
  } else if (job.submission_status === "uncertain") {
    warning.append(
      element("strong", "该任务结果待确认"),
      element(
        "p",
        "请先核对下载器状态。若选择“同时删除任务与本地文件”，qBittorrent 中匹配的同 hash 任务及文件将被永久删除。",
      ),
    );
    warning.hidden = false;
  } else {
    warning.hidden = true;
  }

  const downloaderChanged = job.live_error?.code === "DOWNLOADER_CHANGED";
  const hasTarget =
    Boolean(job.info_hash) ||
    Boolean(job.download_status) ||
    job.submission_status === "uncertain";
  const canDeleteFiles = hasTarget && !downloaderChanged;
  const filesOption = $("#delete-files-option");
  const filesRadio = form.querySelector('input[name="delete_mode"][value="files"]');
  filesRadio.disabled = !canDeleteFiles;
  filesOption.classList.toggle("is-disabled", !canDeleteFiles);
  $("#delete-files-hint").textContent = downloaderChanged
    ? "下载器地址已变更，无法联动删除原下载器中的任务与文件"
    : !hasTarget
      ? "该记录未关联下载器任务，仅支持删除应用提交记录"
      : "从下载器移除对应种子任务，并永久删除本地已下载文件";

  setRadio(form, "delete_mode", "record");
  $("#delete-files-ack").checked = false;
  syncDeleteJobForm();
  $("#delete-job-dialog").showModal();
  $("#cancel-delete-job").focus();
}
$("#delete-job-form").addEventListener("change", syncDeleteJobForm);
$("#cancel-delete-job").addEventListener("click", () => {
  deletingJob = null;
  $("#delete-job-dialog").close();
});
formAction("#delete-job-form", async (form) => {
  if (!deletingJob) return;
  const job = deletingJob;
  const deleteFiles = form.elements.delete_mode.value === "files";
  if (deleteFiles && !$("#delete-files-ack").checked) return;
  const controls = [
    ...form.querySelectorAll("input:not(:disabled), #cancel-delete-job"),
  ];
  controls.forEach((node) => {
    node.disabled = true;
  });
  const preventClose = (event) => event.preventDefault();
  $("#delete-job-dialog").addEventListener("cancel", preventClose);
  let action = "skipped";
  try {
    const query = deleteFiles ? "?delete_files=true" : "";
    const response = await apiRequest(
      "/downloads/" + encodeURIComponent(job.id) + query,
      { method: "DELETE" },
    );
    action = response.headers.get("X-Downloader-Action") || "skipped";
  } finally {
    controls.forEach((node) => {
      node.disabled = false;
    });
    $("#delete-job-dialog").removeEventListener("cancel", preventClose);
  }
  deletingJob = null;
  $("#delete-job-dialog").close();
  if (selectedJobId === job.id) closeJobDetail();
  if (jobsLoading) await jobsLoading;
  await loadJobs();
  if (action === "deleted") {
    notice("已删除提交记录，并从 qBittorrent 移除任务与本地文件");
  } else if (action === "not_found") {
    notice("qBittorrent 中未找到该任务，已清理应用提交记录");
  } else {
    notice("提交记录已删除，下载器任务和文件不受影响");
  }
});
function serviceStatusLabel(test) {
  return !test
    ? "未测试"
    : test.state === "stale"
      ? "配置已修改，需重测"
      : test.state === "testing"
        ? "正在测试…"
        : test.state === "success"
          ? "上次测试成功"
          : "上次测试失败";
}
function renderServiceStatus() {
  $("#service-status").replaceChildren();
  for (const [service, name] of Object.entries(serviceNames)) {
    const test = connectionTests[service];
    const label = serviceStatusLabel(test);
    const stateClass = `service-${test?.state || "unknown"}`;
    const pill = button("", () => tab("settings"), "secondary service-pill");
    pill.append(element("strong", name), element("span", label, stateClass));
    if (test?.at) pill.append(element("span", test.at, "muted"));
    $("#service-status").append(pill);

    const inline = document.querySelector(
      `[data-service-inline="${service}"]`,
    );
    if (inline) {
      inline.className = `service-inline ${stateClass}`;
      inline.textContent = test?.at ? `${label} · ${test.at}` : label;
    }
  }
}
renderServiceStatus();
// "/" or Ctrl/⌘+K jumps to the search field from anywhere in the console.
document.addEventListener("keydown", (event) => {
  const combo =
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    event.key.toLowerCase() === "k";
  const typing = event.target.closest?.(
    "input, select, textarea, [contenteditable]",
  );
  const slash =
    event.key === "/" &&
    !typing &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey;
  if (!combo && !slash) return;
  if ($("#application").hidden || document.querySelector("dialog[open]"))
    return;
  event.preventDefault();
  const ready = $("#search-panel").hidden ? tab("search") : Promise.resolve();
  ready
    .then(() => {
      if (!$("#search-panel").hidden) $("#search-form").keyword.select();
    })
    .catch((err) => notice(err.message, true));
});
$("#refresh-jobs").addEventListener("click", () =>
  busy($("#refresh-jobs"), loadJobs),
);
setInterval(() => {
  if (!document.hidden && !$("#application").hidden && !$("#jobs-panel").hidden)
    loadJobs().catch(() => {});
}, 5000);

function labelCells(body) {
  const headers = [...body.closest("table").querySelectorAll("th")].map(
    (node) => node.textContent.trim(),
  );
  for (const row of body.rows)
    for (const [i, cell] of [...row.cells].entries())
      if (cell.colSpan === 1) cell.dataset.label = headers[i];
}
const secretFields = [
  "site_api_key",
  "pttime_cookie",
  "pttime_passkey",
  "qb_password",
];
function syncSecretControls() {
  const form = $("#settings-form");
  for (const key of secretFields) {
    const input = form.elements[key];
    const clearBtn = form.querySelector(`[data-clear-secret="${key}"]`);
    const clearing = secretsToClear.has(key);
    const configured = Boolean(secretConfigured[key]);
    if (clearBtn) {
      clearBtn.hidden = !configured;
      clearBtn.textContent = clearing ? "撤销清空" : "清空已保存";
      clearBtn.classList.toggle("is-clearing", clearing);
    }
    input.placeholder = clearing
      ? "保存后将清空已保存的值"
      : configured
        ? "已配置（留空保留）"
        : key === "pttime_cookie"
          ? "登录后从浏览器开发者工具复制"
          : "尚未配置";
  }
}
document.querySelectorAll("[data-toggle-secret]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const key = btn.dataset.toggleSecret;
    const input = $("#settings-form").elements[key];
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    btn.setAttribute("aria-pressed", String(!showing));
    btn.setAttribute(
      "aria-label",
      `${showing ? "显示" : "隐藏"} ${secretLabels[key] || key}`,
    );
  });
});
document.querySelectorAll("[data-clear-secret]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const key = btn.dataset.clearSecret;
    const input = $("#settings-form").elements[key];
    if (secretsToClear.has(key)) {
      secretsToClear.delete(key);
    } else {
      secretsToClear.add(key);
      input.value = "";
    }
    syncSecretControls();
    updateDirty();
  });
});

async function loadSettings() {
  const form = $("#settings-form");
  form.hidden = true;
  $("#locations-form").hidden = true;
  $("#settings-skeleton").hidden = false;
  try {
    const data = await api("/admin/settings");
    for (const key of [
      "site_url",
      "site_api_url",
      "pttime_url",
      "pttime_user_agent",
      "qb_url",
      "qb_username",
      "download_tag",
    ])
      form.elements[key].value = data[key];
    form.qb_verify_tls.checked = data.qb_verify_tls;
    secretsToClear.clear();
    for (const key of secretFields) {
      const input = form.elements[key];
      input.value = "";
      input.type = "password";
      secretConfigured[key] = Boolean(data[key + "_configured"]);
      const toggle = form.querySelector(`[data-toggle-secret="${key}"]`);
      if (toggle) {
        toggle.setAttribute("aria-pressed", "false");
        toggle.setAttribute("aria-label", `显示 ${secretLabels[key] || key}`);
      }
    }
    syncSecretControls();
    const locations = await api("/download-locations");
    $("#location-rows").replaceChildren();
    locations.items.forEach(addLocationRow);
    settingsSnapshot = settingsFingerprint();
    locationsSnapshot = locationFingerprint();
    updateDirty();
    updateLocationsDirty();
  } finally {
    $("#settings-skeleton").hidden = true;
    form.hidden = false;
    $("#locations-form").hidden = false;
  }
}
formAction("#settings-form", async (form) => {
  const body = Object.fromEntries(new FormData(form));
  body.qb_verify_tls = form.qb_verify_tls.checked;
  for (const key of secretFields) {
    if (body[key]) body[key] = body[key];
    else if (secretsToClear.has(key)) body[key] = "";
    else body[key] = null;
  }
  const saved = await api("/admin/settings", {
    method: "PUT",
    body: JSON.stringify(body),
  });
  secretsToClear.clear();
  for (const key of secretFields) {
    secretConfigured[key] = Boolean(saved[key + "_configured"]);
    form.elements[key].value = "";
    form.elements[key].type = "password";
    const toggle = form.querySelector(`[data-toggle-secret="${key}"]`);
    if (toggle) toggle.setAttribute("aria-pressed", "false");
  }
  syncSecretControls();
  settingsSnapshot = settingsFingerprint();
  updateDirty();
  settingsRevision++;
  for (const service of Object.keys(connectionTests))
    connectionTests[service] = { state: "stale" };
  renderServiceStatus();
  $("#connection-result").hidden = true;
  notice("连接设置已保存，请分别测试各服务的连接");
  await loadSetupGuide();
});
for (const [selector, service] of [
  ["#test-mteam", "mteam"],
  ["#test-pttime", "pttime"],
  ["#test-qb", "qbittorrent"],
])
  $(selector).addEventListener("click", () =>
    busy($(selector), async () => {
      if (settingsDirty()) {
        notice("请先保存连接设置，再测试新配置", true);
        return;
      }
      const box = $("#connection-result");
      const name = serviceNames[service];
      box.hidden = false;
      box.replaceChildren(element("p", `正在测试已保存的 ${name} 连接…`));
      const testRevision = settingsRevision;
      connectionTests[service] = { state: "testing" };
      renderServiceStatus();
      try {
        const result = await api("/admin/connections/" + service + "/test", {
          method: "POST",
        });
        if (testRevision !== settingsRevision) return;
        box.replaceChildren(element("h3", `${name} 连接成功`));
        if (result.version) box.append(element("p", `版本：${result.version}`));
        if (result.username)
          box.append(element("p", `账号：${result.username}`));
        if (result.default_save_path)
          box.append(
            element(
              "p",
              `默认保存目录：${result.default_save_path}（未验证写入权限）`,
            ),
          );
        connectionTests[service] = {
          state: "success",
          at: new Date().toLocaleTimeString(),
        };
        renderServiceStatus();
        notice(`${name} 连接测试成功`);
        box.append(
          element("p", `测试时间：${new Date().toLocaleTimeString()}`, "muted"),
          technicalDetails(result),
        );
      } catch (err) {
        if (testRevision !== settingsRevision) return;
        connectionTests[service] = {
          state: "failed",
          at: new Date().toLocaleTimeString(),
        };
        renderServiceStatus();
        box.replaceChildren(
          element("h3", `${name} 连接失败`),
          element("p", err.message, "error-text"),
          element(
            "p",
            "请核对已保存的地址、凭据与服务可达性，再重试。",
            "muted",
          ),
        );
        throw err;
      }
    }),
  );
function addLocationRow(
  value = {
    id: "loc_" + uniqueId().slice(0, 8),
    name: "",
    path: "/downloads",
    is_default: false,
  },
) {
  const row = element("div", undefined, "location-row");
  row.dataset.id = value.id;
  // Append inputs in natural visual order so keyboard Tab order matches layout.
  for (const [name, label, cls] of [
    ["name", "名称", "location-name"],
    ["path", "容器内路径", "location-path"],
  ]) {
    const wrap = element("label", label, cls);
    const input = element("input");
    input.name = name;
    input.value = value[name];
    input.required = true;
    input.maxLength = name === "path" ? 1000 : 100;
    wrap.append(input);
    row.append(wrap);
  }
  const defaultLabel = element("label", "默认", "check location-default");
  const radio = element("input");
  radio.type = "radio";
  radio.name = "default_location";
  radio.checked = value.is_default;
  defaultLabel.prepend(radio);
  const removeBtn = button(
    "移除",
    () => {
      const wasDefault = radio.checked;
      row.remove();
      if (wasDefault) {
        const firstRadio = document.querySelector(
          '.location-row input[type="radio"]',
        );
        if (firstRadio) firstRadio.checked = true;
      }
      updateLocationsDirty();
    },
    "secondary location-remove",
  );
  const idWrap = element("label", "ID");
  const idInput = element("input");
  idInput.name = "id";
  idInput.value = value.id;
  idInput.required = true;
  idInput.maxLength = 64;
  idWrap.append(idInput);
  const advanced = element("details", undefined, "location-advanced");
  advanced.append(element("summary", "高级：目录 ID"), idWrap);
  row.append(defaultLabel, removeBtn, advanced);
  $("#location-rows").append(row);
  updateLocationsDirty();
}
$("#add-location").addEventListener("click", () => {
  addLocationRow();
  const rows = document.querySelectorAll(".location-row");
  rows[rows.length - 1]?.querySelector('input[name="name"]')?.focus();
});
formAction("#locations-form", async () => {
  const items = [...document.querySelectorAll(".location-row")].map((row) => ({
    id: row.querySelector("[name=id]").value,
    name: row.querySelector("[name=name]").value,
    path: row.querySelector("[name=path]").value,
    is_default: row.querySelector("[type=radio]").checked,
  }));
  await api("/admin/download-locations", {
    method: "PUT",
    body: JSON.stringify({ items }),
  });
  locationsSnapshot = locationFingerprint();
  updateLocationsDirty();
  notice("目录预设已保存");
});
async function loadTokens() {
  const data = await api("/admin/tokens");
  $("#token-list").replaceChildren();
  if (!data.items.length) {
    $("#token-list").append(
      element("p", "还没有创建 API 令牌。", "muted empty-state"),
    );
    return;
  }
  const nowSeconds = Date.now() / 1000;
  for (const item of data.items) {
    const expired = !item.revoked && item.expires_at <= nowSeconds;
    const inactive = Boolean(item.revoked || expired);
    const row = element(
      "div",
      undefined,
      `token-item${inactive ? " is-inactive" : ""}`,
    );
    const info = element("div");
    const head = element("div", undefined, "token-item-head");
    head.append(
      element("span", item.name, "token-item-name"),
      element(
        "span",
        item.revoked ? "已撤销" : expired ? "已过期" : "有效",
        `badge ${item.revoked ? "token-badge-revoked" : expired ? "token-badge-expired" : "token-badge-active"}`,
      ),
    );
    info.append(
      head,
      element(
        "p",
        item.scopes.map((scope) => scopeNames[scope] || scope).join(" · "),
        "muted",
      ),
      element(
        "p",
        `有效至 ${date(item.expires_at)}${item.revoked ? " · 已撤销" : expired ? " · 已过期" : ""}`,
        "muted",
      ),
    );
    row.append(info);
    if (!item.revoked) {
      const actions = element("div", undefined, "token-actions");
      if (!expired) {
        actions.append(
          button("编辑权限", () => openTokenEditDialog(item), "secondary"),
        );
      }
      actions.append(
        button(
          "撤销",
          async () => {
            const accepted = await confirmAction({
              title: "撤销 API 令牌",
              message: `撤销“${item.name}”？使用该令牌的自动化将立即失去访问权限。`,
              confirmText: "撤销令牌",
              danger: true,
            });
            if (!accepted) return;
            await api("/admin/tokens/" + item.id, { method: "DELETE" });
            await loadTokens();
            notice(`令牌“${item.name}”已撤销`);
          },
          "secondary danger",
        ),
      );
      row.append(actions);
    }
    $("#token-list").append(row);
  }
}
let editingToken = null;
function openTokenEditDialog(item) {
  editingToken = item;
  const form = $("#token-edit-form");
  $("#token-edit-meta").textContent = `${item.name} · 有效至 ${date(item.expires_at)}`;
  $("#token-edit-error").hidden = true;
  const current = new Set(item.scopes);
  form.querySelectorAll('input[name="scopes"]').forEach((input) => {
    input.checked = current.has(input.value);
  });
  $("#token-edit-dialog").showModal();
  form.querySelector('input[name="scopes"]')?.focus();
}
$("#token-edit-form").addEventListener("change", () => {
  const checked = new FormData($("#token-edit-form")).getAll("scopes").length;
  $("#token-edit-error").hidden = checked > 0;
});
$("#cancel-token-edit").addEventListener("click", () => {
  editingToken = null;
  $("#token-edit-dialog").close();
});
formAction("#token-edit-form", async (form) => {
  if (!editingToken) return;
  const scopes = new FormData(form).getAll("scopes");
  if (!scopes.length) {
    $("#token-edit-error").hidden = false;
    return;
  }
  const target = editingToken;
  await api("/admin/tokens/" + encodeURIComponent(target.id), {
    method: "PATCH",
    body: JSON.stringify({ scopes }),
  });
  editingToken = null;
  $("#token-edit-dialog").close();
  await loadTokens();
  notice(`已更新令牌“${target.name}”的权限`);
});
formAction("#token-form", async (form) => {
  const data = await api("/admin/tokens", {
    method: "POST",
    body: JSON.stringify({
      name: form.elements.name.value,
      scopes: new FormData(form).getAll("scopes"),
      expires_in_days: Number(form.days.value),
    }),
  });
  form.elements.name.value = "";
  tokenValue = data.token;
  $("#token-reveal").hidden = false;
  $("#copy-feedback").textContent = "";
  $("#new-token").textContent = data.token;
  $("#new-token").hidden = false;
  await loadTokens();
});
$("#copy-token").addEventListener("click", () =>
  busy($("#copy-token"), async () => {
    try {
      await navigator.clipboard.writeText(tokenValue);
      $("#copy-feedback").textContent = " 已复制，请安全保存";
    } catch {
      $("#copy-feedback").textContent =
        " 浏览器不支持自动复制，请手动选择上方令牌复制";
    }
  }),
);
(async () => {
  try {
    const data = await api("/auth/me");
    if (data.kind === "session") {
      showApplication();
      await loadSetupGuide().catch((err) =>
        notice("配置状态暂不可用：" + err.message, true),
      );
      const initial = tabFromHash();
      if (initial && initial !== "search")
        await tab(initial, { syncHash: false });
    } else showLogin();
  } catch {
    showLogin();
  }
})();
