# 版本日志：dsh 提示词增强插件

> 0.53.0 及更早的版本日志，2026-12-15 自 README.md 整体迁入（内容未删改，仅首行标题调整）。

## 0.56.0（2026-12-31）

阶段 E 收口与发布门禁版本：E01–E09 全部落地并通过阶段 E 总验收；离线测试 **895/895**（旧 704 零修改 + 阶段 E 新增 191，8 个测试文件 13/19/20/20/31/30/30/28）；0 真实模型调用、0 真实外连、0 真实等待；`engines.dsh` 保持 `>=0.2.0 <0.3.0` 不放宽；产品行为继承 0.53.30 的 90 条验收，未重跑 90。

- **E01 预览顶部关键要求**：成功改写响应附 `keyRequirements` 四区（目标/硬要求/待确认项/新增建议），逐项 quote 回溯原文并二次校验，模板建议与用户原话显式区分；错误/敏感拦截不携带、不回显 secret、不落盘。
- **E02/E03 短版任务书与风险优先差异**：`taskBook` 提供 `short`/`full` 视图，显式结构信号默认短版、`full.text` 与成功 finalText 一致、客户端切换仅本地状态 0 fetch；`meaningfulDiff` 覆盖金额/否定/日期/对象/单位五类语义差异与句子级变更，`refine` 的 compareBase=refineBase，旧记录不补造。
- **E04 写回前输入框保护与可撤销写回**：写回前校验 draft/version/selection/hash，确认瞬间二次复核；比较层显式确认后写回，写回/复制/撤销分离，撤销前手改拒绝覆盖并提示失效；全程无自动 send/submit。
- **E05 键盘、缩放与中文输入保护**：打开前焦点记录与关闭/取消恢复、确认层 focusin 焦点圈定且不拦截 Tab；IME composition/229 期间 Enter/Esc/Ctrl+Enter 不提交；320–520px 窄视口不横向溢出、长内容滚动、`pe-live` polite/atomic 播报。
- **E06 试点广告复盘模板（默认关闭、主动选择）**：仅显式 `template:'ad_review'` 启用，非法 template 返回 400；确定性抽取七要素与数据缺口，金额/阈值仅取本次输入且数值不合规阻断，trace/persistence 关闭时仅内存返回不落盘。
- **E07 试点 Listing 事实核对（默认关闭、主动选择）**：仅显式 `template:'listing_fact_check'` 启用，与 E06/E08 三选一互斥；confirmed/unknown/forbiddenExpressions 三态、件数/尺寸/材质/颜色单位绑定、卖点逐条追溯，候选违规阻断。
- **E08 试点买家回复边界（默认关闭、主动选择）**：仅显式 `template:'buyer_reply_boundary'` 启用；抽取收件人/事实/允许方案/禁承诺/语言/词数六类与缺口，允许方案保持“可讨论、未执行”，禁承诺/编造事实/词数语言不合规阻断，模板不含触发短语或示例值。
- **E09 场景包偏好隔离与纠错反馈**：项目偏好 `pe.scenarioPrefs.<projectId>` 按项目隔离、无项目标识 fail-closed，trace/persistence 不读不写；反馈默认仅固定原因枚举、不保存自由文本或原文；仅严格 `shareOriginal:true` 且非空 ≤20000 UTF-16 单元时逐字写入 `sharedOriginal`，兼容旧反馈；留存 10 层/清理 11 层 id 不变，随删除文件/清除全部文本清除。
- **残余边界与测试**：E01–E03 为确定性本地抽取/差异规则，不是通用语义推理；E05 基于 VM/fake DOM 验证，未做真实屏幕阅读器人工走查；E06–E08 仅覆盖显式字段与规则化禁用表达，不替代人工审核；项目偏好仅在本机 localStorage、不跨设备同步。旧 704 测试零修改全过，阶段 E 新增 191 条；`npm run check`、`node --check client/index.js`、`npm run secret-scan`（0 命中）通过；阶段 E 证据保存在仓库（不随包分发）。

## 0.55.0（2026-12-29）

阶段 D 收口与发布门禁版本：D01–D10 全部落地并通过阶段 D 总验收；离线测试 704/704 全过，0 真实模型调用、0 真实外连、0 真实等待；`engines.dsh` 保持 `>=0.2.0 <0.3.0` 不放宽；产品行为继承 0.53.30 的 90 条验收，未新增 90。

- **D01 响应/质量/保存状态拆分**：在保留旧字段的同时新增统一 `outcome` 五段结构，覆盖响应、质量与保存状态；旧响应/旧记录缺字段标记未验证，不冒充已验证合格新稿。
- **D02/D03 内容失败与修改落实**：细分长度超界、裁剪未完成、指定章节缺失、建议章节不足等失败；再次修改基于不可变原文/当前稿给出落实证明，本地格式变更明确未应用并保存补充内容。
- **D04/D05 约束台账与迟到防护**：多轮约束记录来源、替换与撤回，矛盾项并列确认；结果绑定会话、请求与稿件版本，手改、取消或切换会话使旧结果失效。
- **D06 能力查询与操作编号**：生成前确定流式能力，普通/流式共用操作编号；状态不明先查询、不自动发起第二次付费生成。
- **D07/D08 统一截止时间与失败分类**：一次用户动作统一截止时间并预留返回时间，跨通道/排队/退避共用；区分鉴权/额度/限流/瞬时异常/不可达，仅对许可瞬时错误限次退避、复用冷却并按许可清单切换。
- **D09 取消与半成品草稿**：同一取消信号贯穿排队、重试、云端与写盘前检查；首段后中断保留仅内存可见并标记不完整的草稿，不改 versions/results。
- **D10 真实模型与降级标注**：统一 `modelSource`（`requestedModel`、`actualModel`、`source` 为 `profile`/`host`/`direct`/`local`/`none`、`fallbackReason` 枚举、`durationMs`/`generationMs`/`fallbackMs`、`strictSample`、`verified），覆盖普通/流式响应、状态、`lastRewrite` 与结果详情/摘要；`local-template`/`none` 实际模型为空串；旧记录不合成 `modelSource` 且保持原 `validSample`，界面显示“未验证”；评测分层保持旧行兼容。
- **兼容与测试**：旧 693 条实质断言保持；唯一授权旧测试兼容归一为 `test/preview-route.test.ts` 的 `withoutVolatile` 排除嵌套 `modelSource` 三个天然耗时字段（其余 `modelSource` 字段仍参与逐字段比较）；新增 D10 11 条，总计 704/704；`npm run check`、`node --check client/index.js`、`npm run secret-scan`（0 命中）通过；阶段 D 证据保存在仓库（不随包分发）。

## 0.54.0（2026-12-25）

阶段 C 门禁版本：C01–C10 全部落地并通过阶段 C 总验收；不改变 0.53.39 的产品边界，不调用真实模型、不产生真实外连；产品行为继承 0.53.30 的 90 条验收，未新增 90。

- **C01 入口与访问策略**：统一 `effectivePolicy` 并前置到 HTTP、宿主 pre-step/submit、面板/命令与注入入口；总开关关闭、运行时关闭、禁用目录命中、managed 锁与 disposed 均硬拒绝且不可重开；拒绝路径 0 插件注入、0 模型调用、0 新增正文，允许路径保留阳性对照。
- **C02 实时注入**：消息入箱回调同步读取最新已解析策略，先做策略判定再进入去重/注入；监听器不再静态固化，运行时关闭或切换模式后实时生效；同步回调不写网络、不写同步磁盘，拒绝不消费去重键。
- **C03 字段边界**：源文、当前稿、补充要求、组合文与待发送上下文分别校验并限长，全部 HTTP 路由（含流式）与宿主入口一致；合成后与 underMin 重试追加后复检总长；敏感标记全字段阻断本地与云通道；非法/超长 JSON 请求返回脱敏结构化错误。
- **C04 通道授权**：本地模板、宿主模型与自配服务分别授权，默认仅本地；`/rewrite`、`/rewrite/stream`、宿主入口与注入路径统一按当前策略校验；服务切换仅限 `allowedProviders`，不向未授权通道回退、重试或探测。
- **C05 保存与探测分离**：保存配置只做格式校验（`formatOnly=true`、`probed=false`）；刷新模型列表、测试连接、自动探测分别由独立入口执行并核验策略、通道与白名单；modelListCache 有界并按项目/授权隔离。
- **C06 输入去重与会话隔离**：统一空白、结构化异常、非用户事件、重复事件处置；REWRITTEN 与 pre-step 按会话/项目/挂载范围隔离，injectedIds、previews 与会话存储有界并在关闭会话时清理；rewrite 幂等与迟到 stale 不落库。
- **C07 无痕与分层留存**：新增无痕会话模式与持久化开关，覆盖客户端版本、结果、历史、会话、缓存、幂等、反馈、审计、诊断等正文层，无痕/关闭持久化不新增正文；提供留存清单与首次使用说明；单条结果 16KiB 拒绝 `result_too_large` 不截断，结果最多 50 条，客户端版本最多 5 条。
- **C08 清理范围与失败回执**：保留“清空记录”（只删 `results.jsonl`）；新增“清除全部插件文本”范围预览与严格确认、逐层 `cleared/failed/skipped` 回执、失败项可重试与幂等、`cleanup.json` 单调 epoch 防迟到/在途请求复活，服务配置（`providers.json`、密钥与配置层）与宿主历史保留；无痕/关闭持久化下客户端版本同样删净并写 `clearedAt`，仅全部键删除成功后推进 `clearedAt`，部分失败不虚报全部清空。
- **C09 跨项目与缓存隔离**：缓存键包含项目、会话、规则、语言、模型、来源与授权快照，先鉴权后读缓存；权限撤销、提供方/策略变更、会话关闭与项目切换时失效；results/history/客户端版本按项目隔离，结果支持跨窗口可见但 trace 窗口阻断，客户端空 projectId fail-closed。
- **C10 旧配置 schema v2 内存迁移与反例**：四层配置引入根 `configVersion`，旧配置自动内存迁移、不回写磁盘；旧平面键与未知键不生效且仅记录脱敏诊断；`cloud.enabled:true` 不自动授予任何新通道；managed 冲突覆盖并记 `lockedByPolicy`，managed 未来/非法版本全入口 fail-closed；六入口 allow/deny 与普通/流式投影一致。
- **测试与门禁**：离线测试 606 全过（legacy 533 + C1 20 + C2 21 + C3 16 + C4 16），0 真实模型调用、0 真实外连；`npm run check`、`node --check client/index.js`、`npm run secret-scan`（0 命中）通过；`engines.dsh` 保持 `>=0.2.0 <0.3.0`，阶段 C 证据与基线不随包分发。

## 0.53.39（2026-12-24）

阶段 B 完成与发布门禁版本：B01–B10 全部落地并通过阶段 B 总验收，无真实模型调用；产品行为继承 0.53.30 的 90 条验收，未新增 90。

- **阶段 B B01–B10**：在既有改写与守卫链路上补齐保真、场景路由、约束与交付边界处理；B09 表格/清洗场景与 B10 交付阻断/人工复核出口均有离线行为测试与直接断言；阶段 B 基线证据 B0–B3-fix-4 共 114/114（回归 R01–R08 24/24、90 格位置矩阵 90/90、P 38/38），0 模型调用/0 外连/0 替身，真实桌面 profile 未触碰。
- **B3-fix 至 B3-fix-4 边界修复**：修复 B10 对英文→中文翻译与等价改述的误阻断；收紧否定标记词边界与分句范围；补齐并列尾句的否定极性校验与同义改述人工复核；`并且/而且` 按最长连接词识别，修复并列尾句误阻断与漏放。
- **测试与门禁**：离线测试 533 全过；`npm run check`、`node --check client/index.js`、`npm run secret-scan`（0 命中）通过；`test/stage-a.test.ts` 仅将当前版本断言参数化（阶段 A 基线夹具与 0.53.37 历史记录未改）。
- **边界**：`engines.dsh` 保持 `>=0.2.0 <0.3.0` 不放宽；阶段 B 证据与摘要保存在仓库 `test/stage-b/`（不随包分发）；不重跑旧基线采集器、不改冻结证据。

## 0.53.38（2026-12-24）

阶段 A 验收与发布门禁版本：A01–A08 全部通过，无真实模型调用；产品行为继承 0.53.30 的 90 条验收，未新增 90。

- **阶段 A A01–A08 验收摘要**：A01 基线封存与锁文件摘要校验、A02 断网守卫与替身/外连记账、A03 跨平台路径夹具、A04 回归输入 R01–R08（R01 保持 PDF p13 原文；R02–R08 为按用户授权重新制定并登记的回归文本，非历史原文）、A05 统一构建指纹与空 `/enhance`/`GET /state` 自查、A06 同一输入连续帧重放（修复后重录通过）、A07 PR 四格 CI、A08 隔离 profile 安装/升级失败/卸载核对；证据与既有门槛未改。
- **A06-D1 历史恢复元数据修复**：结果记录新增可选、可校验的恢复元数据 `questions` / `assumptions` / `fallbackHint`（与实时 `questionBundle` 同值，不保存输入原文、prompt、响应体或凭据）；fallback 区分缺字段、显式 `null` 与 `{hint}` 三态，旧记录使用中性真实文案；`stage='constraint'` 恢复时不渲染失败提示块或失败后缀；版本快照与 `origin='result'`/`origin='version'` 恢复均带入元数据，默认项、摘要、阻塞数与写入文本与实时一致，撤销恢复可复原且不重新请求模型、不新增落盘结果、不改聊天框。
- **A08 安装脚本加固**：修复安装器未严格校验包版本/entry/`build-info.json`、预校验不足与失败回滚不完整问题；安装前校验候选包版本、entry、build-info 字段与类型，安装后核验已装 `package.json`/`build-info.json`；失败时恢复 manifest、`pnpm-lock.yaml` 与 `vendor/` 并输出失败分类；安装器只尝试 `pnpm` 与 `corepack pnpm`，不再使用 `npx pnpm@9`。
- **测试**：离线测试 495+ 全过（版本门禁同步 `runtime`、`build-info`、`docs-version`、A01 基线夹具测试；A01 用冻结的 0.53.37 锁文件夹具校验原摘要，并要求当前包仅版本字段变化）；`secret-scan` 0 命中。
- **宿主声明边界**：`engines.dsh` 保持 `>=0.2.0 <0.3.0` 不放宽；宿主实测 `0.3.0-rc.4` 不在该声明范围，留待阶段 G 真实桌面验证后决定。

## 0.53.37（2026-12-21）

项目图标落地：新增项目图标并在 README 顶部、插件面板标题与底部入口展示；无产品逻辑改动，产品行为与 0.53.36 相同；未重跑 90，继承 0.53.30 的 90 条验收。

- 新增 `docs/icon.png`：用户选定的极简黑线图标（对话气泡 + 中央四角星 + 右上小星芒），原样复制（1536×1536 PNG、751,125 B、SHA256 `459968110661444DECCBA45BC6DE29320D0158771EB2C12721DFA18ABDFF3467`，未改像素/裁切/重绘）；`docs/icon.png` 不进 npm 包 `files`。
- `README.md`：一级标题前插入居中图标（`v0.53.37` 绝对 raw URL，96×96）；`## 界面预览` 3 个 raw URL tag 升为 `v0.53.37`；`## 项目结构` 补 `docs/icon.png`；当前版本串全部升为 0.53.37。
- `client/index.js`：由 `docs/icon.png` 等比缩放生成 64×64 PNG，内嵌为 base64 data URL 常量 `LOGO_DATA_URL`；面板标题前的 `pe-logo` 由 `/` 文本替换为 `<img>`（18×18、`object-fit: contain`，去掉旧反白方块边框）；底部 `pe-dock-main` 在状态点前新增同一小图标（`pe-logo pe-logo-sm`，14×14），原状态点、交互与文案不变。
- `INSTALL.md`：标题、两行安装命令、`buildVersion`、「版本应为」升为 0.53.37，与 README 逐字一致。
- 版本号对齐：`package.json`、`package-lock.json`、`src/version.ts`、`test/build-info.test.ts`、`test/docs-version.test.ts` 统一为 0.53.37。

## 0.53.36（2026-12-16）

docs-only：仓库与链接迁移到 `Guo-CongCong`，无产品改动，产品行为与 0.53.35 相同；未重跑 90，继承 0.53.30 的 90 条验收。

- `README.md`：3 个界面预览图片 raw URL 改为 `https://raw.githubusercontent.com/Guo-CongCong/dsh-prompt-enhancer/v0.53.36/docs/shots/…`，Releases 链接改为 `https://github.com/Guo-CongCong/dsh-prompt-enhancer/releases`；当前版本串全部升为 0.53.36。
- `INSTALL.md`：Releases 链接、标题、两行安装命令、`buildVersion`、「版本应为」升为 0.53.36，与 README 逐字一致。
- `package.json`：`repository`/`homepage`/`bugs` 改为 `Guo-CongCong/dsh-prompt-enhancer`；版本号对齐：`package.json`、`package-lock.json`、`src/version.ts`、`test/build-info.test.ts`、`test/docs-version.test.ts` 统一为 0.53.36。

## 0.53.35（2026-12-16）

docs-only：只新增展示素材与升版本号，无产品改动，产品行为与 0.53.34 相同；未新增 90，继承 0.53.30 的 90 条验收。

- 新增 `docs/shots/`：真实宿主截图 `01-panel.png`（打开「提示词增强」面板、原文框放通用示例、未点生成）、`02-result.png`（「扩写结果」页的分节结果与「写入聊天框」按钮，取自本机 `results.jsonl` 已有历史结果，未重新生成）、`demo.gif`（10 fps、11.4 s 真实界面录屏：打开面板并输入 → 恢复历史结果 → 写入聊天框提示）；`docs/shots/` 不进 npm 包 `files`，全程 0 次模型调用。
- `README.md`：在「前置」前新增「界面预览」，用 `v0.53.35` 绝对 raw URL 嵌入 2 图 + GIF；`## 项目结构` 补 `docs/shots/`；当前版本串全部升为 0.53.35。
- `INSTALL.md`：标题、两行安装命令、`buildVersion`、「版本应为」升为 0.53.35，与 README 逐字一致。
- 版本号对齐：`package.json`、`package-lock.json`、`src/version.ts`、`test/build-info.test.ts`、`test/docs-version.test.ts` 统一为 0.53.35。

## 0.53.34（2026-12-15）

首个公开发布。产品逻辑与 0.53.30 相同，`src/` 除 `version.ts` 的版本号外无改动，未重跑 90。

- 包内去掉 `dist/test`：`files` 收窄为 `dist/src`，安装包不再携带测试产物与测试夹具（体积与文件数明显下降）。
- 安装改为从 GitHub Releases 下载 tgz；`README.md` 重写为对外首页，新增「从源码构建」「项目结构」，删除内部回滚段与内部版本日志。
- 补 `repository`/`homepage`/`bugs`（真实公开地址）；`scripts` 只保留公开仓可跑的条目；新增 `.github/workflows/ci.yml`（Windows + Node 22：`npm ci` → `build` → `test` → `secret-scan`）。
- 0.53.31、0.53.32 作废、未发布；0.53.33 未发布；本条不含产品行为变更。

## 0.53.33（2026-12-15）

- 全量替换随包文档里的安装命令与版本串：`README.md` 5 处、`INSTALL.md` 5 处，均由 0.53.31 改为 0.53.33；已知限制段的版本引用同步为 0.53.33。
- 新增 `test/docs-version.test.ts`：以 `package.json.version` 为准，分别抽取 README/INSTALL 的 tgz 文件名、`buildVersion`、当前版本/版本应为、INSTALL 标题并逐项相等断言，带命中数下限与反向验证。
- 版本号对齐：`package.json`、`src/version.ts`、测试断言统一为 0.53.33。
- 0.53.31、0.53.32 均未发布、作废；本条不含任何产品行为变更。

## 0.53.32（2026-12-15）

- 修正随包文档两处措辞：平台改为「Windows 已验证；macOS 未验证」；已知限制里的继承判据改为实测值（`dist/src` 136/138 全等，`version.js`/`version.d.ts` 2 个文件仅差版本串，`version.js.map` 相同）。
- 版本号对齐：`package.json`、`src/version.ts` 与测试断言统一为 0.53.32。
- 0.53.31 未发布、作废；本条不含任何产品行为变更。

面向 DeepSeek Harness（dsh）宿主内插件：在用户消息进入 agent loop **之前**改写一次。
默认使用**面向开发者的自然语言风格**，并以 `inject` 模式追加一条约束（不改写原话）；
守卫不通过就原样放行，任何内部异常都不抛给宿主。

