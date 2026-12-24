<p align="center"><img src="https://raw.githubusercontent.com/Guo-CongCong/dsh-prompt-enhancer/v0.53.37/docs/icon.png" width="96" height="96" alt="dsh-prompt-enhancer icon" /></p>

# dsh 提示词增强插件

> 非官方插件，与 DeepSeek 官方无关。

在 DeepSeek Harness（dsh）里，把你输入框里那句“帮我写个…”补成一份可直接执行的任务说明：先判断意图，再按意图补结构、约束和验收。改写只发生在提交给模型**之前**，不改你的原话。

- **是什么**：Cordis 插件（in-process），随 dsh 桌面 profile 安装，不改宿主源码。`/enhance` 把一句话扩成带结构、约束、验收的任务书；`inject` 模式只在原话后追加一条约束。
- **给谁**：已经在用 DeepSeek Harness 桌面端、想“说一句就得到可执行提示词”的个人用户。不配 API key 也能用（默认本地模板）；想要更好的扩写再配 BYOK。
- **守则**：命中敏感、超长或无意义输入时原样放行；任何内部异常都不抛给宿主。当前版本 **0.53.39**。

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

1. 从 [Releases](https://github.com/Guo-CongCong/dsh-prompt-enhancer/releases) 下载 `dsh-prompt-enhancer-0.53.39.tgz`，解包并装进桌面 profile（脚本会写清单并执行 `pnpm install`）：

   ```bash
   tar -xzf dsh-prompt-enhancer-0.53.39.tgz
   node package/scripts/install-desktop.mjs dsh-prompt-enhancer-0.53.39.tgz
   ```

   脚本会把 tgz 复制到 profile 的 `vendor/` 并指向该副本，之后删掉下载的包也不会让 `pnpm install` 断链。

2. **完全退出** DeepSeek Harness，再重新打开（profile 只在启动时组合，热加载无效）。

3. 在输入框执行 `/enhance 你好`，返回结果的状态行会带 `buildVersion`；或读宿主状态接口 `GET http://127.0.0.1:<port>/prompt-enhancer/state`，看 `buildVersion` 是否为 `0.53.39+<sha>`。

更细的安装、自查与卸载说明见 [INSTALL.md](INSTALL.md)，两处安装命令逐字一致。

## 首次启动与 /state 自查

- 状态接口：`GET /prompt-enhancer/state`。端口是本机监听端口，可用 `netstat -ano | findstr LISTENING` 对照 Harness 进程 PID 找到。
- 关键字段：`buildVersion`（应为 `0.53.39+<构建 sha>`）、`provider`、`model`、`pool.healthy`、`pool.cooling`。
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
npm pack            # 得到 dsh-prompt-enhancer-0.53.39.tgz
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

## 已知限制

- **c2 邮件样例**：8 段结构里，字数区间出现在「篇幅与语气」与「交付」；「验收」段只写“核对字数”，不重复 200–250 区间。
- **没有新增 90 条**：0.53.39 未单独重跑 90，产品行为继承 0.53.30 的 90 条验收；阶段 B 的 B0–B3-fix-4 离线基线证据保存在仓库 `test/stage-b/`（不随包分发）。
- **宿主兼容性**：宿主实测 0.3.0-rc.4 不在 `engines.dsh` 声明范围，本轮不放宽，留待阶段 G 真实桌面验证后决定。
- **仅桌面 profile**：CLI 对 `desktop` 有硬编码拦截，本包只保证桌面端安装路径。
- **非官方**：与宿主内部接口耦合，dsh 升级后可能需要跟版。

## 版本

- **0.53.39**（2026-12-24）：阶段 B 收口与门禁版本（B01–B10 实现与判定、B3-fix 至 B3-fix-4 边界修复；离线测试 533 全过，0 真实模型调用；B0–B3-fix-4 基线 114/114，未重跑 0.53.30 的 90 条）。
- **0.53.38**（2026-12-24）：阶段 A 验收与关键修复（A01–A08 全部通过；A04 回归输入重定义并登记，A08 安装脚本加固与回滚，A06-D1 历史恢复元数据修复）；495+ 离线测试，0 真实模型调用；继承 0.53.30 的 90 条验收。
- **0.53.37**（2026-12-21）：新增项目图标并在 README 顶部与插件面板/底部入口展示；仅图标与版本号，产品行为与 0.53.36 相同；继承 0.53.30 的 90 条验收。
- **0.53.36**（2026-12-16）：仓库迁移到 Guo-CongCong，更新文档与包内链接；仅文档与版本号，产品行为与 0.53.35 相同；继承 0.53.30 的 90 条验收。
- **0.53.35**（2026-12-16）：新增真实界面截图与录屏 GIF（仅文档与版本号，产品行为与 0.53.34 相同）；继承 0.53.30 的 90 条验收。
- **0.53.34**（2026-12-15）：首个公开发布；包内去掉 `dist/test`，安装改为从 Releases 下载，补齐仓库元数据。产品逻辑继承 0.53.30。

更早的完整历史见 [CHANGELOG.md](CHANGELOG.md)。

## 许可

MIT，见 [LICENSE](LICENSE)。