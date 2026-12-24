import React from "react";
import { Tag } from "antd";
import type {
  Client,
  ClientRevision,
  ClientSecret,
  Project,
} from "../../api/types";

const CLIENT_STATUS = {
  draft: ["warning", "草稿"],
  active: ["success", "已启用"],
  disabled: ["error", "已停用"],
} as const;

const PROPOSED_STATUS = {
  draft: "配置草稿",
  pending: "待审核",
  approved: "已批准",
  rejected: "已拒绝",
} as const;

const SECRET_STATUS = {
  active: ["success", "使用中"],
  retiring: ["warning", "宽限期"],
  revoked: ["error", "已撤销"],
} as const;

export const ProjectStatusTag: React.FC<{ status: Project["status"] }> = ({
  status,
}) => (
  <Tag color={status === "active" ? "success" : "default"}>
    {status === "active" ? "活动中" : "已归档"}
  </Tag>
);

export const ClientStatusTag: React.FC<{
  status: Client["lifecycleStatus"];
  proposedStatus?: ClientRevision["status"];
}> = ({ status, proposedStatus }) => {
  const [baseColor, text] = CLIENT_STATUS[status];
  const color = proposedStatus === "pending" ? "processing" : baseColor;
  return (
    <Tag color={color}>
      {proposedStatus ? `${text} · ${PROPOSED_STATUS[proposedStatus]}` : text}
    </Tag>
  );
};

export const SecretStatusTag: React.FC<{ secret: ClientSecret }> = ({
  secret,
}) => {
  if (
    secret.status === "retiring" &&
    secret.expiresAt &&
    new Date(secret.expiresAt).getTime() <= Date.now()
  ) {
    return <Tag color="default">已过期</Tag>;
  }
  const [color, text] = SECRET_STATUS[secret.status];
  return <Tag color={color}>{text}</Tag>;
};