- 形态：Cordis 插件（in-process），随 profile 安装，`dsh.bundle.patch` 指向 `cordis.patch.yml`
- 依赖：Node `^22.19 || >=24`，`engines.dsh >=0.2.0 <0.3.0`；peer 仅 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`
- 交付状态：**0.53.0 beta**；412 项插件测试 + 17 项数据合规测试 + 178 项浏览器 UI 断言（Chrome / Edge 各 178/178）通过；i18n 408/408；A3 `channel.fallback='error'` 为 opt-in，默认模板行为不变；BYOK mock 六种错误 × template/error 共 12 行全过。外部证据已齐：桌面 DeepSeek 的 150 字精简预检 90/90、可执行规格扩写 90/90（`task=expand`）；`productionStable=false`。真实 DeepSeek 官方 key 90 条（D-real）按当前决策挂起，未验证 BYOK 生产链路。0.53.0 包信息、安装与宿主回读见仓库根的 `RELEASE-0.53.0.md` 与 `INSTALL-REPORT-0.53.0.md`（不随包分发）

## 0.53.0 · A3 opt-in 硬失败（2026-12-02）

本版只加信任 polish，不改变默认行为：默认 `channel.fallback='template'`；只有显式设为 `error`、已有 active 配置、且一次都没成功/没出字时，才返回 `provider='none'`、`ok=false`，不显示本地模板正文。首次使用没有配置仍走模板。

- **配置**：`channel.fallback` 只接受 `template` / `error`，默认 `template`；非法值忽略，保持默认。
- **路由**：`fallbackPolicy='error'` 下，401/402/429/404/HTML404 返回空正文 + `failure`，429 仍按原策略重试；已流式出字的 partial 不走硬失败；`provider='none'` 的结果不落盘。
- **UI**：`provider='none'` 显示“本次没有模型结果 · {原因}”失败卡，不显示模板正文；中英文文案都已补齐，降级卡的“去模型设置 / 启用其他配置”入口保留。
- **证据修补**：`qa/byok-0.54-mock-errors.json` 的 `task` 改为 `byok-error-matrix`，并新增 template/error 两组行；`INSTALL-REPORT-0.52.0.md` 增加 0.51.0 回滚锚点 errata。
- **边界**：外部 shorten 90/90 与 expand 90/90 只证明“对话概述能精简/扩写”，不证明插件 BYOK 生产链路；D-real 的真实 DeepSeek 90 条挂起，0.53.0 仍是 beta，`productionStable=false`。

### 配置 A3（可选）

默认不写配置就是 `template`：

```json
{
  "channel": {
    "fallback": "template"
  }
}
```

想在上游失败时不显示本地模板正文，改为：

```json
{
  "channel": {
    "fallback": "error"
  }
}
```

配置文件（Windows）：`%USERPROFILE%\.dsh\prompt-enhancer.json`；macOS/Linux：`~/.dsh/prompt-enhancer.json`（不存在即默认 `template`）。`error` 只在已有 active 配置、一次都没成功、且还没流式出字时生效；首次使用没有配置仍走模板。改完必须重启宿主，`GET /state` 回读 `fallbackPolicy` 确认。本轮不做 UI 开关，避免为此扩展配置写回 API。

## 0.52.0 · BYOK beta：DeepSeek 优先默认值与可解释错误（2026-12-02）

本版只做 BYOK 首次可用性：默认模型提示改为 DeepSeek、补齐 401/402/429/404/HTML404 错误映射、DeepSeek 官方请求体不带思考字段、补 BYOK 三步文档。**这是 BYOK beta，不是 production stable**：真实 DeepSeek 官方 key 的 90 条等充值后补；外部 90 条只是桌面 DeepSeek 的 150 字精简预检。

- **A1 默认提示**：模型池 placeholder 从 Ark/Kimi 混排改为 `deepseek-chat` / `deepseek-reasoner`；`SERVICE_PRESETS` 与新建 profile 默认模型保持 DeepSeek 第一，不把 Ark 模型名放进默认预设。
- **A2 错误映射**：`src/core/failure-text.ts` 新增 `not_api_endpoint`（HTML 404 / `text/html`）与普通 `model_not_found`（`model_not_found` / `Model Not Exist` / `model does not exist`）；`model_not_open` 动作改为“确认模型已开通；Ark 用户去方舟控制台”，不再默认让 BYOK 用户去方舟。
- **A4 请求体**：`thinkingPlanFor('https://api.deepseek.com','deepseek-chat')` 为 `off`，请求体不含 `thinking` / `reasoning_effort`；已在配置端点用例补回归断言。
- **B mock 矩阵**：新增 `qa/mock-openai-0.54.mjs` 与 `test/preview-route.byok-0.54.test.ts`，覆盖 200/401/402/429/404/HTML404；证据 `qa/byok-0.54-mock-errors.json`。429 重试 3 次，401/402/404/HTML 不重试；没有“`provider=local-template` 但 `failure=null`”的静默兜底。
- **证据边界**：`qa/byok-0.54-external-90.json` 是桌面 DeepSeek 的 **150 字精简预检** 90/90（anchorMin 1、criticalMin 1、汉字 59–141、P90 131），`evidenceKind=external-chat`、`externalStable=true`、`productionStable=false`；不是 DeepSeek 官方 API，也不是 expand。

### BYOK 三步（DeepSeek 官方）

1. 在配置页选 **DeepSeek** 预设，API 地址保持 `https://api.deepseek.com`。
2. 粘贴自己的 API key；key 只存本地 `~/.dsh/prompt-enhancer/providers.json`，不上传、不写日志。
3. 点「获取模型 / 检查连接」，保存后试一条 150 字精简；`deepseek-chat` 与 `deepseek-reasoner` 都可作为模型名。Ark 只是可选预设，不再是默认入口。

### QA 证据六字段

自 0.52 起，`qa/*.json` 至少写 `evidenceKind`、`task`、`provider`、`model`、`externalStable`、`productionStable`。`mock`、`external-chat`、`byok-deepseek` 不能互相冒充；只有 `byok-deepseek` 90/90 才允许把 `productionStable` 改为 true。

## 0.49.0 · 稳定性真值与短规格压缩修复（2026-12-02）

0.48 的「90 条稳定」是假绿：`qa/refine-30x-0.48-stability.json` 写 `stable=true`、`models=[]`，实际 90 条全是 `local-template`、model 为空。0.49 先把门禁改成只认真实 `provider=profile` 且模型匹配的样本，再修短规格压缩。

- **T1 真值门禁**：新增 `src/eval/stability.ts`，`validSamples` 只认 `provider=profile` 且 `model=requestedModel`；local-template / 空模型 / 额度 / 超时 / 模型不匹配分别计入 `blockedReasons`；0.48 重判 **valid 0/90、invalid 90、stable=false**。质量失败不再从分母消失。
- **T2 300 字**：`glm-5-2-260617` **90/90 有效、90/90 judge、P90 288、max 292、anchorMin 0.82、stable=true**；P50 5,991ms。T3 后在 `deepseek-v4-1-flash-261017` 回归 90/90 有效、P90 289、max 292、anchorMin 0.82，judge 88/90（两条只差原始字符降幅 18.2%/19.8%）。
- **T3 短规格**：`judgeRefine` 增加 cap/锚点选项（默认关闭）；行内式「目标 正文」不再误判丢节；`trimSpecToCap` 修复锚点低于 80% 就拒绝删除、按小节权重删句、保护行内标题；cap-first 补「上一版缺了哪些锚点」；两次失败后只保上限确定性删句并标 `shortCapDegraded`。120 5 条 **5/5**（max 99）、150 5 条 **5/5**（max 110）；3×30 仍 conditional：120 84/90 命中、6 条模型锚点崩坏；150 因 429 只有 35/90 有效。
- **T4 基线诊断**：`MODEL_BASELINES` 增加 GLM-5.2（90 条，P50 5,991ms）与 deepseek flash（90 条，P50 3,957ms）；`lastRewrite.validSample` 只在真实模型、非 partial、非短规格降级时为 true；诊断卡优先 `effectiveBaseline`。真机一次 300 字改写 269 汉字、anchor 0.83、`effectiveMatch=match`。
- **验证**：`npm test` **399/399**；policy 17/17；UI 177/177 ×2；routing 49/49；release 13/13；results 78/0；mount ok；包 226 files / 534,034 bytes / SHA256 `B837C4A5…C0236D`。详见 `RELEASE-0.49.0.md`。

## 0.48.0 · DeepSeek 优先的真实池、矩阵真值与模型存在性校验（2026-12-02）

0.47 的证据成立，但生产池把 20s 备用超时花在必然超时的 Kimi 上；矩阵把 `local-template` 兜底当成模型通过；诊断没有 DeepSeek 基线，`effectiveMatch` 误报 mismatch。0.48 只修这四处口径，不改生成链路。

- **T1 真实池**：Ark `modelPool` 改为 `doubao-seed-2-1-lite-260915 → deepseek-v4-pro-ga-260813 → glm-5-2-260617 → doubao-seed-2-0-lite-260428 → deepseek-v4-1-flash-261017`，Kimi 退出池，`globalFallback` 仍 null；改前备份 `providers.json.bak-0.48-20261202102901`，SHA256 前 16 位 `FF1609BEC5AA03F4 → 03198B32DD0351AC`。真机 3 条首个成功均为 `deepseek-v4-pro-ga-260813`，4.3s / 5.4s / 4.0s。
- **T2 矩阵真值**：新增 `evaluateMatrixRow`，只有 `provider=profile` 且 `model === requestedModel` 才 `modelPass`；`local-template`、空 model、`model-not-found`、quota、timeout、provider/model mismatch 各有 `blockedReason`。0.48 矩阵 7/7 真实模型通过，`glm-5-2-260617` 首条 **8.4s / 222 字 / anchor 0.91**，无 local-template 行；0.47 的“缓存”结论已在 README / RELEASE / `qa/CORRECTION-0.47.0.md` 更正为“ID 少日期后缀 → 404/local-template”。
- **T3 基线**：`MODEL_BASELINES` 增加 `deepseek-v4-pro-ga-260813`（2026-12-02，90 条，P50 5,614ms）；延迟目标增加 deepseek pro 10,000 / flash 8,000 / glm-5-2 8,000；诊断对无基线模型显示“本次实际模型无基线（untested）”，不再回退最新基线误报。
- **T4 模型存在性**：保存 provider 前用 `/models` 校验 `model` 与 `modelPool`，10 分钟 TTL 缓存，失败/离线放行；`glm-5-2` 缺失时提示 `glm-5-2-260617`。配置页新增“单模型超时覆盖”（每行 `模型=秒`，5–90，空=继承），诊断卡显示“超时 20s（继承）/45s（覆盖）”。
- **T5 短规格**：120 字 5 条 **2/5** 命中（P50 122、max 140、anchorMin 0.27）；150 字 5 条 **4/5**（P50 134、max 151、anchorMin 0.45）；judge 均 5/5。`autoCompress` 在 10 次里 1 次成功，短规格仍是已知短板，不写成全绿。
- **验证**：`npm test` 387/387；0.48 30 条 ×3 与全门禁见 `RELEASE-0.48.0.md`。

## 0.47.0 · 同 key 非豆包模型关思考、备用超时可配与 300 字 90 条证据（2026-12-02）

0.46 的 300 字被 Ark `SetLimitExceeded` 中断，只拿到 14 条有效样本；同 key 下 DeepSeek / GLM 短请求能通，但完整 refine 仍 134–180s 回落。根因不是额度，而是 `isArkDoubao()` 只对 `doubao-seed-2-*` 关思考，Ark 的 DeepSeek / GLM 默认 thinking=high/max，且备用模型统一 20s。

- **T1 思考策略**：新增纯函数 `thinkingPlanFor(baseURL, model)`，三态 `disabled` / `low` / `off`；Ark host 的 `doubao-seed-2-* / deepseek-v4-* / glm-5-*` 发 `thinking:{type:'disabled'}`，`kimi-k3*` 降到 `reasoning_effort:'low' + max_tokens:8000`，其他不发；Moonshot 官方 `kimi-k3*` 同样 low。上游 400/InvalidParameter 时同模型去字段重试一次，`poolAttempts` 记 `thinkingFallback`。
- **T2 备用超时**：`ProviderProfile.backupTimeoutMs`（默认 20s，5–90s 夹紧）+ 可选 `modelTimeouts`；解析顺序 `modelTimeouts[model] → backupTimeoutMs → 20s`，再被剩余预算截断；主模型仍 90s。配置页“高级”新增“备用模型超时（秒）”，诊断卡显示本模型思考档位与备用超时；`/state.pool` 与 `poolAttempts[]` 增只读 `thinking`、`timeoutMs`。
- **T3 模型矩阵**：7/7 单次通过。`deepseek-v4-pro-ga-260813` 258 字 / 11.0s / anchor 1.00；`deepseek-v4-1-flash` 96 字 / 4.3s / 0.95；`glm-5-2` 首条 292 字 / 0.49s，但后续 8–11ms 返回逐字相同文本——【0.48 更正】不是缓存，而是模型 ID 写成 `glm-5-2` 缺日期后缀，请求落到 `local-template` 404；正确 ID `glm-5-2-260617` 单条约 6.3s / 273 字 / anchor 0.95。
- **T3 300 字 3×30**：三次均 30/30、judge 30/30；P90/max 分别为 **285/290、287/290、288/289**，anchorMin **0.82/0.86/0.86**；聚合 P90max **288**、max **290**、judge **90/90**、anchorMin **0.82**、`stable=true`。证据 `qa/refine-30x-0.47-stability.json`。
- **验证**：`npm test` **382/382**；policy **17/17**；UI Chrome/Edge **175/175**；i18n **398/398**；routing **49/49**；release **13/13**；results **78/0**；mount ok；secret-scan 0 命中。
- **外部阻断**：Kimi 余额仍 429 `exceeded_current_quota_error`，跨 provider `successToKimi=false`（Ark-B lite 也额度耗尽）；GitHub 无 remote / `gh` / token，冷装 blocked；密钥轮换无控制台权限。真实 `providers.json` 只读，SHA256 前 16 位保持 `FF1609BEC5AA03F4`。

## 0.43.0 · 300 字确定性压缩、额度 429 快速失败与按模型时延（2026-12-01）

0.42 只剩三个口径问题：300 字主路径不会调用确定性 trim、`SetLimitExceeded` 被当普通限流白等约 60 秒、turbo 9.3s 被拿去和 pro 的 8.2s 目标比较。0.43 不动退款路由、压缩去重、执行硬上限和 Ark 关思考，只收敛这三处。

- **T1**：`trimSpecToCap` 对 300 字也先删无锚点整句、再按 `，、；` 拆从句、最后才在 ≥80% 锚点预算内牺牲；标题行与 `交付形态` 永远保护，模型多写的 `需要你提供` 也按实际小标题保护。压缩候选删不动时，改用原文确定性 trim，不返回超限文本。0.42 的 3 条超限原文（369/393/372 汉字）重放为 293/289/293，锚点 1.0；0.43 live 27/30，3 条 `cap_failed` 经同一 trim 重放为 288–299，合并口径 30/30 长度达标，但 live anchorMin **0.41**，未达 0.8。
- **T2**：`SetLimitExceeded` / `SafeExperienceMode` / quota 文案先归 `QUOTA_EXCEEDED`，不重试；active profile 可配 `fallbackModel`，主模型额度错误且尚未出字时只补一次非流式调用。live pro→turbo **9,774ms**、`modelFallback` 正确，未循环；无 fallback 时 429 **487ms** 返回，不再等 30s×2。
- **T4**：诊断时延按实际返回模型取目标：pro **8,200ms**、turbo **10,000ms**、Kimi **12,000ms**；`/state.model.current` 仍显示 active 主模型，fallback 后基线与窗口按 `lastRewrite` 的实际模型匹配。
- **验证**：`npm test` **338/338**；policy **17/17**；UI Chrome/Edge **162/162**；results **71/0**；i18n **354/354**；release **13/13**；routing **49/49**；rejudge **5/5**；mount **7/7**；tgz 冷装 **1/1**。
- **外部阻断**：Ark pro 仍 `SetLimitExceeded`；turbo 在 30x 后段也额度耗尽（8 条 `compress_no_model`，167ms 内失败），pro 质量/执行/refine/live 四个门未复跑；30x live 27/30、Wilson 74.4%、anchorMin 0.41，未写成全绿，也未用 turbo 或 fixture 冒充 pro。

## 0.42.0 · 路由、硬上限与 Ark 基线（2026-12-01）

0.41 的 Ark 主链路已可用，0.42 只收敛三个边缘口径：退款邮件被误判为生活场景、执行阶段 400 字上限被突破、120 字压力上限锚点预算不现实。低上限改为「数字 + 字段名」关键锚点、失败后 cap-first 二次压缩与确定性删句；诊断基线按 active 模型选择，时延只统计当前版本 + 当前模型。

- **T1/T2**：`帮我写一封给客户的退款说明邮件` → `writing`，质量用例 `detectedScene=writing`、`sectionsHit=1`；压缩提示词只保留一次「交付形态」，120/150 各 5 条输出逐条只有 1 行。
- **T3/T4**：120 字 **5/5**、超限 0、关键锚点 **0.95**（pro 实跑）；150 字 **5/5**、关键锚点 **0.86**（turbo 实跑）；执行 **6/6**，供应商催办 307/400，退款邮件 298/300。
- **T5/T6**：`/state.model.match=match`；turbo 当前窗口 sample **11**、P50 **8,853ms**、P90 **9,961ms**，旧 39–50 条样本折叠保留。
- **验证**：`npm test` **328/328**；policy **17/17**；UI **160/160、160/160**；i18n **349/349**；results **71/0**；release **13/13**；routing **49/49**；rejudge **4/4**；mount **7/7**；tgz 冷装 **1/1**。
- **外部阻断**：Ark pro 0.42 live 复跑 429；turbo 的 300 字 30 次仅 **27/30**、Wilson 74.4%、anchorMin 0.64，refine P50 **9,332ms**，未达到计划目标，未写成全绿。GitHub cold 仍无 remote / `gh` / token，单列 blocked。

## 0.41.0 · 方舟关思考 + refine 定向规则（2026-12-01）

0.40 已确认 Ark pro 可用，但默认 thinking 让 938 字 refine 约 220s / 12,580 tokens；0.41 对 `ark*.volces.com` 上的 `doubao-seed-2-*` 只加 `thinking:{type:'disabled'}`，Kimi / DeepSeek / 其他 Ark 模型不受影响。refine 同时补删除类定向规则（只命中真实小节才删）与增项去重（指定条目只加一次，总涨幅 ≤10%），并给 300 字以上规格补“保留全部小节标题 + 英文标识符 / 字段名 / URL / 数字单位”。

- **T1 实测**：`/providers/test` `ok:true` / `modelExists:true`（2,858ms）；refine 3/3，P50 **6,822ms**；宿主流式 10/10，首包 **1,087ms**，取消不落盘。
- **T2 实测**：938 → 838 删除“界面与体验”，缺失小节 0、mustKeep 6/6、anchor 19/19；“每周五发版” literal 存在，涨幅 **+1.3%**。
- **T4 实测**：real-host **9/9**（expand 1307 → refine 550，cap=true，anchor 19/22）；sample30 **30/30**，Wilson 下限 **88.6%**；低上限 120 **4/5**、150 **5/5**，120 有 1 条 156/120 超出 10% 容差，未写成全绿。
- **验证**：`npm test` **316/316**；policy **17/17**；UI **160/160、160/160**；i18n **349/349**；results **71/0**；release **13/13**；routing **48/48**；rejudge **4/4**；mount **7/7**；tgz 冷装 **1/1**。包 204 files / 448089 bytes，SHA256 `4DBBB325996C7B6B377E2CDD8567113EF908480078C10E677D477FE44DB89C96`。
- **外部阻断**：GitHub cold 无 remote / `gh` / token，继续 blocked，不伪造冷装通过。


## 0.40.0 · 方舟错误可执行 + 余额型 429 快返（2026-11-30）

0.39 的离线门全绿，但 Kimi 因余额停用返回 429，插件还把方舟 `ModelNotOpen` 的 404 说成“调用失败”，并把停用型 429 当限流重试两次，单次扩写白等约 60 秒。本版先把这两个不依赖切换 active 的体验问题修掉；方舟 pro 已在本轮实测中开通，但 T1/T2 仍需用户确认切换 active 后才能跑。

