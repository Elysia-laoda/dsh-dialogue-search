# dsh-dialogue-search · 对话净搜

一个面向 DeepSeek Harness（DSH）的本地会话搜索插件。目标很简单：**只搜索和展示真实用户与 AI 的对话流**，不再让系统注入、技能调用、工具参数、工具输出和压缩摘要淹没结果。

## 功能

- 通过 `main → sidebar.panellist` 注册 DSH 左侧功能目录与原生主面板，和记忆插件使用相同的入口方式。
- SQLite FTS5 trigram 本地索引；中文任意子串、单字/双字短词、多关键词 AND、英文双引号短语均可搜索。
- 用户 / AI / 思考筛选，全部会话 / 当前工作区 / 当前会话范围，近 7 天 / 近 30 天时间筛选。
- 最新或真实 BM25 相关度排序；分支会话共享消息去重，按会话实际更新时间选择展示归属。
- 关键词高亮、按会话分组、分页加载、最近对话列表。
- 结果预览只包含用户消息、AI 正文和日志中可见的推理段；可继续加载前后净对话并跳回原会话。
- HaloFlux 风格的 Canvas 舞台：左外侧的巨型环带里是预渲染的微型数据块（文字取自真实索引词元），环内织网与跑动亮线，环外三层放射光束、宽光带与飞出流线，由不均匀节拍时钟驱动；搜索/预览结果到达时会打一个强拍。提供 A 暗底 / B 亮线预设，减少动效时只渲染静态一帧。
- 顶部遥测栏（SESSIONS / HITS / MESSAGES）、搜索台、按会话分组的双栏命中、1/2/3 列自适应最近对话、净对话流；消息按纯文本渲染，不执行其中的 HTML。

## 数据约束

索引层仅接受：

- `user/message` 且来源为真实用户的消息；
- `assistant/message` 中的正文与可见推理段。

以下来源不会进入数据库：`tool/*`、`compaction/*`、插件 / 技能 / 系统来源的用户角色注入、replace 语义的压缩检查点、空工具调用消息以及其他内部事件。`mnemon-review-*`、`Mnemon · Idle review`、`Mnemon idle checkpoint review` 和 `[dsh-mnemon:*]` 自动评审会话也会整段排除，避免其包裹的历史 checkpoint 和工具日志冒充真实用户输入。数据库另有 `CHECK(kind IN ('user', 'assistant'))` 约束。

索引位于 `~/.dsh/storages/dialogue-search.sqlite`，与旧 `dsh-session-explorer` 完全分离。所有搜索均在本机完成。

## 界面预览

![搜索结果](docs/preview.png)

![净对话预览](docs/preview-detail.png)

维护者可用独立的 preview harness（未随包分发）在浏览器里驱动真实索引迭代视觉，无需重启 DSH：`node build.mjs && node server.mjs`，然后打开 `http://localhost:5199/?q=视频`。

## 构建与测试

需要 Node.js 22.5+。

```sh
pnpm install
pnpm build
pnpm typecheck:client
pnpm test
```

当前测试覆盖纯对话折叠、中文检索、短语、多关键词、角色/字段/时间/工作区筛选、子代理开关、分支去重、预览、分页、更新删除、RPC 校验和原会话跳转。

## 安装

从源码仓库安装时，先编译（`lib/`、`dist/` 是构建产物，不入库）：

```sh
pnpm install
pnpm build
```

支持 DSH CLI 的环境：

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-dialogue-search
```

也可以将完整包放入目标 profile 的 `node_modules/dsh-dialogue-search`，在 profile 的 `package.json` 中添加同名依赖，并把 `dsh-dialogue-search` 加入 `dsh.profile.bundles`。安装后重启 DSH。

打开左侧功能目录中的「对话净搜」。输入即搜；点击结果看净上下文；外部链接图标跳回原会话。刷新按钮执行增量重建，同时清理已删除或已排除的会话。右上角可切换 HaloFlux 的 A 暗底 / B 亮线预设。面板内 `Ctrl+F` 聚焦搜索，`Esc` 返回或清空。

## 致谢

- Host 索引与原会话定位的部分基础实现参考并改写自 MIT 许可的 [dsh-session-explorer](https://github.com/Zn-Dk/dsh-session-explorer)，原许可保留在 `LICENSE`。
- 视觉基于 **HALOFLUX by Ryder191（RYDER CODE / Ms MAIKEBAIs CAT）** 的非商业许可进行重新实现，包含动态光环、微型数据面板、放射光束、扫描层与 HUD 布局。完整许可和 Required Notice 保留在 `HALOFLUX-LICENSE.md` 与 `NOTICE.md`，页脚保留作者及项目链接。**该视觉衍生部分仅限非商业用途。**
