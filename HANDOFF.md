# 对话净搜 · 交接文档

版本：0.3.2  
交接日期：2026-12-18  
适用应用：Windows 本机 DeepSeek Harness（DSH）

> 本文档的目标是让下一位开发者不翻历史聊天，也能理解、运行、修改、验证和回滚本插件。

## 1. 当前结论

0.3.0 完成前端整体重写；0.3.1 修复了「检索结果跳回原会话」完全失效的问题（见第 8 节首条）。
0.3.2 适配 DSH 0.3.0-rc.4：该版本 SessionId 为 `session-<uuid>`，旧索引/旧会话可能是裸 uuid，
跳转时按引擎 `sessions.list` 快照把两种形态解析为真实 id；升级后点一次面板刷新（rebuild incremental）
即可把旧索引统一重建。49 项测试通过。

- 插件名称：`dsh-dialogue-search`
- 界面名称：`对话净搜`
- 当前版本：`0.3.2`
- 主入口：**DSH 左侧功能目录**，与记忆插件使用相同的原生 slot 注册方式
- 核心目标：只检索和展示真实用户、AI 正文与可见思考，不显示注入、技能/工具调用、工具输出和压缩摘要
- 旧插件：`dsh-session-explorer` 及其索引保持不动
- 当前状态：DSH 0.3.0-rc.4 正常运行；Client bundle 已是 0.3.2

使用者只需打开左侧「对话净搜」。以下安装和构建步骤只面向维护者。

## 2. 关键路径

### 项目与交付物

| 内容 | 路径 |
| --- | --- |
| 项目根目录 | `D:\doubaoprotecttt\dsh-dialogue-search` |
| 安装包 | `D:\doubaoprotecttt\dsh-dialogue-search-0.3.1.tgz` |
| 完整源码包 | `D:\doubaoprotecttt\dsh-dialogue-search-0.3.1-source.zip` |
| 实际界面预览（搜索结果） | `D:\doubaoprotecttt\dsh-dialogue-search-0.3.1-preview.png` |
| 实际界面预览（净对话） | `D:\doubaoprotecttt\dsh-dialogue-search-0.3.1-preview-detail.png` |
| 本地预览台（仅开发用，不打包） | `D:\doubaoprotecttt\preview-harness` |
| 0.2.0 客户端源码备份 | `D:/doubaoprotecttt/backup-0.2.0-client` |
| 本交接文档 | `D:\doubaoprotecttt\dsh-dialogue-search\HANDOFF.md` |

### DSH 与本机安装

| 内容 | 路径 / 值 |
| --- | --- |
| DSH 可执行文件 | `D:\DSH\DeepSeek Harness.exe` |
| desktop profile | `C:\Users\27096\.dsh\profiles\desktop` |
| 安装链接 | `C:\Users\27096\.dsh\profiles\desktop\node_modules\dsh-dialogue-search` |
| 链接目标 | `D:\doubaoprotecttt\dsh-dialogue-search` |
| profile 依赖值 | `link:D:/doubaoprotecttt/dsh-dialogue-search` |
| 新索引 | `C:\Users\27096\.dsh\storages\dialogue-search.sqlite` |
| 旧索引，未修改 | `C:\Users\27096\.dsh\storages\session-explorer.sqlite` |
| 会话日志根目录 | `C:\Users\27096\.dsh\sessions` |

安装位置是指向项目目录的 Junction，所以重新构建后，`lib/` 会立即反映到安装位置；但 Host 变更仍需重启 DSH，Client 变更需重载页面或重启 DSH 才能重新加载 bundle。

profile 的 `package.json` 同时包含：

- `dependencies['dsh-dialogue-search']`
- `dsh.profile.bundles` 中的 `dsh-dialogue-search`

profile 的 `pnpm-lock.yaml` 也包含相同 link importer。修改前备份采用：

- `package.json.bak-dialogue-search-<时间戳>`
- `pnpm-lock.yaml.bak-dialogue-search-<时间戳>`

不要直接编辑生成态 `cordis.yml` 作为安装手段；本机实际生效的是 profile 的依赖与 bundle 列表。用户的 `cordis.patch.yml` 未被修改。

## 3. 功能边界

### 支持

