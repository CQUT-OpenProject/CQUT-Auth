import React from "react";
import {
  Alert,
  Button,
  Checkbox,
  Divider,
  Form,
  Input,
  Space,
  Switch,
  Typography,
} from "antd";
import { DeleteOutlined, PlusOutlined } from "@ant-design/icons";
import type { Client } from "../../api/types";

const { Text } = Typography;

const CLIENT_SCOPES = [
  { value: "openid", detail: " (必选)", disabled: true },
  { value: "profile", detail: " (用户信息)" },
  { value: "email", detail: " (邮箱)" },
  { value: "student", detail: " (学生身份)" },
  { value: "offline_access", detail: " (刷新令牌, SPA不可选)" },
] as const;

const URI_LISTS = [
  {
    name: "redirectUris",
    title: "重定向 URI (Redirect URIs)",
    required: true,
    shortName: "Redirect URI",
    ariaPrefix: "登录回调地址",
    placeholder: "https://example.com/callback",
  },
  {
    name: "postLogoutRedirectUris",
    title: "注销后重定向 URI (Post Logout Redirect URIs)",
    required: false,
    shortName: "Logout URI",
    ariaPrefix: "退出回调地址",
    placeholder: "https://example.com/logged-out",
  },
] as const;

export const cleanUris = (uris?: string[]) =>
  (uris ?? []).filter((u) => u && u.trim());

export const PkceField: React.FC<{
  clientType: Client["clientType"];
  style?: React.CSSProperties;
  alertStyle?: React.CSSProperties;
}> = ({ clientType, style, alertStyle }) =>
  clientType === "web" ? (
    <Form.Item
      label="PKCE 安全增强"
      name="requirePkce"
      valuePropName="checked"
      extra="PKCE 可防止授权码被拦截利用。建议保持开启；仅在客户端确实无法支持 PKCE 时关闭。"
      style={style}
    >
      <Switch checkedChildren="强制开启" unCheckedChildren="已关闭" />
    </Form.Item>
  ) : (
    <Alert
      type="info"
      showIcon
      style={alertStyle}
      title="公开客户端必须使用 PKCE。"
    />
  );

export const ScopeWhitelistField: React.FC<{
  clientType: Client["clientType"];
  detailed?: boolean;
}> = ({ clientType, detailed }) => (
  <Form.Item label="允许的作用域 (Scope Whitelist)" name="scopeWhitelist">
    <Checkbox.Group style={{ width: "100%" }}>
      <Space orientation="vertical">
        {CLIENT_SCOPES.map((scope) => (
          <Checkbox
            key={scope.value}
            value={scope.value}
            disabled={
              ("disabled" in scope && scope.disabled) ||
              (clientType === "spa" && scope.value === "offline_access")
            }
          >
            {detailed ? `${scope.value}${scope.detail}` : scope.value}
          </Checkbox>
        ))}
      </Space>
    </Checkbox.Group>
  </Form.Item>
);

export const ClientUriFields: React.FC<{
  variant: "create" | "detail";
  isMobile?: boolean;
}> = ({ variant, isMobile }) => {
  const isCreate = variant === "create";
  return (
    <>
      {URI_LISTS.map((cfg, index) => (
        <React.Fragment key={cfg.name}>
          {isCreate && index > 0 && <Divider />}
          <Form.List name={cfg.name}>
            {(fields, { add, remove }) => {
              const addButton = (
                <Button
                  type="dashed"
                  onClick={() => add()}
                  icon={<PlusOutlined />}
                  className={isCreate ? "responsive-uri-add" : undefined}
                  style={
                    isCreate ? undefined : { width: isMobile ? "100%" : 400 }
                  }
                >
                  {`添加 ${cfg.shortName}`}
                </Button>
              );
              return (
                <div style={{ marginBottom: isCreate ? "24px" : "20px" }}>
                  <Text
                    strong
                    style={{ display: "block", marginBottom: "8px" }}
                  >
                    {cfg.title}
                    {cfg.required && (
                      <>
                        {" "}
                        <span style={{ color: "#ff4d4f" }}>*</span>
                      </>
                    )}
                  </Text>
                  {fields.map(({ key, ...field }) => (
                    <Form.Item
                      required={false}
                      key={key}
                      style={{ marginBottom: "8px" }}
                    >
                      <Space className="responsive-uri-row" align="baseline">
                        <Form.Item
                          {...field}
                          validateTrigger={
                            isCreate ? ["onChange", "onBlur"] : undefined
                          }
                          rules={[
                            {
                              required: true,
                              whitespace: true,
                              message: `请输入 ${cfg.shortName} 或删除${isCreate ? "此栏" : ""}`,
                            },
                          ]}
                          noStyle
                        >
                          <Input
                            aria-label={`${cfg.ariaPrefix} ${field.name + 1}`}
                            placeholder={cfg.placeholder}
                            className="responsive-uri-input"
                          />
                        </Form.Item>
                        {(!cfg.required || fields.length > 1) && (
                          <Button
                            aria-label={`删除 ${cfg.shortName}`}
                            type="text"
                            danger
                            icon={<DeleteOutlined />}
                            onClick={() => remove(field.name)}
                          />
                        )}
                      </Space>
                    </Form.Item>
                  ))}
                  {isCreate ? (
                    <Form.Item style={{ marginTop: "12px" }}>
                      {addButton}
                    </Form.Item>
                  ) : (
                    addButton
                  )}
                </div>
              );
            }}
          </Form.List>
        </React.Fragment>
      ))}
    </>
  );
};
