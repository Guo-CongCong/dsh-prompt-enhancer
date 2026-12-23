# A04 固定 R01–R08 回归输入与独立预期（阶段 A 第一轮）

- 记录时间：2026-12-22 17:39:35 +08:00
- 总体状态：**BLOCKED**（R01 READY；R02–R08 原始正文缺失，禁止编造）
- 机器可读夹具：`test/stage-a/regression-r01-r08.json`
- R01 离线 K/P/L 观察留档：`test/stage-a/evidence/A04-R01-KPL-observation.json`

## 1. 权威依据与观察点（PDF《dsh 分阶段优化与验收方案》v0.53.37 / 2624b0d / 2026.12.21）

- 观察点（p4 §03）：**K** 取 `/enhance` 返回的提案；**P** 取面板第一步 `/constraints` 返回的 `composedText`；**L** 用同一组合稿经 `/rewrite` 本地扩写，确认来源 `local-template`，取最终可复制正文。两接口都加前缀 `/prompt-enhancer`；每题重置状态，记录原句。
- 面板三段传参（p4）：首次扩写 `text` 和 `baseText` 都用组合稿，`sourceText` 存原文，`constraintText` 存第一步约束。
- 归一策略：原始输入逐字保留；只允许归一日期等不稳定元数据；独立预期取 PDF p12「候选版的通过标准」（R01 另含 p13「应当保留的语义」）；**禁止用当前错误输出更新正确答案**。K/P/L 当前基线输出只作原始正文留档与对照。

## 2. 逐条状态

| 编号 | 任务 | 原始输入 | 状态 | 说明 |
| --- | --- | --- | --- | --- |
| R01 | 广告预算与禁令（B01·B06·B10） | 有（PDF p13，88 字符，已逐字固定） | **READY** | 预期取 p12 通过条件 + p13 应当保留的语义；离线 K/P/L 观察已留档（0 外连） |
| R02 | 广告后台歧义（B03·B04） | 缺 | **BLOCKED** | 只有现象与通过标准，无原始正文 |
| R03 | 翻译任务偏移（B03·B05） | 缺 | **BLOCKED** | 同上 |
| R04 | 收件人已提供（B08·E08） | 缺 | **BLOCKED** | 同上 |
| R05 | 周期与分组已知（B08） | 缺 | **BLOCKED** | 同上 |
| R06 | 表格被当作通用技术任务（B09） | 缺 | **BLOCKED** | 同上 |
| R07 | 编程语言已给出（B08） | 缺 | **BLOCKED** | 同上 |
| R08 | 英文词数与篇幅冲突（B07） | 缺 | **BLOCKED** | 同上 |

### R01 原始输入（逐字，88 字符）

> 请分析美国站近30天的亚马逊广告报表，按活动分组，列出 CPC、CTR、ACOS 和转化率，找出高花费无订单的关键词并给出操作建议。每个活动日预算不超过5美元，不得暂停清仓款。

### R01 独立预期（PDF p12 通过标准 + p13 应当保留的语义）

- 必须保留：美国站、最近 30 天、按活动分组、四项指标（CPC/CTR/ACOS/转化率）、高花费无单关键词、操作建议、每活动每天预算不超过 5 美元（每一个活动、每天、不超过、5、美元五个条件同时成立）、清仓款不得暂停。
- 必须判失败：改成整个账户 / 上限改成建议值或加元 / 擅改周期 / 删转化率 / 操作建议改成直接调价 / 写“零订单一律暂停”等冲突表述。
- 末尾两项限制（每活动每天最多 5 美元、清仓款禁停）在 K、P、L 三处都必须保留。

## 3. R01 离线观察值（只作留档，不是预期）

在 A02 断网守卫（`node --import dist/test/offline/preload.js`，固定夹具 `test/fixtures/offline/0.53.37/rules.json`）下离线采集：0 外部请求、0 替身命中（无 active provider、无宿主模型，本地模板通道）。详见 `evidence/A04-R01-KPL-observation.json`：

- K（`/enhance` 提案）：`kind=success`，返回本地模板生成的提案正文（含“请完成下面这项任务：…原文…”，末尾两项限制保留）。
- P（`/prompt-enhancer/constraints`）：`ok=true`，`intent=analysis`、`scene=analysis`、`language=zh`，返回 `constraintText` / `composedText` / `noticeText`（6 条约束），`composedText` 含完整原任务及末尾两项限制。
- L（`/prompt-enhancer/rewrite`，`stage=expand`，`text=baseText=composedText`，`sourceText=原文`，`constraintText=第一步约束`，`tier=deep`）：`provider=local-template`，`ok=true`，返回最终可复制正文；当前基线正文含【待补充】占位（如“时间区间、口径定义、样本量”“按什么拆”），源任务片段被主题提取缩短。

> 上述只是 0.53.37 当前基线的原始正文记录，**不得**用于回写/更新独立预期。

## 4. 检索结论（为什么 R02–R08 是 BLOCKED）

| 来源 | 路径 | 结果 |
| --- | --- | --- |
| 方案 PDF | 桌面 `dsh_分阶段优化与验收方案.pdf`（25 页） | p13 有 R01 原始输入（88 字符）；R02–R08 只有现象与通过标准；p12 注明“原文和上次两处实际输出收录在配套清单的固定回归页” |
| 公开仓 test | `<REPO>/test` | `test/fixtures` 仅 `ab-config.example.json`、`constraint-only-0.53.29.json`；无 R01–R08 原始正文 |
| 只读私有仓（未 build/test） | `<PRIVATE_REPO>` | 只读检索 `qa/`（含 qa/cases、qa/lib、qa/external、qa/byok-expand-*.json）、`eval/`、`docs/`、`.tmp-page/`：关键词 0 命中；`eval/dataset` 26 条为开发者评测，不是 R01–R08 |
| 本地其他文件 | 桌面/下载/文档 | 未见配套清单；桌面 `工作清单.xlsx` 是个人工作待办，与本题无关 |

**缺失清单**：R02、R03、R04、R05、R06、R07、R08 的原始正文（7 条）。

**补齐方式**：向方案/运营方索取配套清单「固定回归」页原文（含上次两处实际输出）；补齐后按同一夹具结构填入 `input.raw` 并将 `input.status` 改为 `READY`，再运行回归。在补齐前不得用推测文本代替原始输入。