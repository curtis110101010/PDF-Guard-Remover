# EdgeOne 版本信息部署（已弃用）

应用每次启动最多每 24 小时读取一次下面的静态文件；用户点击“检查更新”会立即重新读取。该文件只用于显示版本和更新日志。安装包始终通过软件内置的网盘下载入口获取。

## 固定地址

当前软件已改用 GitHub Pages：`https://curtis110101010.github.io/PDF-Guard-Remover-Update/update.json`

在 EdgeOne Pages 创建项目。上传生成目录 `edgeone-site` 的全部内容，平台会运行零依赖的构建脚本并生成 `dist/update.json`。若后续更换二级域名，在下一次发布前同步修改 `electron/main.cjs` 中的 `UPDATE_METADATA_URL`。

## 发布新版本

1. 更新 `package.json` 与 `edgeone/update.json` 的 `version`，两者必须完全一致。
2. 填写 `publishedAt` 和 `releaseNotes`。
3. 执行 `npm run prepare:edgeone`。
4. 将 `edgeone-site` 目录整体压缩为 ZIP 后上传到 EdgeOne Pages。
5. 在项目设置中填写构建命令 `npm run build`，发布目录填写 `dist`。

## JSON 格式

```json
{
  "version": "0.1.13",
  "publishedAt": "2026-07-24",
  "releaseNotes": ["更新内容一", "更新内容二"]
}
```
