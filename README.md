![CQUT-Auth 仓库封面](.github/assets/repository-cover.svg)

<div align="center">
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-24.24.0+-green.svg?style=flat" alt="Node.js 24.24.0 及以上"></a>
  <a href="https://viteplus.dev/"><img src="https://img.shields.io/badge/Vite+-1.12.0-purple.svg?style=flat" alt="Vite+ 1.12.0"></a>
  <a href="https://cqut-openproject.github.io/CQUT-Auth/"><img src="https://img.shields.io/badge/Docs-VitePress-646cff.svg?style=flat" alt="VitePress 文档"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat" alt="MIT 许可证"></a>
</div>

面向受控客户端的 OpenID Connect Provider，通过重庆理工大学 UIS / CAS 验证学校账号、关联本地 Subject，并签发 OIDC 令牌。

完整说明见 [CQUT-Auth 文档站](https://cqut-openproject.github.io/CQUT-Auth/)。

> [!WARNING]
> **维护状态（2026-09-24）**：维护者长期未持续关注此项目，当前多数提交由 Agent 完成。请谨慎将本程序用于涉及资金交易的环境。

> [!CAUTION]
> 登录期间，服务会接收学校账号和密码并用于请求 UIS，不会将凭据写入数据库。部署前请自行完成安全评审、日志审计、网络隔离、密钥管理与隐私合规；未经审计的实例请勿直接用于生产环境。

## 核心能力

- **标准 OIDC 授权**：使用 Authorization Code + PKCE 流程。公开客户端（SPA）强制启用 PKCE，机密客户端（Web）默认启用。
- **学校身份验证**：在服务端完成 UIS / CAS 校验，并将验证结果关联到本地 Subject。
- **客户端管理后台**：在 `/manage` 管理项目、成员、Redirect URI、Scope 与 Client Secret，处理审核、邮箱验证与运行策略。
- **Agent API**：为自动化脚本与 AI 助手提供 REST 接口，通过 Bearer Token 管理项目与客户端配置。

## 本地启动

本项目使用 [Vite+](https://viteplus.dev) 统一管理 Node.js、pnpm、检查、测试与构建工具链。

以下配置仅用于本地功能测试，不适用于生产环境：

```bash
vp install
vp run init-env -- --profile test
vp run docker:up
```

`init-env` 会生成 `deploy/.env` 与 `deploy/oidc-clients.json`，并在终端打印一次演示客户端的明文 Client Secret，请立即保存。

| 地址                                                     | 用途                             |
| -------------------------------------------------------- | -------------------------------- |
| `http://127.0.0.1:3003/manage`                           | 客户端管理后台                   |
| `http://127.0.0.1:3003/.well-known/openid-configuration` | OIDC Discovery                   |
| `http://127.0.0.1:3003/health/live`                      | 进程存活检查                     |
| `http://127.0.0.1:3003/health/ready`                     | PostgreSQL、Redis 与邮件状态检查 |

邮箱验证默认启用。配置邮件通道前，`/health/ready` 会返回 `503 degraded`（`email: unconfigured`），不影响进入管理后台完成首次配置。

停止本地服务：

```bash
vp run docker:down
```

更多说明见 [本地启动](https://cqut-openproject.github.io/CQUT-Auth/guide/getting-started)。

## 通过 Agent API 管理客户端

将服务地址替换为实际部署域名后，可向 AI 助手发送以下指令：

```text
需要为项目对接 OAuth 平台，访问 https://auth.example.com/api/agent 并按指示完成客户端创建。
```

- 生产环境默认关闭 Agent API，需显式设置 `OIDC_AGENT_API_ENABLED=true` 后启用。
- 调用过程会通过对话传递学校账号与密码，请仅在可信环境使用，并在任务完成后调用登出接口。

完整说明见 [Agent API](https://cqut-openproject.github.io/CQUT-Auth/guide/agent-api)。

## 文档

| 主题       | 链接                                                                           |
| ---------- | ------------------------------------------------------------------------------ |
| 项目介绍   | [项目介绍](https://cqut-openproject.github.io/CQUT-Auth/guide/introduction)    |
| 本地启动   | [本地启动](https://cqut-openproject.github.io/CQUT-Auth/guide/getting-started) |
| OIDC 接入  | [端点与流程](https://cqut-openproject.github.io/CQUT-Auth/oidc/overview)       |
| Scope 说明 | [Scope 与 Claims](https://cqut-openproject.github.io/CQUT-Auth/oidc/scopes)    |
| Agent API  | [Agent API](https://cqut-openproject.github.io/CQUT-Auth/guide/agent-api)      |
| 生产部署   | [生产部署](https://cqut-openproject.github.io/CQUT-Auth/deploy/production)     |
| 配置说明   | [环境变量](https://cqut-openproject.github.io/CQUT-Auth/deploy/configuration)  |
| 参与开发   | [开发指南](https://cqut-openproject.github.io/CQUT-Auth/guide/development)     |
| 安全说明   | [安全说明](https://cqut-openproject.github.io/CQUT-Auth/guide/security)        |

## 旧版归档

不包含客户端管理功能的旧版已归档至 [legacy-archive-2026-05-19](https://github.com/CQUT-OpenProject/CQUT-Auth/releases/tag/legacy-archive-2026-05-19)，目前已停止维护。

## 许可证

基于 [MIT](./LICENSE) 协议开源。
