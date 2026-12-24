import React from "react";
import { Card } from "antd";
import { useProject } from "../../contexts/project-context";
import { AuditLogTable } from "../../components/audit/AuditLogTable";

export const ProjectAudit: React.FC = () => {
  const { activeProject } = useProject();
  if (!activeProject) return <Card loading title="项目信息正在加载" />;

  return (
    <Card title="项目审计日志">
      <AuditLogTable
        projectId={activeProject.projectId}
        showClientColumn
        scrollX="max-content"
        initialLoadingOnly
      />
    </Card>
  );
};
