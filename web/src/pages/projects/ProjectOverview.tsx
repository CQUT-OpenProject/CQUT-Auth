import React, { useMemo, useState } from "react";
import {
  App as AntdApp,
  Button,
  Card,
  Descriptions,
  Space,
  Typography,
} from "antd";
import {
  DeleteOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
} from "@ant-design/icons";
import { projectRoles } from "../project-roles";
import { useProject } from "../../contexts/project-context";
import { ProjectStatusTag } from "../../components/status/Tags";
import { errorMessage, jsonRequest, projectPath } from "../../api/client";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { ProjectFormModal, type ProjectFormValues } from "./ProjectFormModal";

const { Text } = Typography;

export const ProjectOverview: React.FC = () => {
  const { message, modal } = AntdApp.useApp();
  const { activeProject, refreshProjects } = useProject();
  const [editVisible, setEditVisible] = useState(false);
  const { isMobile } = useBreakpoint();

  const initialValues = useMemo(
    () =>
      activeProject
        ? { name: activeProject.name, description: activeProject.description }
        : undefined,
    [activeProject?.name, activeProject?.description],
  );

  if (!activeProject) return <Card loading title="项目信息正在加载" />;

  const patchProject = async (
    body: Record<string, unknown>,
    successMsg: string,
    failMsg: string,
    onSuccess?: () => void,
  ) => {
    try {
      await jsonRequest(projectPath(activeProject.projectId), "PATCH", {
        ...body,
        expectedProjectVersion: activeProject.version,
      });
      message.success(successMsg);
      onSuccess?.();
      await refreshProjects();
    } catch (error) {
      message.error(errorMessage(error, failMsg));
    }
  };

  const handleEdit = (values: ProjectFormValues) =>
    patchProject(
      { name: values.name, description: values.description || "" },
      "已更新项目",
      "修改项目失败",
      () => setEditVisible(false),
    );

  const handleArchive = () => {
    modal.confirm({
      title: "确认归档此项目吗？",
      icon: <ExclamationCircleOutlined />,
      content: "归档后项目不可恢复，项目内客户端将进入只读状态，确定继续？",
      okText: "确认归档",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: () =>
        patchProject({ status: "archived" }, "项目已归档。", "归档项目失败"),
    });
  };

  const canManage =
    activeProject.projectId !== "system" &&
    activeProject.capabilities.includes("manage_project") &&
    activeProject.status !== "archived";
  const btnSize = isMobile ? "small" : "medium";

  return (
    <Card
      title="项目概览"
      extra={
        <Space size={btnSize}>
          {canManage && (
            <>
              <Button
                type="primary"
                icon={<EditOutlined />}
                onClick={() => setEditVisible(true)}
                size={btnSize}
              >
                {isMobile ? "编辑" : "编辑项目"}
              </Button>
              <Button
                type="primary"
                danger
                icon={<DeleteOutlined />}
                onClick={handleArchive}
                size={btnSize}
              >
                {isMobile ? "归档" : "归档项目"}
              </Button>
            </>
          )}
        </Space>
      }
    >
      <Descriptions
        bordered
        column={1}
        size={isMobile ? "small" : "large"}
        styles={{ label: { width: isMobile ? "100px" : "150px" } }}
        items={[
          { label: "项目名称", children: activeProject.name },
          {
            label: "项目 ID",
            children: <Text code>{activeProject.projectId}</Text>,
          },
          {
            label: "项目描述",
            children: activeProject.description || (
              <Text type="secondary">暂无描述</Text>
            ),
          },
          {
            label: "当前角色",
            children: activeProject.role
              ? projectRoles[activeProject.role]
              : "管理员",
          },
          {
            label: "状态",
            children: <ProjectStatusTag status={activeProject.status} />,
          },
          {
            label: isMobile ? "版本" : "项目版本",
            children: <Text code>{activeProject.version}</Text>,
          },
        ]}
      />

      <ProjectFormModal
        open={editVisible}
        title="编辑项目信息"
        initialValues={initialValues}
        onCancel={() => setEditVisible(false)}
        onSubmit={handleEdit}
      />
    </Card>
  );
};
