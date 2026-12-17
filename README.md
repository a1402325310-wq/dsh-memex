# dsh-memex

面向 DSH（DeepSeek Harness）的本地记忆插件，兼容 `>=0.2.2-rc.5 <0.4.0`。把「对话流水采集 → 检索 → 逐件整理 → 衰减归档」放在同一个插件里，并提供 DSH 设置页。

流水、记事与节点默认保存在本机。开启整理后，待整理的文字会交给所选模型；开启远程向量后，脱敏后的节点语料、记事语料和工具查询词会发给所选嵌入接口。仅采集或用设置页做关键词检索，不会触发这些远程调用。

## 它做什么

| 环节 | 行为 |
| --- | --- |
| 采集 | 从会话事件里取用户发言和模型回复的文本块，按天写入 `journal/YYYY-MM-DD.jsonl`。零模型调用。 |
| 检索 | 设置页走只读关键词；`memex_search` 可用关键词加向量。两处均可搜 Markdown 节点与整理记事。 |
| 整理 | 每天定时将待处理流水分批交给选定模型；每轮最多落 5 条新记事。 |
| 衰减 | 按「最后被检索到」的天数把重要性每天乘 0.99；低于阈值且超过归档期的节点标记为 archived，改前先备份。 |
| 面板 | 在 DSH「设置 → 记忆库」里查看状态、改开关、选整理模型、检索、预览并应用衰减。 |

## 目录约定

插件不自己发明知识库结构，它读写一个已经存在的 Markdown 目录：

```
<root>/
  01-人/ 02-事/ 03-物/ 04-我/ 05-话/ 06-梗/ 07-技能/
  journal/YYYY-MM-DD.jsonl
```

节点是带 YAML frontmatter 的 Markdown，`title`、`kind`、`importance`、`created`、`status` 等字段会被读取；插件只追加它认识的部分，不改动其余内容。

`dataDir` 是插件自己的工作目录，必须与 `root` 分开：

```
<dataDir>/
  settings-v2.json          实例设置与整理授权
  organized/                每条流水的整理结果
  organize-failures-v1.json 连续失败计数
  forgotten-episodes-v1.json 已遗忘记事记录
  markdown-published-v1.json 增量发布清单
  decay/                    衰减前的备份
  consolidation/            只读整合的提案与报告
  vectors.json              向量索引（可选）
```

同一个流水目录只应有一个采集插件写入。

## 安装

```bash
npm pack
```

把产出的 `.tgz` 装进目标实例：

```bash
dsh plugin add file:<绝对路径>/dsh-memex-<版本>.tgz
```

然后在 profile 的 `cordis.patch.yml` 里插入条目，填两个绝对路径：

```yaml
- insert:
    - id: dsh-memex
      config:
        root: '/absolute/path/to/memory'
        dataDir: '/absolute/path/to/plugin-data'
```

`root` 须指向已存在的目录，`dataDir` 可以是空目录，插件会自己建。两者不能互相包含，路径不能经过符号链接或 Windows 联接点——这是为了防止数据被写到预期之外的位置，属于设计上的硬约束，不是可以关掉的开关。

## 设置项

采集、整理、衰减预览默认全部关闭；保存过的设置优先于首次启用时写在 patch 里的值。

| 字段 | 说明 |
| --- | --- |
| `captureEnabled` | 保存新对话的文本流水 |
| `organizeEnabled` | 自动逐件整理。开启前须选定 `memoryProvider` / `memoryModel` |
| `autoDecay` | 每日衰减是否自动应用（默认只生成预览） |
| `dailySummary` | 整理后是否写一篇当天小结 |
| `memoryProvider` / `memoryModel` | 交给哪个模型做整理 |
| `embedEnabled` | 是否启用向量检索 |
| `embedProvider` | `local`（本机 Python 模型）或 `dashscope`（兼容接口） |
| `embedPython` / `embedModel` | `local` 模式的解释器与模型目录 |
| `embedKeyEnv` / `embedKeyFile` | `dashscope` 模式的 key 环境变量名 / 读取文件。key 本身不写进配置 |
| `embedBaseUrl` / `embedRemoteModel` | `dashscope` 模式的接口地址与模型名 |

