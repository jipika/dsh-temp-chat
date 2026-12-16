// dsh-temp-chat —— host 半：给自己建的临时会话真删本地文件；另提供 /untitle 解掉 0.6 写过的标题。
//
// 安全边界（删一处是一处，宁可不删：）
//   ① id 正则：/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/，不满足直接 400。空串、../、斜杠、
//      点号一律进不来；兼容 0.2.x 的 `session-<uuid>` 与旧版裸 uuid。
//   ② 只在 ~/.dsh/sessions/<任意 projectKey>/<sessionId>/ 里找。0.2.x 起磁盘目录名
//      = SessionId（session-persistence-jsonl 的 sessionDir = projectDir + encodeSegment(id)，
//      encodeSegment 对 [A-Za-z0-9._-] 原样保留）；旧版裸 uuid 的目录同样等于 id。
//      找到后 path.resolve 再判必须以 SESSIONS_ROOT + sep 为前缀，否则 403。
//   ③ lstat 拒 symlink：session 目录本身是软链就拒绝删除。
//   ④ projcache 只删 ~/.dsh/storages/session_projcache/sessions/<id>.json 一个文件，
//      同样 resolve + 前缀校验 + 拒 symlink。
//   ⑤ 写操作要头 x-dsh-temp-chat: 1，不对直接 403。
//   ⑥ 删除前校验：该 id 必须已在 host 的 workspaceRegistry.archivedSessionIds 里。
//      标题不参与删除判定（0.6 起不再改标题；临时身份由 client 的 LS 登记负责）。
//   ⑦ /untitle：只接受“临时会话”或 0.6 生成格式的标题，调用 sessionTitle.refresh()
//      走官方 unpin 路径，让普通自动标题接管；不写新标题。
//   ⑧ 时序：client 侧保证先 archiveSession（运行中的 Host 会拒绝，需要二次确认的那种
//      直接跳过删除），delete 失败时会话只是 archived（可恢复），不成孤儿。
//   ⑨ 多 tab：client 侧跳过当前 / 运行中 / mainView 持有者；另一窗口里闲置的临时会话
//      仍可能被本窗口归档（归档集是全局的），最坏多归档一条。

import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { homedir } from "node:os";

const HOME = homedir();
const SESSIONS_ROOT = join(HOME, ".dsh", "sessions");
const PROJCACHE_ROOT = join(HOME, ".dsh", "storages", "session_projcache", "sessions");
const TEMP_TITLE = "临时会话";
// /untitle 的守卫：只解 0.6 生成格式或旧版精确标题，别把用户自己的标题清掉。
const TEMP_TITLE_RE = /^临时会话 · \d{2}\/\d{2} \d{2}:\d{2} · [a-z0-9]{4}$/;

/** 是否插件历史写过的标题（供 /untitle 判断；删除不依赖标题）。 */
function isTempTitle(value) {
  return value === TEMP_TITLE || (typeof value === "string" && TEMP_TITLE_RE.test(value));
}

/** 会话 id：允许 `session-<uuid>` 与裸 uuid，只接受路径安全字符。 */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

/** @param {unknown} v */
function isId(v) {
  return typeof v === "string" && ID_RE.test(v);
}

/** @param {unknown} e */
function errText(e) {
  return String((e && e.message) || e);
}

/** @param {string} p @param {string} root */
function insideRoot(p, root) {
  const r = resolve(p);
  return r === resolve(root) || r.startsWith(resolve(root) + sep);
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}

/** @returns {Promise<any>} */
function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let raw = "";
    let tooLarge = false;
    req.on("data", (c) => {
      if (tooLarge) return;
      raw += c;
      if (raw.length > 64 * 1024) {
        tooLarge = true;
        rejectBody(new Error("body too large"));
        // 继续排空，但不让对端一直占着连接。
        try { req.resume(); } catch { /* 忽略 */ }
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      try {
        resolveBody(raw === "" ? {} : JSON.parse(raw));
      } catch (e) {
        rejectBody(e);
      }
    });
    req.on("error", rejectBody);
  });
}

/**
 * 在 SESSIONS_ROOT 下定位 session 目录（projectKey 只有一层）。
 * 目录名就是 SessionId（新旧格式都是如此，见文件头 ②），不做任何前缀猜测。
 * @param {string} id
 * @returns {string | null} 绝对路径；找不到/是软链/越界返回 null。
 */
