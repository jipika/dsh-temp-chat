# dsh-temp-chat（临时会话）v0.6

侧栏 `插件（order 0）` 与 `自动化任务（order 10）` 之间加一个 **`临时会话`（order 5）** 入口。
**点入口直接就是一条全新干净对话**（自动建、自动跳回对话，工作区自动继承当前所在组）；
历史看输入框右侧工具箱（`dsh-toolbox.menu` 行「临时会话记录」）点的弹窗。本地只保留最近 **10 次**，
更早的从最老的自动归档并删除磁盘文件。切走的临时会话会自动归档，
侧栏最多只剩正在聊的那一条；当前会话、运行中的会话永远不删
（运行中归档会被拒为 `workspace/session-active`，留着下次再收）。

## 行为

- 新建：`sessions.create({ workspaceId })` → `uiWorkspace.openSession(id)` → `layout.selectPanel(null)`
  回到对话；**标题完全交给普通会话的自动标题，插件不 rename / 不改标题**；
  id 记进 `localStorage[dsh-temp-chat.ids.v1]`（最多 10 条），插件靠这份登记识别自己建的临时会话。
- 历史标题清理：0.6 版曾把标题写成 `临时会话 · 时间 · 后缀`（rename 会 pin 住自动标题）。
  现在对**未归档（live）**的这类历史会话调一次 host `POST /dsh-temp-chat/untitle`
  → `sessionTitle.refresh()` 走官方 unpin，让普通自动标题接管；**不写任何新标题**。
  更早的精确 `临时会话` 标题保留不动；历史弹窗对这类老行用“临时会话 · 时间 · 后缀”
  作为**纯显示**兜底（不改实际标题）。
- 判定当前会话：`localStorage[dsh.sessions.current]`（ui-workspace 的持久化选择）→
  `retainedBy.mainView > 0` → 本插件最近打开，兜底。**不依赖不存在的 `sessions.getSnapshot()`**。
- 隐身：把非当前、未归档、非运行、非 mainView 持有的临时会话 `archiveSession`（只隐藏不删文件）。
- 清理：超过 10 条的旧 id 先 `uiWorkspace.archiveSession(oldId)`，成功才调 host 的
  `POST /dsh-temp-chat/delete` 真删：
  `~/.dsh/sessions/<projectKey>/<sessionId>/` + `~/.dsh/storages/session_projcache/sessions/<sessionId>.json`。
  删除成功后写 1 小时 tombstone（`localStorage[dsh-temp-chat.deleted.v1]`）并 `sessions.refresh()`，
  避免主机列表没刷新时又被当成临时会话捞回来。
- 安全：
  - id 同时接受 0.2.x 的 `session-<uuid>` 与旧版裸 uuid：`/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/`；
  - host 侧 session 目录名 = SessionId（`sessionDir = projectDir + encodeSegment(id)`，实测一致），
    路径 `resolve` 后必须在会话根内，软链拒绝删除；
  - delete 要头 `x-dsh-temp-chat: 1`；host 侧只要求该 id **已在归档集**
    （`workspaceRegistry.archivedSessionIds`）。标题不再参与删除判定（0.6 起不改标题）；
    临时身份由 client 的 localStorage 登记负责。同源 client 传错 id 仍可能删到
    “已归档但非临时”的会话——这是本地插件的信任边界。
  - archive 拒绝运行中会话时**跳过删除**（宁可多留一个）。
- 面板里的“清空历史”带 confirm，**保留当前会话和运行中的会话**。
- 多 tab/多窗口：归档集是全局的；另一窗口里闲置的临时会话仍可能被本窗口归档。
  删除只对 client 登记且已归档的 id 生效（host 不再用标题兜底）。

## 已知限制

- 会话根目前按默认位置硬编码为 `~/.dsh/sessions`；自定义 session root 不会生效（会在 not-found 处跳过）。
- “运行中”取 host 列表的 `row.running`；跨窗口正确，但“另一窗口打开着、但当前没在跑”的会话
  仍可能被归档（归档集全局），点回去时用历史弹窗恢复即可。

## 安装（desktop profile，本地）

```bash
# 1. 链进本地插件目录（或直接改 ~/.dsh/local-plugins/dsh-temp-chat 后重启）
mkdir -p ~/.dsh/local-plugins
cp -r /Users/lixiongwei/Documents/deepseek/dsh-temp-chat ~/.dsh/local-plugins/dsh-temp-chat
# 2. profile 链接（按现有风格追加一行）
# ~/.dsh/profiles/desktop/package.json dependencies 加：
#   "dsh-temp-chat": "link:../../local-plugins/dsh-temp-chat",
# ~/.dsh/profiles/desktop/cordis.patch.yml 加：
#   - insert:
#       - id: temp-chat
#         name: 'dsh-temp-chat'
# 3. 完全重启 DSH（host 半边改过，刷新页面不够）
```

## 回滚

注释掉 `cordis.patch.yml` 里 `id: temp-chat` 那两行 + 删 `package.json` 的 link 行，重启即回到原来样子。
插件本身不改任何官方文件，`localStorage` 的三个键（`ids` / `deleted` / 以及官方 `dsh.sessions.current` 只读）
删了就是彻底干净。
