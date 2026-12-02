# PDF Guard Remover 云端账号与卡密后端（Cloudflare Workers + D1）

本目录是 **PDF Guard Remover** 的云端认证、卡密兑换、单设备在线并发控制、存量离线密钥迁移、24 小时静默离线凭据签发以及后台管理系统（Workers Static Assets）的服务端实现。

---

## 目录结构

```text
cloudflare-backend/
├── migrations/
│   └── 0001_init.sql             # D1 SQLite 表结构与初始配置
├── public/                       # 后台管理 Web UI 静态资源（由 Workers Static Assets 托管）
├── scripts/
│   └── generate-lease-keypair.mjs # Ed25519 离线凭据密钥对生成脚本
├── src/
│   ├── index.ts                  # Worker 入口与路由分发
│   ├── crypto.ts                 # 纯 Web Crypto：PBKDF2、Ed25519、HMAC-SHA256、卡密生成
│   ├── helpers.ts                # 通用校验、鉴权、离线凭据签发、Resend 邮件发送
│   ├── types.ts                  # 数据模型类型定义
│   └── routes/
│       ├── client.ts             # 客户端接口 /api/v1/*
│       └── admin.ts              # 后台管理接口 /api/admin/*
├── tests/
│   ├── d1-shim.ts                # 基于 Node SQLite 的 D1 本地测试适配层
│   └── backend.test.ts           # 全量自动化测试
├── lease-public-key.pem          # 离线凭据公钥（非机密，供 Electron 客户端内置校验）
├── wrangler.jsonc                # Cloudflare Workers & D1 配置
└── .dev.vars                     # 本地开发密钥（已加入 .gitignore，严禁提交）
```

---

## 本地开发与联调

### 1. 安装依赖

```bash
cd cloudflare-backend
npm install
```

### 2. 生成 Ed25519 离线凭据密钥与本地 `.dev.vars`

如尚未生成 `.dev.vars`，执行：

```bash
npm run keygen
```

该命令会自动创建 `cloudflare-backend/.dev.vars`（已被 `.gitignore` 忽略）并输出 SPKI 格式的 `LEASE_PUBLIC_KEY_PEM`（同步写入 `lease-public-key.pem`）。如需重新生成覆盖，可传入 `--force`：

```bash
node scripts/generate-lease-keypair.mjs --force
```

> 注意：如果更换了 Ed25519 密钥对，必须同步更新 Electron 客户端 `electron/cloud-auth.cjs` 中内置的 `LEASE_PUBLIC_KEY_PEM`，否则离线凭据签名将校验失败。

### 3. 初始化本地 D1 数据库迁移

```bash
npm run db:migrate:local
```

### 4. 启动本地 Worker 与后台管理界面

```bash
npm run dev
```

启动后访问：
- 后台管理 Web UI：`http://127.0.0.1:8787`（默认开发密码见 `.dev.vars` 中的 `ADMIN_PASSWORD`，默认 `admin123456`）
- 健康检查：`http://127.0.0.1:8787/api/v1/health`

### 5. 运行类型检查与自动化测试

```bash
npm run typecheck
npm test
```

---

## 生产环境部署指南（Cloudflare Workers + D1 + Resend）

### 第 1 步：登录 Cloudflare 账号

```bash
cd cloudflare-backend
npx wrangler login
npx wrangler whoami
```

### 第 2 步：创建生产 D1 数据库并填写 `database_id`

```bash
npx wrangler d1 create pdf-guard-remover-db
```

将终端输出的 `database_id` 复制并替换 `wrangler.jsonc` 中的：

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "pdf-guard-remover-db",
    "database_id": "<替换为你的真实 database_id>",
    "migrations_dir": "migrations"
  }
]
```

### 第 3 步：执行远程 D1 表结构迁移

```bash
npm run db:migrate:remote
```

### 第 4 步：配置生产环境 Secrets（切勿写入 `wrangler.jsonc` 或代码）

依次执行以下命令，通过交互式输入写入机密变量：

```bash
# 1. 后台管理员登录密码（请使用高强度随机密码）
npx wrangler secret put ADMIN_PASSWORD

