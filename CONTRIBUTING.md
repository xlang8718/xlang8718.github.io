# 贡献指南

感谢你对 DevOps 知识库的关注！欢迎任何形式的贡献。

## 贡献方式

- **提交 Issue**：发现内容错误、有新的主题建议，请提交 [Issue](https://github.com/xlang8718/xlang8718.github.io/issues)。
- **提交 Pull Request**：修正内容、补充文章、改进排版，欢迎发起 PR。

## 内容规范

1. **文章位置**：所有文章放在 `docs/` 目录下，使用 Markdown 格式。
2. **命名规范**：文件名使用小写字母和连字符，如 `rocketmq-cluster.md`。
3. **侧边栏注册**：新增文章后，需在 `docs/.vitepress/config.mts` 的 `sidebar` 中添加对应入口，保证可访问。
4. **风格统一**：参考现有文章，使用清晰的标题分层、代码块标注语言、实战命令附说明。

## 提交流程

1. Fork 仓库并创建分支：`git checkout -b feature/your-topic`
2. 本地预览验证：`npm install && npm run docs:dev`
3. 本地构建验证：`npm run docs:build`
4. 提交并推送：`git commit -m "docs: 添加 XXX 文章" && git push origin feature/your-topic`
5. 发起 Pull Request，说明变更内容。

## 注意事项

- 区分 dev / prod 环境的配置与建议。
- 涉及账号、密码、密钥的内容请勿提交到仓库。
- 引用外部资料请标注来源链接。