- 中文任意子串与短词检索
- 空白分隔的多关键词 AND
- 英文双引号精确短语
- 最新优先 / BM25 相关度排序
- 用户 / AI / 思考筛选
- 全部时间 / 近 7 天 / 近 30 天
- 高亮、按会话分组、分页、最近对话
- 净上下文预览、继续加载前后消息、跳回原会话
- 分支会话共享消息去重，按真实会话更新时间选择归属
- A 暗底 / B 亮线视觉预设
- 宽屏结果双列、容器响应式布局、减少动态效果系统设置

### 明确排除

以下事件不会进入索引数据库：

- `tool/*`
- `compaction/*`
- 插件、技能、runtime context、agent instructions、time context、whisper-whale 等来源的注入
- replace 语义压缩检查点
- 空工具调用消息
- 其他内部事件

真实用户判定：

- 优先要求 `source.kind = user`
- 仅对没有来源字段的旧日志兼容显式 `role = user`

AI 内容仅保留：

- `text` 内容块作为正文
- `reasoning`、`thinking`、`analysis` 内容块作为可见思考

以下记忆插件自动评审会话整段排除：

- ID 以 `mnemon-review-` 开头
- 标题为 `Mnemon · Idle review`
- 标题为 `Mnemon idle checkpoint review`
- 标题以 `[dsh-mnemon:` 开头

不要仅靠 `source.kind=user` 判断这些自动会话；它们会把 checkpoint/tool 历史包装成评审提示词。

数据库另有约束：`CHECK(kind IN ('user', 'assistant'))`。

## 4. 架构说明

### Host

| 文件 | 职责 |
| --- | --- |
| `src/index.ts` | 插件装配、RPC、服务/磁盘双路径同步、增量重建、状态统计、turn 结束同步 |
| `src/indexer.ts` | SQLite、FTS5、短词 LIKE、筛选、排序、去重、时间线、预览、维护与健康检查 |
| `src/transcript.ts` | 真实用户/AI 过滤、正文与思考提取、查询解析、摘要 |
| `src/session-log.ts` | 连续 zstd frame 读取、JSONL 解析、raw/RLE/compressed/skippable frame 处理 |
| `src/protocol.ts` | Host/Client 数据契约 |
| `src/rpc.ts` | RPC 方法与参数校验 |

关键行为：

1. 优先使用 DSH `sessionPersistence` 的列表和 inspect 能力。
2. 服务缺失、inspect 失败或返回空时，使用只读磁盘降级。
3. DSH 会话文件不是单个普通 zstd 流，而是每条事件一个连续 frame。不能只调用一次整文件解压，否则通常只得到 session header。
4. 磁盘扫描排除以点开头的目录，因此不会把 `.trash` 回收站纳入。
5. `syncSession()` 与增量重建共用同一个净对话折叠器。
6. `excludedSessionIds` 是 Host 本轮内存状态，用于让状态统计忽略已确认的自动评审；冷启动时会通过后台核对重新建立。

### Client

| 文件 | 职责 |
| --- | --- |
| `src/client/bundle-entry.ts` | 左侧功能目录和原生主面板注册、样式注入、locale 接线 |
| `src/client/Panel.tsx` | 查询、筛选、统计、结果、最近会话、预览、A/B 预设 |
| `src/client/haloStage.ts` | Canvas 舞台引擎：环带数据块、三层放射光束、宽光带、飞出流线、节拍时钟、A/B 调色板 |
| `src/client/HaloField.tsx` | 舞台的 React 外壳：挂载/销毁、主题切换、`pulse` 强拍、`tokens` 词元注入 |
| `src/client/styles.css` | 新版控制台布局：遥测栏、舞台叠层、检索台、结果卡、净对话流、容器查询响应式 |
| `src/client/api.ts` | Client RPC 封装 |
| `src/client/jump.ts` | 原会话定位与跳转 |
| `scripts/build-client.mjs` | Rolldown 打包为 DSH ModuleLoader 单文件格式 |

### 左栏注册的关键约束

正确结构是：

```ts
slots.inject('main', () => slots.inject('sidebar.panellist', () => {
  const stopMain = slots.register({
    name: 'main', key: 'dialogue-search', inject: () => ({ client, sessions, locale }),
  }, NativePanel)
  const stopIcon = slots.register({
    name: 'sidebar.panellist', id: 'dialogue-search', order: 26,
    label: () => label(locale), locale: 'dialogueSearch',
  }, SidebarIcon)
  return () => { stopIcon(); stopMain() }
}))
```

0.1.x 曾使用描述对象形式的 `slots.inject`，导致实际可见的是 Better Sidebar 页面而非左栏。0.2.0 已改成上述记忆插件同款嵌套注册。

