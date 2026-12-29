# 测试报告（RC3 历史基线）

正式版的测试结果请见 [STATUS.md](../STATUS.md)。

## 1. 结论摘要

| 项目 | 结果 |
|---|---|
| 主测试套件（`node --test`） | **553 项：553 通过，0 失败，0 跳过，0 取消**（RC2 为 542/542/0） |
| RC3 新增测试 | YAML 安装器 3 项、回滚安全 7 项、连续强制完整快照 1 项（内含 12 轮压缩恢复） |
| RC2 修复保留 | 七项过期测试更新、只读检查、渠道授权、安装器合并/回滚、隐私脱敏均保留并通过 |
| 隐私扫描（通用规则） | 0 项发现 |
| 配置一致性 | 155 个非路径配置键与生产 2.4.0-2c4.0 生效值对比，0 不一致；仅新增 `yaml@2.9.1` 安装期依赖 |
| 安装测试 | RC3 全新安装、升级重装（无变化）、离线模型/Wheel、模型自检、profile 备份与回滚测试均通过 |
| DSH 隔离加载 | 独立 `DSH_HOME` / profile / 端口 51332 启动，无 import/activate 错误；`/state` 返回 200，`version = 2.4.0-2c4.0`，embedding available |
| 最终 RC3 ZIP 解压复验 | 见 4.6 节（解压后重新执行检查与测试） |
| 真实付费模型 | **未调用**（依用户要求） |

测试均在隔离实验室副本中进行；生产插件、生产记忆目录、desktop profile 与原始工作区未修改。

## 2. 环境

| 项目 | 版本/说明 |
|---|---|
| 操作系统 | Windows 10/11 x64（Windows PowerShell 5.1 环境） |
| Node.js | 26.15.1 |
| pnpm | 12.30.1 |
| DeepSeek Harness | 桌面运行时 0.2.2-rc.3（隔离副本引用） |
| Python | 3.12.8 embeddable（隔离安装） |
| NumPy / ONNX Runtime / tokenizers | 2.1.3 / 1.20.1 / 0.20.3 |
| 向量模型 | BGE-M3 ONNX INT8，revision `25b9af8e87a38eb120cfe87125383677b9cd309e` |
| YAML 解析依赖 | `yaml@2.9.1`（插件直接依赖，锁文件固定） |
| 测试隔离 | 独立工作区、profile、端口、`DSH_HOME`、记忆目录；实验室运行设置 TEMP/TMP 到 RC3 实验目录内 |

## 3. 主测试套件

```powershell
$env:FEIYU_TEST_PYTHON = '<隔离插件目录>\runtime\embedding\python\python.exe'
node --test --test-concurrency=4
```

结果：`tests 553 / pass 553 / fail 0 / skipped 0 / cancelled 0 / todo 0`。原始完整日志仅保存在隔离实验室，不打包。

### 3.1 历史对照

| 阶段 | tests | pass | fail | skipped |
|---|---:|---:|---:|---:|
| RC1 脱敏前基线（生产源码） | 530 | 520 | 10 | 0 |
| RC1 脱敏后 | 530 | 523 | 7 | 0 |
| RC2 | 542 | 542 | 0 | 0 |
| RC3 | 553 | 553 | 0 | 0 |

### 3.2 RC3 新增/更新的回归测试

**新增（共 11 项）**

- `test/installer-yaml.test.js`（3 项）：
  - 单引号/双引号 id、id 后行内注释、UTF-8 BOM、`name` 在 `id` 前等写法均被识别，安装后本插件只有一个条目；用户自定义值、缺失键补齐、其他插件配置/注释/`!!js` 均保留；
  - YAML 语法错误、重复插件条目、嵌套插件条目、本插件条目含自定义标签时停止且不改写文件；
  - 仅含其他插件时插入本插件，保留文件头注释、其他插件注释/值/`!!js`。
- `test/installer-rollback-safety.test.js`（7 项）：
  - 已存在的非空备份目录被拒绝复用，profile 与旧备份均不被修改；
  - 备份文件 SHA-256 不一致时拒绝恢复，且校验完成前不写任何目标文件；
  - 备份目录不存在时恢复命令返回非零退出码；
  - 备份 `complete=false`、`installId` 不符、所属 profile 不符时拒绝恢复；
  - 目标文件被外部修改后停止恢复并保留备份，不强制覆盖；
  - 配置无变化时仍创建完整备份，且 pnpm 修改锁文件后失败能自动回滚（`install.ps1` + fake pnpm）；
  - `configure-profile` 在 `changed:false` 时仍返回可回滚备份。
- `test/full-snapshot-sequence.test.js`（1 项，覆盖 12 轮）：
  - 通过真实 `session/event` 的 `compaction/end` 与 `agent/pre-step` 入口连续模拟 12 次上下文压缩恢复；
  - 每次均产生 1 个独立的 `post-compaction` 完整快照（超过旧 8 次累计限制），内容含“长期记忆快照”和最新记忆；
  - 每次快照的同步状态包含当前全部活动条目（ID → 同步哈希）；
  - 同一压缩再次 pre-step 不追加消息、不重复注入；每轮决策内没有额外的重复记忆消息。

**RC2 保留的测试**

- `test/installer-profile.test.js`（6）、`test/installer-rollback.test.js`（1）、`test/repair-summary-index-readonly.test.js`（3）、`test/taxonomy-channel.test.js`（2）；
- 七项过期测试更新（空会话延迟注入、增量同步优先、删除/归档失效通知、长期摘要动态预算与保留优先、`PROFILE_PROMPT_VERSION = 3`）全部保留并通过；
- 全仓库测试数据保持 RC2 的完全虚构内容。

