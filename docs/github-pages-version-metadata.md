# GitHub Pages 版本信息

公开元数据仓库：[PDF-Guard-Remover-Update](https://github.com/curtis110101010/PDF-Guard-Remover-Update)

应用读取地址：`https://curtis110101010.github.io/PDF-Guard-Remover-Update/update.json`

该仓库只公开版本号和更新日志；主程序仓库、安装包与网盘链接保持独立。

## 发布新版本

1. 在公开仓库网页打开 `update.json`，选择编辑。
2. 修改 `version`、`publishedAt` 和 `releaseNotes`，然后提交到 `main` 分支。
3. GitHub Pages 会自动发布；打开应用读取地址确认 JSON 已更新。
4. 先将对应安装包上传至网盘，再更新 JSON，避免用户先看到新版本而无法下载。

应用每 24 小时最多查询一次；点击“检查更新”会立即查询。