- **方舟错误映射**：`failureCode` 在 HTTP 状态码之前识别 `ModelNotOpen` → `MODEL_NOT_OPEN`、`InvalidEndpointOrModel` → `MODEL_NOT_FOUND`；新增中英文标签与动作「去方舟控制台开通模型」「检查模型名或接入点」。普通 `HTTP_404` 仍归 `unknown`，不误报。
- **余额型 429 快返**：`withChannelRetry` 新增 `isRetryableFailure(code, detail)`，先看 `explainFailure` 的 `primary`；`balance` 直接不重试，纯 `rate limit` 仍保留 30s 退避与 3 次上限，5xx 仍 2s 退避。上游错误体回显的 key 会在 detail / fallbackReason 中替换为 `[REDACTED]`。
- **验证**：`npm test` **308/308**（新增 T4 四条、T5 四条）；policy **17/17**；UI Chrome/Edge **160/160、0 failed**；i18n **349/349、dead 0**；results-store **71/0**；release **13/13**；mount **7/7**；routing 继承 **48/48**；tgz 冷装 **1/1**。
- **外部阻断**：Kimi 仍 `HTTP_429` 余额停用；Ark pro 已开通（`/providers/test` 返回 `ok:true`），但未自动切 active；T1/T2 未执行，T3 首次 `--flow refine` 尝试在 90s 单次超时后终止、没有质量报告；四个 live 门未通过。没有用本地模板或 fixture 冒充真实模型通过，active 仍是 Kimi。
- **T4 实测**：安装后默认 Ark 探测 `ok:true`；对 `qwen3-32b-20250429` 返回 `errorCode=MODEL_NOT_FOUND`、`errorLabel=模型或接入点不存在`，不再落到“调用失败”；`ModelNotOpen` 当前没有可复现的关闭模型，由单测覆盖。T5 的 `/rewrite` 快返证据见 `RELEASE-0.40.0.md`。

## 0.39.0 · 路由可评测 + 判定可重放 + 验收可机械裁决（2026-11-30）

0.38 的门禁全绿，但路由只靠 8 条抽检、判定器对同义改写误杀、验收结论散在十几份证据里。本版把三件事变成资产：48 条 A/B 路由用例与检查器、alias/行内锚点判定、16 gate 只读验收台账与 preflight。

- **路由黄金集**：`eval/routing-cases.json` 48 条（A/B 各 24，highCost 8 条）；`qa/routing-check.mjs` 只调 dist 纯函数，输出 intent/scene/联合命中、A/B 精度和混淆矩阵。0.38 基线 29/48，修正后 48/48、A/B 差 0pp、highCost miss 0。
- **规则修正**：writing 补售后写作、translation 补「翻成/翻译成」、code_change 补后台/台账、analysis 权重 2.0 与表格核对、research 高优先选型；场景侧先判 translation/research，writing 收紧到「写+产物」，life 补售后词，代码任务跳过 life。
- **判定口径**：`addAliases` 与 `addedPresent: 'literal' | 'alias' | false`，只做登记别名的包含匹配；`removeSections` / `anchorCoverage` 支持行内式小节边界，drop 第一节不再吞后文。历史 4 份 add 证据重放 4/4（其中 1 条 alias）。
- **验收台账**：`qa/acceptance-0.39.json` 16 gate（12 离线 + 4 live）；`qa/acceptance-0.39.mjs` 支持 pass/fail/blocked/not_run/stale，离线必需失败或 live 产品失败为 `no_go`，证据早于源码为 `stale` 且一票否决；preflight 分 `no_host/no_model/model_unavailable/model_ok`。
- **T5 耗时台账**：`results.jsonl` 可选 `timings { queueMs, firstDeltaMs, totalMs, outChars, provider, model }`，旧记录照常读；诊断页显示 P50/P90、按阶段耗时和「最近一次」，样本不足仍保留 last。
- **T6 残留修复**：预览挂载成功后清空 `previewReason`，最后一次失败写入 `lastPreviewFailure`；mount-check 新增「先失败后成功」断言。
- **验证**：`npm test` **300/300**、`test:policy` **17/17**；UI Chrome/Edge **160/160、0 failed**；i18n **349/349、dead 0**；results-store **71/0**；routing **48/48**；判定重放 **4/4**；mount-check 全 ok。
- **未通过项**：真实 expand/refine 仍被 Kimi `HTTP_429` 余额不足、直连 `HTTP_402`、宿主 `MISSING_CREDENTIAL` 阻断；低上限 120/150、30 次抽样、GitHub 冷装未执行。验收台账输出 `conditional`，`unverified` 为上述四项，不写 `go`。



0.37 把 300 字主路径做成确定性压缩，但 cap 降到 120/150 时会因锚点不足回退；真机 attach 还要手填端口；10 次 10/10 的 95% 置信下限只有约 74%。本版补低上限压缩与 anchor 修复、把压缩状态显示到结果卡、让 attach 自动发现端口并输出 JUnit，同时补 30 次抽样脚本与 Wilson 下限。

- **低上限压缩**：`buildCompressMessages` 增加锚点清单，按小节数给「最多 (target-24)/节数」的汉字预算，明令英文标识符、数字、单位、引号短语不计汉字；`compressRefineOutcome` 在 cap<120 时直接 `unsupported`/`cap_too_short`，不调模型、保留原文；cap 120/150 且基线到结果的锚点覆盖 <0.8 时触发一次 anchor 修复，允许字数持平，压缩后同时复核 `judgeRefine` 与基线锚点，均 ≥0.8 才采用。
- **压缩状态可见**：结果卡来源标签下新增 `pe-meta-compress` 一行；`ok` 显示「已自动压缩到 N 字」，`unsupported` 显示「目标 N 字过短，保留原文」，`failed` 显示「未能压到 N 字，保留 M 字」，长文案用省略号避免 320px 溢出；历史结果恢复同样带压缩字段。
- **真机 attach 自动化**：`qa/real-host-refine-0.38.mjs` 不传 `--attach` 时扫描 49000–65535，并发 TCP 探测后请求 `/state`，10s 预算内优先选版本匹配端口；输出 JSON + JUnit XML（固定 9 个 testcase），失败归为 `attach_unreachable` / `model_unavailable` / `cap_failed` / `constraints_lost`。
- **抽样与置信**：新增 `src/eval/stats.ts` 的 Wilson 区间/下限；`qa/refine-cap-0.38.mjs` 支持 `--samples 30`，报告命中率、Wilson 95% 下限、P50/P90、anchorMin、compressCalls、autoCompressed 分布。
- **跨浏览器颜色归一**：`qa/ui-qa.js` 用 1×1 canvas `getImageData` 把 `color-mix()` 归一成 `rgb()`，不再依赖 Chrome 与 Edge 的 `oklab` / `rgb` 序列化差异；新增 `qa/run-ui-cdp.mjs` 驱动 Chrome/Edge headless 并等待 `window.__QA_DONE`。
- **行内式基线兼容**：`parseSpecOutline` 支持 `fallbackTitles`，标题解析不足 3 节时用 schema 标题做候选，再逐节确认基线中真实存在；`judgeRefine` 与 `qa/spec-quality.mjs` 都带 fallback，报告 `baselineTitlesFrom`，不凭空造节。
- **验证**：`npm test` **276/276**、`test:policy` **17/17**；UI **Chrome 158/158、Edge 158/158、0 failed**；i18n 中英 **345/345**、dead 0；`results-store-check` 63/0；`release-check` 13/13；`section-titles-check` 1/1（58 个标题）；六组样式 12/12、4/4、16/16、2/2、3/3、3/3；`mount-check` 冷启动 3 次 + 45s 延迟 + 120s 失败 + headless 全 ok。
- **桌面回读**：0.38.0 已安装，`mount.json` version 0.38.0、pid 9976、previewRoute true、previewMounted true（previewWaitMs 512）；`/state` version 0.38.0、active Kimi `kimi-k3`、hasApiKey true；插件端口 49570（每次启动会变，attach 默认自动扫描）。
- **未通过的真机项**：真实 expand/refine 仍落 `local-template`（459 字、cap=false、compressCalls=0），检查单 7/9（同通道同模型、300 字上限失败），`failureClass=model_unavailable`；JUnit 9 项 / 2 failures。原因是 Kimi `HTTP_429` 余额不足、直连 `HTTP_402`、宿主账号 `MISSING_CREDENTIAL`。低上限 120/150 各 5 次、300 汉字 30 次抽样、真机 9/9 均未完成；GitHub 无 remote/gh/凭据，冷装 1/1 未验证。以上不冒充通过。


## 0.37.0 · 确定性上限 + 约束锚点 + fixture/live 双轨 + 真机 attach 检查单（2026-11-30）

0.36 给 refine 建了前后对照，但「300 字」仍靠模型自控：上限按 JS `text.length` 判，中文规格里的英文标识符和标点会被算成字，模型又会为压总字符删字段。本版把上限改成可核对的汉字口径，并给超限结果加一次确定性的同通道压缩；压缩不通过就回退原文，不拿「看起来更短」的残缺版交差。

- **汉字口径**：`parseCharCap` / `countHanzi` / `measureSpecLength` 明确区分中文与英文；中文「300 字」按汉字数计，英文按字符数计。`judgeRefine` 新增 `lengthUnit`，`capRespected` 用同一口径，不再让 `site、product_name` 这类标识符挤占中文字数。
- **二次压缩**：`buildCompressMessages` 只删整句、解释和举例，明令保留小节、mustKeep、数字、字段名、URL、英文标识符；按小节数给每节汉字预算，目标 96% 上限，输出前数字数，绝不原样返回超限版本。
- **触发边界**：仅 `stage:'refine'`、有 cap、非 partial、正文超过 cap×1.1 时触发；最多 1 次，不重试、不换通道。host-llm 走同一宿主，deepseek-api 用同一 model，profile 必须仍是当前 active 且 provider/model 匹配；local-template 不压缩。
- **压缩后复核**：重跑 `judgeRefine` 的小节、mustKeep 和锚点检查；mustKeep 必须 100%、锚点 ≥80%、TODO ≤5。不满足则回退原文并标 `failed`；压缩结果仍超限时返回较短版本并标 `failed`，成功标 `ok`。payload 增加 `autoCompressed`、`autoCompressedCap/Before/After`、`compressCalls`、`autoCompressedReason`。
- **约束锚点**：只抽三类可逐字核对的内容——数字+单位、英文标识符（全大写、含 `_ . /` 或数字、技术词、反引号命令）、引号内短语；不抽「必须」句里的任意短语，避免同义改写误报。删段类排除被要求删除小节里的锚点，避免自己扣自己覆盖率。
- **评测双轨**：`qa/spec-quality.mjs` 新增 `--baseline fixture|live`，默认 live；fixture 跳过 expand，读 `eval/refine-baseline.json` 的 0.36 基线（938 字、7 节、TODO 3），报告 `baselineSource/baselineVersion`。记录 `autoCompressed`、`compressCalls`、`anchorTotal/Hit/Min/Missing`、`addGrowthPct/Limit/Ok`；`pass` 增加 anchorMin ≥0.8、autoCompressedFailed=0、addGrowthOk。
- **真实抽样**：`qa/refine-cap-0.37.mjs` 以同一 0.36 基线、同一句「更简洁，控制在 300 字内」抽 10 次；10/10 命中上限，167–292 汉字，`anchorMin 0.82`，`compressCalls=0`（模型本身已落在 300 汉字内，二次压缩未触发）。
- **真机检查单**：`qa/real-host-refine-0.37.mjs` 只接受 `--attach`，不自动拉起宿主；`classifyAttachFailure` 区分 `attach_unreachable` / `attach_timeout` / `attach_http_error`。`evaluateReleaseChecklist` 覆盖版本、previewMounted、expand/refine、同通道同模型、300 字上限、小节 + mustKeep、锚点 ≥80%、persisted 共 9 项。
- **验证**：`npm test` **264/264**、`test:policy` **17/17**；UI harness **156/0**（Edge 158 的 `color-mix` 序列化差异在测试侧归一，产品未改）；`results-store-check` 63/0；`release-check` 13/13；i18n 中英 343/343、dead 0；`section-titles-check` 1/1（58 个标题）；六组样式 12/12、4/4、16/16、2/2、3/3、3/3；fixture 双跑 3/3（anchorMin 0.91，压缩失败 0，增项涨幅 3.5% / 4.5% ≤10%）。
- **桌面回读**：0.37.0 已安装，`mount.json` version 0.37.0、previewRoute true、previewMounted true（`previewWaitMs` 约 0.5s）；`/state` version 0.37.0、active Kimi `kimi-k3`、hasApiKey true。
- **未通过的真机项**：真实 expand/refine 在桌面宿主落到 `local-template`（459 字、cap=false），原因是 Kimi 账号 `HTTP_429` suspended / insufficient balance（直连 402、宿主账号 MISSING_CREDENTIAL）；检查单 7/9，`qa/real-host-refine-0.37.json` 是失败证据。充值或换可用模型后，用 `node qa/real-host-refine-0.37.mjs --attach http://127.0.0.1:<webPort>` 复跑，不把失败当通过。


## 0.36.0 · refine 的评测覆盖：证明「按要求重生成」真的改了、且没弄丢约束（2026-11-30）

0.35 交付了 refine，但两个质量/执行评测脚本一次都没提过它——评测仍只跑「一句话 → 规格」。这是同类问题第三次（0.29 测错通道、0.33 测错模型，这次是漏了新链路）。本版给 refine 建了前后对照：同一份 expand 基线、三条指令，按指令类型分别判定。

- **三条用例**：`eval/spec-cases.json` 改为 `{cases, refine}`，12 条原用例逐字不动；refine 段共用一份 code 基线（唯一含「界面与体验」小节的场景），覆盖精简（更简洁，控制在 300 字内）、删段（去掉界面部分）、增项（加一条必须包含：每周五发版）。
- **`--flow refine`**：`qa/spec-quality.mjs` 新增流程开关；先跑一次 expand 拿基线，再逐条以 `stage:'refine'` + `constraintText=基线规格` + `text=指令` 重生成；记录前后 `chars / sectionsHit / todoCount / mustKeepHit`，输出对照表与 JSON。`--flow expand` 的 12 条判定不变。
- **分类型判定**：新增 `src/eval/refine.ts`。精简类：字数下降 ≥20% 且不超过上限 +10%；删段类：被删小节真的消失、其余小节全保留；增项类：新条目出现且原 `mustKeep` 100%；共同：`sectionsHit ≥ 0.8`、`todoCount ≤ 5`。`mustKeep` 从基线解析（小节标题 + 「必须包含」条目），不写常量。
- **文案修正（只改 refine system）**：基线首跑 2/3，543 字没照做 300 字上限。判为「指令没生效」而非「约束被删」；把上限写成最高优先级、按「上限 ÷ 小节数」给每节预算（300 字 → 33 字/节）、补「超限即失败 + 逐行累加自查」。复跑 320 字达标，3/3。
- **真机**：0.36.0 已在桌面宿主挂载（`mount.json` version 0.36.0、`previewMounted:true`；`/state` 回读 version 0.36.0、model kimi-k3、providers 1 条 active）。宿主内 refine 真跑需手动启动宿主：本机安全策略拦截 Electron 启动时调用的 `reg.exe`，改用 `node qa/real-host-refine-0.36.mjs --attach http://127.0.0.1:<port>`，结果记 `qa/real-host-refine-0.36.json`。
- **验证**：254 + 17 通过（新增 refine 判定与 mustKeep 解析两条）；UI harness 156/0；`results-store-check` 63/0；i18n 中英 343/343、dead 0；`release-check` 13/13；`section-titles-check` 1/1（58 个标题）；六组样式 12/12、4/4、16/16、2/2、3/3、3/3；refine 评测 3/3（基线 915 字 → 320 字，-65%，上限 320/330；删段后 6/6 小节保留；增项 +9.6% 且 mustKeep 7/7）。证据：`qa/refine-0.36.0-after3.json`、`qa/ui-qa-0.36.json`、`qa/gate-0.36.0.log`、`qa/COMPONENT-CHECK-0.36.0.md`。

## 0.35.0 · 按补充要求重生成：不满意就补一句，不用重打原文（2026-11-30）

0.34 解决了“撞限流先等再试”，但结果不够简洁或多了不需要的部分时，用户只能重新点一次扩写，或者手动改全文；重跑还会把当前已经调好的规格丢掉。本版在结果卡底部加一句“补充要求”，以当前规格为新基线重写一版，并把新旧版本都留在版本链里。

- **三段拼装**：`/rewrite` 与 `/rewrite/stream` 接受 `stage:'refine'`；`buildRewriteMessages` 单开 refine 分支，user 固定 `原文 → 当前规格 → 补充要求` 三段，缺任一段报 `refine_missing_input`，不复用 expand 拼装（否则 `constraintText` 非空时会把补充要求吞掉）。
- **保留约束**：refine system 明确“保留当前规格全部约束与小节，除补充要求明确要求删除”“输出完整替换版，不是增量补丁”“补充要求优先决定篇幅、详略与措辞”；要求更短时删重复与解释，不删约束；场景分支的 1b 改为按补充要求控制篇幅，不再按输入倍数补回。
- **结果卡入口**：结果正文下方一行 28px 输入框 + “按要求重生成”，placeholder 同时给“更简洁，控制在 300 字内 / 去掉界面部分”；空输入不提交，Enter 提交（输入法组合态不误触），复用流式请求，refine 期间照常显示增量、可取消；成功后新结果替换当前结果，输入框清空。
- **版本链**：refine 结果作为新版本入链，版本条目标“按要求重生成”，旧版本保留；恢复旧版本沿用 0.19 确认链，版本对象带 `sourceText`，恢复后仍可继续 refine。落盘新增一条 `stage:'expand'`、`intent` 不变、id 不复用原结果；本地版本链最多 5 条，按文本去重。
- **兜底**：全通道失败时 refine 的本地兜底返回当前规格，而不是拿一句补充要求生成泛化模板；落盘仍按 expand 记录，`partial` 不落盘。
- **验证**：252 + 17 通过（新增 refine 三段拼装 / 缺参 / 落盘三条）；UI harness 156/0（新增入口提交与版本恢复两条）；`results-store-check` 63/0；i18n 中英 343/343、dead 0（新增 6 个键）；`release-check` 13/13；`section-titles-check` 1/1（58 个标题）；六组样式 12/12、4/4、16/16、2/2、3/3、3/3；流式探针 8/8。证据：`qa/gate-0.35.0.log`、`qa/ui-qa-0.35.json`、`qa/COMPONENT-CHECK-0.35.0.md`。

## 0.34.0 · 运行时限流退避：先等再试，别一秒降模板（2026-11-30）

0.33 把 429 退避加进了评测脚本，产品运行时却没有：真实用户撞限流时，四级通道在一秒内依次失败，最后拿到 139 字模板。本版把退避搬进 `runRewriteChannels`，并把“等多久、等到什么时候、已经出字了还能不能重试”一次说清。

- **单通道重试**：同一条通道撞 `HTTP_429` / `HTTP_5xx` 才重试，最多 3 次；429 等 30s、5xx 等 2s。401 / 402 / 404 / `MODEL_NOT_FOUND` 直接换通道，不拿坏 key 反复撞墙。配置键 `retry.enabled=false` 可回 0.33 行为（失败立刻降级）。
- **总预算 180s**：单次仍 90s，但退避吃同一份预算；下一次等待会越过 deadline 时不再空等，直接按 `TIMEOUT` 收尾。预算耗尽后后续通道跳过，失败归因记“调用超时”，而不是最后一次 429。
- **流式边界**：已经给客户端发过正文就不再重试（避免拼出两段开头）；中断时保留已出文本，`done.payload` 带 `partial:true` / `partialCode`，结果卡标“内容可能不完整”，`persisted:false`，历史里不出现看不出缺口的半截正文。
- **退避可见**：新增 `phase:retry_wait`（`retryIn` / `attempt` / `max`）；客户端本地倒数“触发限流，3s 后重试（1/3）”，退避期间取消按钮立即可用，取消会打断 `sleepWithAbort` 的等待。
- **验证**：249 + 17 通过（新增 429 重试成功、401 不重试、预算耗尽 TIMEOUT、已出字 partial 四条）；UI harness 154/0（倒计时 3s→2s、partial 不写 RESULTS）；`results-store-check` 63/0；i18n 中英 337/337、dead 0；`release-check` 13/13；`section-titles-check` 1/1（58 个标题）；六组样式 12/12、4/4、16/16、2/2、3/3、3/3；流式探针 8/8。证据：`qa/gate-0.34.0.log`、`qa/ui-qa-0.34.json`、`qa/COMPONENT-CHECK-0.34.0.md`。

## 0.33.0 · 基线归属：评测测到正在用的模型（2026-11-30）

