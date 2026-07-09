# PDF Guard Remover

一个本地运行的 PDF 桌面工具，支持批量去编辑锁、清理软水印/分层浮水印、清理注释批注。

## 开发运行

```bash
npm install
python -m pip install -r requirements.txt
npm run dev
```

## 本地打包 Windows 安装包

```bash
npm run dist:win
```

产物会输出到 `release/`。

## 更新方案

当前采用双通道更新：

- 软件内 GitHub Releases 自动检查更新
- 软件内提供百度网盘、夸克网盘永久链接，用户点击后用浏览器下载新版

## GitHub Releases 自动更新

正式发布前，先把 `package.json` 里的 GitHub 仓库信息改成你的仓库：

```json
"publish": [
  {
    "provider": "github",
    "owner": "你的GitHub用户名",
    "repo": "你的仓库名"
  }
]
```

注意：这个配置会写进安装包。改完仓库信息后必须重新打包，并让用户安装这版安装包，后续才能自动更新。

本地打包：

```bash
npm run dist:win
```

产物会在 `release/`，其中自动更新需要：

```text
latest.yml
pdf-guard-remover-setup-x.y.z.exe
pdf-guard-remover-setup-x.y.z.exe.blockmap
```

## 网盘下载链接

网盘链接配置在：

```text
src/update-links.ts
```

拿到百度网盘、夸克网盘永久链接后，把对应 `url` 填进去即可。

## GitHub Actions 发布

```bash
npm version patch
git push
git push --tags
```

GitHub Actions 会自动：

1. 构建 Windows 安装包
2. 生成 `latest.yml`
3. 发布到 GitHub Releases
4. 同时上传 `windows-release` 工件作为备份

## 注意

- 分发版会内置 Python worker，不要求用户安装 Python。
- 当前硬水印/扫描件像素水印不做自动擦除，避免误伤正文。
- Windows 自动更新依赖 NSIS 安装版，便携版主要用于免安装试用。
