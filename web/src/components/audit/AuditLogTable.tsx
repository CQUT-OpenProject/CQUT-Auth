import React, { useEffect, useState } from "react";
import { App as AntdApp, Button, Space, Table, Typography } from "antd";
import { errorMessage, projectPath, request } from "../../api/client";
import type { AuditLog } from "../../api/types";

const { Text } = Typography;

const DETAIL_FIELDS = [
  "changedFields",
  "revisionId",
  "revisionNumber",
  "secretId",
  "previousClientStatus",
  "newClientStatus",
  "previousRevisionStatus",
  "newRevisionStatus",
  "reason",
] as const;

const auditDetails = (audit: AuditLog) =>
  Object.fromEntries(
    DETAIL_FIELDS.flatMap((k) =>
      audit[k] === undefined ? [] : [[k, audit[k]]],
    ),
  );

export const AuditLogTable: React.FC<{
  projectId: string;
  clientId?: string;
  active?: boolean;
  showClientColumn?: boolean;
  scrollX?: "max-content";
  initialLoadingOnly?: boolean;
}> = ({
  projectId,
  clientId,
  active = true,
  showClientColumn = false,
  scrollX,
  initialLoadingOnly = false,
}) => {
  const { message } = AntdApp.useApp();
  const [audits, setAudits] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(initialLoadingOnly);
  const [beforeId, setBeforeId] = useState<number | undefined>();
  const [hasMore, setHasMore] = useState(true);

  const loadAudits = async (loadMore = false) => {
    setLoading(true);
    try {
      const query = new URLSearchParams({ limit: "20" });
      if (loadMore && beforeId) query.set("beforeId", String(beforeId));
      const { auditLogs } = await request<{ auditLogs: AuditLog[] }>(
        `${projectPath(projectId, "/audit-logs")}?${query.toString()}`,
      );
      const visible = clientId
        ? auditLogs.filter((log) => log.clientId === clientId)
        : auditLogs;
      setAudits((prev) => (loadMore ? [...prev, ...visible] : visible));
      setBeforeId(auditLogs.at(-1)?.id);
      setHasMore(auditLogs.length === 20);
    } catch (error) {
      message.error(`加载审计日志失败：${errorMessage(error, "")}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!active) return;
    setBeforeId(undefined);
    setHasMore(true);
    void loadAudits(false);
  }, [active, projectId, clientId]);

  const columns = [
    {
      title: "时间",
      dataIndex: "createdAt",
      key: "createdAt",
      render: (text: string) => new Date(text).toLocaleString("zh-CN"),
    },
    {
      title: "操作人",
      dataIndex: "actorSubjectId",
      key: "actorSubjectId",
      render: (text: string) => <Text code>{text || "系统"}</Text>,
    },
    ...(showClientColumn
      ? [
          {
            title: "客户端 ID",
            dataIndex: "clientId",
            key: "clientId",
            render: (text: string) => (text ? <Text code>{text}</Text> : "—"),
          },
        ]
      : []),
    { title: "操作行为", dataIndex: "action", key: "action" },
    {
      title: "来源 IP",
      dataIndex: "sourceIp",
      key: "ip",
      render: (sourceIp: string | undefined) => sourceIp || "未知",
    },
    {
      title: "变更细节",
      key: "details",
      render: (_: unknown, audit: AuditLog) => (
        <pre
          style={{
            margin: 0,
            fontSize: "11px",
            whiteSpace: "pre-wrap",
            wordBreak: "break-all",
          }}
        >
          {JSON.stringify(auditDetails(audit), null, 2)}
        </pre>
      ),
    },
  ];

  return (
    <Space orientation="vertical" style={{ width: "100%" }} size="medium">
      <Table
        dataSource={audits}
        rowKey="id"
        loading={initialLoadingOnly ? loading && audits.length === 0 : loading}
        pagination={false}
        scroll={{ x: scrollX }}
        columns={columns}
      />
      {hasMore && (
        <div style={{ textAlign: "center", marginTop: "16px" }}>
          <Button onClick={() => void loadAudits(true)} loading={loading}>
            加载更多日志
          </Button>
        </div>
      )}
    </Space>
  );
};
