# A02 断网测试可证明（阶段 A 第一轮）

- 状态：**PASS**（实现完成，定向测试 5/5 通过；完整 `npm test` 结果见 RESULT-CURRENT.md §43）
- 新增/涉及文件（全部在 `test/**` 白名单内）：
  - `test/offline/guard.ts`：断网守卫（替换 `globalThis.fetch`、拦 `http/https.request/get`、`net.connect/createConnection`、`tls.connect`、`dns.lookup`、`dns.promises.lookup`；命中规则返回固定响应，未命中记录外连尝试并抛 `OfflineBlockedError`，code=`ESEC_OFFLINE_BLOCKED`；`assertClean()` 有外连尝试即抛错）
  - `test/offline/preload.ts`：`node --import` 预加载入口；业务模块加载前清掉凭据环境变量（只删除不读取）、读取 `DSH_OFFLINE_RULES` 并安装守卫；缺规则直接 fail-closed
  - `test/offline/scenario.ts`：场景子进程（legit / attack / leak），输出 `OFFLINE_SCENARIO_RESULT:{...}`
  - `test/fixtures/offline/0.53.37/rules.json`：3 条固定响应规则（GET `/models`、POST `/chat/completions` 流式与非流式；假 key `sk-test-offline-0001`）
  - `test/offline-guard.test.ts`：5 条自动化测试
  - `test/stage-a/evidence/A02-*.json|txt`：手工运行留证

## 设计要点（对应 A02 要求）

1. **测试进程启动前阻断外连**：子进程用 `node --import file:///.../dist/test/offline/preload.js dist/test/offline/scenario.js [--attack|--leak]` 启动；preload 在业务模块加载前替换网络出口。缺 `DSH_OFFLINE_RULES` 时 preload 抛错，进程非零退出且场景不执行（fail-closed 测试覆盖）。
2. **模型列表与生成使用固定响应**：规则命中 `GET https://api.deepseek.com/models` 返回固定 3 个上游模型（产品过滤 embedding 后剩 `deepseek-chat`、`deepseek-reasoner`，推荐 `deepseek-chat`）；`POST https://api.deepseek.com/chat/completions` 按请求体是否含 `"stream":true` 分别返回固定 JSON 正文 / 固定 SSE（3 条 delta + `[DONE]`）。
3. **先装替身再保存配置**：`POST /providers` 保存前校验会 `GET /models`；preload 先装守备，保存校验命中 `models-list` 替身（记账 1 次），随后 `/providers/models` 再命中 1 次。
4. **结束前等待后台任务完成**：`/rewrite` 与 `/rewrite/stream` 成功后轮询 `/providers/health`（最多 200×20ms）直到该模型 `status=ok, cooling=false`，并核对 `model-health.json` 写入 `status=ok`；同时核对 `providers.json` 的 `activeId`。
5. **未登记请求必须让测试失败并记录外连尝试次数**：
   - legit 场景结束调用 `assertClean()`，任何未登记外连尝试都会抛错并使子进程非零退出；
   - attack 场景依次攻击 8 类未登记出口（未登记 fetch、已登记 host 上的未登记端点、http.get、https.request、net.connect、tls.connect、dns.lookup、dns.promises.lookup），全部被拦（code=`ESEC_OFFLINE_BLOCKED`），账本 `outboundAttempts=8`，且 `assertClean()` 抛错；
   - leak 场景故意不 catch 未登记 fetch，进程非零退出并把 `ESEC_OFFLINE_BLOCKED` 打到 stderr。
6. **不读真实凭据、不调真实付费模型**：父测试与 preload 均删除 `DEEPSEEK_API_KEY/ARK_API_KEY/MOONSHOT_API_KEY/OPENAI_API_KEY/DSH_PROMPT_ENHANCER_API_KEY` 环境变量；假 key 使用 `sk-test-offline-0001`（匹配 `scripts/secret-scan.mjs` FIXTURE_PATTERN）；状态目录用 `mkdtempSync` 临时目录，不触碰 `<HOME>/.dsh/prompt-enhancer`。

## 实测结果（定向）

命令：`node --test dist/test/offline-guard.test.js` → 5 tests / 5 pass / 0 fail（耗时约 0.7s）。

手工留证运行（2026-12-22）：

| 模式 | 退出码 | 关键计数 | 证据 |
| --- | --- | --- | --- |
| legit | 0 | `stubCalls=4`（models-list 2、chat-completions 1、chat-stream 1），`outboundAttempts=0`，`clean=true`，health=ok | `test/stage-a/evidence/A02-legit.json` |
| attack | 0 | `attacks=8` 全部 blocked（`ESEC_OFFLINE_BLOCKED`），`outboundAttempts=8`，`assertCleanThrew=true` | `test/stage-a/evidence/A02-attack.json` |
| leak | 1 | stderr：`OfflineBlockedError: offline guard blocked fetch GET https://leak-check.invalid/never-allowed (ESEC_OFFLINE_BLOCKED)` | `test/stage-a/evidence/A02-leak.txt` |

## 复现命令

```powershell
Set-Location <REPO>
npm run build
node --test dist/test/offline-guard.test.js
# 手工运行 legit（<TEMP> 为临时状态目录）：
$env:DSH_OFFLINE_RULES = "$PWD\test\fixtures\offline\0.53.37\rules.json"
$env:DSH_PROMPT_ENHANCER_STATE_DIR = "$env:TEMP\pe-offline-manual"
New-Item -ItemType Directory -Force $env:DSH_PROMPT_ENHANCER_STATE_DIR | Out-Null
node --import "file:///<REPO>/dist/test/offline/preload.js" dist/test/offline/scenario.js
```