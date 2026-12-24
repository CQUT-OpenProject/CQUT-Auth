import React, { useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { useOne } from "@refinedev/core";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Col,
  Descriptions,
  Divider,
  Form,
  Input,
  InputNumber,
  Row,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  theme,
  Typography,
} from "antd";
import {
  ArrowLeftOutlined,
  ExclamationCircleOutlined,
  PoweroffOutlined,
  RetweetOutlined,
  SaveOutlined,
} from "@ant-design/icons";
import { useProject } from "../../contexts/project-context";
import {
  clientPath,
  errorMessage,
  jsonRequest,
  projectPath,
} from "../../api/client";
import type {
  Client,
  ClientRevision,
  ClientSecret,
  ProjectAction,
} from "../../api/types";
import { ClientStatusTag, SecretStatusTag } from "../../components/status/Tags";
import { RevisionDiff } from "../../components/revision/RevisionDiff";
import { ConfirmActionModal } from "../../components/confirmations/ConfirmActionModal";
import { OneTimeSecretModal } from "../../components/secret/OneTimeSecretModal";
import { AuditLogTable } from "../../components/audit/AuditLogTable";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import {
  cleanUris,
  ClientUriFields,
  PkceField,
  ScopeWhitelistField,
} from "./client-form-fields";

const { Text, Title, Paragraph } = Typography;
const TABS = ["configuration", "secrets", "safety", "audit"] as const;
const fmtTime = (t: string) => new Date(t).toLocaleString("zh-CN");

type ClientMetadata = Pick<
  Client,
  "displayName" | "description" | "requirePkce"
>;
type ClientConfig = Pick<
  ClientRevision,
  "redirectUris" | "postLogoutRedirectUris" | "scopeWhitelist"
>;