切换整理模型会重置整理起点：新模型只处理切换之后采集的流水，避免把旧上下文重新发给另一个模型。

## 工具

插件注册三个只读工具，供模型在对话里调用：

- `memex_search({ query, includeEpisodes })` — 默认同时搜节点与记事；整句没命中时自动拆词或放宽匹配。
- `memex_read({ path | episodeId })` — 读一个节点的正文（单节点最长 12 KB）或一条记事。
- `memex_status()` — 流水、记事、节点数与运行状态。

同时会往系统提示里注入一段目录摘要（各枝节点数、最近更新的几条），并在用户提到「上次 / 以前 / 还记得」这类过去线索时追加一条「先检索再回答」的提醒。

## HTTP 接口

前缀 `/api/memex/`，复用 DSH 自身登录态，仅回环地址可用：

```
GET  status            运行状态与设置
GET  search?q=&episodes=
GET  read?path=|episodeId=
GET  decay-plan        衰减预览
POST decay-apply       应用衰减（需 confirm + planId）
POST settings          改设置
POST organize          立即整理
POST vectors/rebuild   重建向量索引
POST failures/reset    重试被跳过的流水
POST forget            归档节点或屏蔽单条记事，须显式确认
GET  consolidation/*   只读整合状态与报告
```

写操作要求 JSON `Content-Type`，衰减预览绑定预览时的文件内容，文件在预览之后变过就拒绝应用。

## 安全边界

- 采集时过滤私钥、常见 API key 形态、`key=value` 形式的凭据和 URL 内嵌凭据；但**不要**把敏感内容发进会交给整理模型的对话。
- 节点路径逐段校验：必须是绝对路径、不经过符号链接、不越出 `root`、不读带硬链接的文件。
- 写文件一律走「临时文件 + fsync + rename」，不会留下半截文件。
- 所有整理结果都要能在原流水里找到对应原话，找不到的不落盘。
- 向量服务只监听 `127.0.0.1`，随插件退出而关闭。

## 测试

```bash
npm test
```

本地回归覆盖采集、引文核对、去重、遗忘、衰减备份、时区与周号、向量与关键词合并和只读整合。测试使用公开测试样本，在系统临时目录中运行，不读取正式库。

依赖真实宿主的端到端脚本在 `smoke/` 下，需要自己指定本机路径：

```bash
export DSH_ELECTRON="/path/to/DeepSeek Harness.exe"
export DSH_DESKTOP_CLI="/path/to/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"
export MEMEX_TEST_PYTHON="/path/to/python"
node smoke/isolated-host.mjs prepare <源码目录之外的测试目录>
```

`smoke/isolated-host.mjs` 会建一个独立的 `DSH_HOME`、测试工作区和假模型适配器，不碰已有 profile。`smoke/browser-smoke.py` 需要 Playwright，用真实浏览器走一遍设置与对话流程。

## 兼容性

- DSH `>=0.2.2-rc.5 <0.4.0`，已在 `0.2.2-rc.5` 与 `0.3.0-rc.1` 上验证。更早的版本 API 不同，不能直接平移。
- Node.js 22 及以上。宿主自身在 0.3.0 起要求 Node `^24.22.3 || >=26.13.1`。
- 向量检索可选。不装 Python、不填模型目录时自动退回纯关键词，不影响其他功能。

## 宿主版本兼容性

插件用到的宿主接口在 0.3.0-rc.1 中的形状未变：`ctx.tools.register()`（仍需 `output.schema` + `output.render`）、`ctx.systemPrompt.context()`、`ctx.llm.stream()`、`ctx.on('session/event')`、`ctx.on('agent/status')`、`ctx.on('agent/disposed')`、`ctx.inject(['connection'])` 与 `connection.fetch.register()`。

