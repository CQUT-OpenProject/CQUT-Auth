import React, { useState } from "react";
import { useLogin } from "@refinedev/core";
import { Alert, Button, Form, Input, theme, Typography } from "antd";
import { useThemeMode } from "../../contexts/theme-context";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import logoMonoLight from "../../assets/logo-mono-light.svg";
import logoColor from "../../assets/logo-color.svg";

const { Title, Paragraph } = Typography;

export const Login: React.FC = () => {
  const [errorMsg, setErrorMsg] = useState("");
  const { mutate: login, isPending: isLoading } = useLogin();
  const { themeMode } = useThemeMode();
  const { token } = theme.useToken();
  const { isMobile } = useBreakpoint();
  const isDark = themeMode === "dark";
  const logoSrc = isDark ? logoMonoLight : logoColor;

  const onFinish = (values: { account: string; password: string }) => {
    setErrorMsg("");
    login(values, {
      onError: (err) =>
        setErrorMsg(err?.message || "登录失败，请检查账号和密码。"),
    });
  };

  return (
    <main
      className="management-login-page"
      style={{
        minHeight: "100dvh",
        display: "grid",
        gridTemplateColumns: isMobile ? "1fr" : "1.5fr 1px 1fr",
        background: token.colorBgLayout,
      }}
    >
      {!isMobile && (
        <>
          <section
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "48px",
              background: `radial-gradient(circle at 30% 30%, ${isDark ? "#15293d" : "#dceef5"}, transparent 60%), ${token.colorBgLayout}`,
              position: "relative",
              overflow: "hidden",
            }}
          >
            <div style={{ maxWidth: "600px" }}>
              <img
                src={logoSrc}
                alt="CQUT-AUTH Logo"
                style={{ height: "80px", width: "auto" }}
              />
            </div>
          </section>
          <div style={{ backgroundColor: token.colorBorderSecondary }} />
        </>
      )}
      <section
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: isMobile ? "32px 16px" : "48px 36px",
          background: token.colorBgContainer,
        }}
      >
        <div style={{ width: "100%", maxWidth: "320px" }}>
          {isMobile && (
            <img
              src={logoSrc}
              alt="CQUT-AUTH Logo"
              style={{
                height: "56px",
                width: "auto",
                display: "block",
                margin: "0 auto 24px",
              }}
            />
          )}
          <Title
            level={1}
            style={{ margin: "0 0 8px 0", fontSize: token.fontSizeHeading2 }}
          >
            登录管理台
          </Title>
          <Paragraph type="secondary" style={{ marginBottom: "24px" }}>
            使用知行理工账号登录。密码仅用于本次认证，不会保存。
          </Paragraph>
          {errorMsg && (
            <Alert
              title={errorMsg}
              type="error"
              showIcon
              style={{ marginBottom: "20px" }}
            />
          )}
          <Form
            scrollToFirstError={{ focus: true }}
            layout="vertical"
            onFinish={onFinish}
            requiredMark={false}
          >
            <Form.Item
              label="账号"
              name="account"
              rules={[{ required: true, message: "请输入账号" }]}
            >
              <Input
                size="large"
                placeholder="学号或工号"
                autoComplete="username"
                spellCheck={false}
              />
            </Form.Item>
            <Form.Item
              label="密码"
              name="password"
              rules={[{ required: true, message: "请输入密码" }]}
            >
              <Input.Password size="large" autoComplete="current-password" />
            </Form.Item>
            <Form.Item>
              <Button
                type="primary"
                htmlType="submit"
                size="large"
                block
                loading={isLoading}
              >
                登录管理台
              </Button>
            </Form.Item>
          </Form>
        </div>
      </section>
    </main>
  );
};
