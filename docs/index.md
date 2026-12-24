---
layout: home

hero:
  name: CQUT Auth
  text: 校园统一登录服务
  tagline: 通过重庆理工大学 UIS / CAS 验证学校账号，向受控客户端签发 OpenID Connect 令牌。
  actions:
    - theme: brand
      text: 在本地启动
      link: /guide/getting-started
    - theme: alt
      text: 接入应用
      link: /oidc/overview
    - theme: alt
      text: GitHub
      link: https://github.com/CQUT-OpenProject/CQUT-Auth

features:
  - title: Authorization Code + PKCE
    details: 支持 Web 应用和单页应用。公开客户端必须使用 PKCE S256，机密客户端默认启用。
  - title: 学校账号登录
    details: 服务端完成 UIS / CAS 校验，将学校身份关联到本地 Subject。
  - title: 客户端管理后台
    details: 在 /manage 管理项目成员、审核配置变更、轮换密钥和设置邮件通道。
  - title: 生产部署要求
    details: 使用 PostgreSQL 持久化，配置 Redis 限流和加密签名密钥，并保留审计记录。
---