0.29 修过“评测测错通道”，这次是同一个错误换了位置：评测能跑 host / direct，却测不到用户真正在用的 `profile`（Kimi kimi-k3）。本版让评测读真实配置、报告写清模型与通道，并把“当前模型有没有基线”搬进诊断页。

- **评测支持 profile 通道**：`qa/spec-quality.mjs` / `qa/spec-exec.mjs` 新增 `--channel profile`，只读 `~/.dsh/prompt-enhancer/providers.json`，取 `activeId` 或 `--profile-id`；key 只在内存，不打印；跑前跑后比对文件 SHA256（`profileFileUnchanged`）。`auto` 顺序改为 host → profile → direct；profile 加载失败直接退出，不悄悄回落 direct。
- **报告记模型与通道**：两份报告 summary 新增 `provider / model / host / models / mixed / profileId / profileName`；执行报告另记 `temperature` 与 `maxTokens`。`--out` 同时写 `{summary,cases}`，行内也带 provider/model。
- **限流退避**：profile 失败最多 3 次尝试；`HTTP_429` 等 30s 再试。首轮 12 条里 9 条撞 429、原逻辑立刻重试又撞 429，全部落成本地模板；改成退避后 12/12 走真模型。
- **执行参数跟随真实调用**：profile 不传 `temperature`（kimi-k3 只接受 1，写死 0 会 400），`max_tokens=8000`（与插件一致，推理模型要先吃一截）。
- **真实基线**：kimi-k3（profile）质量 12/12、执行 6/6；kimi-k3.1-pro（direct，0.30.0）质量 11/12、执行 6/6。质量 P50 15.4s vs 35.4s，执行 P50 25.2s vs 15.4s。证据与差异说明见 `qa/baseline-kimi-k3.md`。
- **诊断页模型与基线**：`/state` 新增 `model` 块：当前配置的 `{provider,name,model}`、静态登记的最近基线、`match|mismatch|untested`、近 20 条 `expand` 的 P50/P90（样本 <5 不报分位）。诊断视图在「运行信息」后新增卡片显示当前模型 / 最近基线（带日期）/ 是否一致 / 近 20 次耗时；不一致时提示“当前模型无基线，质量结论不适用”。
- **验证**：245 + 17 通过；UI harness 152/0；`results-store-check` 63/0；i18n 中英 335/335、dead 0；`release-check` 13/13；`section-titles-check` 1/1（58 个标题）；六组样式 12/12、4/4、16/16、2/2、3/3、3/3；流式探针 8/8。证据：`qa/ui-qa-0.33.json`、`qa/spec-quality-profile-kimi-k3-0.33.0.json`、`qa/spec-exec-profile-kimi-k3-0.33.0.json`、`qa/COMPONENT-CHECK-0.33.0.md`。

## 0.32.0 · 流式反馈：先看到字，再等完（2026-11-27）

本版只改“等待体验”：改写请求走 `/rewrite/stream`，客户端边收边渲染纯文本增量；最终结果、失败归因、取消与落盘语义保持不变。

- **端点**：新增 `/prompt-enhancer/rewrite/stream`，NDJSON 事件 `open → phase(thinking|writing) → delta* → done`；首行立即 flush（`x-accel-buffering: no`），500ms 内收到 `open` 即视为支持；没有 `res.write` 的宿主返回 503 `stream_unavailable`。
- **同源结果**：`/rewrite` 与 `/rewrite/stream` 共用 `prepareRewrite` / `runRewriteChannels` / `finalizeRewrite`，`done.payload` 与普通响应逐字段一致（单测深度相等，剔除 `id` / `durationMs`）；只有第一个真正出字的通道拥有增量，后续降级通道不抢屏。
- **增量渲染**：`data-pe-stream-phase` 显示“思考中…” / “正在输出…” / “生成中…”；正文进 `pe-card pe-streaming` + `pe-rich pe-stream-body`，带 `▍` 光标，纯文本不跑分节；`done` 后覆盖为原分节卡。增量时贴底跟随，上滚 24px 停跟、回底恢复。
- **取消与失败**：取消保留已出增量，标“已取消（部分内容）”，不写 `error`、不落盘；无增量时沿用 3 秒取消提示。失败清空半截文本，走 0.31 错误/降级卡路径。
- **整版回退**：探不到心跳（`StreamUnavailable` / 500ms 超时）则中止流请求、换 controller 走 `/rewrite`，界面不报错；真机与 UI 断言各覆盖一次。
- **验证**：243 + 17 通过；UI harness 150/0（新增思考态、增量递增、整版回退 3 条，取消断言改为残稿语义）；`qa/stream-probe.mjs` 8/8（open 37–50ms、thinking ≈50ms、首段 ≈0.95s、总耗时 ≈2.4s）；`results-store-check` 63/0；六组样式门禁全绿；i18n 中英 325/325、dead 0；`release-check` 13/13。证据：`qa/ui-qa-0.32.json`、`qa/stream-probe-0.32.json`、`qa/COMPONENT-CHECK-0.32.0.md`。

## 0.31.0 · 通道全挂的可读归因与一键恢复（2026-11-27）

本版把“所有模型通道不可用 → 本地模板 + 一长串原始 JSON”改成用户能看懂、能自己恢复的降级体验；不改变改写骨架、结果存储和通道顺序。

- **结构化失败**：`/rewrite` 新增 `failure`，按 `balance | credential | rate_limit | auth | network | timeout | no_config | unknown` 归因；`channels` 逐项给 `{name, code, hint, detail}`，原始错误只进 `detail`。旧 `fallbackReason` 仍按实际尝试顺序 `join('；')`，逐字保留，新增 `NO_ACTIVE` 只进 `failure.channels`，不污染旧字段。
- **统一文案**：新增 `src/core/failure-text.ts`，`explainFailure(code, message)` 输出中文/英文短标签（主文案 ≤20 字）与动作（≤12 字）；覆盖 402 余额、401/403 鉴权、429 限流、MISSING_CREDENTIAL、NO_KEY、超时和网络失败。`/providers/test` 复用同一映射，客户端消费 `errorLabel` / `errorAction`，不再把原始 JSON 当主提示。
- **结果页降级卡**：`provider=local-template` 时渲染中性卡：主文案“本次为本地模板 · {原因}”，副文案“未调用模型”，主动作“启用 X”或“去模型设置”；原始 `fallbackReason` 收进“查看诊断详情”，主文案区不出现 `{"error`、`request_id`、`[{"id`。结果 meta 补来源 chip（本地模板 · 耗时）。
- **一键启用但不自动切换**：结果页拉 `/providers`，筛 `hasApiKey && id !== activeId`；只有用户点击“启用 X”才 `POST /providers/active`，成功提示“已启用 X，可重新生成”并清掉当前降级结果；失败保留原配置并提示“切换失败，当前配置未变”。不点击不产生切换请求。
- **诊断补两行**：`/state` 增加进程内 `lastRewrite` / `lastFailure`（不落盘、不带原文）；诊断视图显示“当前通道”和“最近一次失败”（格式 `balance · 直连 · HH:MM`），无失败显示“最近无失败”。
- **验证**：241 + 17 通过；UI harness 147/0（新增 3 条降级卡断言）；`results-store-check` 63/0；六组样式门禁全绿；i18n 中英 321/321、dead 0；`release-check` 13/13；`section-titles-check` 1/1（58 个标题）。证据：`qa/t9-test-all-031.log`、`qa/ui-qa-0.31.json`、`qa/t9-results-031.log`、`qa/t9-style-013-031.log` … `qa/t9-style-019-031.log`、`qa/t9-i18n-031.log`、`qa/COMPONENT-CHECK-0.31.0.md`。

## 0.30.0 · 交付形态与占位收敛（2026-11-27）

本版让规格被执行后能用：素材齐全给成品，素材不全给可填模板，缺原文给待素材说明；不再用 40 处占位凑成一篇稿子，也不再让翻译产出第二份规格。

- **三态形态**：`src/core/spec-schema.ts` 新增 `SpecForm = finished | template | needs-source`，`detectSpecForm(rawText, scene)` 按输入素材判定：translation 缺原文→待素材，writing / life 缺具体事项→模板，其余→成品；规格首行输出 `交付形态：成品 / 模板 / 待素材`，三态互斥。writing / life / translation 的 `deliverable` 改为「成品 + 降级规则」，并新增 `需要你提供` 段。
- **占位集中**：`src/core/rewrite.ts` 写入形态规则：模板只保留 3–6 个固定段落、每段至多一个占位、正文【待补充】≤6；缺项只能用 `【待补充：缺什么】`，不得写成 `{字段}` / `[字段]` / `【订单号】`，也不得编造订单号、金额、日期或人名。life / translation 的骨架补上 `交付` 段，明确「当前只给一段话术」或「当前只给≤150字待素材说明」，避免字段清单与成稿并存。
- **执行评测**：新增 `qa/spec-exec.mjs`，读 `spec-quality-*.json` 六条文本规格，逐条执行并计算 `formMatch` / `lengthFit` / `placeholderCount` / `density`；`pass = formMatch && lengthFit && placeholder ≤6 && density ≤2`。独立 state、跑前跑后比对 `results.jsonl`，支持 `--self-test` / `--json` / `--out` / `--specs`。旧规格基线 1/6（周报 741 字 / 37 占位），新规格最终 6/6：周报 506 字 / 6 占位、退款邮件 243 字 / 3 占位、生活话术 350 字 / 4 占位、供应商催办 358 字 / 4 占位、产品翻译 71 字待素材、合同翻译 86 字待素材。
- **质量对照**：DeepSeek direct 12/12（余额耗尽前最后一轮，`qa/spec-quality-direct-0.30.0.json`）；Kimi 3.1 11/12，唯一失败为 code-game 供应商超时回落本地模板，六条文本规格全部通过（`qa/spec-quality-kimi31-0.30.0.json`）。执行评测用 Kimi 3.1 跑 `qa/spec-quality-kimi31-0.30.0.json`，结果 `qa/spec-exec-0.30.0-kimi31-t2.json`。
- **验证**：239 + 17 通过；UI harness 144/0；`results-store-check` 63/0；六组样式门禁全绿；i18n 中英 310/310；`release-check` 13/13；`section-titles-check` 1/1（58 个场景标题）。证据见 `qa/t7-test-all.log`、`qa/ui-qa-0.30.json`、`qa/COMPONENT-CHECK-0.30.0.md`。

## 0.29.0 · 通道对齐与双通道质量对照（2026-11-27）

本版不改提示词骨架、UI 结构、结果存储与超时，只让评测测真实通道、给用例加字数下限，并依据同用例对照数据调整默认通道：

- **评测通道**：`qa/spec-quality.mjs` 新增 `--channel auto|host|direct` 与 `--port`，每条记录 `provider` / `model` / `durationMs`。`host` 模式请求已运行的桌面宿主，只发不带 `stage` 的 raw 请求，跑前跑后比对 `results.jsonl` 条数；找不到端口明确报“宿主未运行”，不静默回落 direct。
- **字数下限**：`eval/spec-cases.json` 按场景加 `minChars`（code 400 / analysis 350 / writing 300 / life 250 / translation 200 / research 350）；`casePass` 与 `qualityPass` 同步判定，报告增加 `charMin`、`charPassCount`。0.28 host 翻译合同 189 字样例按 200 下限判 fail，回放见 `qa/spec-quality-minchars-replay-0.29.0.json`。
- **双通道对照**：direct 12/12、P50 3.4s、P90 6.0s；host 10/12、P50 18.6s、P90 31.0s；host 两条失败均为待确认项超限（7 / 9），不是传输失败。完整表见 `qa/spec-quality-compare-0.29.0.md`。
- **默认顺序**：按数据改为 `own-key-first`（profile → secret → host → local）。`Config` 新增 `channelOrder`，配置键 `channel.order`；设 `host-first` 可复现 0.28 旧顺序。逐级降级保留，`fallbackReason` 仍按实际尝试顺序累积；切断 secret 后自动回 host。
- **翻译文案**：`translation` 交付物改为“一份可直接执行的翻译要求；若缺少待译内容，首句写『缺少待译内容，以下为翻译要求』，不要写『无法生成』”，英文分支同步；不改其他骨架。
- **验证**：237 + 17 通过；UI harness 144/0；`results-store-check` 63/0；六组样式门禁全绿；`css-dup` 0 重复；i18n 中英 310/310；`release-check` 13/13；`section-titles-check` 1/1。证据见 `qa/test-all-0290.log`、`qa/COMPONENT-CHECK-0.29.0.md`。

## 0.28.0 · 场景化规格骨架与产出质量基线（2026-11-27）

本版修正“写个周报却得到周报软件功能清单”的产出类型问题，不改流式、UI 结构、结果存储与 provider 配置：

- **场景骨架**：新增 `src/core/spec-schema.ts`，为 code / writing / analysis / life / translation / research 六类场景分别定义一句话交付物与 5–7 个小节；未命中回退 code。`buildRewriteMessages` 增加可选第 6 个参数 `scene`，`/rewrite` 传入 `detectScene(...)`；缺省参数仍保留 0.27.0 的逐字提示词，旧调用者不受影响。
- **提示词硬约束**：system 增加 `交付物` / `分段` 两行，并在规则 1 后写明“用户要的是${deliverable}；除非任务本身就是开发软件，否则不要输出界面、按钮、数据库、部署这类软件规格”；同时限制篇幅、要求首句给结论、避免复述输入，并把待确认项压到最多 3 条。
- **前端标题对齐**：`SECTION_TITLE_SET` 只增不删，补 `读者与用途`、`结构大纲`、`篇幅与语气`、`数据与接口`、`异常与边界` 等中英组合词；`splitSections` 判定逻辑未改，历史结果仍按旧标题分段。
- **质量基线**：新增 `eval/spec-cases.json`（6 场景 × 2）与 `qa/spec-quality.mjs`，支持 `--dry` / `--live` / `--json`；每次使用独立 `DSH_PROMPT_ENHANCER_STATE_DIR`。live 最终证据：12/12 用例成功，`sectionsHit` 最低 1.0，交付物类型 12/12 正确，`todoMax=5`，`echo=0`，长度比均值 2.93（2 条个体在 2–4 外侧，汇总达标），`providerFallbacks=0`；基线到修正的过程见 `qa/spec-quality-live-baseline.json`、`...after1/2/3.json` 与最终 `...0.28.0.json`。
- **验证**：235 + 17；UI harness 144/0（新增“新场景标题可折叠”“旧标题仍可折叠”两条）；`results-store-check` 63/0；六组样式门禁全绿；`css-dup` 368 条规则 0 重复；i18n 中英 310/310、dead 0、unsplit 0；`release-check` 13/13；`section-titles-check` 1/1。

## 0.27.0 · 取消语义与结果生命周期（2026-11-27）

本版不新增生成能力，只修请求生命周期、结果落盘和写入状态三处会让用户白花钱或产生脏数据的问题：

- **取消真的停上游**：`/rewrite` 在响应 `close` 且未正常结束时 abort 当前请求；`AbortSignal.any` 把客户端取消与各通道自己的 90 秒超时合并，上游流收到 abort 后停止产出。正常请求仍只在 `res.close` 后清理，不监听 `req.close`，避免 body 读完被误判。
- **取消不落盘、不回落模板**：新增 `CancelledError` / `RewriteTimeoutError`，用 `signal.reason` 区分“客户端取消”和“调用超时”。取消在本地模板兜底前、`appendResult` 前和 `json` 前都会再检查一次；取消直接返回，不写 `results.jsonl`、不返回半成品或本地模板。超时仍按原逻辑回退本地模板，文案保留“调用超时”，不会冒充取消。
- **取消反馈与错误分离**：第二段请求超过 3 秒后出现“取消生成”；取消后显示“已取消 · 用时 3.0 s”，3 秒淡出，状态点回 ready，不产生 `.pe-errorbar`。旧结果保留，页脚提示“上一次结果仍在上方”；没有旧结果时提示“本次没有生成结果”。取消不进入 error 通道，也不清空空态。
- **写入状态双向**：`POST /results/:id/applied` 接受 `{applied:boolean}`，空 body / 非法 body 仍按旧语义视为 `true`；撤销写入后显式发 `{applied:false}`，记录页徽标与详情同步变“未写入”，重启后仍保持。
- **列表按开始时间**：结果记录新增可选 `startedAt`，`/rewrite` 写入请求开始时间；列表按 `startedAt ?? at` 降序，排序后再 `slice(0, limit)`。旧记录没有 `startedAt` 时回退 `at`，不批量改写历史文件。
- **验证**：232 + 17；UI harness 142/0；`results-store-check` 63/0；六组样式门禁全绿；`css-dup` 368 条规则 0 重复；i18n 中英 310/310、dead 0、unsplit 0；取消探针对照见 `qa/cancel-probe-0260.log` 与 `qa/cancel-probe-0270.log`。

## 0.26.0 · 发布就绪与冷装验收（2026-11-27）

本版不改运行时逻辑与 UI，只做仓库卫生、安装文档去版本化和可交付性验收：

- **安装文档去版本化**：README 安装段先读取 `package.json` 的 `version` 生成 `VERSION`，桌面端、普通 profile 和源码安装都不再写死旧包名；补 GitHub `__OWNER__` / `<commit-sha>` 替换说明和 `prepare` 构建授权提示。
- **仓库卫生**：`.gitignore` 忽略 `qa/shots/`、`*.tgz`、`debug.log`、`style-backups/` 与 `.tmp-page/`；关键 5 张截图放 `docs/shots/`，其余本地证据留在工作区但不入库。
- **发布门禁**：新增 `qa/release-check.mjs`，检查 README 安装段、`files` 必需项、LICENSE、`dsh.bundle.patch`、`.gitignore` 和版本一致性。
- **冷装验收**：用干净 `pe-cold` profile 安装 0.26.0 包、启动、读取 `/prompt-enhancer/state`、卸载并检查残留；桌面端安装仍沿用原有 profile 记录，不把冷装结论外推到 Electron。
- **验证**：229 + 17；UI harness 140/0；`results-store-check` 60/0；六组样式门禁和 `css-dup` 0 重复；冷装证据见 `INSTALL-REPORT.md` 0.26.0 记录。

## 0.25.0 · 详情返回收口、恢复下沉与分节节奏（2026-11-27）

0.25 只改记录详情的结构、动作位置与渲染节奏，不改后端生成链路、`/results` 契约、存储格式和复制语义：

- **返回收口**：详情打开时不再保留全局「← 返回 / 记录」行；头部只留一个「← 记录」（英文为 `← History`），不再出现两个返回入口。Esc 仍按“先关详情、再关面板”两级处理；列表和其他子视图的返回结构不变。
- **动作重组**：详情头部只保留「复制全文」一个次级动作，把「查看分节 / 查看原文」segmented 并入同一行右侧，形成两个动作组；「恢复此结果」从头部移到底部固定条，成为详情唯一 primary。底部条位于正文滚动区之外，不覆盖正文，短详情不产生额外滚动。
- **分节节奏**：每个小节包在 `.pe-result-section`，标题与正文用 8px flex gap；相邻小节固定 12px 上间距，详情内 `.pe-rich-h` 统一 12px/600/主文字色，最后一组正文去掉多余下边距。规则只作用于 `.pe-result-detail`，主结果不变。
- **占位符**：历史详情先把 `extractTodos()` 与问题原文构造成 raw→label Map，再交给所有 `renderRich` 分支；旧记录、新记录和无标题退化记录都只显示 `【待补充：技术栈】` 这类标签，不再列候选；已答值和解析失败占位符保持原文。
- **兼容**：复制仍取原始 `text`，恢复仍走原有确认/撤销链；切换原文/分节只影响当前详情局部状态，不写存储。

### 结果详情怎么用

1. 打开「记录」，点任意结果卡片进入详情；详情里只有一个「← 记录」返回入口。
2. 需要核对原始换行时切「查看原文」，核对完切回「查看分节」。
3. 要带走全文点「复制全文」；要恢复到面板，滚到底部固定条点「恢复此结果」。恢复不会改聊天框。
4. 历史记录里的 `【待补充：…】` 只显示字段标签，候选选项只在决策队列出现。

- **验证**：229 + 17；UI harness 140/0（详情单返回、头部动作两组、底部恢复确认、12px 小节间距、新旧占位符标签、320 无溢出）；`results-store-check` 60/0；`style-013` 12/12、`015` 4/4、`016` 16/16、`017` 2/2、`018` 3/3、`019` 3/3；`css-dup` 367 条规则 0 重复；i18n 中英 307/307、dead 0。截图见 `qa/shots/v25-detail-sections.png`、`v25-detail-footer.png`、`v25-detail-320.png`、`v25-detail-old.png`、`v25-history-list.png`、`v25-diag.png`、`v25-ui-qa-140.png`。


