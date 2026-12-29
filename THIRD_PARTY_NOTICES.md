# 第三方声明

本仓库自身代码以 [MIT](LICENSE) 发布。运行时依赖 DeepSeek Harness；向量运行环境和模型由安装脚本从固定来源下载，**不随发布 ZIP 分发**。

## 1. Node 直接依赖

| 包 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| `@deepseek-ai/schemastery` | 3.19.0 | MIT | 插件 `Config` schema |
| `@deepseek-ai/cosmokit` | 1.9.0 | MIT | schemastery 的间接依赖 |
| `@standard-schema/spec` | 1.1.0 | MIT | schemastery 的间接依赖 |
| `yaml` | 2.9.1 | ISC | RC3 安装器（`install/configure-profile.mjs`）的安全 YAML 解析 |

`@deepseek-ai/*` 随 DeepSeek Harness 安装；`yaml` 作为插件依赖由 `pnpm-lock.yaml` 锁定版本与完整性哈希（安装时由 pnpm 获取）。本仓库不打包其源码。

## 2. DeepSeek Harness

DSH 及其 `@deepseek-ai/*` 包不随本仓库分发。当前 DSH 自身为 MIT；具体版本与许可证以你的 DSH 安装为准。

## 3. BGE-M3 ONNX INT8 模型

| 项目 | 内容 |
|---|---|
| 上游模型 | `BAAI/bge-m3`（MIT） |
| ONNX 转换仓库 | `onnx-community/bge-m3-ONNX`，revision `25b9af8e87a38eb120cfe87125383677b9cd309e` |
| 本地文件 | `model_int8.onnx`、`tokenizer.json`、`config.json`、`tokenizer_config.json`、`special_tokens_map.json` |
| 完整性 | 每个文件的 SHA-256 与字节数记录在 `install/model-manifest.json` |

模型不随 ZIP 分发，由 `install/install-embedding.ps1` 下载并校验，或从已有本地目录复制并校验。模型可能另有上游使用条款，部署前请阅读 `BAAI/bge-m3` 与 `onnx-community/bge-m3-ONNX` 的模型卡与许可证。

## 4. Python 运行环境与 wheel

安装器默认下载 Python 3.12.8 Windows embeddable package（PSF License）与 pip 26.3.1（MIT）。固定 wheel 列表见 `install/wheel-manifest.json`，版本与哈希锁见 `install/requirements-embedding.txt`。主要组件：

| 组件 | 版本 | 许可证 |
|---|---|---|
| onnxruntime | 1.20.1 | MIT |
| numpy | 2.1.3 | BSD-3-Clause |
| tokenizers | 0.20.3 | Apache-2.0 |
| huggingface-hub | 0.36.2 | Apache-2.0 |
| requests | 2.34.2 | Apache-2.0 |
| PyYAML | 6.0.5 | MIT |
| sympy | 1.14.0 | BSD-3-Clause |
| protobuf | 7.37.0 | BSD-3-Clause |
| coloredlogs | 15.0.1 | MIT |
| humanfriendly | 10.1 | MIT |
| flatbuffers | 26.12.11 | Apache-2.0 |
| psutil | 6.1.0 | BSD-3-Clause |
| certifi | 2026.11.20 | MPL-2.0 |
| tqdm | 4.70.2 | MPL-2.0 AND MIT |
| packaging | 26.4 | Apache-2.0 OR BSD-2-Clause |
| filelock | 4.6.2 | MIT |
| fsspec | 2026.9.0 | BSD-3-Clause |
| idna | 3.22 | BSD-3-Clause |
| urllib3 | 2.8.1 | MIT |
| charset-normalizer | 3.5.3 | MIT |
| colorama | 0.4.6 | BSD-3-Clause |
| pyreadline3 | 3.5.7 | BSD-3-Clause |
| mpmath | 1.3.0 | BSD-3-Clause |
| typing_extensions | 4.16.0 | PSF-2.0 |

精确版本以 `install/wheel-manifest.json` / `install/requirements-embedding.txt` 为准；许可证名称取自 wheel 元数据。再分发 Python wheel 时请保留各自的许可证与版权声明。

## 5. 文档与示例数据

- `examples/AGENTS.example.md`、`examples/PERSONA.example.md` 与 `examples/demo-memory/` 为虚构示例，使用演示用户「阿澈」和演示助手「小满」；
- 图标 `icon.svg` 为本项目素材；
- 未包含真实聊天记录、私人记忆、真实人设、凭据或向量索引。

## 6. 历史来源与许可

旧版记忆系统的来源与许可说明保留在 [UPSTREAM_LICENSE_NOTICE.md](UPSTREAM_LICENSE_NOTICE.md) 与 [docs/licenses/dsh-memory-MIT.txt](docs/licenses/dsh-memory-MIT.txt)。