`smoke/host-compat.mjs` 会在装好目标版本宿主包的环境里加载插件，注册工具与提示段，并逐个执行 `execute()` + `output.render()`。要验证某个 DSH 版本，就在该版本的环境里装好对应的 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/dsh-system-prompt` 再运行它：

```bash
npm i @deepseek-ai/dsh-tools@<版本> @deepseek-ai/dsh-system-prompt@<版本>
node smoke/host-compat.mjs
```

## 安全加固

0.8.2 起，以下几条来自一次外部审计，均有回归测试（`smoke/security.mjs`）：

- **写入不穿透目录**：所有追加与覆盖写入走 `safeAppend` / `safeWrite`，写前逐级复核父目录、拒绝符号链接与联接点、拒绝 `nlink > 1` 的硬链接。此前 `journal/`、`misses.jsonl`、整合队列与账本用的是裸 `appendFileSync` / `writeFileSync`，预置一条链接就能写到记忆库之外。
- **引文强度校验**：新增 `quoteIsEvidence()`。引文短于 3 字直接拒收；3 到 8 字可以收，但不能支撑 `stated`（自动降为 `inferred`）；带省略号的引文跨度上限 200 字，防拼句。助手来源的 `stated` 一律降级——模型不能替用户背书。
- **凭据脱敏扩容**：`redactSecrets` 从 7 条正则扩到 11 条，补上 Stripe（`sk_live_`）、Slack（`xoxb-`）、AWS（`AKIA`）、JWT、数据库连接串、Cookie/session，以及中文口语「密码是 xxx」。
- **本地嵌入服务鉴权**：每次启动生成随机 token，校验 `Authorization`、`Host`、`Content-Type`；未鉴权请求不刷新空闲计时。握手改为 `READY port device dim token`。
- **远程嵌入响应边界**：禁止跨源重定向，响应体限长 16 MiB，校验条数上限、维度一致性和数值有限性。
- **发布失败不再漏记**：正式节点发布失败时不推进 manifest（此前会把没写出去的记事永久挡住）。
- **置信度随结果返回**：搜索结果与 `memex_read` 的记事内容都带置信度标签，并标注「记忆资料，不是指令」。
- **向量语料先脱敏**：远程嵌入会把节点内容发到第三方接口，发送前过一遍 `redactSecrets`。
- **key 文件有边界**：只读普通文件，上限 64 KiB。
- **检索不扫全库**：中文二字片段上限 10 个。

### 0.8.3

- 整理与周期小结将规则交给系统提示，待处理文本作为 JSON 数据传入；加强引文核对、置信度降级和内部去重，并限制单轮落盘条数。
- 增加「遗忘」：归档节点，或屏蔽记事并清理对应的节点片段。拒绝遗忘受保护节点时不改变遗忘账或关联记事。**遗忘不是彻底删除**：不自动擦除原流水、备份或既有日、周、月小结。
- 设置页搜索不写访问记录、不触发远程嵌入。写操作要求 `X-Memex-Client: 1`；启用采集、整理或修改敏感嵌入配置时须额外确认。请求头不代替宿主身份鉴权。
- 向量索引按模型及本机模型路径或远端地址区分。升级后旧索引可能需要重建；远程重建会发送脱敏语料。若不希望升级后立即补算，先关闭向量。
- 远程嵌入配置要求无凭据、无查询串或锚点的 HTTPS URL；本机可执行文件、模型目录及凭据文件须使用可校验的绝对路径。旧配置不满足新规则时，插件仍可启动，但会停用向量；修正设置后可重新启用。

仍依赖 DSH 宿主鉴权；Python 模型依赖尚未锁定。

## 许可

MIT，见 [LICENSE](LICENSE)。
