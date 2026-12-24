import React, { useState } from "react";
import { useNavigate } from "react-router";
import {
  App as AntdApp,
  Button,
  Card,
  Descriptions,
  Form,
  Input,
  Radio,
  Space,
  Steps,
  Typography,
} from "antd";
import { ArrowLeftOutlined } from "@ant-design/icons";
import { useProject } from "../../contexts/project-context";
import type { Client, ClientRevision } from "../../api/types";
import {
  clientPath,
  errorMessage,
  jsonRequest,
  projectPath,
} from "../../api/client";
import { OneTimeSecretModal } from "../../components/secret/OneTimeSecretModal";
import {
  cleanUris,
  ClientUriFields,
  PkceField,
  ScopeWhitelistField,
} from "./client-form-fields";

const { Text, Title } = Typography;

const CLIENT_TYPE_OPTIONS = [
  {
    value: "web",
    title: "Web（服务端保密客户端）",
    description:
      "适用于包含后端服务的传统 Web 网站。该类型会生成高度安全的 Client Secret。Secret 必须保存在服务端，不可暴露给前端。",
  },
  {
    value: "spa",
    title: "SPA（前端公开客户端）",
    description:
      "适用于单页应用 (React/Vue)、移动 App 或小程序。该类型不生成 Client Secret，认证过程必须使用 PKCE 安全增强，禁止使用 `offline_access`。",
  },
] as const;

const STEP_ITEMS = [
  "基本信息",
  "客户端类型",
  "回调地址",
  "访问权限",
  "确认并创建",
].map((title) => ({ title }));

type CreateClientForm = Pick<
  Client,
  "clientType" | "displayName" | "description" | "requirePkce"
> &
  Pick<
    ClientRevision,
    "redirectUris" | "postLogoutRedirectUris" | "scopeWhitelist"
  >;

