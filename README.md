<p align="center"><img src="https://raw.githubusercontent.com/Guo-CongCong/dsh-prompt-enhancer/v0.53.37/docs/icon.png" width="96" height="96" alt="dsh-prompt-enhancer icon" /></p>

# dsh 提示词增强插件

> 非官方插件，与 DeepSeek 官方无关。

在 DeepSeek Harness（dsh）里，把你输入框里那句“帮我写个…”补成一份可直接执行的任务说明：先判断意图，再按意图补结构、约束和验收。改写只发生在提交给模型**之前**，不改你的原话。

- **是什么**：Cordis 插件（in-process），随 dsh 桌面 profile 安装，不改宿主源码。`/enhance` 把一句话扩成带结构、约束、验收的任务书；`inject` 模式只在原话后追加一条约束。
- **给谁**：已经在用 DeepSeek Harness 桌面端、想“说一句就得到可执行提示词”的个人用户。不配 API key 也能用（默认本地模板）；想要更好的扩写再配 BYOK。
- **守则**：命中敏感、超长或无意义输入时原样放行；任何内部异常都不抛给宿主。当前版本 **0.56.0**。

## 界面预览

以下为 DeepSeek Harness 桌面端的真实界面截图与录屏；示例为通用文案，结果取自本机已保存的历史扩写结果（未重新生成、未调用云端模型）。

