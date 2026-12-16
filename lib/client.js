// dsh-temp-chat —— 浏览器半 v0.6
//
// 交互：
//   · 侧栏「临时会话」（sidebar.panellist order 5）→ main key "temp-chat"（AutoCreatePanel）。
//     面板挂载即自动建一条干净会话，工作区推导照抄官方 startSession
//     （navigation.ts）：当前会话所在 workspace → recentWorkspace → 全空才回退裸建。
//     建好后：记 localStorage（只留 MAX_KEEP 条）→ 不改标题（交给普通会话的自动标题）→
//     openSession → selectPanel(null) 回到对话。
//     重复挂载保护 = 模块级时间戳节流（5s）+ in-flight 锁；命中时直接回对话。
//     建失败把错误原文画在面板上，带“重试”（重试绕过节流）。
//   · 历史看工具箱：dsh-toolbox.menu 行「临时会话记录」→ 打开 HistoryDialog
//     （shell.overlay 常驻挂载，关时 return null）。弹窗列 MAX_KEEP 条，点行先
//     unarchive（幂等）再跳过去；弹窗里有清空（confirm，保留当前/运行中）。
//   · 历史来源 = 服务端列表（标题恰为“临时会话”的）＋ localStorage 补充
//     （不同 origin 的 localStorage 各存各的，只信 LS 会导致弹窗空白）。
//     删除成功的 id 会写进 tombstone（LS_TOMBSTONE，1h TTL），防止主机列表
//     还没刷新时被 tempSet 重新捞回来变成幽灵行。
//   · 侧栏隐身：list 订阅（节流 3s）+ 建新区 + 开弹窗时跑 hideBackgroundTemps，
//     把非当前、未归档的临时会话归档。当前会话的判定来源：
//       ① ui-workspace 持久化的 dsh.sessions.current（跨刷新 / 跨 tab 共享）；
//       ② 本次页面里 retainedBy.mainView > 0 的会话（打开瞬间 selection 还没写入时）；
//       ③ 本插件最近一次 create/open 的 id（兜底）。
//     运行中的会话（row.running，host 列表字段）与正在打开中的 id（pendingOpenId）
//     一律跳过。归档只隐藏，不删文件；文件删除只发生在超 MAX_KEEP 淘汰与手动清空
//     （archive 成功后调 host 真删）。
//   · v0.6 修复：会话 id 兼容 `session-<uuid>`（0.2.x）与裸 uuid；createTemp 统一
//     返回 Promise 结果（节流/失败不再卡面板）；当前会话判定不再依赖不存在的
//     sessions.getSnapshot()；删除检查 HTTP 状态并在成功后 refresh 会话列表。
//
// 注意：这里**不能**在 window 上挂“已注册”守卫：宿主 HMR 会重新执行 bundle，
// 守卫会让第二次执行跳过 __ModuleLoader__.load，宿主报 loaded without registering。

