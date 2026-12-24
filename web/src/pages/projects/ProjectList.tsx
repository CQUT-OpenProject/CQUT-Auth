import React, { useState } from "react";
import { useNavigate } from "react-router";
import { App as AntdApp, Button, Card, Space, Table, Typography } from "antd";
import { LoginOutlined, PlusOutlined } from "@ant-design/icons";
import { projectRoles } from "../project-roles";
import { useProject } from "../../contexts/project-context";
import { ProjectStatusTag } from "../../components/status/Tags";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { errorMessage, jsonRequest, projectPath } from "../../api/client";
import type { Project } from "../../api/types";
import { ProjectFormModal, type ProjectFormValues } from "./ProjectFormModal";

export const ProjectList: React.FC = () => {
  const { projects, loading, refreshProjects, selectProject } = useProject();
  const [createVisible, setCreateVisible] = useState(false);
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  const { isMobile } = useBreakpoint();
  const { message } = AntdApp.useApp();
  const visibleProjects = projects.filter((p) => p.projectId !== "system");

  const handleCreate = async (values: ProjectFormValues) => {
    if (creating) return;
    setCreating(true);
    try {
      await jsonRequest("/projects", "POST", {
        name: values.name,
        description: values.description || "",
      });
      message.success("已创建项目");
      setCreateVisible(false);
      await refreshProjects();
    } catch (error) {
      message.error(errorMessage(error, "创建项目失败"));
    } finally {
      setCreating(false);
    }
  };

  const handleEnter = (projectId: string) => {
    selectProject(projectId);
    void navigate(projectPath(projectId, "/overview"));
  };

  const columns = [
    {
      title: "项目名称",
      dataIndex: "name",
      key: "name",
      render: (text: string, record: Project) => (
        <Space orientation="vertical" size={0}>
          <Typography.Link onClick={() => handleEnter(record.projectId)} strong>
            {text}
          </Typography.Link>
        </Space>
      ),
    },
    {
      title: "当前角色",
      dataIndex: "role",
      key: "role",
      render: (role: Project["role"]) =>
        role ? projectRoles[role] : "全局管理员",
    },
    {
      title: "状态",
      dataIndex: "status",
      key: "status",
      render: (status: Project["status"]) => (
        <ProjectStatusTag status={status} />
      ),
    },
    {
      title: "描述",
      dataIndex: "description",
      key: "description",
      render: (desc: string) =>
        desc || <Typography.Text type="secondary">暂无描述</Typography.Text>,
    },
    {
      title: "操作",
      key: "action",
      render: (_: unknown, record: Project) => (
        <Button
          type="primary"
          ghost
          icon={<LoginOutlined />}
          onClick={() => handleEnter(record.projectId)}
          size={isMobile ? "small" : "medium"}
        >
          {isMobile ? "进入" : "进入项目"}
        </Button>
      ),
    },
  ].filter((col) => !(isMobile && col.key === "description"));

  return (
    <Card
      title="我的项目"
      extra={
        <Button
          type="primary"
          icon={<PlusOutlined />}
          onClick={() => setCreateVisible(true)}
        >
          创建项目
        </Button>
      }
    >
      <Table
        dataSource={visibleProjects}
        columns={columns}
        rowKey="projectId"
        loading={loading}
        pagination={{ pageSize: isMobile ? 5 : 10 }}
        scroll={{ x: isMobile ? "max-content" : undefined }}
      />

      <ProjectFormModal
        open={createVisible}
        title="创建项目"
        okText="创建"
        confirmLoading={creating}
        onCancel={() => {
          if (!creating) setCreateVisible(false);
        }}
        onSubmit={handleCreate}
      />
    </Card>
  );
};