### 3.3 RC2 七项更新测试复核

七项测试在 RC3 中未回退，仍然通过；本轮未发现新的真实功能缺陷。

## 4. 安装与运行时验证

### 4.1 RC3 安装器（隔离 profile）

在独立 `DSH_HOME` 与独立 profile（`rc3test`）执行 RC3 `install.ps1`（离线模型/Wheel）：

- 插件 `pnpm install --frozen-lockfile` 与 profile 依赖安装通过；
- profile 写入 `link:` 依赖、`dsh-memory-feiyu` bundle 与完整配置（158 键）；仅一个有效插件条目；
- `assistedEnabled=false`、`assistedShadow=true`、`embeddingEnabled=true`；
- 运行后端、模型校验与 worker 自检通过（`ok: true`、dim 1024、norm 1.0、model sha256 前缀 `2237f770aad5c71b`）；
- 安装输出显示配置回滚副本路径；`record-state` 记录了 pnpm 修改后的锁文件状态。

随后对同一 profile 再次执行升级/重装（无配置变化）：退出码 0，仍只有一个插件条目，生成新的完整备份并成功记录安装后状态。

### 4.2 生产 profile 兼容性（只读副本）

将生产 profile 的 `cordis.patch.yml` / `package.json` 复制到实验室副本后运行 YAML 解析/合并：

- 成功解析生产文件中的 `!!js` 标签（仅作为不执行的文本节点保留）；
- 仅有一个 `dsh-memory-feiyu` 条目，其他插件配置与 `!!js` 行保持原样；
- 改动仅发生在实验室副本中；生产 profile 未被修改。

### 4.3 YAML 安全实现检查

- `yaml@2.9.1` 仅用于解析/生成 Document；不执行任何标签代码；
- 本插件条目或 config 内出现显式标签（含 `!!js`）时停止；其他插件中的 `!!js` 原样保留；
- 解析失败、重复/嵌套条目均在任何写入前停止（退出码非零）。

### 4.4 回滚与恢复安全

- 备份使用全新目录；已有目录（即使非空且含有效旧备份）直接拒绝；不写 profile、不触碰旧备份。
- 备份元数据最后写入，包含 `complete`、`installId`、`profileDir`、三个文件 SHA-256 与允许状态。
- 恢复校验顺序：备份目录存在 → meta 完整 → 安装标识/所属 profile → 文件集合 → 全部备份文件 SHA-256 → 目标文件状态；全部通过后才写目标。
- 备份 SHA-256 被篡改时恢复失败且目标文件未被部分写入。
- 外部修改目标文件时恢复停止，保留备份并给出原因；不强制覆盖。
- 备份不存在 / `complete=false` / `installId` 或 profile 不符 → 恢复命令返回非零。
- 无配置变化时仍创建备份；pnpm 修改锁文件后失败，`install.ps1` 自动恢复原 package.json、cordis.patch.yml 与 pnpm-lock.yaml。

### 4.5 DSH 隔离实例

- 独立 `DSH_HOME`、独立 profile `rc3test`、独立端口 51332 启动，日志无 `failed to import`/`failed to activate`；
- 用启动 URL 的 token 取得会话 Cookie 后 `POST /api/dsh-memory-feiyu/state`：`status 200`、`ok true`、`version "2.4.0-2c4.0"`、`embedding.enabled true`、`embedding.available true`、`privateWorkspace` 为隔离工作区；
- 未在生产 profile 上启动。

### 4.6 最终 RC3 ZIP 解压复验

将 RC3 ZIP 解压到新的空目录后复核（详见打包记录）：

- 文件清单与 ZIP 条目使用 `/` 路径，根目录为仓库内容，无 ReparsePoint/Junction；
- `node tests/privacy-scan.mjs .`：0 项发现；
- `node tests/check-package.mjs . --release`：全部通过（含 MANIFEST 与 FILE_MANIFEST 哈希互验）；
- `pnpm install --frozen-lockfile`：通过；
- `node --test --test-concurrency=4`：**553 / 553 / 0 / 0**，与 RC3 源目录一致。

## 5. 隐私与配置验证

- 通用扫描 `node tests/privacy-scan.mjs .`：0 项发现；
- RC3 未新增隐私材料；RC2 的自然语言脱敏结果保留；
- 生产生效配置与候选配置对比：155 个非路径键 0 不一致；仅新增 `yaml` 安装期依赖及更新锁文件；
- 按第二轮审查确认，未实现自定义过滤词配置，未恢复私人关键词，也未新增相关配置项。

## 6. 未验证 / 未执行

1. **真实付费模型调用**：按用户要求不调用；Curator、Dreaming、Deep、Assisted 的真实模型端到端未执行（相关逻辑以替身/模拟覆盖）。
2. **真实生产记忆的灾难恢复演练**：不读取/复制真实记忆，未在真实数据上演练。
3. **生产 desktop profile 启动**：未修改、未重启生产 profile（仅使用其只读副本验证 YAML 兼容）。
4. **非 Windows 平台**：安装器与 Python embeddable 只验证 Windows x64；Linux/macOS 未验证。
5. **完整设置页人工点击**：DSH 实例与 Host API 已验证；未逐步点击所有设置页控件。

## 7. 验收口径说明

RC3 仅为修复第二轮审查问题新增测试与安装器改动，未修改记忆算法、配置默认值或提示词；未为了通过测试删断言、跳过测试或调低阈值。内部版本保持 `2.4.0-2c4.0`。