## 0.24.0 · 结果详情：分节阅读与原文切换（2026-11-26）

0.24 只改记录详情渲染与详情局部状态，不改生成链路、`/results` 存储格式和列表检索：

- **默认分节**：详情复用主结果的 `splitSections()` + `renderRich()`，标题、段落、列表和 `【待补充】` 占位保持同一套字号、颜色与间距；详情首屏直接按小节阅读，不再把全文塞进一个 `<pre>`。没有可识别小节标题的旧记录退化为段落/列表渲染，不空屏、不报错。
- **头部动作**：返回、标题（阶段 · 意图 · 时间）和「复制全文」「恢复此结果」同处详情头部，动作在视口内可见；角色、模型、字数与写入状态收成一行次要信息。320 宽下标题可省略、时间不省略，按钮换行但不溢出。
- **原文切换**：默认「查看分节」，可切「查看原文」；原文使用 `<pre>`，保留换行与等宽字体，`max-height: 42vh` 内滚动，切回分节即移除。切换只影响当前详情，不写存储。
- **复制语义**：不论当前是分节还是原文，复制始终取原始 `text`，不会把渲染后的项目符号或省略内容写进剪贴板；恢复动作沿用 0.19 的确认与撤销链。
- **验证**：229 + 17；UI harness 136/0（新增默认分节无 pre、头部两个动作在视口、原文/分节可切换、标题含阶段与时间）；`results-store-check` 60/0；`style-013` 12/12、`015` 4/4、`016` 16/16、`017` 2/2、`018` 3/3、`019` 3/3；`css-dup` 357 条规则 0 重复；i18n 中英 307/307、dead 0。截图见 `qa/shots/v24-detail-sections.png`、`v24-detail-raw.png`、`v24-detail-old.png`、`v24-detail-320.png`。

### 结果详情怎么用

1. 打开「记录」，点任意结果卡片进入详情；默认按目标、范围、功能、验收等小节阅读。
2. 需要核对原始换行时切「查看原文」；核对完切回「查看分节」。
3. 要带走全文点「复制全文」，要恢复到面板点「恢复此结果」；恢复不会改聊天框。

## 0.23.0 · 记录页可检索（2026-11-26）

只改记录页渲染与 `/results` 查询参数，不改生成链路、存储格式（仅新增可选 `intent` 字段）与两段式流程：

- **正文搜索**：`GET /results` 支持 `q`（≥2 字，大小写不敏感子串匹配正文）、`stage`、`applied`、`since`，返回 `matched / total`；搜索在后端完成，列表仍不带正文。
- **筛选条**：搜索框 250ms 防抖；阶段（全部/约束/扩写）与写入状态（全部/已写入/未写入）即时生效；显示「找到 N 条」，有筛选时出现「清除筛选」。
- **条目结构化**：标题为「阶段 · 意图」（旧记录无 `intent` 时只显示阶段）；元信息收成一行；摘要剥离 `【执行边界】` 等模板前缀与行首符号，剥空回退原文。
- **日期分组**：今天 / 昨天 / 更早。
- **两种空态**：无记录仍是「去生成」；筛选无结果为「没有匹配的记录」+「清除筛选」，两者不混用。
- **兼容**：`results.jsonl` 仅新增可选 `intent`，旧记录照常读取；`/results` 新参数向后兼容。
- **验证**：229 + 17；UI harness 132/0（新增正文搜索命中、阶段+写入组合筛选、筛选无结果独立空态、清除恢复全量）；`results-store-check` 60/0（查询过滤与端点 matched/total）；`style-013` 12/12、`015` 4/4、`016` 16/16、`017` 2/2、`018` 3/3、`019` 3/3；`css-dup` 346 条规则 0 重复；i18n 中英 301/301、dead 0。

## 0.22.0 · 模型选择：拉取、搜索与手动输入（2026-11-26）

配置模型不再靠手打；保存前就能看到模型是否在账号可用列表里。只新增只读端点与表单控件，不改生成链路和 `providers.json` / `results.jsonl` 格式：

- **只读模型列表**：新增 `POST /prompt-enhancer/providers/models`，入参 `{id}` 或 `{baseURL, apiKey}`；请求 `${baseURL}/models`，超时 10 秒。返回 `{ok, items:[{id}], recommended, count, error?}`，最多 100 条；去重并过滤 `embedding / audio / whisper / tts / rerank` 等非对话模型。不返回 API Key、不落盘、不缓存。
- **错误可读**：401/403 提示 key 无效或没有权限；404 且返回 HTML 提示「这是网页不是 API 端点」并给出 `/v1` 示例；无 `/models` 提示手动填写；超时、网络错误分别给出可操作文案。
- **双模输入**：编辑已有配置或填写 key 后可点「拉取模型」；成功后模型字段变可搜索下拉（输入即过滤，默认选中推荐项），失败回退普通输入并显示原因；手动输入始终可用。无 key 时按钮禁用并提示「先填写 API key，再拉取模型」；切换配置或改 API 地址会清空上一次列表。
- **推荐规则**：已知服务默认优先（DeepSeek `deepseek-chat`、Kimi `kimi-k3`、OpenAI `gpt-4o-mini`），否则取列表首个非过滤项；快速开始的自动识别复用 `fetchModels`，不额外多发请求。
- **测试连接扩展**：`/providers/test` 并行探测 `/models` 与 chat 端点，成功时返回 `modelExists` 与 `modelCount`；模型不在列表时提示「该模型不在账号可见列表（共 N 个），仍可保存但可能调用失败」，用次要色显示，不阻断保存。列表拿不到时 `modelExists=null`，不误报模型不存在。
- **验证**：229 + 17（模型列表 200/401/404-HTML/404-无端点/超时、去重过滤、100 条上限、响应不含 key、modelExists true/false/null 均覆盖）；UI harness 128/0（新增无 key 禁用、可搜索下拉与推荐、失败回退、模型不存在提示四条）；`style-013` 12/12；`style-015` 4/4；`style-016` 16/16；`style-017` 2/2；`style-018` 3/3；`style-019` 3/3；`css-dup` 339 条规则 0 重复；i18n 中英 289/289、dead 0；`results-store-check` 43/0。截图见 `qa/shots/v22-no-key.png`、`v22-models-list.png`、`v22-models-fallback.png`、`v22-model-missing.png` 与 `v220-ui-qa-128-final.png`。

### 模型选择怎么用

1. 在配置页点「添加模型」→ 选常见服务或「手动配置」。
2. 填 API 地址与 API key；已有配置编辑时 key 留空会沿用已保存的 key。
3. 点「拉取模型」；成功后在输入框里输入关键字过滤，点选目标模型。列表拉不到就直接手填模型名。
4. 点「检查连接」可同时看到连通性、模型数量和模型是否在列表；模型不在列表只是提示，不会阻止保存。

API Key 只在请求期间读取，模型列表响应和日志都不包含 key；端点不写盘、不缓存。


## 0.21.0 · 配置页信息架构（2026-11-26）

只改配置页渲染、状态与前端排序，不改生成链路、`providers.json` / `results.jsonl` 格式和两段式流程：

- **入口主次**：有配置时右上主按钮为「添加模型」，打开快速开始；「手动配置」降为快速开始卡片内的文字链；无配置保持原空态与「快速开始」按钮。
- **卡片状态**：每张配置卡显示「检查连接」结果与时间（只记在本次客户端会话，重启回到「本次会话未检查」），以及由 `results.jsonl` 的 `provider + model + at` 推导的「上次使用」；无记录显示「—」，时间格式与记录页一致。
- **切换语义**：「不使用配置（由插件自动选择通道）」点击后先出现行内确认，说明下次改写走内置通道、不可用时回退本地模板；取消不发请求，确认后当前标记消失并 toast 提示。
- **排序**：当前使用置顶，其余按上次使用倒序，从未使用按 `createdAt` 倒序；只在前端排序，不改存储顺序；当前标记仍只有一个。
- **读取修正**：`sanitizeStore` 区分「缺字段」与「显式 null」；显式 `activeId: null` 保持“不使用配置”，不再被第一条配置覆盖。此修正不改变 `providers.json` 格式。
- **验证**：229 + 17；UI harness 124/0（新增主按钮、检查结果、切换确认、当前置顶四条；检查结果同时覆盖成功与失败）；`style-019` 3/3；`style-013` 12/12；`style-015` 4/4；`style-016` 16/16；`style-017` 2/2；`style-018` 3/3；`css-dup` 329 条规则 0 重复；i18n 中英 279/279、dead 0；`results-store-check` 43/0。截图见 `qa/shots/v21-providers-*.png` 与 `v210-ui-qa-124-final.png`。


## 0.20.1 · 挂载诊断与失败可重试（2026-11-26）

只改宿主挂载可靠性、诊断字段与 dock 失败态，不改生成链路、存储格式和两段式流程：

- **120s 退避窗口**：预览路由从固定 500ms × 60 次改为「前 10s 每 500ms，之后 1s → 2s → 4s 封顶」，总窗口 120s；每次 tick 都真正尝试挂载，成功立即停表，定时器继续 `unref`，不新增常驻轮询。
- **四个诊断字段**：`mount.json` 新增 `previewMounted / previewReason / previewWaitMs / previewTries`；成功时也写 `previewWaitMs`，`previewReason` 保留最后一次失败原因，不因后续成功清空。`previewTries` 含首次尝试。
- **失败留证据**：`command` 或 `preStep` 已就绪的桌面宿主，若 120s 内 webServer 始终未出现，`reasons` 写入 `preview: webServer 120s 内未就绪`；headless（两者均不可用）仍不写 preview 原因。
- **手动重试**：新增 `POST /prompt-enhancer/mount-retry` 桥接路由，已挂载时直接返回、不重复注册；dock 在接口 404 时显示「接口未就绪」，右侧按钮变「重试」，抽屉空态提示「接口未就绪，可重试」。失败不弹错误堆栈，文案不含 `previewRoute` 等内部字段名。
- **自检**：`qa/mount-check.mjs` 连续 3 次冷启动输出 `previewMounted / previewWaitMs / previewTries`，并用假计时器验证 45s 晚就绪可挂载、120s 未就绪按桌面/headless 分别落盘。实测冷启动分布：1.027s / 2.043s / 3.060s（注入延迟 1s / 2s / 3s），45s 场景在 46.0s 挂上，120s 场景 71 次尝试后失败。
- **验证**：229 + 17；UI harness 120/0；`style-019` 3/3；`style-013` 12/12；`style-015` 4/4；`style-016` 16/16；`style-017` 2/2；`style-018` 3/3；`css-dup` 323 条规则 0 重复；i18n 中英 272/272、dead 0；`results-store-check` 43/0；失败态手动重试实测 `retryCalls=1`、恢复 ready 且无 errorbar。截图见 `qa/shots/v201-*.png`。


## 0.20.0 · 改写结果落盘与跨会话恢复（2026-11-26）

新增本地结果存储、`/results` 读取端点与记录页分区；两段式生成流程、宿主接口与已有 `/history` 语义不变：

- **结果落盘**：每次成功生成约束或扩写后，追加一条记录到 `~/.dsh/prompt-enhancer/results.jsonl`；字段为 `id / at / stage / provider / model / durationMs / chars / text / applied / truncated?`。最多保留 50 条，单条正文超过 16KB 时按 UTF-8 字节截断并标记 `truncated`，`chars` 仍保留截断前字数。
- **读取容错**：坏行和半行跳过，不阻塞列表；写盘失败只记 `console.warn`，`/constraints` / `/rewrite` 仍返回成功并在响应里带 `persisted: false`，不影响本次生成。
- **端点**：`GET /prompt-enhancer/results?limit=`（默认 20，最多 50，列表不含正文）、`GET /prompt-enhancer/results/:id`（单条全文，未知 id 404）、`DELETE /prompt-enhancer/results`（清空）。另用 `POST /results/:id/applied` 同步「是否写入过聊天框」。
- **记录页两段**：上方「改写结果」列持久记录，显示时间、阶段、通道、模型、字数、是否写入过；点击进详情，不直接恢复。下方「预览记录」保留原 `/history` 列表与语义。两段各有独立空态与「去生成」。
- **详情与恢复**：详情展示全文、元信息与截断提示；「恢复此结果」沿用 0.19 的确认与撤销，只改面板，不调用 `setDraft`；恢复后卡头与头部状态都按原阶段显示「约束结果」或「扩写后的需求 / 扩写完成」，并标「历史结果 · MM-DD HH:MM」，与「历史版本」「旧文本结果」分开。
- **清空**：底部「清空记录」需二次确认；只删除 `results.jsonl`，不动 `stats.json` / `providers.json`，清空后列表归零且不静默重建。
- **验证**：229 + 17；UI harness 120/0（新增结果列表、重载可读、恢复正文一致、清空二次确认四条）；`style-019` 3/3；`style-013` 12/12；`style-015` 4/4；`style-016` 16/16；`style-017` 2/2；`style-018` 3/3；`css-dup` 323 条规则 0 重复；i18n 中英 268/268、dead 0；存储/端点专项检查 43/0。截图见 `qa/shots/v20-*.png`。

### 结果文件与隐私

- 路径：`~/.dsh/prompt-enhancer/results.jsonl`（Windows 为 `C:\Users\<用户名>\.dsh\prompt-enhancer\results.jsonl`），与 `providers.json`、`stats.json` 同目录。
- 内容：只存生成结果正文和生成元信息；不存输入原文、不存 API Key、不存请求头。文件仅本机可读。
- 上限：最多 50 条，单条正文 16KB；超出后滚动删除最旧记录。
- 清空：记录页底部「清空记录」，确认后删除整个 `results.jsonl`；也可在插件关闭时手动删除该文件。清空不会影响配置与统计文件。


## 0.19.0 · 编辑不丢、恢复可退、标识可信（2026-11-26）

只改客户端交互守卫、局部渲染与测试，不改接口、数据字段、组件层级与两段式流程：

- **编辑守卫**：编辑中切页签、关抽屉、切来源或点历史记录，统一出现行内「放弃修改？」确认；不再使用 `window.confirm`。「继续编辑」留在原地，`Esc` 优先取消编辑，`Ctrl/⌘+Enter` 在编辑框内优先保存。
- **保存态与未保存分离**：卡头 `pe-dirty` 只表示「未保存」，保存成功后 `pe-edited` 常驻「已修改」，两者不再共用 `rewriteDirty`。
- **历史恢复**：点击版本先显示确认条，明确该版本时间与通道；恢复只改面板内容，不调用 `inputActions.setDraft`，已写入聊天框的文本保持不变，`applied` 复位、写入按钮恢复可用。
- **恢复可撤销**：恢复后 toast 提供「撤销恢复」，保留一次快照；再次恢复覆盖快照，5 秒后失效。卡头显示「历史版本 · HH:MM」，与「旧文本结果」分开。
- **时间戳修复**：13 位毫秒时间戳不再按字符串解析，历史版本列表不再出现 `1795661506505` 这类裸数字。
- **验证**：229 + 17；UI harness 116/0（新增编辑守卫、已修改常驻、恢复确认与撤销、恢复不改聊天框四条）；`style-019` 3/3；`style-013` 12/12；`style-015` 4/4；`style-016` 16/16；`style-017` 2/2；`style-018` 3/3；`css-dup` 316 条规则 0 重复；i18n 中英 247/247、dead 0。截图见 `qa/shots/v19-*.png`。


## 0.18.0 · 模型配置、记录、状态纳入同一设计体系（2026-11-26）

只改客户端渲染、样式 token 引用与测试，不改接口、数据字段与后端行为：

- **样式收口**：规则内 12 处 `--dsw-alias-*` 直引全部改用已有 `--pe-*` 语义 token；保留 `--pe-accent` 的宿主品牌色兜底定义，焦点环与链接仍走 `--pe-accent`。
- **状态页**：新增状态结论（运行正常 / 降级中）与原因，显示「数据更新于 HH:MM:SS」，刷新复用现有 `/state` GET 且不清零统计；正文拆为运行信息、调用统计、跳过分布三组。
- **记录页**：空态改为统一 `.pe-empty` 组件并提供「去生成」出口；历史元信息区分意图、档位、已注入 / 已跳过，改写版本行标记「改写」，旧数据缺字段显示 `—`。
- **配置页**：空态与列表统一组件；有配置时列表优先，「快速开始」折叠为一行入口并可展开 / 收起；三处裸红字改为 `.pe-errorbar` + `role="alert"`，保存失败就在表单内提示。顺带修复表单字段纵向 flex 把单行输入撑到 140px 的问题，输入高度恢复 28px。
- **验证**：229 + 17；UI harness 112/0（新增状态刷新、记录空态、配置错误 + 快速开始、三个子视图 320 无溢出）；`style-018` 3/3；`style-013` 12/12；`style-015` 4/4；`style-016` 16/16；`style-017` 2/2；`css-dup` 306 条规则 0 重复；i18n 中英 235/235、dead 0。子视图与亮暗截图见 `qa/shots/v18-*.png`。


## 0.17.0 · 状态与动作的单一真相（2026-11-25）

只动渲染条件、动作位置与权重，不改接口、数据字段与组件层级：

- **唯一状态判定**：渲染层新增 `viewState`，固定顺序 `error > busy > stale > ready > empty > idle`；`stale` / `rewriteStale` 与 `busy` / `rewriting` 按页签合并；根节点写入 `data-pe-state`，供 QA 与截图核验。
- **过期态只留两处**：删除正文「文本已变更…」提示，`stale` 不再写入错误通道；卡头保留「旧文本结果 · HH:MM」，页脚只留「结果基于旧文本」。过期与失败同时发生时错误条为主表达，卡头仍保留旧文本标记。
- **过期主动作唯一**：页脚「重新生成」改 primary，「复制上次结果」保持 secondary；notice 控制行在 stale / error 时隐藏生成按钮。卡头移除「生成扩写」，只留「编辑结果」；ready 页脚补 ghost「生成扩写」，重生成路径不丢。
- **错误与空态互斥**：两个页签的空态都改为读 `viewState`，失败无结果时 `.pe-empty-title` 为 0；错误页脚只说「未生成」，重试只在错误条内保留 1 个。顺带修掉「有基线未扩写」时缺失的空态标题，现为唯一「还没有扩写结果」。
- **busy 去重**：头部只留状态点，控制行按钮保持「生成约束」并禁用，页脚只留唯一可见「生成中…」；live region 继续播报进度。
- **320 卡头**：卡头不换行、`overflow:hidden`，标题与标记可省略，动作按钮不收缩，窄屏不横向溢出。
- **验证**：229 + 17；UI harness 108/0（新增过期态文案 ≤2、primary 唯一、失败无空态、卡头动作 = 1、过期 + 失败组合、有基线未扩写空态）；`style-017` 2/2；`style-013` 12/12；`style-015` 4/4；`style-016` 16/16；`css-dup` 292 条规则 0 重复；i18n 中英 219/219、dead 0。六态截图 `qa/shots/v17-state-*.png`。


## 0.16.1 · 决策条吸顶不再透字（2026-11-25）

只改 `.pe-reviewbar` 的吸顶定位与底色，不动接口、数据字段、DOM 结构与交互：

- **根因**：决策条是 `position: sticky`，但背景沿用了 0.14 的 `transparent`；滚动时下方的「决策队列」组标题与「阻塞执行」分组会从透明条背后透上来，与「需要你确认 5 项 · 2 项阻塞」叠字。
- **修复**：背景改为 `var(--pe-surface-1)`，与抽屉内容区同色；吸顶位置改为 `top: calc(-1 * var(--pe-space-4))`，贴住 `.pe-body` 的内容顶边，把上方 16px 内边距里的残留文字也一并挡掉。
- **防线**：`qa/style-016-check.mjs` 新增「决策条吸顶背景不透明」「决策条吸顶贴住内容顶」两条静态断言，15 → 16；`qa/ui-qa.js` 新增 computed background 断言，101 → 102。
- **验证**：229 + 17；UI harness 102/0（新增断言实测 `rgb(251, 251, 252)`）；`style-016` 16/16；`style-013` 12/12；`style-015` 4/4；`css-dup` 288 条规则 0 重复；i18n 中英 219/219。修复后滚动截图 `qa/shots/v16.1-review-sticky-final.png`，全页 102/0 截图 `qa/shots/v16.1-ui-qa-102-final.png`。

## 0.16 系列 · 错误态就地可见与信息去重（2026-11-25）

只动渲染顺序、条件显隐与文案映射，不改接口、数据字段、组件层级与成功态 DOM 顺序：

