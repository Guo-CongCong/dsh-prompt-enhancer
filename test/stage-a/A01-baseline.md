# A01 封存可追溯基线（阶段 A 第一轮）

- 记录时间：2026-12-22 17:39:35 +08:00
- 状态：**PASS**（现场实测完成，机器可读记录见 `A01-baseline.json`）
- 工作仓库：`<REPO>`
- 基线：tag `v0.53.37` = `2624b0d048a0b938750ff68bbd3efac08bd23a8d`（tree `c8f61530e281ea45fe1e25e3c396374966c567e3`）
- 候选分支：`stage-a`（从 `2624b0d` 创建；不改 main / tag / 远端 / 版本号）

## 1. 源提交与锁文件

| 项 | 值 |
| --- | --- |
| 源提交 | `2624b0d048a0b938750ff68bbd3efac08bd23a8d`（短 `2624b0d`） |
| 源树 | `c8f61530e281ea45fe1e25e3c396374966c567e3` |
| 父提交 | `d432705e43d1db1fb5367a7076ba5932291691d7` |
| package.json | 1,960 B，SHA256 `A971E9E23BE43A2CC1095A568E7DF97C500804F6BDE6560910674D1F7E26A18F`，version 0.53.37 |
| package-lock.json | 1,627 B，SHA256 `8EFA617B44E174F16C76521526CCD98A806D4206EC3097CC38A020E860D4C808` |

> **同号重发说明**：v0.53.37 曾同号重发。旧 `d432705` / 446,005 B（SHA256 `A21865D30BD9C5732A3E56C6E7458D15C1C12D8DEE57C0F342EDD42EF7BC14BE`）已作废，**不追溯**；本轮基线以 `2624b0d` 为准。

## 2. 包摘要与 Release / CI

| 项 | 值 |
| --- | --- |
| 制品 | `dsh-prompt-enhancer-0.53.37.tgz`，451,618 B，149 文件 |
| SHA256 | `C600DE2B085B2428BC84CB5A5A96703D78FAEC0A47E68811094DBA2DC8A44935` |
| build-info | `0.53.37+2624b0d`，dirty=false，builtAt `2026-12-21T07:13:16.310Z` |
| Release v0.53.37 asset | size 451618，digest `sha256:c600de2b085b2428bc84cb5a5a96703d78faec0a47e68811094dba2dc8a44935` |
| CI | run 50749416205（`ci`，head `2624b0d`，completed/success） |

## 3. 现场环境（2026-12-22 17:29 +08:00 实测）

| 项 | 值 |
| --- | --- |
| OS | Microsoft Windows 11 家庭版（注册表 ProductName=Windows 10 Home），23H2，10.0.22631.4602（Build 22631，UBR 4602），64 位，EditionID=Core |
| Node | v22.23.2（满足 engines `^22.19`） |
| npm | 10.9.8 |
| CPU 架构 | AMD64 |
| DSH 宿主版本 | **0.3.0-rc.4**（`<DSH_INSTALL>/DeepSeek Harness.exe` FileVersion 与卸载注册表 DisplayVersion 一致；`<DSH_INSTALL>/version` 是 Electron 44.11.5，不是宿主版本；无运行中 Harness 进程） |
| DSH 安装位置 | `<DSH_INSTALL>` |

## 4. 源码构建 vs 发行安装（分开登记）

| 项 | 源码构建（仓库内构建产物） | 发行安装（桌面 profile 安装态） |
| --- | --- | --- |
| 位置 | `dist/build-info.json` | `<HOME>/.dsh/profiles/desktop/node_modules/dsh-prompt-enhancer/dist/build-info.json` |
| buildVersion | `0.53.37+2624b0d` | `0.53.37+2624b0d` |
| gitSha / dirty | `2624b0d` / false | `2624b0d` / false |
| builtAt | `2026-12-21T07:13:16.310Z` | `2026-12-21T07:13:16.310Z` |
| 关联制品 | 与发行 tgz 同源（2624b0d） | profile 依赖 `dsh-prompt-enhancer: file:.../vendor/dsh-prompt-enhancer-0.53.37.tgz`；vendor tgz 451,618 B，SHA256 `C600DE2B…4935`（与 Release asset 一致） |

> 答疑快照里的“安装态 0.53.34 / 宿主 0.2.x”已过时，**禁止伪报**；以上为本次现场实测：宿主 `0.3.0-rc.4`，桌面 profile 安装态 `0.53.37+2624b0d`。

## 5. 起始清理

- 仓库根未跟踪的 `package/` 确认为 `dsh-prompt-enhancer-0.53.37.tgz` 解包残留：149 文件，树摘要 `5fd20e4df62ac54e727fe60e3f662401a03e9ef3a67c2be6e3f4cde20b7251c0`，与 tmp 解包完全一致。
- 已移出仓库到 `<TEMP>/<scratch>/residue-package-0.53.37-2624b0d`（未删除）；移出后起始 `git status` 干净。
- 从 `2624b0d048a0b938750ff68bbd3efac08bd23a8d` 创建本地分支 `stage-a` 后开始工作。

## 6. 复核命令

见 `A01-baseline.json` 的 `verificationCommands`（git rev-parse、Get-FileHash、系统/版本注册表、VS 文件版本、profile build-info、`gh run view` / `gh release view`）。