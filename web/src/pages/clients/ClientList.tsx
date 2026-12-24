import React, { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useList } from "@refinedev/core";
import {
  Button,
  Card,
  Input,
  Select,
  Skeleton,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import { EyeOutlined, PlusOutlined, SearchOutlined } from "@ant-design/icons";
import { useProject } from "../../contexts/project-context";
import { ClientStatusTag } from "../../components/status/Tags";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { clientPath, projectPath } from "../../api/client";
import type { Client } from "../../api/types";

const { Text } = Typography;

export const ClientList: React.FC = () => {
  const { activeProject } = useProject();
  const navigate = useNavigate();
  const { isMobile } = useBreakpoint();
  const [searchText, setSearchText] = useState("");
  const [clientTypeFilter, setClientTypeFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const projectId = activeProject?.projectId;

  const { query, result } = useList<Client>({
    resource: "clients",
    meta: { projectId },
    queryOptions: { enabled: Boolean(projectId) },
  });

  const filteredClients = useMemo(() => {
    const q = searchText.toLowerCase();
    return result.data.filter(
      (c) =>
        (c.displayName.toLowerCase().includes(q) ||
          c.clientId.toLowerCase().includes(q)) &&
        (clientTypeFilter === "all" || c.clientType === clientTypeFilter) &&
        (statusFilter === "all" || c.lifecycleStatus === statusFilter),
    );
  }, [result.data, searchText, clientTypeFilter, statusFilter]);

  if (!activeProject) return <Card loading title="项目信息正在加载" />;

  const openClient = (clientId: string) =>
    void navigate(clientPath(activeProject.projectId, clientId, "/overview"));

  const columns = [
    {
      title: "客户端",
      dataIndex: "displayName",
      key: "displayName",
      render: (text: string, record: Client) => (
        <Space orientation="vertical" size={0}>
          <Typography.Link onClick={() => openClient(record.clientId)} strong>
            {text}
          </Typography.Link>
          <Text code style={{ fontSize: "12px" }}>
            {record.clientId}
          </Text>
        </Space>
      ),
    },
    {
      title: "类型",
      dataIndex: "clientType",
      key: "clientType",
      render: (type: string) => <Tag color="blue">{type.toUpperCase()}</Tag>,
    },
    {
      title: "状态",
      key: "status",
      render: (_: unknown, record: Client) => (
        <ClientStatusTag status={record.lifecycleStatus} />
      ),
    },
    {
      title: "更新时间",
      dataIndex: "updatedAt",
      key: "updatedAt",
      render: (text: string) =>
        new Date(text).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }),
    },
    {
      title: "操作",
      key: "action",
      render: (_: unknown, record: Client) => (
        <Button
          type="primary"
          ghost
          icon={<EyeOutlined />}
          onClick={() => openClient(record.clientId)}
          size={isMobile ? "small" : "medium"}
        >
          {isMobile ? "查看" : "查看详情"}
        </Button>
      ),
    },
  ].filter(
    (col) => !isMobile || (col.key !== "clientType" && col.key !== "updatedAt"),
  );

  const canCreate =
    activeProject.capabilities.includes("write_client") &&
    activeProject.projectId !== "system" &&
    activeProject.status !== "archived";

  return (
    <Card
      title="OIDC 客户端"
      extra={
        canCreate && (
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() =>
              void navigate(
                projectPath(activeProject.projectId, "/clients/new"),
              )
            }
          >
            创建客户端
          </Button>
        )
      }
    >
      <Space orientation="vertical" style={{ width: "100%" }} size="medium">
        <Space wrap style={{ width: "100%" }}>
          <Input
            aria-label="搜索客户端名称或 ID"
            placeholder={isMobile ? "搜索" : "搜索客户端名称或 ID"}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            prefix={<SearchOutlined />}
            style={{
              width: isMobile ? "100%" : 220,
              minWidth: isMobile ? "100%" : "auto",
            }}
            allowClear
          />
          <Select
            value={clientTypeFilter}
            onChange={setClientTypeFilter}
            style={{ width: isMobile ? "48%" : 130 }}
            aria-label="客户端类型"
            options={[
              { value: "all", label: "所有类型" },
              { value: "web", label: isMobile ? "Web" : "Web（机密）" },
              { value: "spa", label: isMobile ? "SPA" : "SPA（公开）" },
            ]}
          />
          <Select
            value={statusFilter}
            onChange={setStatusFilter}
            style={{ width: isMobile ? "48%" : 130 }}
            aria-label="客户端状态"
            options={[
              { value: "all", label: "所有状态" },
              { value: "active", label: "已启用" },
              { value: "disabled", label: "已停用" },
            ]}
          />
        </Space>

        {query.isLoading ? (
          <Skeleton active paragraph={{ rows: 5 }} />
        ) : (
          <Table
            dataSource={filteredClients}
            columns={columns}
            rowKey="clientId"
            pagination={{ pageSize: isMobile ? 5 : 10 }}
            scroll={{ x: isMobile ? "max-content" : undefined }}
            locale={{ emptyText: "暂无符合筛选条件的客户端" }}
          />
        )}
      </Space>
    </Card>
  );
};
