# 糸 · Ito Memory

> 把散落在时间里的记忆，织成一段连续的陪伴。

**DeepSeek Harness 的跨会话记忆插件**　·　v2.4.0　·　Windows x64　·　MIT

上周定下的方案，今天换了会话还能接着做。糸把对话中的事实、偏好和共同经历分层保存。新会话先读摘要和索引，聊到具体细节时，再从本地记忆库找回相关原文。

[完整安装](INSTALL.md) · [让 DSH 安装](INSTALL_FOR_DSH.md) · [恢复旧记忆](DISASTER_RECOVERY.md) · [配置手册](docs/configuration.md) · [版本变化](CHANGELOG.md)

## 快速开始

已安装 DSH、Node.js 22 或更高版本和 pnpm 12.x 的 Windows 用户，可以直接把下面这段发给 DSH。

> 请按照 https://github.com/hermit32/dsh-long-term-memory 里的 INSTALL_FOR_DSH.md 完整安装糸 · Ito Memory。先确认目标工作区和 profile，保留已有记忆路径与自定义设置。安装本地向量组件并运行自检。遇到路径冲突先停下来问我，不执行历史重建或迁移。

**换电脑或恢复旧数据时，先读[灾难恢复指南](DISASTER_RECOVERY.md)。** 仓库提供插件和安装工具。要找回自己的记忆，还需要独立保存的记忆目录和配置备份。

<details>
<summary>手动安装 · Windows PowerShell</summary>

首次安装示例。请把工作区路径和 profile 名换成自己的值。插件会链接到下载目录，安装后请保留该目录。

```powershell
git clone https://github.com/hermit32/dsh-long-term-memory.git
cd dsh-long-term-memory
powershell -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1 -Workspace "C:\memory-workspace" -Profile desktop
```

安装器会下载 Python、依赖和 BGE-M3 ONNX INT8 模型，并校验文件。预留约 1.1 GB 空间。安装完成后重启 DSH，打开 **设置 → 记忆**，核对工作区和向量检索状态。首次启用 Curator 只建立基线，旧会话不会自动导入。

</details>

## 记忆怎样流动

```mermaid
flowchart TD
    A[工作区对话] --> B[Curator 提取事实]
    B --> C[短期记忆]
    C --> D[长期摘要与浮动核心]
    C --> E[冷库]
    A --> F[Deep 深度整理]
    F --> G[共同回忆录]
    C --> H[关键词与本地向量检索]
    E --> H
    D --> I[新会话与压缩恢复]
    H --> J[按当前问题召回细节]
    I --> K[对话上下文]
    J --> K
```

| 你想做什么 | 插件怎样处理 |
| --- | --- |
| 继续上次的讨论 | 注入长期摘要、浮动核心与短期索引。后续同步变化，压缩后恢复完整快照。 |
| 找到记不清原话的细节 | 将关键词与本地向量结果合并，按相关性和预算选取原文。 |
| 保留重要经历 | Dreaming 定期整理浮动核心，Deep 提取和关联经历，共同回忆录按时间保存。 |
| 管理过期或错误信息 | 可查看来源、修订条目、归档、遗忘或恢复历史版本。 |

默认模板保留 **500 条活跃短期记忆、10 条浮动核心**。低活跃条目可进入冷库。Curator、Dreaming、Deep、向量检索与自动召回默认开启，实验性的辅助筛选默认关闭。[查看全部 158 个配置项](docs/configuration.md)

## 数据与隐私

记忆文件和向量索引保存在本机。向量计算在本地完成。**后台整理默认使用 DSH 登录的 DeepSeek 账号**，相关对话和记忆片段会按任务发送给模型，可能消耗账号额度。请先阅读[安全说明](SECURITY.md)。

升级会保留现有路径和自定义值，路径冲突时会停止。安装器的回滚副本只覆盖 profile 配置与锁文件。请单独备份自己的记忆库，避免将它放进公开仓库。

## 界面预览

以下截图使用 v2.0.2 的虚构演示数据，当前版本的布局和选项可能不同。

![记忆设置总览](screenshots/01-overview.png)

<details>
<summary>展开其余六张截图</summary>

| 浮动核心 | 长期记忆 |
| --- | --- |
| ![浮动核心](screenshots/02-floating-core.png) | ![长期记忆](screenshots/03-long-term.png) |
| **短期记忆** | **冷库** |
| ![短期记忆](screenshots/04-short-term.png) | ![冷库](screenshots/05-archive.png) |
| **Dreaming** | **设置** |
| ![Dreaming](screenshots/06-dreaming.png) | ![设置](screenshots/07-settings.png) |

</details>

## 开发与验证

- [系统架构](ARCHITECTURE.md) · [数据格式](docs/data-format.md) · [提示词摘录](docs/prompts.md) · [贡献指南](CONTRIBUTING.md)
- [测试结果与局限](STATUS.md) · [功能与配置对照](REPORTS/FEATURE_CONFIG_MATRIX.md) · [文件校验清单](REPORTS/FILE_MANIFEST.sha256)
- [MIT 许可](LICENSE) · [第三方组件](THIRD_PARTY_NOTICES.md) · [上游说明](UPSTREAM_LICENSE_NOTICE.md)

仓库名为 `dsh-long-term-memory`，DSH 注册使用的插件 ID 为 `dsh-memory-feiyu`。升级时请沿用原 ID。