**0.2.0 不再注册 Better Sidebar 右侧页签；左侧是支持的主入口。**

### HaloFlux 视觉约束（0.3.0 重写）

- 默认 A 暗底，提供 B 亮线切换；调色板在 `haloStage.ts` 的 `PALETTES`，亮底不使用叠加混合而是加权重绘。
- 预设存储键：`dsh-dialogue-search:preset`
- 舞台是真正的 Canvas 重实现（参考原作 `lab.html` 的几何与节拍）：
  - 圆心在舞台左外侧的巨型环带，环内是一格格**预渲染**的微型数据块（代码/kv/波形/矩阵/仪表等 12 种，文字取自真实索引词元：查询词、工作区名、USER/AI/THOUGHT/FTS5/BM25…）；
  - 环内织网两层（常亮底网 + 随拍闪烁层）、沿弦线跑动的亮线、节拍触发的成组光束；
  - 环外三层放射光束（根部亮、远端衰减）、宽光带、向外飞出的流线；
  - 不均匀节拍时钟（`PATTERN` + `TEMPO`）驱动环带停顿—急转；搜索/预览结果到达时 `kick()` 打强拍。
- 面板顶部遥测栏：SESSIONS / HITS（或 RECENT）/ MESSAGES，带 1px 底部分段条。
- 搜索结果按会话分组，会话内命中在宽屏自动双栏；最近对话卡片 1/2/3 列自适应。
- 消息和高亮均使用纯文本节点，不执行消息中的 HTML。
- 减少动态效果（`prefers-reduced-motion`）下舞台只渲染一帧静态画面，卡片入场动画关闭。
- 舞台在 `IntersectionObserver` 判定不可见或页面隐藏时停止 rAF，避免后台空转。

视觉衍生部分基于 HALOFLUX by Ryder191，**仅限非商业用途**。必须保留：

- `HALOFLUX-LICENSE.md`
- `NOTICE.md` 中的 Required Notice
- 面板页脚的 `HALOFLUX / Ryder191` 来源链接

不要将视觉衍生部分集成到商业产品、公司项目或有偿交付中。

## 5. 标识与协议

| 项目 | 值 |
| --- | --- |
| RPC 通道 | `/dsh-dialogue-search` |
| 原生面板 ID | `dialogue-search` |
| SQLite application ID | `0x44475331` |
| SQLite `user_version` | `1` |
| 搜索索引文件 | `dialogue-search.sqlite` |
| 主会话默认 | 是 |
| 子代理 | Host 保留可选查询能力，默认结果不包含 |

## 6. 构建、测试与打包

要求 Node.js 22.5+。

标准环境：

```sh
pnpm install
pnpm build
pnpm typecheck:client
pnpm test
```

本机 `pnpm.exe` 曾不能作为有效 Windows 应用运行，可直接用 Node 调用真实入口：

```powershell
node 'C:\Users\27096\AppData\Roaming\npm\node_modules\pnpm\bin\pnpm.mjs' --dir 'D:\doubaoprotecttt\dsh-dialogue-search' run build
node 'C:\Users\27096\AppData\Roaming\npm\node_modules\pnpm\bin\pnpm.mjs' --dir 'D:\doubaoprotecttt\dsh-dialogue-search' run typecheck:client
node 'C:\Users\27096\AppData\Roaming\npm\node_modules\pnpm\bin\pnpm.mjs' --dir 'D:\doubaoprotecttt\dsh-dialogue-search' test
```

单独构建：

```sh
pnpm build:host
pnpm build:client
```

打包：

```sh
pnpm pack --pack-destination D:\doubaoprotecttt
```

本次交付使用了 `--ignore-scripts`，因为构建已提前完成；正常环境可直接执行 `pnpm pack`，其 `prepack` 会构建。

不要直接手改 `lib/`，它是生成目录。修改 `src/` 后重新构建。

## 7. 当前验证基线

### 自动化

- 41 项测试通过
- 0 失败
- 覆盖：Host 列表与磁盘降级、连续 zstd、净对话折叠、FTS/LIKE、筛选、分支去重、预览、分页、更新删除、RPC、原会话跳转、自动评审排除

### 0.3.0 视觉验收（本地预览台 + 真实索引）

日期：2026-12-07

0.3.0 的前端是整体重写，验收方式改为「本地预览台直接驱动真实索引」，
不依赖 DSH 窗口枚举：