function findSessionDir(id) {
  let groups;
  try {
    groups = readdirSync(SESSIONS_ROOT, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const g of groups) {
    if (!g.isDirectory()) continue;
    const dir = join(SESSIONS_ROOT, g.name, id);
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    if (!insideRoot(dir, SESSIONS_ROOT)) continue;
    return dir;
  }
  return null;
}

/**
 * host 侧归档状态：true 已归档 / false 未归档 / null 未知（服务不可用）。
 * @param {any} registry
 * @param {string} id
 * @returns {boolean | null}
 */
function archivedState(registry, id) {
  try {
    if (!registry) return null;
    const ids = registry.archivedSessionIds;
    if (!Array.isArray(ids)) return null;
    return ids.indexOf(id) !== -1;
  } catch {
    return null;
  }
}

/**
 * POST /dsh-temp-chat/delete { sessionId } —— 删一个已归档临时会话的本地文件。
 * @param {(name: string) => any} getService
 */
async function handleDelete(req, res, getService) {
  if (req.headers["x-dsh-temp-chat"] !== "1") {
    return sendJson(res, 403, { ok: false, error: "forbidden" });
  }
  let body;
  try {
    body = await readBody(req);
  } catch {
    return sendJson(res, 400, { ok: false, error: "bad json" });
  }
  const id = body && body.sessionId;
  if (!isId(id)) return sendJson(res, 400, { ok: false, error: "bad sessionId" });

  // 只删已经归档的会话（archive 由 client 先做；host 的归档集是权威状态）。
  // 标题不参与删除判定（0.6 起不再改标题，临时身份由 client 的 LS 登记负责）。
  const archived = archivedState(getService("workspaceRegistry"), id);
  if (archived === false) {
    return sendJson(res, 409, { ok: false, error: "session is not archived" });
  }

  const dir = findSessionDir(id);
  if (dir === null) {
    // 文件本来就不存在（还没落盘就被归档了）：当成功处理，client 不用重试。
    return sendJson(res, 200, { ok: true, deleted: false, reason: "not-found" });
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: `rm session dir: ${errText(e)}` });
  }
  // projcache 是衍生数据，删掉 DSH 会重建；删失败不算错。
  const cacheFile = join(PROJCACHE_ROOT, `${id}.json`);
  try {
    if (insideRoot(cacheFile, PROJCACHE_ROOT)) {
      const st = lstatSync(cacheFile);
      if (!st.isSymbolicLink()) rmSync(cacheFile, { force: true });
    }
  } catch {
    /* 忽略：本来就可能没有 */
  }
  return sendJson(res, 200, { ok: true, deleted: true });
}

/**
 * POST /dsh-temp-chat/untitle { sessionId } —— 解掉 0.6 写过的标题，交回自动标题。
 * 只接受“临时会话”或 0.6 生成格式的标题；调用 sessionTitle.refresh()（官方 unpin 路径）。
 * @param {(name: string) => any} getService
 */
async function handleUntitle(req, res, getService) {
  if (req.headers["x-dsh-temp-chat"] !== "1") {
    return sendJson(res, 403, { ok: false, error: "forbidden" });
  }
  let body;
  try {
    body = await readBody(req);
  } catch {
    return sendJson(res, 400, { ok: false, error: "bad json" });
  }
  const id = body && body.sessionId;
  if (!isId(id)) return sendJson(res, 400, { ok: false, error: "bad sessionId" });

  const titles = getService("sessionTitle");
  const sessions = getService("sessions");
  if (!titles || typeof titles.refresh !== "function"
    || !sessions || typeof sessions.get !== "function") {
    return sendJson(res, 503, { ok: false, error: "session title service unavailable" });
  }
  let session;
  try {
    session = sessions.get(id);
  } catch {
    session = undefined;
  }
  if (session === undefined || session === null) {
    return sendJson(res, 404, { ok: false, error: "session is not live" });
  }
  let current;
  try {
    current = typeof titles.get === "function" ? titles.get(session) : undefined;
  } catch {
    current = undefined;
  }
  const title = current && typeof current.title === "string" ? current.title : "";
  if (!isTempTitle(title)) {
    return sendJson(res, 409, { ok: false, error: "title is not plugin-generated" });
  }
  try {
    const snap = await titles.refresh(session);
    return sendJson(res, 200, {
      ok: true,
      title: snap && typeof snap.title === "string" ? snap.title : null,
    });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: `untitle: ${errText(e)}` });
  }
}

/** @param {import("node:http").IncomingMessage} req @param {import("node:http").ServerResponse} res */
async function handleRoute(req, res, getService) {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/dsh-temp-chat/health" && req.method === "GET") {
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === "/dsh-temp-chat/delete" && req.method === "POST") {
      return await handleDelete(req, res, getService);
    }
    if (url.pathname === "/dsh-temp-chat/untitle" && req.method === "POST") {
      return await handleUntitle(req, res, getService);
    }
    return sendJson(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: errText(e) });
  }
}

export const name = "@jipika/dsh-temp-chat";
export const inject = [];

export function apply(ctx) {
  ctx.inject(["webServer"], (wctx) => {
    const getService = (name) => {
      try {
        return typeof ctx.get === "function" ? ctx.get(name) : undefined;
      } catch {
        return undefined;
      }
    };
    ctx.effect(
      () =>
        wctx.webServer.register({
          kind: "prefix",
          path: "/dsh-temp-chat",
          handler: (req, res) => handleRoute(req, res, getService),
        }),
      "dsh-temp-chat: delete route",
    );
  });
  console.log("[dsh-temp-chat] host half mounted");
}