- **错误就地出现**：`追加约束` 页的错误条从 `.pe-body` 末尾移到 `pe-controls` 之后、插入位置条之前；`扩写结果` 页放在正文与页脚之间的 `pe-error-shelf`，始终贴近生成按钮。失败后只滚一次，实测错误条距触发按钮 16px，视口内可见。
- **错误说人话**：新增 9 类错误映射（超时 / 凭据缺失 / 鉴权 / 限流 / 余额 / 地址 / 网络 / 空响应 / 未知），主文案为 ≤20 字中文短句；原始 `message` 只放在「详情」折叠里，主文案不再出现 `network` / `ECONN` / `Abort` / `Error:` 片段。
- **失败动作唯一**：错误条内只保留 1 个「重新生成」；失败且无结果时页脚只留状态文案，复制 0、反馈行 0；保留旧结果时复制改为「复制上次结果」，页脚不再出现第二个重试入口。
- **旧结果有标识**：失败保留旧结果时卡头显示「上次结果 · HH:MM」，文本已变更时显示「旧文本结果 · HH:MM」，meta 的「校验通过」改为「校验通过（上次）」；时间取本地时区 24 小时制，成功态不出现标识。
- **决策队列去重**：队列头去掉「已确认 X/N」，只保留汇总条的「需要你确认 N 项 · M 项阻塞」和右侧单一进度；「全部采用默认」只在默认可采用分组保留 1 处；页脚只说下一步动作，不再复述数字。
- **占位 chip 截断**：未答占位符只渲染 `【待补充：技术栈】` 形式的标签，候选选项只出现在决策队列；答完后显示实值，历史记录找不到 label 时回退原文，不报错。
- **验证**：229 + 17；UI harness 101/0（新增 5 条：错误就地与 240px 距离、主文案不含原始异常且详情可查、失败无结果出口唯一、同组计数 ≤2、未答 chip 不含候选）；新增 `qa/style-016-check.mjs` 14/14；`style-013` 12/12；`style-015` 4/4；`css-dup` 288 条规则 0 重复；i18n 中英 219/219、dead 0、unsplit 0。截图见 `qa/shots/v16-*.png`。

## 0.15.0 · 按钮收口与 i18n 清账（2026-11-25）

只动样式实现、i18n 表与检查器，不改接口、数据字段、组件层级与交互流程：

- **i18n 检查器先修**：旧版只扫 `t('key')`，把 `reasonLabel` / `tierReasonLabel` / `INTENT_KEYS` 三张映射的 24 个间接键误报为未引用；新版扫描文案表外的全部字符串字面量，并单独输出直接引用 / 间接引用 / 真死键 / 需拆分同值组。
- **真死键 31 → 0**：删除 31 个只在表内出现的键；同时去掉 `back`、`cancel` 各一条重复定义。中英从 236 条降到 203 条（唯一键 203/203）。计划基线写的 205 含这 2 条重复定义，按唯一键清账后为 203。
- **同值键按语义拆开**：`sourceCollapse` →「收起原文」、`reviewHide` →「收起队列」、`editResult` →「编辑结果」、`status` →「运行状态」并用于诊断浮层标题；`hideRaw` →「收起插入原文」、`downgradeShort` →「输入过短」。删除的死键顺带消掉 2 组，最终白名单外同值组 0。
- **白名单 3 组**：保存、取消、生成中三组通用动作词共用，逐条写明理由；没有把 allowlist 当垃圾桶。
- **主操作视觉唯一**：「生成约束」从 `.pe-btn-secondary.is-accent` 改为 `.pe-btn-primary`；删除 `is-accent` 的默认、hover、disabled 三条规则，静态引用 0。按钮高度仍为 28px，默认/悬停/禁用三态截图见 `qa/shots/v15-btn-*.png`。
- **验证**：229 + 17；UI harness 96/0（新增「两个主操作视觉一致」，computed background 均 `rgb(23, 23, 26)`）；`style-013-check` 12/12；新增 `style-015-check` 4/4；`css-dup` 284 条规则 0 重复；`qa/shots/v15-ui-qa-135.png` 可见 0 failed / 96 checks。

## 0.14.1 · 写入撤销链修复（2026-11-25）

只修复「写入聊天框」的撤销语义，不动生成、接口、数据字段与视觉骨架：

- **连续写入保留首次基线**：先写约束、再写扩写时，再点一次「撤销写入」仍回到本轮第一次写入前的输入，而不是回到中间那段约束稿。
- **撤销入口不再 6 秒抢跑**：去掉倒计时；撤销按钮保留到用户撤销，或下一次重开抽屉时输入框已与写入值不一致。
- **重开抽屉按实际输入判断**：重开时输入框仍是上一轮写入结果就保留撤销；已被手动改写或发送清空，旧撤销快照不再出现。
- **验证**：UI harness 95/0，新增连续写入、超过 6 秒仍可撤销、单次撤销回原文三条断言；`qa/shots/v13-ui-qa-134-bottom.png` 可见 0 failed / 95 checks。

## 0.14.0 · 标题层级、边框层数与文本域手感（2026-11-24）

在 0.13.1 之上只改计划内局部样式、命名与交互，不动 token、接口与数据字段：

- **三条新断言先行**：UI harness 先补文案唯一性、首屏效率（结果正文 ≤ 视口 30%）、主操作权重三条断言，总数 88 → 91；三条均曾用改前代码独立报红。
- **结果分节标题升一级**：`.pe-rich-h` 由 11px 次要色改为 12px `--pe-text-1`，去掉中文 `letter-spacing`，上间距加 4px；只动结果区分节标题，不碰折叠头。
- **卡内边框降层**：`.pe-reviewbar` 与 `.pe-review` 从实底四边框改为透明底 + 顶部 1px 发丝线、圆角 0；`.pe-q-opt` 改 `surface-2` 底、1px 透明边框，hover 才描边；推荐态用 `accent-weak` 底 + `accent-text` 字，选中仍靠底色与文字双标识。
- **动作命名收敛**：分段项「扩写需求 → 扩写结果」，按钮「生成扩写」，续作提示「点「生成扩写」继续」，头部状态「扩写完成」；结果卡标题仍为「扩写后的需求」；屏内「扩写需求」0 次，「详细」只留卡内 meta 1 处。
- **文本域手感**：默认高度 200 → 84px（3 行），左下拖拽区间仍为 72–480px；手柄移到右下角 18×18 透明命中区，10×10 斜纹 grip 默认隐藏，hover / 键盘聚焦 / 拖动才出现；保留高度记忆、方向键 / Home / End 与双击复位。
- **首屏效率**：生成完成后按结果卡头的可视位置自动滚动一次，把第一个分节标题带到视口 27%；同时保证卡头至少留 8px，不把结果卡裁出可视区；同一段文本只滚一次。
- **主操作权重**：页脚主按钮改 `accent` 深色填充 + 同色边框 + 白字，hover 再压深；亮暗六组背景均不等于 `surface-0`，白字对比度约 6:1。
- **焦点环收口**：`ui-shot` 在页签切换与延迟渲染后统一 blur `.pe-body`，空态、hover、结果态截图中不再出现整块蓝色程序化焦点外框。
- **验证**：229 + 17；UI harness 91/0；`style-013-check` 12/12；`css-dup` 287 条规则 0 重复；首屏效率 320 / 480 29.8%、560 27.9%（亮暗一致）；320/480/560 + 亮暗截图见 `qa/shots/v12-empty-*.png`、`v12-expand-*.png`、`v12-review-*.png`。

## 0.13.1 · 空态、文案与折叠（2026-11-24）

只动渲染与文案，不改 token、接口与数据字段：

- **空态孤字**：`stageEmptySub` 压到「生成约束，查看边界与规范」（12 字），560 宽真实抽屉不再出现单字尾行；英文改为 `Generate constraints to view boundaries and specs`，320 宽两行且无单字行。
- **空态页脚隐藏**：无结果时不再渲染「点「生成约束」后可查看追加内容」，避免与空态说明重复引导；有结果后页脚只讲下一步动作。
- **文案去重**：删除 `stageTwoReady`、`rewriteStart`、`emptySub`、`stageTwoEmptySub`、`emptyTitle`；`stageTwoNeedBase` 只留空态一处；新增 `nextFull` 与 `baseMissing`。中英 key 235/235 对齐。
- **生成后折叠原文**：有结果且用户未手动拖高时，textarea 收为 28px 摘要「原文 N 字 · 展开」；展开恢复 `pe.sourceHeight`，折叠/展开用 `useLayoutEffect` 保持 `body.scrollTop`。
- **扩写需求移位**：第二段「扩写需求」从控制行移出；无扩写结果时在页脚渲染主按钮，已有结果时在结果卡头渲染重新生成。所有生成按钮带 `data-pe-action`，断言不再依赖文案。
- **手动高度优先**：拖到 280px 后生成不自动折叠，`pe.sourceHeight=280` 保持不变。
- **验证**：229 + 17；UI harness 88/0；`qa/style-013-check.mjs` 12/12；`qa/css-dup.mjs` 287 条规则 0 重复；320/480/560 与暗色截图 `qa/shots/v11-empty-*.png`、`v11-fold-*.png`。

## 0.13.0 · 样式归一与视觉节奏（2026-11-24）

只改样式层，不改 DOM、props、状态、接口与文案：

- **STYLE 收敛为 token → 基础 → 组件 → 视图 → 响应式**：45,685 字符、285 条规则、0 个重复选择器；删除 44 个零引用类；`.pe-drawer` 基础规则 8 → 1，`.pe-head` 5 → 1，`.pe-foot` 3 → 1。
- **token 单点定义**：亮色 96 个 token 各 1 处；暗色不再复制整套变量，改用 `light-dark()` + `color-scheme` 一次表达，同时兼容系统暗色与 `data-pe-theme` 显式切换。
- **4 档字号 / 4 档圆角 / 4px 间距网格**：11/12/13/15、2/6/8/999、2/4/8/12/16/24；控件统一 24/28/32，分段轨道 28、项 24、头部 Row2 32、菜单 top 48。
- **宿主 box-sizing 兜底**：在 `.pe-root` 与 `.pe-overlay` 内补 `box-sizing: border-box`；宿主没有全局 reset 时，分段轨道也不会从 28px 被边框撑到 30px。
- **收紧层级**：卡片 padding 12、内容 gap 16、页脚 12/16、空态 min 200、编辑区 min 160；主按钮统一 `--pe-ink`，品牌色只留焦点环与链接。
- **对比度**：元信息 `--pe-text-3` 由 `#77777f` 调到 `#71717a`，在 `--pe-surface-1` 上 4.67:1，满足 11px 正文不放宽的 4.5:1 验收。
- **验证**：229 项插件测试 + 17 项数据合规；UI harness 88/0；`qa/style-013-check.mjs` 12/12；`qa/css-dup.mjs` 285 条规则 0 重复；320/480/560 无横向溢出，页脚实心主按钮 ≤ 1；320/480/560 与暗色截图见 `qa/shots/v9b-*.png`；真实宿主 0.13.0 见 `qa/shots/v10-real-empty-560.png`。

## 0.12.2 · 修复 Kimi K3 扩写超时（2026-11-20）

真机截图显示 Kimi 后台仍有余额，但扩写仍降级到本地模板。排查确认不是额度问题，而是 Kimi K3 默认 `reasoning_effort=max` 的长思考撞上插件 20 秒硬超时：

- **K3 显式降到 low 思考**：仅对 `kimi-k3` / `kimi-k3.1-pro`（Moonshot / Kimi 官方端点）在请求体加 `reasoning_effort: "low"`；其他 OpenAI 兼容服务不携带该字段，避免被拒。
- **扩写超时 20s → 90s**：同一段 81 字需求 + 约束，K3 在 low 下实测约 37 秒返回；20 秒只适合连通性探针，放在真实扩写上必然 abort。
- **超时错误可读化**：`AbortError` 不再原样显示 `This operation was aborted`，改为「调用超时（90 秒未返回）」；配置测试仍保留 15 秒探针超时。
- **验证**：229 项插件测试 + 17 项数据合规；新增 Kimi K3 请求体断言（`reasoning_effort=low`、`stream=false`）与非 Kimi 服务不携带该字段的断言；真实 `/rewrite stage=expand` 由 Kimi 在 `21398ms` 返回 1648 字，`provider=profile`，无 `fallbackReason`。

## 0.12.1 · 三处真机交互返修（2026-11-20）

三张真机截图分别指出：抽屉左缘把手太抢眼、原文框不能调高、已有 6 条约束时「扩写需求」却点不动。这一版只修交互，不改两段式契约：

- **把手默认隐藏**：16px 命中区和 `col-resize` 光标保留；3px 导轨与 18×46 `↔` 胶囊默认 `opacity:0`，鼠标移到抽屉左缘、键盘聚焦或拖动时才出现，触屏无悬停时仍常驻。
- **原文框可拖拽调高**：textarea 下方新增 18px 高度手柄；拖动范围 72–480px（随窗口高度收缩到 56vh），支持方向键 / Home / End、双击复位，高度落 `localStorage`。原自动增高逻辑删除，避免拖拽后被内容重新撑开。
- **修复「扩写需求」误禁用**：第一段成功时记录原文与组合文本两条合法基线；用户把 `composedText` 回填/读到原文框不再判为过期。真正改写原文仍会标记过期，第二页签仍服从「无基线禁用、基座过期禁写入」。修复点在 `isNoticeBasis` 与 `noticeBasisRef`，没有删除安全守卫。
- **验证**：228 项插件测试 + 17 项数据合规 + 88 项浏览器断言；新增默认隐藏 / 拖动显现 / 松手隐藏、原文框拖动 / 键盘 / 落盘 / 复位、组合文本回填不误报过期等回归项。

## 0.12.0 · 显式两段式与可拖拽抽屉（2026-11-20）

真机截图这次暴露的是信息架构问题：打开面板就自动出结果、`输出详略` 没有可感知价值、两个页签职责重叠。这一版把生成改成纯显式，并把两个页签拆成有前后依赖的两段：

- **取消所有隐式生成**：打开面板、切页签、切来源、改文本、改档位都不再请求；唯一入口是「生成约束 / 扩写需求」按钮或 `Ctrl/⌘+Enter`。测试用请求计数锁死这条合同。
- **固定详细输出**：前端删除「输出详略」选择器，`tier` 固定为 `deep`；后端保留 `tier` 作为内部守卫与降级概念，但不再要求用户选择。界面只展示「详细」。
- **第一段只补边界 / 约束 / 规范**：新增 `POST /prompt-enhancer/constraints` 与 `src/core/constraints.ts`，固定产出「约束块 + 【原任务】 + 原文」的 `composedText`；即使输入很短也会返回通用边界，不会“点生成什么都没有”。
- **第二段必须基于第一段**：`/rewrite` 新增 `stage='expand'`、`sourceText`、`constraintText`；扩写提示明确要求保留全部约束、不得删减或放宽，只扩写原任务的内容需求。第二页签没有第一段结果时按钮禁用，基线过期时禁止写入并提示重新生成。
- **页签重命名与职责说明**：`追加约束 / 扩写需求`，按钮为 `生成约束 / 扩写需求`；第一页签提供「组合后提示词」卡片，页脚写入的是完整组合文本，而不是只写约束列表。
- **抽屉宽度手柄可发现、可拖动**：`520px` 以下才切底部抽屉，`560px` 仍保留右侧抽屉；左缘 16px 命中区 + 3px 导轨 + `↔` 高对比把手（0.12.1 起默认隐藏，悬停边界/聚焦/拖动才出现）；指针事件挂到 `window`，拖出命中区也不会断；支持双击复位、Home/End 与方向键调宽，宽度落 `localStorage`。
- **验证**：228 项插件测试 + 17 项数据合规 + 77 项浏览器断言；560 / 320 / 暗色、显式生成、无基线禁用、基线过期、组合写入、跨区拖动、键盘调宽与横向溢出逐项核对。

## 0.11.0 · 可判断的决策队列（2026-11-20）

真机截图暴露的不是“再换一套皮”，而是三件正确性问题：意图判错、档位说错、待确认项把结果挤出首屏。这一版把待确认从“前端正则猜字符串”升级为服务端结构化问题：

- **意图对齐**：`classify.ts` 增加“做 / 开发 / 生成 + 游戏 / 网页 / 应用 / 脚本”的建造型规则；`帮我做一个贪吃蛇小游戏` 现在判为「开发」，与 `scene=game` 一致，不再落到「通用问答」。
- **档位单一来源**：`/rewrite` 读取请求里的 `tier`，返回 `tierMeta { requested, applied, downgrades }`；客户端头部读本次结果而不是上一次 `notice.appliedTier`。请求详尽但实际标准时，界面显示 `详尽 → 标准` 与降档原因。
- **服务端问题模型**：新增 `src/core/questions.ts`，输出 `questions / assumptions`；同一主题合并、`其他` 不从候选里伪造、布尔题只给是/否、配色/主题降为文本题；真实贪吃蛇样例从 11 项收敛到 3 项（均可采用默认），爬虫样例 3 项（2 项阻塞）；UI fixture 保持 5 项（2 阻塞 + 3 可默认）。
- **结果优先**：待确认收成 38px 细条「需要你确认 5 项 · 2 项阻塞」，默认不展开；展开后只列阻塞项，可默认项折叠并提供「全部采用默认」，不再用问题墙挡住「目标 / 功能」。
- **决策队列**：支持短候选、布尔、文本输入、`其他` 自由输入；答完即时回填，规格正文无 `【待补充】`；未答完允许写入，但页脚与主按钮进入警告态。
- **细节修复**：`内置通道 · 模型未报告 · 325 ms` 补齐单位与模型缺失；本地模板的 `]` 收尾统一为 `】`，旧结果仍可回退解析。
- **验证**：222 项插件测试 + 89 项浏览器断言；560 / 320 / 暗色、折叠与展开、候选/其他/默认、320 标题不截断、写入回填逐项核对。真实桌面端已加载 0.11.0，`/prompt-enhancer/state` 返回 `0.11.0`，`/rewrite` 返回 `schemaVersion:2`、`intent=code_change`、`tierMeta=deep→standard`、问题 3 项。

## 0.10.0 · 可审阅的增强结果（2026-11-19）

用户拿到真机截图后给的判断是「不够专业、不够完善」。这一版不再换皮，改的是信息架构与结果能力：

- **执行约束不再当正文**：结果顶部只留一行「插入位置：输入框前 · N 条约束」，
  原始边界声明收进「查看插入原文」，默认折叠；意图与校验文案改成「写作 · 校验通过」。
- **规格结构化**：`目标 / 功能 / 界面与体验 / 交付 / 验收` 解析成小节标题 + 悬挂缩进列表，
  不再是一整块把 `· 目标` 当段落的 Markdown。
- **待确认项可补齐**：从【待补充】里抽出标签与候选值（文件 / 数据库、100 条入库且无重复），
  点候选值即替换占位，不再把不完整继续丢给用户。
- **结果可编辑**：改写结果可进入编辑态，保存后复制/写入都用编辑后的版本；有改动时显示「已修改」。
- **动作去重**：卡片内不再重复「复制 / 写入」；页脚固定为「复制结果 + 写入聊天框」，
  并写明「写入会替换输入框，可撤销」。
- **版本与对照**：改写结果自动存最多 5 个版本到 `记录`，可一键恢复；`对照原文` 可展开输入框原文。
- **输入卫生**：关闭 textarea 拼写检查（中文不再出现红色波浪线），label 行显示字数与 token 估算。
- **验证**：215 项测试 + 73 项浏览器断言；320 / 480 / 560、暗色、执行约束折叠、待确认补齐、
  编辑保存、版本恢复逐项核对。

## 0.9.0 · UI v3（2026-11-19）

界面从「能用」推到「像一个成品工具」，并修掉一处让整段设计从未生效的结构 bug：

- **结构性修复**：`.pe-row` 少了一个闭合括号，后面整段 v2 样式（头部 / 菜单 / 分段器 / 页脚）
  被 CSS 嵌套成 `.pe-row` 的子规则，等于从未生效。补齐括号并删掉游离的 `}` 后设计层才真正上线。
- **布局修复**：9 处把结果行网格 `.pe-row` 当普通横排用（控制行、筛选、面板 meta、改写操作），
  导致文字被压成竖排；统一改为 `.pe-hrow`，并新增 `.pe-controls` 专用控制行。
- **中性视觉**：近黑主按钮、1px 灰线、6/8px 圆角、等宽元信息、分段控件左对齐不再撑满；
  默认抽屉宽度 440 → 480，标题前加 `/` 产品标记。