- 预览台 `D:\doubaoprotecttt\preview-harness`（不随插件打包）：
  - `node server.mjs` 起一个只读 HTTP 服务，把 `~/.dsh/storages/dialogue-search.sqlite`
    的**副本**通过 `SessionIndex` 暴露成与 Host 相同形状的 RPC（search / timeline /
    preview / indexStatus / healthCheck / rebuild）；
  - `entry.tsx` 用真实的 `DialoguePanel` + mock client 渲染；`?q=关键词` 直接进搜索结果，
    `&open=1` 再点开第一条命中，用于稳定截取两种视图；
  - `node build.mjs` 用插件自带的 rolldown 打包成 `app.js`。
- 数据：`291/291` 会话、`17,912` 条净消息；查询「视频」得到 `40` 条命中、`4` 个会话分组。
- 截图：`dsh-dialogue-search-0.3.1-preview.png`（搜索结果，1400×900）与
  `dsh-dialogue-search-0.3.1-preview-detail.png`（净对话预览）。用 Chrome headless
  `--window-size=1400,900 --virtual-time-budget=9000 --screenshot=...` 拍摄。
- 已验证：暗底 A 预设、搜索结果双栏分组、高亮、净对话流、跳回按钮、响应式
  （480 / 1000 / 1400 CSS px）、亮线 B 预设可切换、无控制台报错。
- 构建：`lib/client.js` 133 KB；`tsc -p tsconfig.client.json` 无输出即通过；41 项测试通过。

**本轮未验证**：没有重新启动真实 DSH 做面板内验收（改动全在 Client，Junction 已指向
新 `lib/client.js`）。维护者重启或重载 DSH 后，按第 11 节清单快速过一遍即可；
若左栏仍是旧界面，说明 bundle 没重新加载。

### 0.2.0 真实 DSH 页面验收（历史基线）

日期：2026-12-02

- 左栏「对话净搜」入口：存在且可点击
- 真实会话状态：`291/291`
- 会话内净消息：`17,912`
- 查询：`视频`，首页结果 `40`，会话分组 `4`，高亮 `52`
- checkpoint/tool 噪声：`0`；工具/系统/注入角色节点：`0`；运行时未捕获异常：`0`
- A/B 预设切换：通过；左栏原生面板尺寸约 `1001 × 781 CSS px`

若需要复用「临时 CDP 验收」：临时启动调试端口 → 验证 `dsh-app://app/` 页面 →
停止临时实例 → 不带调试参数重新启动 DSH。本机 9222 曾出现无对应进程的残留 socket，
遇到同类情况换干净端口，不要反复等待。

## 8. 已知限制与后续优先级

### 已修复（0.3.1）：跳回原会话完全失效

- 现象：命中项的外链图标、预览里的「跳回」点了没有任何反应，也没有提示。
- 根因：`jump.ts` 沿用旧版 session-explorer 的约定，调用 `sessions.open(id)` 并读
  `sessions.list.getSnapshot().current`。当前 DSH 注入的 `sessions` 是底层会话管理器，
  **没有 `open()`，快照里也没有 `current`**，于是 `switchSession` 返回 `unsupported`，
  `jumpToSession` 又把它静默吞掉。已安装的 `dsh-session-explorer@0.5.0` 用的是同一套
  写法，在这个 DSH 版本上同样会失效，不能照搬。
- 修复：`jump.ts` 新增适配器 `jumpSessionsOf()`：`open` 走 `uiWorkspace.openSession(id)`
  （侧栏点击同一路径，会让原生面板让位；点击时才取服务），`current` 由
  `byId[*].retainedBy.mainView > 0` 推出；`open` 改为 `await`，异步失败转成面板提示；
  `unsupported` 不再静默，给出可见提示。`bundle-entry.ts` 的 `inject` 增加 `uiWorkspace`。
- 真实 DSH 验证：外链图标、预览「跳回」两条路径都能切到目标会话并让位面板；
  命中位于 AI 可见正文时，目标行落在阅读线附近。
- 已知限制：命中若在 DSH 折叠的「过程」步骤（思考/工具过程，`data-turn-process-hidden`）里，
  无法精确定位，只会落到该轮次附近。
- 回归保护：`test/jump.test.ts` 新增 4 项（异步 open 失败、unsupported 提示、适配器路由、
  旧版回退）。


