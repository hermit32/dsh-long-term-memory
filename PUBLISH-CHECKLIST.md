# 发布前检查

- [ ] 核对版本、更新记录、许可证及依赖锁文件，确认 README 链接可用。
- [ ] 检查文档、提示词、源码、截图和测试里的自然语言与路径，确保演示数据为虚构内容。
- [ ] 用 `node tests/privacy-scan.mjs .` 扫描凭据、路径和运行时残留。
- [ ] 确认部署模板使用通用路径。不要提交个人配置、真实记忆、备份或向量索引。
- [ ] 在隔离副本中按 [安装指南](INSTALL.md) 检查全新安装、重装、路径冲突和回滚。
- [ ] 执行 `node --test --test-concurrency=4` 并记录失败、跳过与未验证项。
- [ ] 更新 `MANIFEST.json` 与 `REPORTS/FILE_MANIFEST.sha256`，在干净树执行 `node tests/check-package.mjs . --release` 与 `node tests/check-demo-data.mjs`。
- [ ] 核对提交差异与目标分支，保留既有历史。推送后比对远端文件并检查 CI。
