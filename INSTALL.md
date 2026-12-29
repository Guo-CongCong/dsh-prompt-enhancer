# 安装说明（dsh-prompt-enhancer 0.55.0）

本文与 `README.md` 的「三步安装」段一致；细节以此文为准，两处命令如无同步修改即视为 bug。

> 非官方插件，与 DeepSeek 官方无关。

## 0. 前置

- DeepSeek Harness 桌面端，`package.json.engines.dsh` 要求 `>=0.2.0 <0.3.0`。
- Node `^22.19 || >=24`。
- profile 名固定为 `desktop`（CLI 对它有硬编码拦截，只能直接改 profile 清单）。
- 宿主已自带 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`；本包不声明 `peerDependencies`。
- 纯本地模板不需要网络；只有配置 BYOK 才需要出网。

## 1. 安装

从 [Releases](https://github.com/Guo-CongCong/dsh-prompt-enhancer/releases) 下载 `dsh-prompt-enhancer-0.55.0.tgz`，解包后运行安装脚本（脚本随包分发在 `scripts/`）：

```bash
tar -xzf dsh-prompt-enhancer-0.55.0.tgz
node package/scripts/install-desktop.mjs dsh-prompt-enhancer-0.55.0.tgz
```

脚本做三件事：

1. 备份 `~/.dsh/profiles/desktop/package.json`（`*.bak-install-<时间戳>`）；
2. 把 tgz 复制到 `~/.dsh/profiles/desktop/vendor/`，依赖写成指向该副本的 `file:` 路径——**下载的 tgz 之后可以删，`pnpm install` 不会断链**；
3. 在 profile 目录执行安装器（依次尝试 `pnpm`、`corepack pnpm`，脚本只用这两种），安装前严格校验包版本、entry 与 `build-info.json`，安装后核验已装 `package.json`/`build-info.json`，失败会回滚并给出失败分类，同时把插件加入 `dsh.profile.bundles`。

退出码为 0 后仍须核验安装物 `package.json` 与 `dist/build-info.json`（版本、`gitSha`、`dirty` 与候选包一致）并通过脚本核验，才算装好；仅凭 exit 0 或输出「依赖已落地：entry.js 存在」不能单独判定成功。

## 2. 首次启动

**完全退出** DeepSeek Harness 再打开。profile 只在启动时组合，热加载无效。

## 3. 自查

- 输入框执行 `/enhance 你好`，结果状态行会带 `buildVersion`。
- 或读宿主状态接口：

  ```bash
  # 端口是本机监听端口，用 Harness 进程 PID 对照
  netstat -ano | findstr LISTENING
  curl http://127.0.0.1:<port>/prompt-enhancer/state
  ```

  期望 `buildVersion` 为 `0.55.0+<构建 sha>`；`provider` 在未配 BYOK 时为本地模板，配置后为 `profile`。
- 再核一次安装态：

  ```bash
  cat ~/.dsh/profiles/desktop/node_modules/dsh-prompt-enhancer/dist/build-info.json
  cat ~/.dsh/profiles/desktop/node_modules/dsh-prompt-enhancer/package.json
  ```

  版本应为 `0.55.0`，`build-info.json` 的 `version`/`buildVersion`/`gitSha`/`dirty` 应与 Release 说明一致。

## 4. BYOK（可选）

1. 配置页选 **DeepSeek** 预设，地址保持 `https://api.deepseek.com`。
2. 粘贴自己的 API key；key 只存本地 `~/.dsh/prompt-enhancer/providers.json`，不上传、不写日志。
3. 保存后试一条 `/enhance`，`provider` 显示 `profile` 即为走通。

## 5. 卸载

```bash
node package/scripts/install-desktop.mjs --uninstall
cd ~/.dsh/profiles/desktop && pnpm install
```

然后重启 Harness。脚本会备份清单（`*.bak-uninstall-<时间戳>`）；`vendor/` 里的 tgz 副本不会自动删除，可手动清理。

## 6. 从源码构建

```bash
npm ci
npm run build
npm test
npm pack
```

## 7. 常见问题

- **找不到 profile**：先启动一次 Harness，让它创建 `~/.dsh/profiles/desktop`。
- **`pnpm` / `corepack pnpm` 两种安装器都失败**：手动 `cd ~/.dsh/profiles/desktop && pnpm install`，再重启。
- **版本没变**：确认是「完全退出」而不是关窗口；`/state.buildVersion` 仍是旧值说明宿主没重启。
- **`pnpm install` 报找不到 tgz**：检查 `~/.dsh/profiles/desktop/vendor/` 下的副本是否被手动删除，重新执行安装脚本即可。

## 8. 阶段 C 最新能力与默认留存/清理

- **访问策略与实时注入**：总开关、运行时开关、禁用目录与 managed 策略统一为 `effectivePolicy`，前置到 HTTP、宿主 pre-step/submit、面板/命令与注入入口；实时回调同步读取最新策略，关闭或 disposed 后硬拒绝且不可重开，拒绝路径 0 插件注入、0 模型调用、0 新增正文。
- **字段边界与通道授权**：源文、当前稿、补充要求、组合文与待发送上下文统一限长与敏感标记阻断；本地模板、宿主模型、自配服务分别授权，默认仅本地，不向未授权通道回退、重试或探测；保存配置只做格式校验，刷新模型列表与连接测试走独立授权入口。
- **去重、无痕与分层留存**：重复与非用户事件统一处置并按项目/会话隔离；无痕模式与关闭持久化不落正文（客户端版本、结果、历史、会话、缓存、幂等、反馈、审计、诊断等分层 0 新增）；结果默认最多 50 条、单条正文 16KiB 上限且超限直接拒绝不截断，客户端版本最多 5 条。
- **清理与失败回执**：“清除全部插件文本”经范围预览与严格确认后清理插件正文层，**保留服务配置（`providers.json`、密钥与配置层）和宿主历史**；原“清空记录”仍只删除 `results.jsonl`。逐层回执含 `cleared/failed/skipped`，失败项可重试；部分失败不虚报全部清空，`cleanup.json` 单调 epoch 阻止迟到请求与旧版本复活。
- **跨项目与缓存隔离**：缓存键包含项目、会话、规则、语言、模型、来源与授权快照，先鉴权后读缓存；权限撤销、提供方/策略变更、会话关闭与项目切换即失效；结果、历史与客户端版本按项目隔离，客户端缺项目标识时 fail-closed。
- **旧配置 schema v2 内存迁移与反例**：旧配置自动内存迁移、不回写磁盘；旧平面键与未知键不生效且诊断脱敏；`cloud.enabled:true` 不自动扩权；managed 冲突覆盖并记录锁定，managed 未来或非法版本全入口 fail-closed。

## 9. 阶段 D 能力与兼容说明

- **D01–D10 质量与契约**：统一响应/质量/保存 `outcome` 五段结构；细分内容失败并落实再次修改；维护多轮约束台账与冲突确认；防止迟到结果覆盖新稿；流式能力查询与操作编号；取消与半成品草稿；统一截止时间；失败分类与限次重试；`modelSource` 标注请求/实际模型、来源、回退原因与耗时。
- **旧记录与降级显示**：`local-template`/`none` 实际模型为空串；旧记录不合成 `modelSource`，界面显示“未验证”；结果卡、历史卡与状态页透传统一口径。
- **验证边界**：离线测试 704/704，0 真实模型调用、0 真实外连、0 真实等待；`engines.dsh` 保持 `>=0.2.0 <0.3.0` 不放宽。