- **冗余收敛**：空态去掉第二个「生成」；列表标签列与正文去重（不再出现「角色 角色：…」）；
  外层面板去掉与列表头重复的复制按钮。
- **验证**：215 项测试 + 52 项浏览器断言；320 / 480 / 560 与暗色主题逐张截图核对。

## 0.8.0 · UI v2（2026-11-19）

界面重设计落地到 `client/index.js`，不是原型，也不是补丁文件：

- **头部两行**：标题 + 状态胶囊（会追加 N 条 / 生成中 / 跳过 / 失败），⋯ 菜单只剩「状态 / 记录 / 配置」三项，带分隔线、当前项 ✓ 与 `v0.8.0 · 插件` meta
- **页脚是状态机**：一句说明 + 至多一个主按钮。预览态不出现写入按钮；写入后才出现「撤销写入」；错误态给「重新生成」
- **命名统一到 5 个动词词根**：查看结果 / 收起 / 写入聊天框 / 撤销写入 / 读取聊天框；面板用追加内容、最终提示词、模型改写、配置、记录
- **无障碍**：抽屉 `role="complementary"`、常驻 live region、错误条 `role="alert"`、分隔条 `role="separator"`，Home/End 与方向键可调宽并落盘
- **验证**：`qa/ui-harness.html` 用真浏览器 + React 渲染，52 项断言覆盖生成 / 跳过 / 错误 / 改写 / 配置 / 320px / 窄屏

## 安装

> 版本以 `package.json` 的 `version` 为准；下面的命令先读取 `VERSION`，不要手写版本号。
> 0.5 起 **UI 随主包发布**：装这一个包就有 composer 状态条与预览抽屉，不再需要 `@local/dsh-prompt-preview`。
> 若旧包仍在 profile 里，请先移除，避免两个入口同时出现。
>
> 仓库发布时记得给 GitHub 仓库加 `dsh-plugin` topic —— 这是官方唯一的插件发现机制。

### A. DeepSeek Harness 桌面端（Electron，profile 名 `desktop`）

桌面端的 `desktop` profile 由应用独占，CLI 任何子命令都会被拦：

```text
error: profile "desktop" is managed exclusively by the Electron application
```

该判断按 profile 名硬编码（`dsh/lib/args` 的 `rejectElectronProfile`），没有 CLI 绕行方案。
所以安装动作是「维护 profile 清单 + pnpm 落地 + 重启应用」，用仓库脚本完成：

```sh
cd dsh-prompt-enhancer
VERSION="$(node -p "require('./package.json').version")"
pnpm pack                                   # 产出 dsh-prompt-enhancer-${VERSION}.tgz
node scripts/install-desktop.mjs "dsh-prompt-enhancer-${VERSION}.tgz"  # 写依赖 + bundle，并在 profile 里 pnpm install
```

脚本会先备份 `$DSH_HOME/profiles/desktop/package.json`，再写入：

```json
{
  "dependencies": { "dsh-prompt-enhancer": "file:<绝对路径>/dsh-prompt-enhancer-<当前版本>.tgz" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "...", "dsh-prompt-enhancer"] } }
}
```

**然后完全退出并重新打开 DeepSeek Harness。** profile 只在启动时组合，不热加载。

卸载：

```sh
node scripts/install-desktop.mjs --uninstall
```

### B. 普通 dsh profile（非 desktop）
```sh
VERSION="$(node -p "require('./package.json').version")"
dsh plugin --profile web add "./dsh-prompt-enhancer-${VERSION}.tgz"
dsh --profile web --dump-config | grep -A2 prompt-enhancer   # 应出现本层
dsh --profile web
```

从 GitHub 源码安装需要授权构建脚本（否则 `dist/` 不存在）：

```sh
# __OWNER__ 替换为实际 GitHub 账号或组织；<commit-sha> 替换为 `git rev-parse HEAD` 的实际提交 SHA。
# prepare 会在安装期执行 npm run build；没有允许构建时先按下一行把包键加入该 profile 的 allowBuilds。
dsh plugin --profile web add github:__OWNER__/dsh-prompt-enhancer#<commit-sha>
# 首次失败会打印 pnpm 的确切包键，复制进该 profile 的 pnpm-workspace.yaml：
#   allowBuilds:
#     dsh-prompt-enhancer: true
# ⚠️ 这等于允许该包在你的机器上执行安装期代码，且不在 agent 沙箱内；只对可信源码授权并锁 commit。
```

## 使用

重启后在输入框上方会出现一条状态栏（0.5 起随主包发布）：

```
● 会追加 6 条 · 详细            v0.12.1  详细   [查看结果] [状态]
```

- 输入短句或闲聊时，它会变成「不会注入：文本过短 / 闲聊」——这是设计行为，不是故障。
- 点「查看结果」打开右侧抽屉。**打开、切页签、改原文都不会自动生成**；唯一的生成入口是按钮或 `Ctrl/⌘+Enter`。
- 抽屉里的两个页签有前后依赖：

| 页签 | 你要做什么 | 产出 |
| --- | --- | --- |
| 追加约束 | 点「生成约束」 | 只补边界 / 约束 / 规范，不改写原意；下半部分是「组合后提示词」= 约束块 + 原文 |
| 扩写需求 | 先有第一段结果，再点「扩写需求」 | 以组合提示词为基线扩写完整需求，约束一条不丢；附决策队列 |

- 第一页签的页脚写入的是完整组合文本，不是只写约束列表；第二页签写入的是扩写后的需求。
- 第二页签没有第一段结果时按钮禁用；原文变了、第一段结果过期时，禁止写入并提示先重新生成约束。
- `输出详略` 已取消：统一按「详细」输出，界面不再让你选一个看不出差别的档位。
- 抽屉宽度默认 480px，可拖动左缘 `↔` 把手在 320–560px 间调整，双击复位，宽度记在本地；焦点落在把手时可用 Home/End 与方向键。**窄于 520px 才切底部抽屉**，560px 仍是可拖拽的右侧抽屉。
- 抽屉不遮挡对话，Esc 关闭；正文区独立滚动，`PageUp / PageDown / Home / End` 可翻页。
- 菜单里的「记录」保留本次运行内最近 20 条预览（内存，不落盘）；「状态」显示步数、注入、跳过分布与最近原因。
- 底部「这条有用吗」写本地 `feedback.jsonl`（只有 verdict / intent / tier / 时间，不含原文）。

**两条生成链路**

| 页签 | 接口 | 行为 |
| --- | --- | --- |
| 追加约束 | `POST /prompt-enhancer/constraints` | 确定性规则，毫秒级；短输入也给通用边界 |
| 扩写需求 | `POST /prompt-enhancer/rewrite`，`stage=expand` | 优先宿主模型；失败回退本地场景模板，并在页脚说明原因 |

扩写只在你点按钮时发生，不参与自动注入；结果由你复制或替换输入框后自行发送。本地模板按场景（游戏 / CRUD / 爬虫 / 写作）给标准清单，未知项一律留 `【待补充：…】`，不编造业务规则。

### 深度改写的三条通道

| 通道 | 条件 | 界面标注 |
| --- | --- | --- |
| 宿主 llm | `ctx.llm.stream` 可用，且该 route 的凭据能解析 | `云端改写 · Xms` |
| 自带 key | `DEEPSEEK_API_KEY` 或 `~/.dsh/prompt-enhancer/secret.json` | `DeepSeek API · Xms` |
| 本地模板 | 以上都不可用 | `本地模板 · Xms` + 降级原因 |

宿主会注册多条 route（实测 `[deepseek-official, deepseek-account]`），插件按「账号优先、API key 次之」
排序后逐个尝试。但**账号登录态不向插件开放**：`dsh-llm-deepseek-account` 的凭据来自内部
`account().resolveToken(url)`，在插件上下文里返回空，因此桌面端登录账号无法直接被插件使用，
两条 route 都会报 `MISSING_CREDENTIAL`。

需要云端改写时，配置自己的 key（插件自己发起 HTTP，不经过宿主凭据）：

```json
// ~/.dsh/prompt-enhancer/secret.json
{ "deepseekApiKey": "sk-..." }
```

或设置环境变量 `DEEPSEEK_API_KEY`。密钥只读进内存，不写日志、不进 stats。
不配置也不影响使用：本地模板会按场景给出结构化规格，只是内容深度不如模型。

也可以继续用斜杠命令（只出提案，不自动发送）：

```text
/enhance 帮我写个周报，这周做了登录重构和修了3个bug
```

返回增强后的提示词 + 待补充/待确认项。不带参数则输出当前状态（模式、档位、能力探测）。

**默认 `inject`：不改写你的消息，只额外注入一条约束。** 早期版本在真实宿主下默认 `auto`，实测发现一个严重副作用——
`agent/pre-step` 替换的是“本轮有效消息”，宿主会把它当作你的发言落盘，
于是你只说了一句话，对话记录里却显示成一整段增强后的提示词（`stats.json` 里 `rewritten` 会 +1）。

因此 `auto` 改为显式 opt-in，且必须知道它会改写对话记录。开启方式：在
`$DSH_HOME/profiles/desktop/cordis.patch.yml` 追加：

```yaml
- id: prompt-enhancer
  config:
    interaction:
      mode: auto
```

patch 的 `config` 是**整行替换**：只想改一项也要把该层需要的键写全，未写的键回落到内置默认值。

## 验证

```sh
# 两个诊断文件常开，不需要额外环境变量
cat "$HOME/.dsh/prompt-enhancer/mount.json"   # 挂载结果：command / preStep 是否 true
cat "$HOME/.dsh/prompt-enhancer/stats.json"   # 运行计数：steps / rewritten / skipped / lastReason
```

`mount.json` 只反映“挂上没挂上”；`stats.json` 才反映“钩子有没有被真正调用”：
默认 `inject` 模式下发一条消息后 `steps` +1、`injected` +1，且 `injectedStep` 为认领它的步号、
`admittedKinds` 含 `prompt-enhancer`，才算端到端通了。没注入时 `lastReason` 会分桶说明原因
（`inject_skip:light_tier`、`inject_skip:too_short`、`inject_repeat`、`error:...`），
分桶计数在 `injectSkips` 里。`auto` 模式下看的是 `rewritten` +1。

本机早期实测（0.1.x，`auto` 模式，dsh 0.2.2-rc.1）：`command=true preStep=true`，
`dsh headless` 模板跑通真实提交链路：`steps=1, rewritten=1, lastReason=ok`。


## 快速开始

```bash
npm install
npm run build      # 编译到 dist/
npm test           # 编译 + 228 项测试
npm run demo       # 自然风格增强、预览确认、守卫、降级、headless
```

真实模型评测见 `eval/analysis.md`（26 条场景、23 条云对比、成对盲评）。
演示输出包含六组原始/增强对照、混合路由（全文改写/槽位装配）、preview 模式的“提交保留原文 → 确认采用”、
幂等重放、守卫拦截编造数字、无拦截点时降级为斜杠命令，以及“审计记录不含正文”的校验。

## 目录结构

```
client/
  index.js               Client 半：composer 状态条 + 两段式抽屉（随主包发布，不依赖 @local）
src/
  plugin.ts              插件入口 apply() + PromptEnhancerRuntime（挂载/拦截/预览/卸载）
  config.ts              五层配置合并与来源追踪
  types.ts               四个数据对象 + 预览提案 + 枚举
  core/
    preprocess.ts        空输入、超长、敏感信息、已结构化、语言
    classify.ts          意图分类与选档（只降不升）
    constraints.ts       第一段约束包：边界 / 约束 / 规范 + 组合提示词
    render.ts            natural / sections 两种风格 + 默认假设 + 占位符
    guard.ts             意图槽位、事实零新增、长度、可粘贴、软信号
    route.ts             意图路由表 + 双模型分工（评测结论的落地位置）
    diff.ts              行级差异（预览面板用）
    pipeline.ts          七步时序、预算、云回退、fail-open
    engine.ts            本地规则引擎 + 云增强通道
    timeouts.ts          硬超时
  host/
    contract.ts          宿主服务的结构化契约（不依赖 dsh 包）
    adapter.ts           四种提交钩子形态的探测与绑定、资源挂载
  runtime/
    store.ts             会话只读快照 + 持久化幂等键
    audit.ts             六字段审计记录
    panel.ts             面板只读视图模型（含待确认提案）
    context.ts           工程上下文探测（只读依赖名，60s 缓存）
  testing/mock-host.ts   契约级宿主替身
bin/demo.ts              可运行演示
eval/                    评测集、锁模运行器、成对盲评、A/B 方案、来源核验与数据合规
  data-policy.mjs        来源/用途登记表（LMSYS 禁用、WildChat 仅研发）
  redact.mjs             确定性脱敏 + 残留自检
  ab-plan.md             A/B 四项结论（样本、锁模、文档核验、auto 影响）
  source-verification.md deepseekdocs.com 页面 vs 源码逐条核验
  data-scope.md          数据可操作边界与待法务确认项
test/                    228 项测试（另有 eval/ 17 项数据合规测试）
ROADMAP.md               迭代路线与取舍记录
```

## 接入 dsh

正式路径是通过 profile 安装本包（`dsh.bundle.patch` 指向 `cordis.patch.yml`，patch 行按包名引用），
宿主会以 `apply(ctx, config)` 挂载：

```ts
import plugin, { name, inject, Config } from 'dsh-prompt-enhancer';
// Cordis 读取 name / inject / Config / apply；配置由 Config schema 校验并渲染，插件不直接 import 宿主运行时
```

开发期使用 overlay 时，**路径必须是绝对路径**——相对路径会静默解析失败，既不加载也不报错。
本插件不做运行时动态挂载：动态挂载只活在进程内存，重启即消失，用户无法解释“增强为什么没了”。

声明式注入只要求 `agentLoop`、`sessions` 两个必需服务（`effect` 经 `ctx.effect` 挂载、`logger` 经 `ctx.get` 取用，不写进 `inject`）；`systemPrompt`、`llm`、
`tools`、`commands`、`panels` 缺失时按能力降级，不抛错。

## 配置

读取顺序：`defaults < profile < user < project < managed`。面板与 `panelState().configSources`
会显示每一项的生效来源；`managed` 层的键会进入 `lockedByPolicy`，面板显示“由管理员策略关闭”。

默认路径：

| 层 | 路径 |
| --- | --- |
| profile | 宿主传入的插件配置 |
| user | `~/.dsh/prompt-enhancer.json` |
| project | 从 cwd 向上查找 `.dsh/prompt-enhancer.json` |
| managed | `~/.dsh/prompt-enhancer.managed.json`（或 `DSH_PROMPT_ENHANCER_MANAGED_CONFIG`） |

示例：

```json
{
  "enabled": true,
  "defaultTier": "standard",
  "style": "natural",
  "interaction": { "mode": "inject" },
  "inject": { "coverage": "standard" },
  "cloud": {
    "enabled": false,
    "model": "default",
    "timeoutMs": 2500,
    "mode": "auto",
    "routing": { "code_debug": "rewrite", "general_qa": "local" },
    "slotsModel": "fast-model",
    "rewriteModel": "strong-model",
    "retry": 1,
    "cache": true
  },
  "context": { "enabled": false, "includeWorkdirTags": false, "detectDependencies": true },
  "subagent": { "enhance": false },
  "telemetry": { "enabled": true },
  "persistence": { "enabled": true },
  "limits": { "maxInputChars": 8000, "maxOutputChars": 12000 },
  "slash": { "enabled": true, "command": "enhance" },
  "systemPrompt": { "enabled": false },
  "disablePaths": ["/Users/me/secret-repo/**"]
}
```

`cloud.mode` 可选 `auto`（默认，按意图路由）、`rewrite`、`slots`。
`cloud.routing` 覆盖默认路由表，见“意图路由”；`slotsModel` / `rewriteModel` 未配置时回落 `cloud.model`。
`context.detectDependencies` 为 true 时读 `package.json` 的依赖名（只读 key，不读版本与脚本）。
`style` 可选 `natural`（默认）与 `sections`（旧的显式标签模板）。
`interaction.mode` 三档：

| 模式 | 行为 | 对对话记录的影响 | 状态 |
| --- | --- | --- | --- |
| `inject`（默认） | 保留原话，另注入一条 notice 约束块 | 原文不动，多一条 notice | 稳定（V2/V4/V3 实测） |
| `preview` | 不改写、不注入，`/enhance` 才出结果 | 无 | 稳定 |
| `auto` | `pre-step` 替换本轮用户消息 | **会改写**你的发言 | 可用但慎用 |

`inject` 的机制：监听 `agent/inbox/inserted`，在驱动 `claim()` 之前把约束块同步推进 `next-step`，
并打上 `source: { kind: 'prompt-enhancer', form: 'notice' }`——因此模型看得到、界面不会把它当你的发言。

实测（dsh 0.2.2-rc.1，官方 headless 模板）：

```json
{ "injected": 1, "injectedStep": 1,
  "admittedKinds": ["prompt-enhancer", "user", "runtime-context", "skill-catalog"] }
```

即 notice 被**第 1 步**认领，且排在用户消息之前。

落盘与回放已实测（本地假模型跑完整回合，零额度）：用户原文独立成条（`source=user`），
notice 独立成条（`source=prompt-enhancer, form=notice, summary=…`）；`--session-id` 恢复 4 次后，
首条 notice 仍只有 1 条、原文无改写、顺序稳定。真实模型下的行为影响（V3）已实测两轮：
10 条样本 × 两臂共 20 次调用/轮，注入组 **9 胜（90%）** 与 **8 胜（80%）**、跑偏均为 0、
重复作答 0，约束遵循得分 10 : 6 与 10 : 5.5，两轮都达到预设判据（胜率 ≥70% 且跑偏 =0）。
口径、唯一反例（w2 写作类缺信息场景）与偏差说明见 `eval/inject-criteria.md`。
**默认值据此切为 `inject`**；如需回退，在 profile patch 的 `config` 段写 `interaction: { mode: preview }`。

覆盖口径：默认 `inject.coverage = "standard"`，只有标准档及以上才注入；轻改档（短句、简单问答、
已结构化输入）不注入——与 0.2.x 行为一致。这在 inject 模式下表现为"有时有 notice、有时没有"，
是档位设计而不是故障。`~/.dsh/prompt-enhancer/stats.json` 的 `injectSkips` 会按
`too_short / light_tier / chat / empty_render` 分桶，可直接看出是哪一层拦下的。

需要连续口径时设 `inject.coverage = "all"`：轻改档补一句最小约束（先给结论、标注不确定），
代价是每轮多一条短消息。是否把它设为默认，由 V3 判据决定，目前未开启。

注入侧另外两条硬约束：

- **不复述**：notice 头部带"无需回复、不要提及本段"，避免模型把约束当任务回应，
  或在回答开头出现"我会按您的要求…"这类元话语；
- **不叠加**：同一会话内 5 分钟内相同内容只注入一次（按 agent 实例隔离），
  客户端重试或用户连发不会产生两条相同约束；新会话不受影响。

长度门槛按语言区分：中文 8 字、拉丁 12 字符。用同一把尺子量两种语言，会把
"幂等键应该怎么设计？"这类完整的中文短问句判成噪声。
未显式配置时，宿主没有 `panels` / `commands` 入口会自动退回 `auto`，避免提案无处确认；headless 因此仍然是自动模式。
`disablePaths` 命中即跳过，不产生任何改写。

## 自然风格与开发者角色

`natural` 不套固定标签，而是输出一条可直接发送的提示词：角色 + 原文 + 开发约束 + 默认假设。
角色只使用工程身份，不编造公司、职级或业务事实：

| 意图 | 角色 |
| --- | --- |
| 报错排查 / 代码改动 / 通用问答 | 资深软件工程师；有已确认技术栈时用“资深 TypeScript 工程师” |
| 写作（周报/邮件/文案） | 研发团队的技术负责人 |
| 数据分析 | 资深数据工程师 |
| 技术调研 | 负责技术选型的资深工程师 |
| 翻译 | 技术文档译者 |

可以合理默认的槽位不再打断用户，而是写成“默认假设”随提示词下发：

- 写作：目标读者按“直属上级与技术团队”、篇幅按“一页以内”；
- 调研：范围按“近一年、国内市场”、用途按“技术选型”；
- 代码改动：验收方式按“已有测试通过，并补充关键路径用例”；
- 翻译：目标语言未说明时按中英互译。

这些假设不再要求模型"在开头注明"——那句自标识会让回答变成模板腔，也让注入组在盲评中可被认出。
需要用户知晓的假设由预览面板的 `review` 列表承担。

无法默认的技术事实（完整报错、运行环境、数据材料）仍然留 `【待补充：…】`，不猜。

示例输出：