export const ClientDetail: React.FC = () => {
  const { message, modal } = AntdApp.useApp();
  const { token } = theme.useToken();
  const { projectId, clientId } = useParams<{
    projectId: string;
    clientId: string;
  }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { activeProject } = useProject();
  const { isMobile } = useBreakpoint();

  const activeTab =
    TABS.find((t) => location.pathname.endsWith(`/${t}`)) ?? "overview";
  const { query, result: client } = useOne<Client>({
    resource: "clients",
    id: clientId,
    meta: { projectId },
    queryOptions: { enabled: Boolean(projectId && clientId) },
  });

  const [metaForm] = Form.useForm<ClientMetadata>();
  const [configForm] = Form.useForm<ClientConfig>();
  const [oneTimeSecret, setOneTimeSecret] = useState<string | null>(null);
  const [rotationGraceHours, setRotationGraceHours] = useState(24);
  const [confirmAction, setConfirmAction] = useState<
    "disable" | "revoke" | null
  >(null);
  const [isEditingConfig, setIsEditingConfig] = useState(false);

  useEffect(() => {
    if (!client) return;
    metaForm.setFieldsValue({
      displayName: client.displayName,
      description: client.description,
      requirePkce: client.requirePkce,
    });
    const rev = client.proposedRevision ?? client.activeRevision;
    configForm.setFieldsValue({
      redirectUris: rev?.redirectUris || [""],
      postLogoutRedirectUris: rev?.postLogoutRedirectUris || [],
      scopeWhitelist: rev?.scopeWhitelist || ["openid"],
    });
  }, [client]);

  if (query.isLoading || !client || !activeProject) {
    return (
      <Card style={{ textAlign: "center", padding: "50px" }}>
        <Spin size="large" />
      </Card>
    );
  }

  const [pid, cid] = [projectId!, clientId!];
  const can = (cap: ProjectAction) =>
    activeProject.capabilities.includes(cap) &&
    activeProject.status !== "archived" &&
    client.lifecycleStatus !== "disabled";
  const canWrite = can("write_client");

  const runMutation = async <T = void,>(
    suffix: string,
    method: "PATCH" | "PUT" | "POST",
    body: unknown,
    successMsg: string,
    failMsg: string,
    onSuccess?: (res: T) => void,
  ) => {
    try {
      const res = await jsonRequest<T>(
        clientPath(pid, cid, suffix),
        method,
        body,
      );
      onSuccess?.(res);
      message.success(successMsg);
      void query.refetch();
    } catch (error) {
      message.error(errorMessage(error, failMsg));
    }
  };

  const confirmConfigs = {
    revoke: {
      title: "确认撤销全部授权",
      content:
        "这会立即作废该客户端所有已签发 Access Token, Refresh Token 和 Grant，使用此客户端登录的所有用户会被立即强制注销下线。",
      placeholder: "请输入客户端 ID 以确认撤销",
      onConfirm: () =>
        runMutation(
          "/authorizations/revoke",
          "POST",
          { clientVersion: client.clientVersion },
          "该客户端的所有已签发授权 (Tokens) 已成功撤销。",
          "撤销全部授权失败",
          () => setConfirmAction(null),
        ),
    },
    disable: {
      title: "确认紧急停用客户端",
      content:
        "警告：此操作不可撤销！这会永久销毁该客户端的所有 Client Secret、撤销全部已签发 Token 并使其立即下线。",
      placeholder: "请输入客户端 ID 以确认停用",
      onConfirm: () =>
        runMutation(
          "/disable",
          "POST",
          { clientVersion: client.clientVersion },
          "该客户端已被紧急永久停用，所有凭据和会话已撤销。",
          "紧急停用失败",
          () => setConfirmAction(null),
        ),
    },
  };

  const backButton = (
    <Button
      icon={<ArrowLeftOutlined />}
      onClick={() => void navigate(projectPath(pid, "/clients"))}
      size={isMobile ? "small" : undefined}
      aria-label="返回客户端列表"
    />
  );
  const titleContent = (
    <>
      <Title level={isMobile ? 5 : 4} style={{ margin: 0 }}>
        {client.displayName}
      </Title>
      <Text type="secondary" style={{ fontSize: isMobile ? "11px" : "12px" }}>
        {!isMobile && "ID: "}
        <Text code>{client.clientId}</Text>
      </Text>
    </>
  );

  const overviewTab = (
    <Row gutter={isMobile ? 16 : 24}>
      <Col xs={24} md={16}>
        <Space orientation="vertical" style={{ width: "100%" }} size="large">
          <Card type="inner" title="基本元数据">
            <Form
              form={metaForm}
              layout="vertical"
              disabled={!canWrite}
              onFinish={(v) =>
                void runMutation(
                  "",
                  "PATCH",
                  {
                    displayName: v.displayName,
                    description: v.description || "",
                    ...(client.clientType === "web"
                      ? { requirePkce: v.requirePkce }
                      : {}),
                    clientVersion: client.clientVersion,
                  },
                  "已更新基本信息",
                  "更新基本信息失败",
                )
              }
            >
              <Form.Item
                label="显示名称"
                name="displayName"
                rules={[{ required: true, message: "请输入客户端显示名称" }]}
              >
                <Input maxLength={100} />
              </Form.Item>
              <Form.Item label="描述" name="description">
                <Input.TextArea maxLength={1000} showCount rows={3} />
              </Form.Item>
              <PkceField
                clientType={client.clientType}
                alertStyle={{ marginBottom: 16 }}
              />
              {canWrite && (
                <Form.Item>
                  <Button
                    type="primary"
                    htmlType="submit"
                    icon={<SaveOutlined />}
                  >
                    保存基本信息
                  </Button>
                </Form.Item>
              )}
            </Form>
          </Card>
        </Space>
      </Col>
      <Col xs={24} md={8}>
        <Card type="inner" title="系统信息">
          <Descriptions
            column={1}
            size="small"
            items={[
              {
                label: "客户端类型",
                children: (
                  <Tag color="purple">{client.clientType.toUpperCase()}</Tag>
                ),
              },
              {
                label: "PKCE",
                children: client.requirePkce ? (
                  <Tag color="green">强制开启</Tag>
                ) : (
                  <Tag color="orange">已关闭</Tag>
                ),
              },
              {
                label: "配置版本",
                children: <Text code>{client.clientVersion}</Text>,
              },
              { label: "最后更新", children: fmtTime(client.updatedAt) },
            ]}
          />
        </Card>
      </Col>
    </Row>
  );

  const configTab = (
    <Space orientation="vertical" style={{ width: "100%" }} size="large">
      <RevisionDiff
        active={client.activeRevision}
        proposed={client.proposedRevision}
      />
      {canWrite &&
        (isEditingConfig ? (
          <Card title="编辑 OIDC 配置" type="inner">
            <Form
              form={configForm}
              layout="vertical"
              onFinish={(v) =>
                void runMutation(
                  "/revision",
                  "PUT",
                  {
                    redirectUris: cleanUris(v.redirectUris),
                    postLogoutRedirectUris: cleanUris(v.postLogoutRedirectUris),
                    scopeWhitelist: v.scopeWhitelist || ["openid"],
                  },
                  "OIDC 配置已生效",
                  "保存配置失败",
                  () => setIsEditingConfig(false),
                )
              }
            >
              <ClientUriFields variant="detail" isMobile={isMobile} />
              <ScopeWhitelistField clientType={client.clientType} />
              <Form.Item>
                <Space>
                  <Button
                    type="primary"
                    htmlType="submit"
                    icon={<SaveOutlined />}
                  >
                    保存并生效
                  </Button>
                  <Button onClick={() => setIsEditingConfig(false)}>
                    取消
                  </Button>
                </Space>
              </Form.Item>
            </Form>
          </Card>
        ) : (
          <Button type="primary" onClick={() => setIsEditingConfig(true)}>
            修改 OIDC 配置
          </Button>
        ))}
    </Space>
  );

  const secretsTab = (
    <Space orientation="vertical" style={{ width: "100%" }} size="large">
      <Alert
        title="密钥安全"
        description="客户端凭据明文只会在初次创建或手动轮换生成时显示一次，关闭展示框后没有任何手段可以恢复或查询明文值。"
        type="info"
        showIcon
      />
      <Table
        dataSource={client.secrets}
        rowKey="secretId"
        pagination={{ pageSize: 5 }}
        scroll={{ x: isMobile ? "max-content" : undefined }}
        columns={[
          {
            title: "Secret ID (标识前缀)",
            dataIndex: "secretId",
            key: "secretId",
            render: (t: string) => <Text code>{t}</Text>,
          },
          {
            title: "状态",
            key: "status",
            render: (_: unknown, r: ClientSecret) => (
              <SecretStatusTag secret={r} />
            ),
          },
          {
            title: "创建时间",
            dataIndex: "createdAt",
            key: "createdAt",
            render: fmtTime,
          },
          {
            title: "到期时间",
            dataIndex: "expiresAt",
            key: "expiresAt",
            render: (t: string | null) => (t ? fmtTime(t) : "永久生效"),
          },
          {
            title: "操作",
            key: "action",
            render: (_: unknown, r: ClientSecret) =>
              r.status === "revoked" || !can("revoke_secret") ? null : (
                <Button
                  type="primary"
                  danger
                  size="small"
                  onClick={() =>
                    modal.confirm({
                      title: "确定撤销此 Secret 吗？",
                      icon: <ExclamationCircleOutlined />,
                      content:
                        "撤销操作立即生效，使用该凭据的连接将即刻断开。此操作不可恢复！",
                      okText: "确认撤销",
                      okButtonProps: { danger: true },
                      cancelText: "取消",
                      onOk: () =>
                        runMutation(
                          `/secrets/${encodeURIComponent(r.secretId)}/revoke`,
                          "POST",
                          {
                            clientVersion: client.clientVersion,
                            secretVersion: r.version,
                          },
                          "Secret 撤销成功。",
                          "撤销 Secret 失败",
                        ),
                    })
                  }
                >
                  撤销 Secret
                </Button>
              ),
          },
        ]}
      />
      {can("rotate_secret") && (
        <Card title="轮换 Client Secret" type="inner">
          <Space orientation="vertical" size="medium" style={{ width: "100%" }}>
            <div>
              <Text style={{ marginRight: "12px" }}>
                旧 Secret 宽限保留期 (小时):{" "}
              </Text>
              <InputNumber
                min={0}
                max={168}
                value={rotationGraceHours}
                onChange={(v) => setRotationGraceHours(v || 0)}
              />
              <Text
                type="secondary"
                style={{ marginLeft: "12px", fontSize: "13px" }}
              >
                轮换生成新 Secret 后，原旧 Secret 将在此时间内保持可用。
              </Text>
            </div>
            <Button
              type="primary"
              icon={<RetweetOutlined />}
              onClick={() =>
                void runMutation<{ secret: { value: string } }>(
                  "/secrets/rotate",
                  "POST",
                  {
                    clientVersion: client.clientVersion,
                    gracePeriodSeconds: rotationGraceHours * 3600,
                  },
                  "Secret 轮换完成，新凭据已生成。",
                  "Secret 轮换失败",
                  (res) => setOneTimeSecret(res.secret.value),
                )
              }
            >
              轮换 Client Secret
            </Button>
          </Space>
        </Card>
      )}
    </Space>
  );

  const safetyTab = (
    <Card
      title="危险操作区"
      type="inner"
      styles={{ header: { borderBottomColor: token.colorErrorBorder } }}
      style={{ borderColor: token.colorErrorBorder }}
    >
      <Space orientation="vertical" style={{ width: "100%" }} size="large">
        <div>
          <Title level={5} type="danger">
            撤销客户端全部授权
          </Title>
          <Paragraph type="secondary">
            立即废弃该客户端已签发的所有访问令牌 (Access Tokens)、刷新令牌
            (Refresh Tokens)、授权码 (Authorization Codes) 和用户
            Grants。此操作不会影响 Secret 凭据，已登录的用户会被立即踢出。
          </Paragraph>
          <Button
            type="primary"
            danger
            disabled={!can("revoke_authorizations")}
            onClick={() => setConfirmAction("revoke")}
          >
            立即撤销全部授权
          </Button>
        </div>
        <Divider />
        <div>
          <Title level={5} type="danger">
            紧急停用客户端
          </Title>
          <Paragraph type="secondary">
            紧急停用该客户端，此操作为<strong>永久性、不可恢复</strong>
            操作。停用后该客户端所有凭据立即作废，所有活跃授权全部清空，项目待审配额立即释放。
          </Paragraph>
          <Button
            type="primary"
            danger
            icon={<PoweroffOutlined />}
            disabled={!can("disable_client")}
            onClick={() => setConfirmAction("disable")}
          >
            紧急停用客户端
          </Button>
        </div>
      </Space>
    </Card>
  );

  const activeConfirm = confirmAction ? confirmConfigs[confirmAction] : null;

  return (
    <Card
      title={
        isMobile ? (
          <Space orientation="vertical" size={2} style={{ width: "100%" }}>
            {backButton}
            {titleContent}
          </Space>
        ) : (
          <Space>
            {backButton}
            <Space orientation="vertical" size={0}>
              {titleContent}
            </Space>
          </Space>
        )
      }
      extra={
        <Space>
          <ClientStatusTag
            status={client.lifecycleStatus}
            proposedStatus={client.proposedRevision?.status}
          />
        </Space>
      }
    >
      <Tabs
        activeKey={activeTab}
        onChange={(key) => void navigate(clientPath(pid, cid, `/${key}`))}
        size={isMobile ? "small" : "medium"}
        items={[
          { key: "overview", label: "概览", children: overviewTab },
          {
            key: "configuration",
            label: isMobile ? "配置" : "OIDC 配置与版本",
            children: configTab,
          },
          {
            key: "secrets",
            label: isMobile ? "凭据" : "凭据管理",
            disabled: client.clientType === "spa",
            children: secretsTab,
          },
          {
            key: "safety",
            label: isMobile ? "安全" : "安全操作",
            children: safetyTab,
          },
          {
            key: "audit",
            label: isMobile ? "审计" : "审计日志",
            children: (
              <AuditLogTable
                projectId={pid}
                clientId={cid}
                active={activeTab === "audit"}
                scrollX={isMobile ? "max-content" : undefined}
              />
            ),
          },
        ]}
      />
      <OneTimeSecretModal
        secret={oneTimeSecret}
        clientId={cid}
        onClose={() => setOneTimeSecret(null)}
      />
      <ConfirmActionModal
        title={activeConfirm?.title ?? ""}
        visible={confirmAction !== null}
        content={activeConfirm?.content ?? ""}
        expectedValue={cid}
        confirmPlaceholder={activeConfirm?.placeholder}
        onConfirm={activeConfirm?.onConfirm ?? (async () => {})}
        onCancel={() => setConfirmAction(null)}
      />
    </Card>
  );
};