window.__ModuleLoader__.load({
  id: "@jipika/dsh-temp-chat",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = require("react");
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useRef = React.useRef;
    var prim = require("@deepseek-ai/dsh-client-ui-primitives");
    var Modal = prim.Modal;

    var PANEL_ID = "temp-chat";
    var LS_KEY = "dsh-temp-chat.ids.v1";
    var LS_TOMBSTONE = "dsh-temp-chat.deleted.v1";
    var SELECTION_KEY = "dsh.sessions.current";
    var MAX_KEEP = 10;
    var LOCALE_NS = "tempChat";
    // 0.2.x 的普通会话 id 是 `session-<uuid>`，旧版本是裸 uuid；两种都接受，
    // 同时拒绝 `/`、`.`、空格等路径字符（host 侧同一套规则）。
    var ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
    var THROTTLE_MS = 5000;
    var HIDE_THROTTLE_MS = 3000;
    var TOMBSTONE_TTL = 60 * 60 * 1000;
    var TEMP_TITLE = "临时会话";
    var TEMP_TITLE_SEP = " · ";
    // 新标题只认严格格式，避免用户随手把普通会话改成“临时会话 · xxx”就被当成临时会话。
    var TEMP_TITLE_RE = /^临时会话 · \d{2}\/\d{2} \d{2}:\d{2} · [a-z0-9]{4}$/;
    var DELETE_URL = "/dsh-temp-chat/delete";

    // 重复挂载保护（StrictMode 双 effect / 切 profile / HMR 重挂载都只建一条）。
    var autoGuard = { at: 0, inflight: false };
    var hideGuard = { at: 0 };
    var hideUnsub = null;
    // 正在打开（或刚创建、还没写完 selection）的会话：这期间任何 list 更新都别归档它。
    var pendingOpenId = null;
    // 兜底：本页面最近一次由本插件 create/open 的 id（localStorage 读不到时用）。
    var lastOpenedId = null;

    // 弹窗开关：overlay 常驻挂载，靠它重渲染。
    var historyStore = {
      open: false,
      listeners: [],
      set: function (v) {
        historyStore.open = v;
        historyStore.listeners.slice().forEach(function (fn) { try { fn(); } catch (e) {} });
      },
      subscribe: function (fn) {
        historyStore.listeners.push(fn);
        return function () {
          historyStore.listeners = historyStore.listeners.filter(function (f) { return f !== fn; });
        };
      },
    };

    var zh = {
      "panel": "临时会话",
      "records.row": "临时会话记录",
      "auto.title": "临时会话",
      "auto.creating": "正在开一条干净对话…",
      "auto.error": "没建起来",
      "auto.retry": "重试",
      "auto.records": "查看记录",
      "dlg.title": "临时会话记录",
      "dlg.desc": "本地只保留最近 10 次，更多的从最老的自动归档并删除本地文件。切走的临时会话会自动归档，侧栏只留正在聊的一条。",
      "dlg.empty": "还没有临时会话。",
      "dlg.clear": "清空历史",
      "dlg.close": "关闭",
      "dlg.running": "运行中",
      "dlg.count": "共 {n} 条",
      "dlg.note": "归档可去搜索里恢复；真删后磁盘文件不在了。当前会话与运行中的会话不会被清理。",
      "dlg.current": "当前",
      "dlg.archived": "已归档",
    };
    var en = {
      "panel": "Ephemeral",
      "records.row": "Ephemeral history",
      "auto.title": "Ephemeral",
      "auto.creating": "Opening a fresh conversation…",
      "auto.error": "Failed to create",
      "auto.retry": "Retry",
      "auto.records": "View history",
      "dlg.title": "Ephemeral history",
      "dlg.desc": "Only the latest 10 are kept locally; older ones are archived and deleted from oldest. Temps you leave get archived; the sidebar keeps only the open one.",
      "dlg.empty": "No ephemeral chats yet.",
      "dlg.clear": "Clear history",
      "dlg.close": "Close",
      "dlg.running": "Running",
      "dlg.count": "Total {n}",
      "dlg.note": "Archived chats stay restorable via search; deleted files are gone. The open chat and running sessions are never cleared.",
      "dlg.current": "Current",
      "dlg.archived": "Archived",
    };

    var CSS = [
      ".dtc-page{display:flex;flex-direction:column;gap:12px;max-width:560px;padding:16px}",
      ".dtc-title{margin:0;font-size:15px;line-height:22px;font-weight:600}",
      ".dtc-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".dtc-new{align-self:flex-start;font-size:13px;line-height:20px;padding:8px 16px;border-radius:8px;border:0;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground);cursor:pointer}",
      ".dtc-new:disabled{opacity:.55;cursor:default}",
      ".dtc-list{display:flex;flex-direction:column;gap:8px}",
      ".dtc-row{display:flex;align-items:center;gap:10px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:8px;background:transparent;color:inherit;font:inherit;cursor:pointer;text-align:left;width:100%;box-sizing:border-box}",
      ".dtc-row:hover{background:var(--dsw-alias-interactive-bg-hover)}",
      ".dtc-tag{flex:none;font-size:10px;line-height:16px;padding:1px 8px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-tertiary)}",
      ".dtc-name{flex:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}",
      ".dtc-time{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}",
      ".dtc-err{margin:0;font-size:12px;line-height:18px;color:var(--dsw-state-error,var(--dsw-alias-state-error-primary));white-space:pre-wrap;word-break:break-word}",
      ".dtc-links{display:flex;gap:12px}",
      ".dtc-link{font-size:12px;background:none;border:0;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:4px 0;text-decoration:underline}",
      ".dtc-dlg.dtc-dlg{width:min(480px,100%)}",
      ".dtc-dlg-list{display:flex;flex-direction:column;gap:8px;min-width:0;width:100%}",
      ".dtc-dlg-foot{display:flex;align-items:center;gap:12px}",
      ".dtc-dlg-note{margin:8px 0 0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
      ".dtc-dlg-count{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
      ".dtc-clear{font-size:12px;line-height:18px;padding:6px 12px;border-radius:6px;border:.5px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-secondary));cursor:pointer}",
      ".dtc-clear:hover{background:var(--dsw-alias-interactive-bg-hover)}",
    ].join("");

    function ensureStyle() {
      if (typeof document === "undefined") return;
      if (document.getElementById("dsh-temp-chat-style")) return;
      var el = document.createElement("style");
      el.id = "dsh-temp-chat-style";
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    // ── tombstone：删除成功但主机列表还没刷新时，防止 tempSet 把 id 再捞回来 ──
    function saveTombstones(map) {
      try {
        window.localStorage.setItem(LS_TOMBSTONE, JSON.stringify(map));
      } catch (e) { /* 配额满就下次再说 */ }
    }

    function loadTombstones() {
      try {
        var raw = window.localStorage.getItem(LS_TOMBSTONE);
        if (!raw) return {};
        var obj = JSON.parse(raw);
        if (!obj || typeof obj !== "object") return {};
        var now = Date.now();
        var out = {};
        var changed = false;
        Object.keys(obj).forEach(function (id) {
          var at = obj[id];
          if (typeof at !== "number" || now - at >= TOMBSTONE_TTL || now - at < 0) { changed = true; return; }
          if (!ID_RE.test(id)) { changed = true; return; }
          out[id] = at;
        });
        if (changed) saveTombstones(out);
        return out;
      } catch (e) {
        return {};
      }
    }

    function addTombstone(id) {
      if (!ID_RE.test(id)) return;
      var map = loadTombstones();
      map[id] = Date.now();
      saveTombstones(map);
    }

    function loadIds() {
      try {
        var raw = window.localStorage.getItem(LS_KEY);
        if (!raw) return [];
        var arr = JSON.parse(raw);
        if (!Array.isArray(arr)) return [];
        var tombstones = loadTombstones();
        var seen = {};
        var out = [];
        arr.forEach(function (e) {
          if (!e || typeof e.id !== "string" || !ID_RE.test(e.id) || typeof e.createdAt !== "number") return;
          if (tombstones[e.id] || seen[e.id]) return;
          seen[e.id] = true;
          out.push({ id: e.id, createdAt: e.createdAt });
        });
        return out;
      } catch (e) {
        return [];
      }
    }

    function saveIds(list) {
      try {
        var seen = {};
        var out = [];
        (list || []).forEach(function (e) {
          if (!e || typeof e.id !== "string" || !ID_RE.test(e.id) || seen[e.id]) return;
          seen[e.id] = true;
          out.push({ id: e.id, createdAt: typeof e.createdAt === "number" ? e.createdAt : 0 });
        });
        window.localStorage.setItem(LS_KEY, JSON.stringify(out.slice(0, MAX_KEEP)));
      } catch (e) { /* 配额满就下次再说 */ }
    }

    function fmtTime(ms) {
      try {
        var d = new Date(ms);
        var now = new Date();
        var sameDay = d.toDateString() === now.toDateString();
        var hm = ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
        if (sameDay) return hm;
        return (d.getMonth() + 1) + "/" + d.getDate() + " " + hm;
      } catch (e) {
        return "";
      }
    }

    // 标题里的短后缀：取 id 末尾 4 位字母数字，保证同一分钟创建的两条也能区分。
    function shortId(id) {
      var s = String(id || "").replace(/[^A-Za-z0-9]/g, "");
      return s.slice(-4).toLowerCase() || "????";
    }

    function titleTime(ms) {
      try {
        var d = new Date(typeof ms === "number" && isFinite(ms) ? ms : Date.now());
        if (isNaN(d.getTime())) d = new Date();
        return ("0" + (d.getMonth() + 1)).slice(-2) + "/" + ("0" + d.getDate()).slice(-2)
          + " " + ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
      } catch (e) { return ""; }
    }

    // “临时会话 · 10/19 15:04 · 3f2a”：前缀用于识别，时间 + id 后缀用于区分。
    function buildTempTitle(id, at) {
      var when = titleTime(at);
      return TEMP_TITLE + TEMP_TITLE_SEP + (when ? when + TEMP_TITLE_SEP : "") + shortId(id);
    }

    function isTempTitle(title) {
      return title === TEMP_TITLE || (typeof title === "string" && TEMP_TITLE_RE.test(title));
    }

    function svcOf(ctx, name) {
      try {
        if (ctx && typeof ctx.get === "function") return ctx.get(name);
      } catch (e) { /* 拿不到就走兜底 */ }
      return undefined;
    }

    function sessionsSnap(ctx) {
      try {
        var svc = svcOf(ctx, "sessions");
        if (svc && svc.list && typeof svc.list.getSnapshot === "function") {
          return { svc: svc, snap: svc.list.getSnapshot() };
        }
      } catch (e) { /* 忽略 */ }
      return { svc: null, snap: null };
    }

    function archivedSetOf(ctx) {
      try {
        var wsvc = svcOf(ctx, "workspaces");
        if (wsvc && wsvc.list && typeof wsvc.list.getSnapshot === "function") {
          var ws = wsvc.list.getSnapshot();
          if (ws && Array.isArray(ws.archivedSessionIds)) return ws.archivedSessionIds;
        }
      } catch (e) { /* 忽略 */ }
      return [];
    }

    // ui-workspace 的当前选择：createSnapshotStore(..., { persist: { name: 'dsh.sessions.current' } })
    // 以 JSON 存在 localStorage 里（值形如 {"sessionId":"session-..."}）。
    function readSelectionId() {
      try {
        var raw = window.localStorage.getItem(SELECTION_KEY);
        if (!raw) return null;
        var sel = JSON.parse(raw);
        var id = sel && typeof sel.sessionId === "string" ? sel.sessionId : null;
        if (id && ID_RE.test(id)) return id;
      } catch (e) { /* 忽略 */ }
      return null;
    }

    // 当前会话：优先持久化选择 → 本 tab 的 mainView 持有者 → 本插件最近打开。
    // 注意 sessions 服务没有 getSnapshot()（只有 list.getSnapshot()，且不含当前选择）。
    function currentSessionIdOf(ctx) {
      var id = readSelectionId();
      if (id) return id;
      try {
        var ss = sessionsSnap(ctx);
        var byId = ss.snap && ss.snap.byId;
        if (byId && typeof byId === "object") {
          var ids = Object.keys(byId);
          for (var i = 0; i < ids.length; i++) {
            var row = byId[ids[i]];
            if (row && row.retainedBy && row.retainedBy.mainView > 0) return ids[i];
          }
        }
      } catch (e) { /* 忽略 */ }
      if (lastOpenedId && ID_RE.test(lastOpenedId)) return lastOpenedId;
      return null;
    }

    // 临时会话全集：服务端列表（标题恰为“临时会话”）＋ localStorage 补充。
    // 后者治不同 origin 下 localStorage 各存各的导致弹窗空白；tombstone 过滤掉
    // 已经删掉、但主机列表还没刷新的 id。
    function tempSet(ctx) {
      var tombstones = loadTombstones();
      var byLs = {};
      loadIds().forEach(function (e) { if (!tombstones[e.id]) byLs[e.id] = e.createdAt; });
      var seen = {};
      var out = [];
      var arch = {};
      archivedSetOf(ctx).forEach(function (id) { arch[id] = true; });
      var ss = sessionsSnap(ctx);
      var byId = ss.snap && ss.snap.byId && typeof ss.snap.byId === "object" ? ss.snap.byId : {};
      Object.keys(byId).forEach(function (id) {
        if (!ID_RE.test(id) || tombstones[id]) return;
        var row = byId[id] || {};
        // 子代理会话可能继承父标题，绝不能当成临时会话归档/删除。
        if (row.origin === "subagent" || row.parentId) return;
        var title = row.displayTitle || row.title;
        if (!isTempTitle(title)) return;
        seen[id] = true;
        var ts = typeof byLs[id] === "number" ? byLs[id]
          : (typeof row.updatedAt === "number" ? row.updatedAt : 0);
        out.push({
          id: id,
          createdAt: ts,
          archived: !!arch[id],
          running: row.running === true,
          retainedBy: row.retainedBy && typeof row.retainedBy === "object" ? row.retainedBy : null,
        });
      });
      Object.keys(byLs).forEach(function (id) {
        if (seen[id]) return;
        out.push({ id: id, createdAt: byLs[id], archived: !!arch[id], running: false, retainedBy: null });
      });
      out.sort(function (a, b) { return b.createdAt - a.createdAt; });
      return out;
    }

    // 照抄官方 recentWorkspace（navigation.ts）：各组按最新 session updatedAt，
    // 空组按 createdAt；Host Workspace 顺序决胜负。
    function recentWorkspaceId(items, byId) {
      var selected;
      var selectedTime = Number.NEGATIVE_INFINITY;
      for (var i = 0; i < items.length; i++) {
        var ws = items[i];
        var latest = Number.NEGATIVE_INFINITY;
        var sids = ws.sessionIds || [];
        for (var j = 0; j < sids.length; j++) {
          var s = byId[sids[j]];
          if (s !== undefined && typeof s.updatedAt === "number") {
            if (s.updatedAt > latest) latest = s.updatedAt;
          }
        }
        if (latest === Number.NEGATIVE_INFINITY) {
          var t = Date.parse(ws.createdAt);
          latest = isNaN(t) ? Number.NEGATIVE_INFINITY : t;
        }
        if (selected === undefined || latest > selectedTime) {
          selected = ws.workspaceId;
          selectedTime = latest;
        }
      }
      return selected;
    }

    // 工作区推导（= 官方 startSession 的 target 链）：当前会话所在组 → 最近组 →
    // 全空（无工作区/服务拿不到）返回 undefined，调用方回退裸建。
    function resolveWorkspaceId(ctx) {
      try {
        var svc = svcOf(ctx, "sessions");
        var wsvc = svcOf(ctx, "workspaces");
        if (!wsvc || !wsvc.list || typeof wsvc.list.getSnapshot !== "function") return undefined;
        var wsSnap = wsvc.list.getSnapshot();
        var items = wsSnap && Array.isArray(wsSnap.items) ? wsSnap.items : [];
        if (items.length === 0) return undefined;
        var cur = currentSessionIdOf(ctx);
        if (cur) {
          for (var i = 0; i < items.length; i++) {
            var sids = items[i].sessionIds || [];
            if (sids.indexOf(cur) !== -1) return items[i].workspaceId;
          }
        }
        // 官方在取 recent 前要求 workspace 与 session 列表都 ready。
        if (!svc || !wsSnap || wsSnap.phase !== "ready") return undefined;
        var ls = svc.list && typeof svc.list.getSnapshot === "function" ? svc.list.getSnapshot() : null;
        if (!ls || ls.phase !== "ready") return undefined;
        var byId = ls.byId && typeof ls.byId === "object" ? ls.byId : {};
        return recentWorkspaceId(items, byId);
      } catch (e) {
        return undefined;
      }
    }

    function displayTitle(ctx, id, fallback) {
      try {
        var ss = sessionsSnap(ctx);
        var row = ss.snap && ss.snap.byId ? ss.snap.byId[id] : null;
        return (row && (row.displayTitle || row.title)) || fallback;
      } catch (e) {
        return fallback;
      }
    }

    // 历史行标题：新标题直接用；老版本统一叫“临时会话”的用生成标题显示，
    // 保证弹窗里一眼能区分（即使服务端标题还没迁移）。
    function tempRowTitle(ctx, e) {
      var title = displayTitle(ctx, e.id, "");
      if (title && title !== TEMP_TITLE) return title;
      return buildTempTitle(e.id, e.createdAt);
    }

    // 0.6 版给临时会话写过“临时会话 · 时间 · 后缀”的标题；rename 会 pin 住标题，
    // 普通自动标题就不再生成。这里把这类历史标题一次性“解 pin”：调用 host 的
    // /untitle → sessionTitle.refresh()，让正常标题生成器接管。只对未归档（live）的
    // 会话做，不写任何新标题；解 pin 后标题变成自动标题，所以先把 id 留在 LS 里。
    var untitleTried = {};
    function cleanupGeneratedTitles(ctx) {
      var all = tempSet(ctx);
      if (all.length === 0) return;
      var ss = sessionsSnap(ctx);
      var byId = ss.snap && ss.snap.byId ? ss.snap.byId : {};
      var ls = loadIds();
      var seen = {};
      ls.forEach(function (e) { seen[e.id] = true; });
      var merged = ls.slice();
      var targets = [];
      all.forEach(function (e) {
        if (e.archived) return;
        var row = byId[e.id];
        var title = row && (row.displayTitle || row.title);
        if (typeof title !== "string" || !TEMP_TITLE_RE.test(title)) return;
        if (!seen[e.id]) {
          seen[e.id] = true;
          merged.push({ id: e.id, createdAt: e.createdAt });
        }
        if (untitleTried[e.id]) return;
        untitleTried[e.id] = true;
        targets.push(e.id);
      });
      if (targets.length === 0) return;
      saveIds(merged);
      targets.forEach(function (id) {
        fetch("/dsh-temp-chat/untitle", {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-temp-chat": "1" },
          body: JSON.stringify({ sessionId: id }),
        }).catch(function () { /* 下次页面再试 */ });
      });
    }

    function refreshList(ctx) {
      try {
        var svc = svcOf(ctx, "sessions");
        if (svc && typeof svc.refresh === "function") svc.refresh().catch(function () {});
      } catch (e) { /* 忽略 */ }
    }

    // 先 archive（运行中会被 host 拒绝 → 直接跳过删除），成功后再让 host 真删；
    // 删除返回非 2xx 视为失败，不写 tombstone，下次 converge 再试。
    function evictOne(ctx, id) {
      var ws = ctx.uiWorkspace;
      if (!ws || typeof ws.archiveSession !== "function") return Promise.resolve(false);
      return ws.archiveSession(id).then(function () {
        return fetch(DELETE_URL, {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-temp-chat": "1" },
          body: JSON.stringify({ sessionId: id }),
        });
      }).then(function (res) {
        if (!res || !res.ok) throw new Error("delete failed: HTTP " + (res ? res.status : "?"));
        return res.json().catch(function () { return {}; });
      }).then(function () {
        addTombstone(id);
        return true;
      }).catch(function (err) {
        if (typeof console !== "undefined") console.warn("[dsh-temp-chat] delete skipped:", id, err);
        return false;
      });
    }

    // 收敛到 MAX_KEEP：当前会话与运行中的会话永远保留；超出的从最老删。
    function converge(ctx) {
      var all = tempSet(ctx);
      var cur = currentSessionIdOf(ctx);
      var keep = [];
      var keepIds = {};
      function keepOne(e) {
        if (keepIds[e.id]) return;
        keepIds[e.id] = true;
        keep.push(e);
      }
      for (var i = 0; i < all.length; i++) {
        if (all[i].id === cur) { keepOne(all[i]); break; }
      }
      var evicted = [];
      for (var j = 0; j < all.length; j++) {
        var e = all[j];
        if (keepIds[e.id]) continue;
        if (e.running) { keepOne(e); continue; }
        if (keep.length < MAX_KEEP) { keepOne(e); continue; }
        evicted.push(e);
      }
      saveIds(keep.map(function (x) { return { id: x.id, createdAt: x.createdAt }; }));
      if (evicted.length === 0) return Promise.resolve(keep);
      return Promise.all(evicted.map(function (x) { return evictOne(ctx, x.id); })).then(function (results) {
        var any = false;
        for (var k = 0; k < results.length; k++) if (results[k]) any = true;
        if (any) refreshList(ctx);
        return keep;
      });
    }

    // 隐身：把非当前、未归档、非运行中的临时会话归档（只隐藏不删文件）。
    // 跳过条件：当前会话 / 正在打开的 id / 运行中 / mainView 持有者（打开瞬间的竞态）。
    function hideBackgroundTemps(ctx, opts) {
      var keep = opts && opts.keep;
      var cur = currentSessionIdOf(ctx);
      var all = tempSet(ctx);
      var ws = ctx.uiWorkspace;
      if (!ws || typeof ws.archiveSession !== "function") return;
      all.forEach(function (e) {
        if (e.archived) return;
        if (e.id === cur || e.id === keep || e.id === pendingOpenId) return;
        if (e.running) return;
        if (e.retainedBy && e.retainedBy.mainView > 0) return;
        ws.archiveSession(e.id).catch(function () { /* 运行中或已归档都忽略 */ });
      });
    }

    function hideThrottled(ctx) {
      var now = Date.now();
      if (now - hideGuard.at < HIDE_THROTTLE_MS) return;
      hideGuard.at = now;
      hideBackgroundTemps(ctx);
    }

    // 打开会话：pendingOpenId 覆盖 openSession 内部 retain 触发的同步 list 更新，
    // 否则那一刻 selection 还没写入，hideBackgroundTemps 会把正打开的会话归档掉。
    function openSessionTracked(ctx, id) {
      pendingOpenId = id;
      lastOpenedId = id;
      try {
        if (ctx.uiWorkspace && typeof ctx.uiWorkspace.openSession === "function") {
          ctx.uiWorkspace.openSession(id);
        }
        if (ctx.layout && typeof ctx.layout.selectPanel === "function") {
          ctx.layout.selectPanel(null);
        }
      } finally {
        if (pendingOpenId === id) pendingOpenId = null;
      }
    }

    // 建一条临时会话。成功 {id}、节流 {throttled:true}、失败 {error}，绝不悬挂。
    function createTemp(ctx, opts) {
      var bypass = !!(opts && opts.bypass);
      var now = Date.now();
      if (autoGuard.inflight) return Promise.resolve({ throttled: true });
      if (!bypass && now - autoGuard.at < THROTTLE_MS) return Promise.resolve({ throttled: true });
      autoGuard.at = now;
      autoGuard.inflight = true;
      var svc = svcOf(ctx, "sessions");
      if (!svc || typeof svc.create !== "function") {
        autoGuard.inflight = false;
        return Promise.resolve({ error: "sessions.create unavailable" });
      }
      // 先定工作区：有组就进组（composer 直接可打字），全空才裸建。
      var target = resolveWorkspaceId(ctx);
      var req = target ? { workspaceId: target } : {};
      return svc.create(req).then(function (rawId) {
        var id = typeof rawId === "string" ? rawId : String(rawId);
        // 从 rename 的 retain 到 openSession 之间都别让 list 订阅归档这条新会话。
        pendingOpenId = id;
        try {
          if (ID_RE.test(id)) {
            var entry = { id: id, createdAt: Date.now() };
            saveIds([entry].concat(loadIds().filter(function (e) { return e.id !== id; })));
          }
          // 标题交给普通会话的自动标题；插件不再 rename（rename 会 pin 住标题）。
          openSessionTracked(ctx, id);
        } finally {
          if (pendingOpenId === id) pendingOpenId = null;
        }
        autoGuard.inflight = false;
        hideBackgroundTemps(ctx, { keep: id });
        converge(ctx);
        return { id: id };
      }).catch(function (e) {
        autoGuard.inflight = false;
        pendingOpenId = null;
        return { error: String((e && e.message) || e) };
      });
    }

    // v0.1 那版图标（用户指定改回）。
    function TempChatIcon(props) {
      var size = (props && props.size) || 16;
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 20 20", fill: "none", "aria-hidden": "true", xmlns: "http://www.w3.org/2000/svg" },
        h("path", {
          d: "M10 2.5c-3.6 0-6.2 2.6-6.2 6v3.2c0 .8-.4 1.6-1 2.2l-.3.3h15l-.3-.3c-.6-.6-1-1.4-1-2.2V8.5c0-3.4-2.6-6-6.2-6z",
          stroke: "currentColor", strokeWidth: 1.5, strokeLinejoin: "round",
        }),
        h("path", {
          d: "M8.2 15.5a2 2 0 0 0 3.6 0",
          stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round",
        }),
      );
    }

    // 侧栏点进来就落这个面板：挂载即建，建完回对话；失败把原文画出来。
    function AutoCreatePanel() {
      var ctx = AutoCreatePanel.__ctx.ctx;
      var t = AutoCreatePanel.__t;
      var tr = function (k, p) { try { return t(k, p); } catch (e) { return k; } };
      var _st = useState({ phase: "creating", error: null });
      var st = _st[0];
      var setSt = _st[1];
      var mounted = useRef(true);
      useEffect(function () {
        mounted.current = true;
        createTemp(ctx, {}).then(function (res) {
          if (!mounted.current || !res) return;
          if (res.throttled) {
            try { ctx.layout.selectPanel(null); } catch (e) {}
            return;
          }
          if (res.error) setSt({ phase: "error", error: res.error });
        });
        return function () { mounted.current = false; };
      }, []);
      function retry() {
        setSt({ phase: "creating", error: null });
        createTemp(ctx, { bypass: true }).then(function (res) {
          if (!mounted.current || !res) return;
          if (res.throttled) {
            try { ctx.layout.selectPanel(null); } catch (e) {}
            return;
          }
          if (res.error) setSt({ phase: "error", error: res.error });
        });
      }
      function goRecords() {
        historyStore.set(true);
        try { ctx.layout.selectPanel(null); } catch (e) {}
      }
      if (st.phase === "error") {
        return h(
          "div", { className: "dtc-page" },
          h("h2", { className: "dtc-title" }, tr("auto.title") + " · " + tr("auto.error")),
          h("p", { className: "dtc-err" }, st.error),
          h("div", { className: "dtc-links" },
            h("button", { type: "button", className: "dtc-new", onClick: retry }, tr("auto.retry")),
            h("button", { type: "button", className: "dtc-link", onClick: goRecords }, tr("auto.records")),
          ),
        );
      }
      return h(
        "div", { className: "dtc-page" },
        h("h2", { className: "dtc-title" }, tr("auto.title")),
        h("p", { className: "dtc-hint" }, tr("auto.creating")),
      );
    }

    // 历史弹窗：shell.overlay 常驻，关时 return null。
    function HistoryDialog() {
      var ctx = HistoryDialog.__ctx.ctx;
      var t = HistoryDialog.__t;
      var tr = function (k, p) { try { return t(k, p); } catch (e) { return k; } };
      var _open = useState(historyStore.open);
      var open = _open[0];
      var setOpen = _open[1];
      var _tick = useState(0);
      var bump = _tick[1];

      useEffect(function () {
        return historyStore.subscribe(function () { setOpen(historyStore.open); });
      }, []);
      useEffect(function () {
        if (!open) return;
        // 每次打开收敛一次（历史版本可能留下超 10 条），顺手隐身后台的。
        try { hideBackgroundTemps(ctx); } catch (e) {}
        try { cleanupGeneratedTitles(ctx); } catch (e) {}
        converge(ctx);
        bump(function (n) { return n + 1; });
        var off = null;
        try {
          var svc = svcOf(ctx, "sessions");
          if (svc && svc.list && typeof svc.list.subscribe === "function") {
            off = svc.list.subscribe(function () { bump(function (n) { return n + 1; }); });
          }
        } catch (e) { /* 忽略 */ }
        return function () { if (typeof off === "function") { try { off(); } catch (e) {} } };
      }, [open]);

      function close() { historyStore.set(false); }

      function openSession(id) {
        try {
          var ws = ctx.uiWorkspace;
          var p = Promise.resolve();
          // 已归档的点不开，先恢复（unarchive 幂等，未归档就是 no-op）。
          if (ws && typeof ws.unarchiveSession === "function") {
            p = p.then(function () { return ws.unarchiveSession(id); }).catch(function () {});
          }
          p.then(function () {
            openSessionTracked(ctx, id);
            historyStore.set(false);
          }).catch(function () { /* 打开失败就留在弹窗里 */ });
        } catch (e) { /* 打开失败就留在弹窗里 */ }
      }

      function clearAll() {
        var cur = currentSessionIdOf(ctx);
        var all = tempSet(ctx);
        var removable = [];
        var keep = [];
        all.forEach(function (e) {
          var protectedNow = e.id === cur || e.running || (e.retainedBy && e.retainedBy.mainView > 0);
          if (protectedNow) keep.push(e); else removable.push(e);
        });
        if (removable.length === 0) return;
        if (typeof window !== "undefined" && typeof window.confirm === "function") {
          if (!window.confirm(tr("dlg.clear") + "?")) return;
        }
        // 先把还保留的写回 LS，再删；删除失败的 id 下次 converge 还会从服务端列表回来。
        saveIds(keep.map(function (e) { return { id: e.id, createdAt: e.createdAt }; }));
        Promise.all(removable.map(function (e) { return evictOne(ctx, e.id); })).then(function (results) {
          var any = false;
          for (var i = 0; i < results.length; i++) if (results[i]) any = true;
          if (any) refreshList(ctx);
          bump(function (n) { return n + 1; });
        });
      }

      if (!open) return null;
      var cur = currentSessionIdOf(ctx);
      var all = tempSet(ctx).slice(0, MAX_KEEP);
      var rows = all.map(function (e) {
        var tags = [];
        if (e.id === cur) tags.push(tr("dlg.current"));
        if (e.running) tags.push(tr("dlg.running"));
        if (e.archived) tags.push(tr("dlg.archived"));
        var title = tempRowTitle(ctx, e);
        return h(
          "button", { key: e.id, type: "button", className: "dtc-row", onClick: function () { openSession(e.id); } },
          tags.length ? h("span", { className: "dtc-tag" }, tags.join("·")) : null,
          h("span", { className: "dtc-name", title: e.id }, title),
          h("span", { className: "dtc-time" }, fmtTime(e.createdAt)),
        );
      });
      return h(
        Modal,
        {
          open: true, onClose: close, className: "dtc-dlg", title: tr("dlg.title"), closeLabel: tr("dlg.close"),
          description: tr("dlg.desc"),
          footer: h(
            "div", { className: "dtc-dlg-foot" },
            h("button", { type: "button", className: "dtc-clear", onClick: clearAll }, tr("dlg.clear")),
          ),
        },
        h("div", { className: "dtc-dlg-list" },
          rows.length ? rows : h("p", { className: "dtc-hint" }, tr("dlg.empty"))),
        h("p", { className: "dtc-dlg-count" }, tr("dlg.count", { n: all.length })),
        h("p", { className: "dtc-dlg-note" }, tr("dlg.note")),
      );
    }

    function ToolboxRow(props) {
      var label = "临时会话记录";
      try {
        if (typeof ToolboxRow.__t === "function") label = ToolboxRow.__t("records.row");
      } catch (e) { /* 回退中文 */ }
      return h(
        "button",
        {
          type: "button", className: "dtb-row",
          onClick: function () {
            try { if (props && typeof props.close === "function") props.close(); } catch (e) {}
            historyStore.set(true);
          },
        },
        label,
      );
    }

    function apply(ctx) {
      ensureStyle();
      ctx.effect(function () { return ctx.locale.register(LOCALE_NS, { zh: zh, en: en }); }, "dsh-temp-chat: dictionaries");
      var t = ctx.locale.bind(LOCALE_NS);
      AutoCreatePanel.__ctx = { ctx: ctx };
      AutoCreatePanel.__t = t;
      HistoryDialog.__ctx = { ctx: ctx };
      HistoryDialog.__t = t;
      ToolboxRow.__t = t;
      ctx.effect(function () {
        return ctx.slots.inject("sidebar.panellist", function () {
          return ctx.slots.register(
            { name: "sidebar.panellist", id: PANEL_ID, order: 5, locale: LOCALE_NS, label: function () { return t("panel"); } },
            TempChatIcon,
          );
        });
      }, "dsh-temp-chat: sidebar entry");
      ctx.effect(function () {
        return ctx.slots.inject("main", function () {
          return ctx.slots.register(
            { name: "main", key: PANEL_ID, locale: LOCALE_NS, inject: function () { return {}; } },
            AutoCreatePanel,
          );
        });
      }, "dsh-temp-chat: auto panel");
      // 历史弹窗：常驻 overlay，关时组件 return null。
      ctx.effect(function () {
        return ctx.slots.inject("shell.overlay", function () {
          return ctx.slots.register(
            { name: "shell.overlay", id: "temp-chat-history", locale: LOCALE_NS, inject: function () { return {}; } },
            HistoryDialog,
          );
        });
      }, "dsh-temp-chat: history dialog");
      // 工具箱行：点开弹窗看 10 条（toolbox 未挂载时静默等）。
      ctx.effect(function () {
        return ctx.slots.inject("dsh-toolbox.menu", function () {
          return ctx.slots.register(
            { name: "dsh-toolbox.menu", id: "temp-chat-records", order: 10, inject: function () { return {}; } },
            ToolboxRow,
          );
        });
      }, "dsh-temp-chat: toolbox row");
      // 切走隐身：list 变化时（节流）把非当前的临时会话归档。
      ctx.effect(function () {
        if (hideUnsub !== null) { try { hideUnsub(); } catch (e) {} hideUnsub = null; }
        try {
          var svc = svcOf(ctx, "sessions");
          if (!svc || !svc.list || typeof svc.list.subscribe !== "function") return function () {};
          hideUnsub = svc.list.subscribe(function () { hideThrottled(ctx); });
          return function () {
            if (hideUnsub !== null) { try { hideUnsub(); } catch (e) {} hideUnsub = null; }
          };
        } catch (e) {
          return function () {};
        }
      }, "dsh-temp-chat: auto-hide");
      // 老版本把所有临时会话都叫“临时会话”；列表就绪后把未归档的旧标题改掉。
      ctx.effect(function () {
        var svc = svcOf(ctx, "sessions");
        if (!svc || !svc.list || typeof svc.list.subscribe !== "function") return function () {};
        var off = null;
        var started = false;
        var run = function () {
          if (started) return;
          var snap = svc.list.getSnapshot();
          if (!snap || snap.phase !== "ready") return;
          started = true;
          if (typeof off === "function") { try { off(); } catch (e) {} }
          try { cleanupGeneratedTitles(ctx); } catch (e) {}
        };
        off = svc.list.subscribe(run);
        run();
        return function () { if (typeof off === "function") { try { off(); } catch (e) {} } };
      }, "dsh-temp-chat: legacy title migration");
    }

    exports.name = "dsh-temp-chat";
    exports.inject = ["slots", "layout", "locale", "uiWorkspace", "sessions"];
    exports.apply = apply;
    exports.PANEL_ID = PANEL_ID;
    return module.exports;
  },
});