export const ClientCreate: React.FC = () => {
  const { message } = AntdApp.useApp();
  const { activeProject } = useProject();
  const navigate = useNavigate();
  const [currentStep, setCurrentStep] = useState(0);
  const [form] = Form.useForm<CreateClientForm>();
  const [loading, setLoading] = useState(false);
  const [secretVal, setSecretVal] = useState<string | null>(null);
  const [createdClientId, setCreatedClientId] = useState<string | null>(null);
  const clientType = Form.useWatch("clientType", form) || "web";

  if (!activeProject) return <Card loading title="项目信息正在加载" />;

  const next = async () => {
    try {
      if (currentStep === 0) {
        await form.validateFields(["displayName", "description"]);
      } else if (currentStep === 1) {
        await form.validateFields(["clientType"]);
        if (form.getFieldValue("clientType") === "spa") {
          const scopes = form.getFieldValue("scopeWhitelist") || ["openid"];
          form.setFieldValue(
            "scopeWhitelist",
            scopes.filter((s: string) => s !== "offline_access"),
          );
          form.setFieldValue("requirePkce", true);
        }
      } else if (currentStep === 2) {
        await form.validateFields(["redirectUris", "postLogoutRedirectUris"], {
          recursive: true,
        });
        if ((form.getFieldValue("redirectUris") || []).length === 0) {
          form.setFields([
            { name: "redirectUris", errors: ["必须填写至少一个 Redirect URI"] },
          ]);
          return;
        }
      } else if (currentStep === 3) {
        await form.validateFields(["scopeWhitelist"]);
      }
      setCurrentStep(currentStep + 1);
    } catch {
      // Form validation failed
    }
  };

  const handleFinish = async () => {
    setLoading(true);
    try {
      const values = form.getFieldsValue(true);
      const res = await jsonRequest<{
        client: Pick<Client, "clientId">;
        clientSecret?: string;
      }>(projectPath(activeProject.projectId, "/clients"), "POST", {
        clientType: values.clientType,
        displayName: values.displayName,
        description: values.description || "",
        redirectUris: cleanUris(values.redirectUris),
        postLogoutRedirectUris: cleanUris(values.postLogoutRedirectUris),
        scopeWhitelist: values.scopeWhitelist || ["openid"],
        requirePkce:
          values.clientType === "spa" ? true : values.requirePkce !== false,
      });

      message.success("客户端已创建并生效");
      if (res.clientSecret) {
        setCreatedClientId(res.client.clientId);
        setSecretVal(res.clientSecret);
      } else {
        void navigate(
          clientPath(activeProject.projectId, res.client.clientId, "/overview"),
        );
      }
    } catch (error) {
      message.error(errorMessage(error, "创建客户端失败"));
    } finally {
      setLoading(false);
    }
  };

  const formValues = form.getFieldsValue(true);

  return (
    <Card
      title={
        <Space>
          <Button
            aria-label="返回客户端列表"
            icon={<ArrowLeftOutlined />}
            onClick={() => void navigate(-1)}
          />
          <Title level={4} style={{ margin: 0 }}>
            创建客户端
          </Title>
        </Space>
      }
    >
      <Steps
        className="client-create-steps"
        responsive
        size="small"
        current={currentStep}
        items={STEP_ITEMS}
        style={{ marginBottom: "32px" }}
      />

      <Form
        form={form}
        layout="vertical"
        initialValues={{
          clientType: "web",
          requirePkce: true,
          redirectUris: [""],
          postLogoutRedirectUris: [],
          scopeWhitelist: ["openid", "profile"],
        }}
      >
        {currentStep === 0 && (
          <div>
            <Form.Item
              label="显示名称"
              name="displayName"
              rules={[{ required: true, message: "请输入客户端显示名称" }]}
            >
              <Input
                maxLength={100}
                placeholder="例如：CQUT教务管理系统"
                style={{ maxWidth: 480 }}
              />
            </Form.Item>
            <Form.Item label="描述" name="description">
              <Input.TextArea
                maxLength={1000}
                showCount
                rows={4}
                placeholder="此客户端的用途说明"
                style={{ maxWidth: 480 }}
              />
            </Form.Item>
          </div>
        )}

        {currentStep === 1 && (
          <div>
            <Form.Item
              label="客户端类型"
              name="clientType"
              rules={[{ required: true, message: "请选择客户端类型" }]}
            >
              <Radio.Group style={{ width: "100%", maxWidth: 640 }}>
                <Space
                  orientation="vertical"
                  style={{ width: "100%" }}
                  size="medium"
                >
                  {CLIENT_TYPE_OPTIONS.map((opt) => (
                    <Radio
                      key={opt.value}
                      value={opt.value}
                      style={{
                        border: "1px solid #d9d9d9",
                        padding: "16px",
                        borderRadius: "6px",
                        width: "100%",
                      }}
                    >
                      <Space orientation="vertical">
                        <Text strong>{opt.title}</Text>
                        <Text type="secondary">{opt.description}</Text>
                      </Space>
                    </Radio>
                  ))}
                </Space>
              </Radio.Group>
            </Form.Item>
            <PkceField
              clientType={clientType}
              style={{ maxWidth: 640 }}
              alertStyle={{ maxWidth: 640 }}
            />
          </div>
        )}

        {currentStep === 2 && (
          <div>
            <Text
              type="secondary"
              style={{ display: "block", marginBottom: "16px" }}
            >
              请输入该客户端允许重定向的安全域名和具体 URI。
            </Text>
            <ClientUriFields variant="create" />
          </div>
        )}

        {currentStep === 3 && (
          <div>
            <ScopeWhitelistField clientType={clientType} detailed />
          </div>
        )}

        {currentStep === 4 && (
          <div>
            <Title level={5} style={{ marginBottom: "16px" }}>
              核对客户端配置
            </Title>
            <Descriptions
              bordered
              column={1}
              layout="vertical"
              size="small"
              items={[
                { label: "项目", children: activeProject.name },
                { label: "客户端名称", children: formValues.displayName },
                { label: "描述", children: formValues.description || "—" },
                {
                  label: "客户端类型",
                  children:
                    formValues.clientType === "web"
                      ? "Web（机密客户端）"
                      : "SPA（公开客户端）",
                },
                {
                  label: "PKCE",
                  children:
                    formValues.clientType === "spa" ||
                    formValues.requirePkce !== false
                      ? "已开启"
                      : "已关闭",
                },
                {
                  label: "登录回调地址",
                  children: formValues.redirectUris.join("、"),
                },
                {
                  label: "退出回调地址",
                  children:
                    formValues.postLogoutRedirectUris
                      .filter(Boolean)
                      .join("、") || "—",
                },
                {
                  label: "访问权限",
                  children: formValues.scopeWhitelist.join("、"),
                },
              ]}
            />
          </div>
        )}

        <div style={{ marginTop: "24px" }}>
          <Space className="responsive-form-actions">
            {currentStep > 0 && (
              <Button onClick={() => setCurrentStep(currentStep - 1)}>
                上一步
              </Button>
            )}
            {currentStep < 4 ? (
              <Button type="primary" onClick={() => void next()}>
                下一步
              </Button>
            ) : (
              <Button
                type="primary"
                onClick={() => void handleFinish()}
                loading={loading}
              >
                创建客户端
              </Button>
            )}
          </Space>
        </div>
      </Form>

      <OneTimeSecretModal
        secret={secretVal}
        clientId={createdClientId}
        onClose={() => {
          setSecretVal(null);
          void navigate(
            clientPath(activeProject.projectId, createdClientId!, "/overview"),
          );
        }}
      />
    </Card>
  );
};
