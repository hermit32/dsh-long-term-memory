# RC3 变更摘要（第二轮独立审查问题处理）

本文件记录 RC3 相对 RC2 的处理结果。内部版本保持 `2.4.0-2c4.0`，RC3 仅为候选包标识；不新增功能、不改动记忆算法与配置默认值、不上传 GitHub。

## 1. 安装器 YAML 配置识别与合并

- 新增并锁定 `yaml@2.9.1` 依赖（更新 `package.json`、`pnpm-lock.yaml`、`THIRD_PARTY_NOTICES.md`、`MANIFEST.json`）。
- 重写 `install/configure-profile.mjs` 的配置识别/合并为 YAML Document/AST 方案：
  - 支持带单/双引号的 `id`、`id` 后行内注释、UTF-8 BOM、`name` 在 `id` 前及其他键顺序；
  - 安装前后本插件只有一个有效条目；
  - 只修改本插件条目；其他插件的配置、注释、格式、键顺序与自定义值尽量原样保留；
  - `!!js` 等标签仅作为不执行的文本节点保留（其他插件中原样输出）；本插件条目/config 中的自定义标签、解析错误、重复条目、嵌套条目直接停止，不追加新条目、不写文件；
  - 缺失配置键按模板补齐，用户已有值/自定义参数保留；路径冲突仍按 RC2 的 `--keep-existing-paths` / `--confirm-overwrite` 机制处理。
- 兼容性验证：将生产 profile 配置复制到实验室副本后成功解析/合并，`!!js` 与其他插件配置保持原样（未修改生产 profile）。
- 回归测试：`test/installer-yaml.test.js`（3 项，覆盖引号/注释/BOM/键顺序、异常结构停止、插入保留）。

## 2. 回滚与恢复安全

- 备份只允许创建在**全新目录**；已存在（无论是否为空）的备份目录一律拒绝复用，不覆盖旧备份。
- 备份元数据在全部文件复制并校验后最后写入，记录：`schemaVersion`、`complete`、`installId`、`tool`、所属 `profileDir`、三个文件（`package.json` / `cordis.patch.yml` / `pnpm-lock.yaml`）的原始存在性/SHA-256/字节数，以及本次安装允许的状态集合。
- 恢复前完成全部校验且通过前不写任何目标文件：
  1. 备份目录存在且为目录；
  2. `meta.json` 存在且可解析、`schemaVersion`/`complete`/`installId`/`profileDir`/`tool` 完整；
  3. 备份所属 profile 规范路径与目标一致；如指定 `--install-id` 则必须一致；
  4. 备份目录只含预期文件，所有备份文件存在性、字节与 SHA-256 与元数据一致；
  5. 目标文件当前状态属于“原始状态”或“本次安装记录的状态”（原始、写入后、pnpm 运行后）；无法确认来源则停止恢复并保留备份；
  6. 全部校验通过后才写入目标文件，并在写入后复核。
- `install.ps1` 仅在本次安装的完整备份（`meta.json` 的 `complete=true` 且 `installId` 与本次安装令牌匹配、profile 一致）存在时才自动恢复；否则不执行恢复并报错。
- 无论配置是否有变化，`configure-profile.mjs` 都创建备份（在配置写入前）；`install.ps1` 在 profile `pnpm install` 结束（成功或失败）后调用 `configure-profile.mjs --record-state`，把本次安装可能修改的 `package.json`/`pnpm-lock.yaml` 状态记入允许集合，避免正常安装失败被误判为外部修改。
- 恢复失败、备份目录不存在、备份不完整或校验失败时，`configure-profile.mjs --restore` 返回非零退出码并说明原因。
- `install.ps1` 的 `-Profile` 参数改为 `[Alias('Profile')]$ProfileName`，避免与 PowerShell 自动变量 `$PROFILE` 冲突（命令行 `-Profile` 用法不变）。
- 回归测试：`test/installer-rollback-safety.test.js`（7 项）。

## 3. 灾难恢复文档

- 更新 `DISASTER_RECOVERY.md` 第 3.3/3.4 节：
  - 恢复时优先在首次安装命令直接传入 `-MemoryDir`（必要时 `-GlobalMemoryDir`），一次完成配置指向，避免二次配置；
  - 说明与路径冲突确认机制一致的后续变更方式：默认停止；`-KeepExistingPaths` 保留原路径；显式新路径 + `-ConfirmOverwrite` 覆盖；换工作区未显式给新 `-MemoryDir` 时停止；不迁移/合并/清空/删除记忆。
- 同步更新 `INSTALL.md`、`INSTALL_FOR_DSH.md` 的 YAML 识别、备份/恢复校验说明。

## 4. 测试覆盖

- 保留 RC2 七项已更新测试及全部 RC2 回归测试。
- 新增 `test/full-snapshot-sequence.test.js`：通过真实的 `session/event`（`compaction/end`）与 `agent/pre-step` 入口，连续 12 次模拟上下文压缩恢复：
  - 每次注入恰好 1 个独立的 `post-compaction` 完整快照（超过旧 8 次累计限制）；
  - 校验快照内容（“长期记忆快照” + 最新记忆）、同步状态（当前全部活动条目的同步哈希）；
  - 同一压缩再次 pre-step 不追加消息、不重复注入；不新增生产接口、不修改注入算法。
- 最终完整测试：**553 项全部通过**（553/553，0 失败，0 跳过）。

## 5. 记忆筛选行为（按决定不实施）

按第二轮审查确认：不实施自定义过滤词配置，不恢复任何私人关键词，保留 RC2 的通用化筛选方案；未修改 `lib/curator.js` 的筛选逻辑，也未新增配置键（配置键仍为 158）。

## 6. 操作安全

- 在独立临时目录完成安装与测试。
- 未使用 PowerShell 自动变量名（`$HOME`、`$PROFILE` 等）作为写入/路径变量；`install.ps1` 的 `-Profile` 参数改为别名形式。
- 未删除任何已有目录；未修改生产插件、生产记忆、desktop profile、原始工作区；未上传 GitHub；未调用真实付费模型。

## 7. 未做 / 未验证

- 未实现自定义过滤词配置（按审查决定）。
- 未调用真实付费模型；未在真实生产记忆上做恢复演练；未验证 Windows 以外平台。
- 未上传 GitHub、未修改 RC1 / RC2 ZIP 与既有目录。