![提示词增强面板：在原文框输入需求](https://raw.githubusercontent.com/Guo-CongCong/dsh-prompt-enhancer/v0.53.37/docs/shots/01-panel.png)

![扩写结果页：分节结果与「写入聊天框」按钮](https://raw.githubusercontent.com/Guo-CongCong/dsh-prompt-enhancer/v0.53.37/docs/shots/02-result.png)

![演示：打开面板输入 → 恢复历史结果 → 写入聊天框](https://raw.githubusercontent.com/Guo-CongCong/dsh-prompt-enhancer/v0.53.37/docs/shots/demo.gif)

## 前置

- dsh：`>=0.2.0 <0.3.0`（`package.json.engines.dsh`）。
- Node：`^22.19 || >=24`。
- 平台：Windows 已验证；macOS 未验证（profile 名 `desktop`）。
- 网络：只有 BYOK 需要；纯本地模板不需要。

宿主已自带 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery`；本包**不声明** `peerDependencies`，避免 pnpm 因版本不匹配直接失败。

## 三步安装

1. 从 [Releases](https://github.com/Guo-CongCong/dsh-prompt-enhancer/releases) 下载 `dsh-prompt-enhancer-0.56.0.tgz`，解包并装进桌面 profile（脚本会写清单并执行 `pnpm install`）：

   ```bash
   tar -xzf dsh-prompt-enhancer-0.56.0.tgz
   node package/scripts/install-desktop.mjs dsh-prompt-enhancer-0.56.0.tgz
   ```

   脚本会把 tgz 复制到 profile 的 `vendor/` 并指向该副本，之后删掉下载的包也不会让 `pnpm install` 断链。

2. **完全退出** DeepSeek Harness，再重新打开（profile 只在启动时组合，热加载无效）。

3. 在输入框执行 `/enhance 你好`，返回结果的状态行会带 `buildVersion`；或读宿主状态接口 `GET http://127.0.0.1:<port>/prompt-enhancer/state`，看 `buildVersion` 是否为 `0.56.0+<sha>`。

更细的安装、自查与卸载说明见 [INSTALL.md](INSTALL.md)，两处安装命令逐字一致。

## 首次启动与 /state 自查

- 状态接口：`GET /prompt-enhancer/state`。端口是本机监听端口，可用 `netstat -ano | findstr LISTENING` 对照 Harness 进程 PID 找到。
- 关键字段：`buildVersion`（应为 `0.56.0+<构建 sha>`）、`provider`、`model`、`pool.healthy`、`pool.cooling`。
- 只想确认“装上没”：看 `buildVersion` 即可，不必发模型请求。

## BYOK（可选）

不配置时全部走本地模板，零成本、可离线。要用云端扩写：

1. 在配置页选 **DeepSeek** 预设，地址保持 `https://api.deepseek.com`。
2. 粘贴自己的 API key；key 只存本地 `~/.dsh/prompt-enhancer/providers.json`，不上传、不写日志。
3. 保存后试一条 `/enhance`，`provider` 显示 `profile` 即为走通。

## 从源码构建

```bash
npm ci
npm run build
npm test            # 离线测试，不调用模型
npm pack            # 得到 dsh-prompt-enhancer-0.56.0.tgz
```

打出来的包只含 `dist/src`、`client/`、`scripts/` 与文档，不含测试产物。

## 项目结构

```
src/             插件源码：core/ 规则与守卫、host/ 路由与状态、eval/ 评测口径
client/          浏览器端注入脚本
scripts/         install-desktop、write-build-info、secret-scan
test/            node:test 离线测试（含 fixtures）
bin/             demo 脚本
docs/shots/      README 用的真实界面截图与录屏 GIF（不进 npm 包）
docs/icon.png    README 顶部与插件面板/底部入口展示的项目图标（不进 npm 包）
cordis.patch.yml host 侧挂载声明
```

## 卸载

```bash
node package/scripts/install-desktop.mjs --uninstall
```

然后 `cd ~/.dsh/profiles/desktop && pnpm install`，重启 Harness。`vendor/` 里的副本不会自动删除，可手动清理。

## 阶段 C 最新能力与默认留存/清理

- **访问策略与实时注入**：总开关、运行时开关、禁用目录与 managed 策略统一为 `effectivePolicy`，前置到 HTTP、宿主 pre-step/submit、面板/命令与注入入口；实时回调同步读取最新策略，关闭或 disposed 后硬拒绝且不可重开，拒绝路径 0 插件注入、0 模型调用、0 新增正文。
- **字段边界与通道授权**：源文、当前稿、补充要求、组合文与待发送上下文统一限长与敏感标记阻断；本地模板、宿主模型、自配服务分别授权，默认仅本地，不向未授权通道回退、重试或探测；保存配置只做格式校验，刷新模型列表与连接测试走独立授权入口。
- **去重、无痕与分层留存**：重复与非用户事件统一处置并按项目/会话隔离；无痕模式与关闭持久化不落正文（客户端版本、结果、历史、会话、缓存、幂等、反馈、审计、诊断等分层 0 新增）；结果默认最多 50 条、单条正文 16KiB 上限且超限直接拒绝不截断，客户端版本最多 5 条。
- **清理与失败回执**：“清除全部插件文本”经范围预览与严格确认后清理插件正文层，**保留服务配置（`providers.json`、密钥与配置层）和宿主历史**；原“清空记录”仍只删除 `results.jsonl`。逐层回执含 `cleared/failed/skipped`，失败项可重试；部分失败不虚报全部清空，`cleanup.json` 单调 epoch 阻止迟到请求与旧版本复活。
- **跨项目与缓存隔离**：缓存键包含项目、会话、规则、语言、模型、来源与授权快照，先鉴权后读缓存；权限撤销、提供方/策略变更、会话关闭与项目切换即失效；结果、历史与客户端版本按项目隔离，客户端缺项目标识时 fail-closed。
- **旧配置 schema v2 内存迁移与反例**：旧配置自动内存迁移、不回写磁盘；旧平面键与未知键不生效且诊断脱敏；`cloud.enabled:true` 不自动扩权；managed 冲突覆盖并记录锁定，managed 未来或非法版本全入口 fail-closed。

## 阶段 D 最新能力与兼容说明

- **响应、质量与保存状态拆分（D01）**：保留旧响应/结果字段，新增统一 `outcome` 五段结构；旧响应/旧记录缺字段标记未验证，不冒充已验证合格新稿。
- **内容失败细分与再次修改落实（D02/D03）**：细分长度超界、裁剪未完成、指定章节缺失与建议章节不足；再次修改按不可变原文/当前稿给出落实证明，本地格式变更明确未应用并保存补充内容。
- **约束台账、版本防迟到、能力查询与操作编号（D04/D05/D06）**：多轮约束记录来源与替换/撤回，矛盾并列确认；结果绑定会话/请求/原稿版本，手改/取消/切会话使旧结果失效；生成前查询流能力并共用操作编号，状态不明不自动二次付费生成。
- **取消、统一截止时间与失败分类（D09/D07/D08）**：取消信号贯穿排队/重试/云端/写盘前检查，半成品仅内存可见；一次动作统一截止时间并预留返回时间；区分鉴权/额度/限流/瞬时异常/不可达，仅对许可瞬时错误限次退避与切换。
- **模型来源与降级标注（D10）**：`modelSource` 统一标注请求模型、实际模型、来源（profile/host/direct/local/none）、回退原因枚举、生成耗时/总耗时、严格样本与已验证状态，覆盖响应、流式结果、状态页与结果记录；`local-template`/`none` 实际模型强制为空串；旧记录不合成 `modelSource`，界面显示“未验证”。
- **兼容与验证**：阶段 D 收官时离线测试 **704/704**（旧 693 实质断言保持 + D10 新增 11），0 真实模型调用、0 真实外连、0 真实等待；`engines.dsh` 保持 `>=0.2.0 <0.3.0` 不放宽。

## 阶段 E 最新能力与兼容说明

- **关键要求、任务书与语义差异（E01–E03）**：成功改写响应附 `keyRequirements` 四区（目标/硬要求/待确认项/新增建议，逐项引文校验）与 `taskBook` 短/全视图（显式结构信号默认短版，`full.text` 与最终文本一致，切换仅本地状态不请求）；`meaningfulDiff` 识别金额、否定、日期、对象、单位五类语义变化并给出句子级差异，`refine` 以 refineBase 为比较基线；错误/敏感早退不携带、不落盘，旧记录不补造。
- **写回保护与键盘/IME 可访问性（E04–E05）**：写回前校验草稿/版本/选区/哈希并二次确认，比较层显式确认后写回，撤销防覆盖手改，全程无自动 send/submit；打开前焦点记录/恢复、确认层焦点圈定且不拦截 Tab、IME composition/229 期间 Enter/Esc/Ctrl+Enter 不误触、320–520px 窄视口可读可滚动、`pe-live` polite/atomic 状态播报。
- **三个默认关闭、主动选择的试点模板（E06–E08）**：`template:'ad_review'`（广告复盘七要素、数据缺口、数值与模板边界校验）、`template:'listing_fact_check'`（confirmed/unknown/forbiddenExpressions 三态、件数/尺寸/材质/颜色单位绑定、卖点追溯与候选阻断）、`template:'buyer_reply_boundary'`（收件人/事实/允许方案/禁承诺/语言/词数六类字段与缺口；“可讨论”不写成已执行、禁承诺/编造事实/词数语言阻断、模板不含触发短语与示例值）；三者三选一互斥、非法模板 400。
- **场景偏好、纠错反馈与留存（E09）**：项目偏好 `pe.scenarioPrefs.<projectId>` 按项目隔离，无项目标识 fail-closed，trace/persistence 不读不写；反馈默认仅固定原因枚举、不保存自由文本或原文；仅严格 `shareOriginal:true` 且非空 ≤20000 UTF-16 单元时逐字保存 `sharedOriginal`，兼容旧反馈，随删除文件/清除全部文本清除。
- **验证与边界**：离线测试 **895/895**（旧 704 零修改 + 阶段 E 新增 191），0 真实模型调用、0 真实外连、0 真实等待；`engines.dsh` 保持 `>=0.2.0 <0.3.0` 不放宽。E01–E03 为确定性本地抽取/差异规则而非通用语义推理；E05 基于 VM/fake DOM 验证，未做真实屏幕阅读器人工走查；E06–E08 仅覆盖显式字段与规则化禁用表达，不替代人工审核；项目偏好仅本机 localStorage，不跨设备同步。

## 已知限制

- **c2 邮件样例**：8 段结构里，字数区间出现在「篇幅与语气」与「交付」；「验收」段只写“核对字数”，不重复 200–250 区间。
- **没有新增 90 条**：0.56.0 未单独重跑 90，产品行为继承 0.53.30 的 90 条验收；阶段 E 的 895 条离线测试（旧 704 + 新增 191，继承阶段 C 606）与阶段证据保存在仓库（不随包分发）。
- **宿主兼容性**：宿主实测 0.3.0-rc.4 不在 `engines.dsh` 声明范围，本轮不放宽，留待阶段 G 真实桌面验证后决定。
- **仅桌面 profile**：CLI 对 `desktop` 有硬编码拦截，本包只保证桌面端安装路径。
- **非官方**：与宿主内部接口耦合，dsh 升级后可能需要跟版。

## 版本

- **0.56.0**（2026-12-31）：阶段 E 收口与门禁版本（E01–E09：关键要求置顶与引文回溯、短/全任务书与五类语义差异、写回前输入保护与可撤销写回、键盘/缩放/IME 可访问性、默认关闭且主动选择的广告复盘/Listing 事实核对/买家回复边界试点模板、场景偏好项目隔离与纠错反馈默认仅原因枚举及显式分享原文；离线测试 895/895，0 真实模型调用、0 真实外连、0 真实等待；继承 0.53.30 的 90 条验收）。
- **0.55.0**（2026-12-29）：阶段 D 收口与门禁版本（D01–D10：响应/质量/保存拆分、内容失败细分与修改落实、约束冲突与撤回、迟到结果防护、流式能力查询与操作编号、取消与半成品草稿、统一截止时间、失败分类重试、真实模型与降级标注 `modelSource`；旧记录不合成 `modelSource` 显示未验证；离线测试 704/704，0 真实模型调用、0 真实外连、0 真实等待；继承 0.53.30 的 90 条验收）。
- **0.54.0**（2026-12-25）：阶段 C 收口与门禁版本（C01–C10 入口与访问策略、实时注入、字段边界、通道授权、保存与探测分离、去重与会话、无痕与分层留存、清理范围与失败回执、跨项目与缓存隔离、旧配置 schema v2 内存迁移与反例；离线测试 606 全过，0 真实模型调用、0 真实外连；继承 0.53.30 的 90 条验收）。
- **0.53.39**（2026-12-24）：阶段 B 收口与门禁版本（B01–B10 实现与判定、B3-fix 至 B3-fix-4 边界修复；离线测试 533 全过，0 真实模型调用；B0–B3-fix-4 基线 114/114，未重跑 0.53.30 的 90 条）。
- **0.53.38**（2026-12-24）：阶段 A 验收与关键修复（A01–A08 全部通过；A04 回归输入重定义并登记，A08 安装脚本加固与回滚，A06-D1 历史恢复元数据修复）；495+ 离线测试，0 真实模型调用；继承 0.53.30 的 90 条验收。
- **0.53.37**（2026-12-21）：新增项目图标并在 README 顶部与插件面板/底部入口展示；仅图标与版本号，产品行为与 0.53.36 相同；继承 0.53.30 的 90 条验收。
- **0.53.36**（2026-12-16）：仓库迁移到 Guo-CongCong，更新文档与包内链接；仅文档与版本号，产品行为与 0.53.35 相同；继承 0.53.30 的 90 条验收。
- **0.53.35**（2026-12-16）：新增真实界面截图与录屏 GIF（仅文档与版本号，产品行为与 0.53.34 相同）；继承 0.53.30 的 90 条验收。
- **0.53.34**（2026-12-15）：首个公开发布；包内去掉 `dist/test`，安装改为从 Releases 下载，补齐仓库元数据。产品逻辑继承 0.53.30。

更早的完整历史见 [CHANGELOG.md](CHANGELOG.md)。

## 许可

MIT，见 [LICENSE](LICENSE)。