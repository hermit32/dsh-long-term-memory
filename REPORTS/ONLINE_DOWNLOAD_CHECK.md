# 在线下载检查（RC2 / RC3）

> 在线下载逻辑与清单（`install/model-manifest.json`、`install/runtime-manifest.json`、`install/wheel-manifest.json`、`install/requirements-embedding.txt`、`install-embedding.ps1`）在 RC1 → RC2 → RC3 均未改动，RC1 的在线下载实测结果仍然适用；RC3 额外执行了隔离 profile 下的全新安装（离线模型/Wheel，Python zip 走在线下载与哈希校验）、升级重装与 DSH 启动验证（见 `REPORTS/TEST_REPORT.md`）。

## 结论

**通过**。默认在线获取路径已实际执行并完成 SHA-256 校验：

- Python 3.12.8 Windows embeddable：下载成功并通过 SHA-256；
- 25 个 Python wheel（含 pip）：全部从 `install/wheel-manifest.json` 中的 PyPI 固定 URL 下载，并全部通过 SHA-256/字节数校验；
- BGE-M3 ONNX INT8 模型的 5 个文件：全部从 Hugging Face 固定 revision URL 下载并校验；
- 模型主文件 `model_int8.onnx` 的实际 SHA-256 前缀为 `2237f770aad5c71b`，与 `install/model-manifest.json` 一致。

## 执行方式

在独立的在线测试副本中执行：

1. 不提供 `-ModelDir` / `-WheelDir`，运行 `install-embedding.ps1` 的在线路径；
2. 分别覆盖模型下载、wheel 下载与 Python zip 下载/解压；
3. 校验后运行 worker 自检（在离线安装测试中另行完成，`ok: true`、dim=1024、norm=1.0）。

未使用真实付费模型，未读取真实记忆，未修改生产目录。

## 备注

- 在线下载速度为环境相关；本次完整模型下载耗时数分钟，但最终哈希与字节数通过。
- 安装器在下载后先写 `.part`，校验通过才移动到正式文件名；哈希不符会停止并保留该临时文件供排查。
- 模型/运行环境不随 ZIP 分发；发布包只带清单与安装脚本。
