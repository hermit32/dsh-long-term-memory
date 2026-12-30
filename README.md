# 糸 · Ito Memory

**一个为长期情感陪伴而做的 DeepSeek Harness 记忆插件。**

我希望换一个会话以后，昨天聊到一半的事，今天还能接着说。

比如上周随口说过，阳台上的花一直没开。今天只说一句「终于开了」，我希望对方能想起我等了多久。再过几个月，我也想翻回那天，看看自己当时是怎么讲这件事的。

「糸」有丝线的意思。我想用这根线，把散落在不同对话里的日子串起来。

## 陪伴里值得记住的事

- **最近在意什么**　新会话会带上长期摘要、近期重点和短期记忆目录。聊到细节时，插件会按话题查找相关片段。
- **后来有什么变化**　过去的偏好可以被修正。你可以查看来源、编辑长期记忆，锁定想保留的段落，或让它忘记某件事。
- **一起经历过什么**　在「设置 → 记忆 → 共同日记」里按日期翻阅，搜索一句原话，或沿着「有关联的日子」看看一件事的前因后果。

记忆来自对话中的提取和整理，可能漏记，也可能理解错。想确认一句话当时的意思，可以从日记里展开来源。

## 开始使用

**2.4.2** · Windows x64 · DeepSeek Harness · MIT

[安装说明](INSTALL.md) · [交给 DSH 安装](INSTALL_FOR_DSH.md) · [配置手册](docs/configuration.md) · [更新日志](CHANGELOG.md)

插件只在指定的私人工作区启用记忆。安装后重启 DSH，打开「设置 → 记忆」，确认工作区和本地向量检索状态。

记忆文件和向量索引保存在本机。向量计算在本地完成。后台整理默认通过 DSH 登录的 DeepSeek 账号调用模型，会把任务所需的对话或记忆片段发送给模型，并可能消耗账号额度。[数据与隐私](SECURITY.md)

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

[记忆系统架构](ARCHITECTURE.md) · [数据格式](docs/data-format.md) · [MIT 许可](LICENSE) · [第三方组件](THIRD_PARTY_NOTICES.md) · [上游说明](UPSTREAM_LICENSE_NOTICE.md)