# 2. 后台管理员 Cookie 签名密钥（建议 32 字节以上随机十六进制字符串）
npx wrangler secret put ADMIN_SESSION_SECRET

# 3. Ed25519 离线凭据签发私钥（粘贴 .dev.vars 中的 PKCS8 PEM，支持多行或 \n 转义）
npx wrangler secret put LEASE_SIGNING_PRIVATE_KEY

# 4. Resend 邮件服务 API Key（用于 6 位数字找回密码验证码）
npx wrangler secret put RESEND_API_KEY

# 5. 发件人邮箱（必须属于已在 Resend 完成 DNS 验证的域名，例如 noreply@yourdomain.com）
npx wrangler secret put RESEND_FROM_EMAIL
```

> 生产环境**不要**设置 `DEV_EXPOSE_RESET_CODE=true`，避免接口直接返回验证码。

### 第 5 步：部署 Worker 与静态后台

```bash
npm run deploy
```

### 第 6 步：绑定自定义域名（强烈推荐）

国内部分网络访问 `*.workers.dev` 可能不稳定，建议在 Cloudflare Dashboard 中为该 Worker 绑定自有域名（例如 `auth.yourdomain.com`）：

1. 进入 Cloudflare Dashboard -> **Workers & Pages** -> 选择 `pdf-guard-remover-api`。
2. 打开 **Settings** -> **Domains & Routes** -> 点击 **Add** -> 选择 **Custom Domain**。
3. 输入二级域名（如 `auth.yourdomain.com`），Cloudflare 将自动配置 DNS 记录与 HTTPS 证书。
4. 同步在桌面端配置该自定义域名作为 `API_BASE_URL` 并打包发布。
5. 访问 `https://auth.yourdomain.com` 登录后台，进入「系统设置」发送一封测试邮件确认 Resend 连通。

---

## 核心 API 概览

### 客户端接口（`/api/v1/*`）
- `GET /api/v1/health`：健康检查
- `GET /api/v1/announcement`：获取客户端启用中的公告配置
- `GET /api/v1/update-announcement`：获取控制台启用中的软件更新日志配置
- `POST /api/v1/auth/register`：邮箱密码注册并签发会话与 24 小时离线凭据
- `POST /api/v1/auth/login`：登录并按 `max_online_devices` 自动踢出超出上限的最旧设备会话
- `POST /api/v1/auth/logout`：注销当前设备会话
- `POST /api/v1/auth/forgot-password/send-code`：发送 6 位数字重置验证码（60 秒冷却、每小时上限 5 次）
- `POST /api/v1/auth/forgot-password/reset`：校验验证码、重置密码并强制注销所有旧会话
- `POST /api/v1/session/heartbeat`：在线心跳校验与离线凭据续签（检测互踢与封禁状态）
- `POST /api/v1/license/redeem`：卡密兑换（月卡 30 天 / 年卡 365 天 / 永久激活，支持叠加，永久账号拦截时长卡且不消耗卡密）
- `POST /api/v1/legacy/migrate`：存量离线永久激活密钥（`PDFGR1` / `PLAIN1`）一键迁移至云端（每台设备赠送 1 年漫游会员，多台设备叠加时长并同步提升同时在线设备上限）

### 后台管理接口（`/api/admin/*`，基于 `HttpOnly` Cookie 鉴权）
- `POST /api/admin/login`、`POST /api/admin/logout`、`GET /api/admin/me`
- `GET /api/admin/stats`
- `POST /api/admin/cards/generate`、`GET /api/admin/cards`、`POST /api/admin/cards/revoke`
- `GET /api/admin/users`、`PATCH /api/admin/users/:id`、`POST /api/admin/users/:id/kick`
- `GET /api/admin/announcement`、`PUT /api/admin/announcement`
- `GET /api/admin/update-announcement`、`PUT /api/admin/update-announcement`
- `GET /api/admin/settings`、`PATCH /api/admin/settings`、`POST /api/admin/test-email`
