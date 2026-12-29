# 2.4.0 审查入口

先阅读 [验证记录](../STATUS.md)，再核对 [配置矩阵](FEATURE_CONFIG_MATRIX.md)、[脱敏说明](SANITIZATION_CHANGELOG.md)和[隐私扫描](PRIVACY_SCAN.md)。RC2 与 RC3 报告保留各自的历史结果。

在干净的源码副本中执行 `node tests/check-package.mjs . --release`、`node tests/privacy-scan.mjs .` 和 `node tests/check-demo-data.mjs`。安装依赖后用 `node --test --test-concurrency=4` 运行测试。Windows 上还需验证安装、重装、失败回滚和向量自检。

不要对真实记忆运行历史重建、迁移、回填或部署脚本。备份与恢复请参阅 [灾难恢复指南](../DISASTER_RECOVERY.md)。