```
你是一名资深软件工程师。请完成下面这项任务：

订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修

请先给结论，再说明根因与修复方案，并给出最小复现路径和验证方式；涉及改动时标注影响范围。
不要补造日志里没有的错误码、版本号或结论。

如果缺少运行环境与版本，请先列出需要补充的信息，不要自行假设。
```

切换 `style: "sections"` 可回到显式的 `【任务】【交付要求】【约束】` 结构，
适合需要机器解析或团队规范固定的场景。

## 意图路由

`cloud.mode: "auto"` 时按意图决定走 `rewrite`、`slots` 还是 `local`。默认表来自真实模型成对盲评
（`eval/analysis.md`），不是拍脑袋的权重：

| 意图 | 路由 | 依据 |
| --- | --- | --- |
| code_debug | `rewrite` | **弱证据**：两轮配对 6:4；机制上假设广度更好，token 少 30% |
| code_change | `slots` | 覆盖率 1.00，槽位装配逐字保留原文 |
| writing | `slots` | 结构更稳，回退率更低 |
| analysis | `slots` | 数字与区间必须逐字保留（rewrite 覆盖率仅 0.86） |
| research | `slots` | 同上 |
| translation | `slots` | 避免模型提前执行翻译 |
| general_qa / chat | `local` | 两轮盲评全平，省 8.7% 调用与 2–3 秒延迟 |

优先级：`style: sections` → 强制 `rewrite`；`light` 档 → `local`；显式 `cloud.mode` → 覆盖表；
其余查表。路由决策随结果返回（`result.route`），面板 `metrics.routes` 按路由计数，便于验证线上是否真按预期分流。

改写路由本身也有例外：报错描述天生很短，因此 12 字以上、带报错特征的输入不再因“过短”降为轻改——
否则最需要增强的场景恰好被降档。

## 混合策略

### 组成部分

| 层 | 做什么 | 带来的优势 | 默认 |
| --- | --- | --- | --- |
| L0 本地规则基线 | 角色、原文、开发约束、默认假设、占位符 | 确定性、毫秒级、可单测、永远可兜底 | 始终计算 |
| L1 云端全文改写 | 模型重写整条提示词 | 句式自然、详略得当、像人写的 | `cloud.mode: "rewrite"` |
| L2 云端槽位 + 本地装配 | 模型只给 role/requirements/assumptions/missing，本地拼装 | 保留模型语义，同时格式与回退路径确定 | `cloud.mode: "slots"` |
| L3 本地归一化与守卫 | 清理围栏/空行、严格/数字事实校验、长度与可粘贴检查 | 拦住编造事实与格式破坏 | 始终执行 |
| L4 预览确认 | 提案、对比、接受/拒绝/重试 | 用户保留最终控制权 | 有 UI 时默认 |
| L5 缓存与指标 | 命中已通过的云结果、统计回退/拒绝/耗时 | 降延迟、降成本、可观测 | 缓存默认开启 |

### 如何协同

一次提交的固定顺序：

1. **本地先算 baseline**：即使后续走云，本地结果也先算好，作为兜底与对照。
2. **路由**：轻改、命中敏感信息、云未授权、预算不足 → 直接用本地。
3. **查缓存**：相同原文 + 档位 + 风格 + 云模式 + 已确认上下文 → 复用上一次通过守卫的云结果。
4. **云端**：按 `rewrite` 或 `slots` 生成；槽位模式由本地装配，全文改写由本地归一化。
5. **守卫与重试**：云结果不通过 → 带“更严格”提示重试一次（`cloud.retry`）→ 仍失败保留本地。
6. **交付**：自动模式直接替换；预览模式只登记提案，等用户确认。
7. **留痕**：审计只记状态/耗时/改动数，面板记 `metrics`，不记正文。

本地既是基线又是兜底，云端永远不会阻塞提交；这是混合策略的核心。

### 场景选择

| 场景 | 走哪条路 |
| --- | --- |
| 闲聊、轻改、极短输入 | 本地（不调模型） |
| 命中密钥/内网地址 | 本地，禁止上云 |
| 企业禁用云 / 离线 | 本地 |
| 日常自动提交 | 本地优先；开启云时按预算决定 |
| 高风险任务、团队评审 | 预览 + 云端全文改写 |
| 对事实与格式要求极严 | 槽位模式（云语义 + 本地装配 + strict 守卫） |
| 重复提示词 | 缓存命中，直接复用 |
| 云端超时/连续失败 | 本地结果立即放行 |

### 衡量标准

| 指标 | 目标 | 观测点 |
| --- | --- | --- |
| 自然度（盲评 1–5） | ≥ 4.0，且高于本地基线 0.5 分 | 人工评测集 |
| 连贯性（盲评 1–5） | ≥ 4.0 | 人工评测集 |
| 事实错误 | 0（数字/版本/错误码） | 守卫 + 抽检 |
| 云端回退率 | ≤ 10% | `metrics.cloudFallbacks / cloudAttempts` |
| 守卫拒绝率 | ≤ 5% | `metrics.guardRejected` |
| P95 延迟 | ≤ 2.5s（云端改写路径，宿主未暴露生成方法时实际走本地，< 10ms） | `durationMs` |
| 缓存命中率 | ≥ 30%（重复场景） | `metrics.cacheHits` |
| 预览采纳率 | ≥ 70% | `metrics.previewAccepted / metrics.previews` |
| 单次成本 | 在预算内，缓存优先 | 模型账单 |

`panelState().metrics` 已经给出 `localApplied / cloudApplied / cloudAttempts / cloudFallbacks / guardRejected / previews / previewAccepted / cacheHits`，可直接接监控。

## 预览确认

三条路径的语义不同：

| 路径 | 行为 | 适用 |
| --- | --- | --- |
| 自动提交（`auto`） | 直接改写本轮文本，面板保留改动与原文 | 日常使用、headless |
| 预览确认（`preview`） | 提交时保留原文，只登记提案；确认后返回增强文本 | 高风险任务、团队评审 |
| 注入约束（`inject`，默认） | 保留原文，另注入一条约束；不改写对话记录 | 日常使用、需要原话留痕 |
| 斜杠命令 `/enhance` | 永远先出提案，`accept` 后由用户自行提交 | 手动增强、无拦截点降级 |

预览提案包含原文、增强文本、改动列表、占位符、守卫报告与状态（pending/accepted/rejected），
通过 `panelState().preview` 暴露给宿主 UI，也可用 `/enhance show|accept|reject` 操作。

提案额外提供三样东西，解决“只能整段接受/拒绝”的问题：

| 字段 | 内容 | 用途 |
| --- | --- | --- |
| `diff` | 行级差异（`equal` / `add` / `remove`） | 面板直接渲染 diff，不必自己算 |
| `addedChars` | 比原文多出的字数 | 提示“变长了多少” |
| `review` | 待补充 / 默认假设 / 新增场景词 | 逐项确认，而不是通读全文 |

`review` 在 `auto` 模式下也会出现在 `result.review` 与 `needsReview` 上——直接改写不等于用户已知情。
`guard.softFindings` 是软信号：模型引入了原文没有的场景词（线上、灰度、消息队列）。
它**不参与判定**，只进 `review`；拦下来会回到误杀老路，不提示则用户不知道模型补了前提。

`acceptPreview()` 只返回文本，不代替用户提交；`rejectPreview()` 只标记放弃，原文不受影响。

## 接入真实宿主（dsh 0.2.2-rc.1 实测）

三轮踩坑换来的三条硬约束，改之前先读：

| 约束 | 现象 | 做法 |
| --- | --- | --- |
| 入口只能有 `name / inject / apply` | 模块被 import 了，`apply` 却从不执行 | 单一窄入口 `src/entry.ts`；不放 `default`、不放 `Config`、不 barrel |
| `Config` 必须是 Schemastery schema | 导出普通对象 `{}` → 整条插件被丢弃（无报错） | 需要配置 UI 时再引入 Schemastery，否则不导出 |
| 取服务必须 `ctx.get(name)` | `ctx.commands` 属性读不到（`inject` 未声明时无代理） | 统一走 `ctx.get`，并对未就绪服务做容错 |

两个真实扩展点：

- **斜杠命令**：`ctx.get('commands').register({ name, description, input, handler })`，
  handler 返回 `{ kind: 'success' | 'error', text }`。`commands` 晚于本层就绪，因此先试后轮询（最多 10 秒）。
- **提交前拦截**：`ctx.on('agent/pre-step', async (payload, next) => ...)` 是 waterfall，
  `next()` 返回 `{ kind: 'enter', messages }`，替换其中 user 文本块即可改变本轮模型输入；
  返回原 decision 则完全不动。只在 `interaction.mode: auto` 下启用，按消息 id 幂等。

诊断：`DSH_PROMPT_ENHANCER_DEBUG=1` 启动后写 `$DSH_HOME/prompt-enhancer/mount.json`，
`command` 与 `preStep` 都为 `true` 才算真正接上。

## 运行行为

一次提交固定走七步：捕获 → 预处理 → 分类选档 → 本地增强 → 守卫 → 改写/出提案 → 留痕。
只有改写步骤是写操作，前五步任何失败都只表现为“这一轮没增强”。

| 档位 | 触发条件 | 行为 |
| --- | --- | --- |
| 轻改 | 已结构化 / 极短输入 / 简单问答 / 显式指定 | 原文不动，追加一条约束 |
| 标准 | 默认 | 角色 + 原文 + 开发约束 + 默认假设 |
| 深度 | 显式指定且 `systemPrompt` 可用 | 标准 + 复述理解 / 分步方案 / 自检清单 |
| 长材料 | 超过 4000 字符 | 只在开头加任务说明，正文一字不改 |
| 跳过 | 闲聊、空输入、禁用、子 agent、重复轮次 | 原样放行 |

守卫四项：

1. 意图槽位覆盖率 ≥ 95%（原文锚点必须仍出现）；
2. 事实零新增（数字、版本、标识符、引号字面量不得凭空出现；结构编号与中文数词等价除外）；
3. 长度不超过 `原文 + 档位预算`，并受 `maxOutputChars` 限制；
4. 可粘贴（无控制字符、围栏数量不变、结果非空）。

守卫不通过时返回 `degraded / guard_rejected`，`enhancedText` 为空，宿主拿到原文。
云增强的守卫口径更宽：`factMode: numeric` + 30–95% 锚点覆盖率（按模式），但数字与标识符必须零丢失。

数字判定区分“结构编号”与“可度量事实”，这是本轮修掉的主要误杀源：

| 形态 | 判定 | 例 |
| --- | --- | --- |
| 行首/括号里的编号 | 结构，不算事实 | `1.` `（2）` |
| 裸小整数（1–12）+ 结构量词 | 结构，不算事实 | `共 3 步` `分 2 类` |
| 小整数 + 可度量单位 | 事实，必须保留 | `5 倍` `2 万` `3 天` |
| 带小数/百分号/三位以上 | 事实，必须保留 | `3.2s` `320ms` `12%` |
| 中文数词与阿拉伯数字 | 等价，不算新增 | 原文“三个月” → “3 个月” |

取舍写在代码注释里：接受“可能放过一个编造的小数字”，换取误杀率从两位数降到个位数；
带单位的数字仍然严格拦截。

## 降级矩阵

| 条件 | 行为 | 可观测点 |
| --- | --- | --- |
| `effect` 缺失 | 判定不兼容，不注册监听 | `health.reasons: effect_missing` |
| `agentLoop` 缺失 | 只保留斜杠命令 | `health.reasons: agent_loop_missing` |
| 没有已知提交钩子 | 自动增强关闭，斜杠命令可用 | `capabilities.submitHook: missing` |
| 其他插件替换 loop | 1 秒巡检发现身份变化并重注册 | `health.reRegistered`、`loop_identity_changed` |
| `systemPrompt` 缺失 | 深度档降为标准 | `appliedTier: standard` |
| `llm` 缺失 / 云未开启 | 只走本地 | `source: local` |
| 云端超时 / 守卫拒绝 | 回退本地结果，不暴露半成品 | `source: local` |
| 宿主不支持 `setRef` | 只用内存快照 | 面板仍可回退 |
| 超过 `maxInputChars` | 跳过并放行原文 | `reasonCode: too_long` |

## 真实模型评测

```bash
export WB_CLOUD_ENDPOINT=...
export WB_CLOUD_PUBLISHABLE_KEY=...
npm run eval             # 生成 eval/results.json + eval/report.md
npm run eval:pairwise    # 生成 eval/pairwise.json + 成对盲评段落
```

凭据只从环境变量读取，不落盘。评测默认**锁模**：生成 `deepseek-v4.1-flash`、评审 `deepseek-v4-pro`，
开跑前校验模型目录与启用状态，运行中逐 chunk 比对服务端回传模型，漂移即整轮失败；
凭证写入 `results.json → meta.modelLock`（`servedModels` / `driftRows` / `locked`）。
`auto` 与 `default` 被显式拒绝——前者会让平台动态选模，后者是未指定别名。

当前结论（26 条场景 / 23 条云对比 / 138 对盲评，锁模轮）：

| 对比 | 胜率 | 可信度 |
| --- | ---: | --- |
| rewrite vs local | 82.6% | 高 |
| slots vs local | 87.0% | 高 |
| auto vs local | 78.3% | 高 |
| auto vs rewrite | 65.2% | 中 |
| rewrite vs slots | 34.8% | **低**（三轮 47.8/30.4/34.8，噪声 ±15pp） |

所以默认策略是：`auto` 路由（调试 rewrite、其余 slots、问答本地），而不是“固定比例”或“永远某种模式”。
单轮 n=23 不足以区分两种云模式；完整数据、噪声分析与 A/B 方案评估见 `eval/analysis.md` 与 `eval/ab-plan.md`。

## 数据与隐私

提示词样本只允许两个来源：**WildChat-1M（仅研发用途）** 与 **自有授权数据**；
LMSYS-Chat-1M 因 `Prohibited Transfers` 条款在法务放行前**完全禁用**（含发给第三方模型 API）。
来源与用途在 `eval/data-policy.mjs` 里登记，评测开跑前自动校验，未登记/被禁用直接抛错；
脱敏与残留自检在 `eval/redact.mjs`，漏一条即整批失败。边界与待确认项见 `eval/data-scope.md`。

- **不落原文**：审计只写六个字段（时间戳、会话哈希、档位、状态、耗时、改动数），不含正文。
- **幂等键不落原文**：落盘的是 `sha256(session:turn:sha256(text))` 的前 32 位，重启后可命中，不可逆推。
- **上下文默认关闭**：只有 `context.enabled` 且调用方传 `contextApproved` 时才写入结构化标签；
  标签只来自目录元信息（`package.json`、`tsconfig.json` 等文件名）与工具名，不读文件内容。
- **云增强默认关闭**：命中密钥、私钥、内网地址、`password=` 等模式时，即使已开启也不发起云请求。
- **无沙箱**：插件是宿主进程内可信代码，安装说明必须显式声明四项权限：读会话、读写配置、
  云开启时联网、读工作目录元信息。

## 永不自动发送

拦截器只替换本轮 `text` 字段，不改角色、不改历史、不插入系统消息（I4）。
预览与斜杠路径只把文本返回给用户，由用户自己提交；`acceptPreview()` 不调用宿主发送接口。

## 测试覆盖

`npm test` 共 228 项，对应设计文档 §8 的边界清单：

| 设计边界 | 测试 |
| --- | --- |
| 1 loop 被替换 | `runtime: agentLoop 被替换后重新注册` |
| 2 会话恢复幂等 | `runtime: 重启后同一轮仍然命中持久化幂等键` |
| 3 热重载累积 | `runtime: 热重载十次后提交一次，只增强一次` |
| 4 headless | `runtime: headless 输出结构化记录`、演示脚本 |
| 6 子 agent | `runtime: 子 agent 输入默认不增强` |
| 7 超长输入 | `runtime: 长材料走前置说明`、`pipeline: 超长跳过` |
| 8 已结构化 | `runtime: 已结构化输入自动降为轻改` |
| 9 代码围栏 | `render: 代码围栏与缩进原样保留`、`guard: 新增围栏不可粘贴` |
| 10 敏感信息 | `runtime: 敏感信息命中时禁用云增强` |
| 12 宿主升级签名变化 | 能力探测 + `host/adapter` 四种形态全部失败即降级 |
| 14 多会话并发 | `runtime: 多会话并发提交互不串话` |
| 15 双增强 | 不纠正只记录；`render/guard` 保证幂等降档 |
| 16 耗时超预算 | `pipeline: 预算超时放行原文` |
| 17 平台差异 | 路径统一 `normalizePath`；无 shell 调用 |

其余测试覆盖：混合路由、槽位装配、云端重试、缓存命中、回退指标、自然/标签两种风格、开发者角色、默认假设、预览提案的生成/采纳/放弃、
preview 模式提交保留原文、配置五层优先级、`disablePaths`、代码围栏、占位符、上下文确认、
云回退、审计字段、面板来源。

## 假设与未知（文档未明确处）

1. **提交钩子的具体形态**：dsh 处于开发者预览期，`agentLoop` 的提交前接口未在文档中固定。
   实现按 `registerPreSubmit > onBeforeSubmit > hooks.submit.add > use(middleware)` 顺序探测，
   全部失败即降级。若宿主实际形态不同，只需在 `host/adapter.ts` 增加一个 `attempts` 分支。
2. **宿主包名**：`peerDependencies` 使用 `@deepseek-harness/core`，仅为声明依赖区间；
   代码不 import 它，因此包名变化不影响运行。
3. **面板注册接口**：按 `panels.register({ id, title, state })` 或 `registerPanel` 探测；
   两者都不存在时，面板能力降级为 `panelState()` 可序列化输出，配置仍走文件。
   预览确认需要宿主 UI 读取 `preview` 并调用 `acceptPreview()` / `rejectPreview()`。
4. **云增强的事实校验**：`rewrite` 模式返回自由文本，骨架不可预知，使用 `factMode: numeric`
   并容忍 60% 的措辞覆盖率——只强制保留数字/版本/标识符类关键锚点，避免同义改写被误杀。
   `slots` 模式由本地装配，骨架只含模板，可用 strict 全量校验（覆盖率 ≥95%）。
   两种模式都会拦住模型新增的数字/版本类事实，但非数字的语义假设仍需预览确认兜底。
5. **深度档与 systemPrompt**：设计文档要求“深度档依赖 systemPrompt 注入”。实现把注入作为可选增强，
   `systemPrompt` 缺失时自动降为标准档；深度档的约束同时写在用户消息内，保证不依赖注入也能生效。
6. **默认交互模式**：`preview` 优先，但需要宿主 UI 或命令入口配合确认；未显式配置且没有入口时自动退回 `auto`。
   斜杠命令无论哪种模式都先出提案，作为无 UI 场景的预览入口。
7. **配置写入**：面板的开关/档位只作用于当前进程（`setEnabled` / `setTier` / `/enhance on|off`），
   不自动改写用户配置文件，避免插件在用户不知情时修改磁盘配置。持久化配置由用户或企业策略下发。
8. **升级迁移**：状态文件带 `version: 1`，未知版本按空状态开始；配置结构由 `KEY_MAP` 做白名单，
   新增字段不会导致旧版本崩溃。

## 已知限制

- 只覆盖安装了本插件的 dsh 用户；豆包、Kimi 等封闭客户端不在此方案范围内。
- 本地角色与假设是规则生成的，复杂任务仍不如模型改写自然；开启云增强后会好于纯本地。
- “默认假设”是一种产品取舍：读者、篇幅、验收方式由插件给出默认值并要求回答注明，
  可能与用户真实意图不一致；需要严格零假设时把 `style` 切回 `sections`。
- 无法拦截附件、系统提示、模型参数、历史消息；这些对象不在提交边界内。
- 预览入口需要宿主 Web UI 提供 `conversation.composer.dock`；纯 headless 场景没有界面，
  但 inject 注入照常工作（不依赖 UI）。
- 审计哈希使用进程内随机盐，跨重启不可关联；这是隐私与可排查性之间的取舍。

## 卸载

```bash
# 桌面端（Electron，profile 名 desktop）：只摘掉插件，不动其它依赖
node scripts/install-desktop.mjs --uninstall

# 普通 profile（把 <name> 换成你的 profile 名）
dsh plugin --profile <name> remove dsh-prompt-enhancer
```

卸载后注入与预览入口同时消失（client 半随包一起卸载，不需要单独处理）。
`~/.dsh/prompt-enhancer/` 下的 `mount.json` / `stats.json` 是诊断产物，可一并删除；
会话记录不受影响。

只想关掉注入、保留命令：在 profile patch 里写 `interaction: { mode: preview }`。