### P1：左栏原生面板没有 Better Sidebar 的 scope 注入

左栏全局搜索正常，但「当前工作区 / 当前会话」选项在没有 scope 时禁用。若需要左栏内使用这两个范围，应在 `bundle-entry.ts` 中接入 DSH 当前会话/工作区状态，并向 `DialoguePanel` 传递：

```ts
scope: { cwd?: string | null; sessionId?: string | null }
```

不要恢复成只为了获得 scope 而重复注册右侧页面。

### P1：磁盘 revision 仍可优化

部分磁盘路径的 revision/fingerprint 信息不足时，手动增量刷新会重新读取较多日志。功能正确，但大型历史库上可能耗时。后续可持久化日志 `mtime + size` 或更可靠的 revision，跳过未变化文件。

### P2：冷启动状态可能短暂显示 BOOTING / STALE

自动评审排除集合在本轮内存中，冷启动后台核对完成前，状态可能短暂落后。等待同步后会恢复正确计数。若需要消除短暂状态，可持久化排除原因，而不是把排除项计为失败。

### P2：自动评审标题规则需要随插件演进维护

若记忆插件新增其他自动评审命名，需要更新 `isAutomatedReviewSession()` 并补充测试。不要通过删除普通用户正文中的关键词来“过滤”，应在会话或事件来源层处理。

### P2：预览台只覆盖面板本身，不覆盖 DSH 外壳

0.3.0 新增的 `preview-harness` 已经能稳定复现「搜索 → 分组 → 净对话」三态并截图，
但它渲染的是 `DialoguePanel` + mock client，**不覆盖**左栏 slot 注册、真实 RPC 通道和
`jumpToSession` 的原会话定位。真正的端到端断言（点击左栏、跳回原会话、A/B 持久化）
仍需要在 DSH 内做一次人工或 CDP 验收。

## 9. 下次接手的推荐顺序

1. 阅读本文档、`README.md`、`NOTICE.md`。
2. 确认 Junction 仍指向项目目录，profile 依赖和 bundle 列表仍存在。
3. 先运行 `pnpm test`，建立当前基线。
4. 只修改 `src/` 与对应测试，不改生成态 `lib/`。
5. 视觉改动优先用 `preview-harness` 迭代：`node build.mjs && node server.mjs`，
   浏览器开 `http://localhost:5199/?q=视频`；确认后再打包进插件。
6. 执行 build、client typecheck、test。
7. Host 变更重启 DSH；Client 变更重载页面或重启。
8. 至少验证左栏入口、中文“视频”、净对话预览、A/B 切换和宽屏双列。
9. 检查没有工具、注入、自动评审噪声。
10. 更新版本、README、本交接文档和交付包。
11. 不带调试参数恢复正常 DSH 启动。

## 10. 回滚与数据安全

### 回滚插件

1. 从 profile `package.json` 的依赖和 `dsh.profile.bundles` 移除 `dsh-dialogue-search`。
2. 移除安装 Junction。
3. 同步移除 lockfile 中对应 importer。
4. 重启 DSH。

旧 `dsh-session-explorer` 未被替换，因此可继续使用。

### 索引

- 新索引与旧索引完全独立。
- 重建插件索引不需要碰旧数据库。
- 不要因界面或搜索问题直接删除用户会话日志。
- 不要在未核实写入结果时重复执行安装、回滚或索引删除操作。

## 11. 验收清单

- [ ] 左侧功能目录能看到并打开「对话净搜」
- [ ] 默认只出现用户、AI 正文与可见思考
- [ ] 没有工具调用、工具结果、系统注入和自动评审
- [ ] 中文短词、多关键词、精确短语可用
- [ ] 筛选、排序、分页、高亮可用
- [ ] 预览前后净消息可用；命中外链图标与预览「跳回」都能切到原会话并让位面板
- [ ] A 暗底 / B 亮线切换可用
- [ ] 顶部舞台：环带数据块、三层放射光束、飞出流线在动；搜索后打强拍
- [ ] A 暗底 / B 亮线切换可用（B 亮线下线条仍清晰，不糊成灰块）
- [ ] 480 / 1000 / 1400 CSS px 三个宽度下布局不破：遥测栏、检索台、结果分栏
- [ ] 减少动效设置生效（舞台静态一帧，卡片不做入场动画）
- [ ] 45 项测试通过
- [ ] HaloFlux 署名和非商业许可完整
- [ ] DSH 最终恢复正常启动
