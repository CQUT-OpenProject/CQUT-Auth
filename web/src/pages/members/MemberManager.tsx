import React, { useEffect, useState } from "react";
import { useGetIdentity } from "@refinedev/core";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Typography,
} from "antd";
import {
  DeleteOutlined,
  ExclamationCircleOutlined,
  PlusOutlined,
  SwapOutlined,
} from "@ant-design/icons";
import { projectRoles } from "../project-roles";
import { useProject } from "../../contexts/project-context";
import {
  errorMessage,
  jsonRequest,
  projectPath,
  request,
} from "../../api/client";
import type { ProjectMember, User } from "../../api/types";

const { Text } = Typography;
const roleOptions = Object.entries(projectRoles).map(([value, label]) => ({
  value,
  label,
}));

export const MemberManager: React.FC = () => {
  const { message, modal } = AntdApp.useApp();
  const { activeProject, refreshProjects } = useProject();
  const { data: identity } = useGetIdentity<User>();
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [addForm] = Form.useForm();
  const [selectedMember, setSelectedMember] = useState<ProjectMember | null>(
    null,
  );

  const fetchMembers = async () => {
    if (!activeProject) return;
    setLoading(true);
    try {
      const data = await request<{ members: ProjectMember[] }>(
        projectPath(activeProject.projectId, "/members"),
      );
      setMembers(data.members);
    } catch (error) {
      message.error(errorMessage(error, "获取成员列表失败"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchMembers();
  }, [activeProject]);

  if (!activeProject) return <Card loading title="项目信息正在加载" />;

  const mutateMembers = async (
    suffix: string,
    method: "POST" | "PATCH" | "DELETE",
    body: Record<string, unknown>,
    successMsg: string,
    failMsg: string,
    onSuccess?: () => void,
  ) => {
    try {
      await jsonRequest(projectPath(activeProject.projectId, suffix), method, {
        ...body,
        expectedProjectVersion: activeProject.version,
      });
      message.success(successMsg);
      onSuccess?.();
      await refreshProjects();
      await fetchMembers();
    } catch (error) {
      message.error(errorMessage(error, failMsg));
    }
  };

  const handleDelete = (subjectId: string) => {
    modal.confirm({
      title: "确认删除成员吗？",
      icon: <ExclamationCircleOutlined />,
      content: "被删除的成员将失去该项目的所有访问权限。",
      okText: "移除成员",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: () =>
        mutateMembers(
          `/members/${encodeURIComponent(subjectId)}`,
          "DELETE",
          {},
          "成员已成功移除。",
          "移除成员失败",
        ),
    });
  };

  const canManage =
    activeProject.capabilities.includes("manage_members") &&
    activeProject.status !== "archived";

  const columns = [
    {
      title: "Subject ID",
      dataIndex: "subjectId",
      key: "subjectId",
      render: (text: string) => <Text code>{text}</Text>,
    },
    {
      title: "角色",
      dataIndex: "role",
      key: "role",
      render: (role: ProjectMember["role"], record: ProjectMember) =>
        canManage ? (
          <Select
            aria-label={`${record.subjectId} 角色`}
            value={role}
            onChange={(val) =>
              void mutateMembers(
                `/members/${encodeURIComponent(record.subjectId)}`,
                "PATCH",
                { role: val },
                "已更新角色",
                "修改角色失败",
              )
            }
            style={{ width: 130 }}
            options={roleOptions}
          />
        ) : (
          projectRoles[role]
        ),
    },
    {
      title: "操作",
      key: "action",
      render: (_: unknown, record: ProjectMember) =>
        !canManage ? null : (
          <Space>
            {activeProject.role === "owner" && record.role !== "owner" && (
              <Button
                type="default"
                icon={<SwapOutlined />}
                onClick={() => setSelectedMember(record)}
              >
                转移所有权
              </Button>
            )}
            <Button
              type="primary"
              danger
              icon={<DeleteOutlined />}
              onClick={() => handleDelete(record.subjectId)}
            >
              删除
            </Button>
          </Space>
        ),
    },
  ];

  return (
    <Card title="项目成员管理">
      <Space orientation="vertical" style={{ width: "100%" }} size="large">
        {canManage && (
          <Card type="inner" title="添加项目成员">
            <Form
              className="responsive-inline-form"
              form={addForm}
              layout="inline"
              onFinish={(values: { subjectId: string; role: string }) =>
                void mutateMembers(
                  "/members",
                  "POST",
                  { subjectId: values.subjectId, role: values.role },
                  "已添加成员",
                  "添加成员失败",
                  () => addForm.resetFields(),
                )
              }
            >
              <Form.Item
                label="Subject ID"
                name="subjectId"
                rules={[{ required: true, message: "请输入成员 Subject ID" }]}
              >
                <Input
                  placeholder="成员账号的 Subject ID"
                  style={{ width: 240 }}
                />
              </Form.Item>
              <Form.Item label="角色" name="role" initialValue="viewer">
                <Select style={{ width: 130 }} options={roleOptions} />
              </Form.Item>
              <Form.Item>
                <Button
                  type="primary"
                  htmlType="submit"
                  icon={<PlusOutlined />}
                >
                  添加成员
                </Button>
              </Form.Item>
            </Form>
          </Card>
        )}

        <Table
          dataSource={members}
          columns={columns}
          rowKey="subjectId"
          scroll={{ x: "max-content" }}
          loading={loading}
          pagination={false}
        />
      </Space>

      <Modal
        title="转移项目所有权"
        open={selectedMember !== null}
        onCancel={() => setSelectedMember(null)}
        onOk={() =>
          selectedMember
            ? mutateMembers(
                "/ownership/transfer",
                "POST",
                {
                  fromSubjectId: identity?.subjectId,
                  toSubjectId: selectedMember.subjectId,
                },
                "已转移项目所有权。你的角色已变更为维护者。",
                "所有权转移失败",
                () => setSelectedMember(null),
              )
            : undefined
        }
        okText="确认转移"
        okButtonProps={{ danger: true }}
      >
        <Space orientation="vertical" style={{ width: "100%" }} size="medium">
          <Alert
            title="警告：此操作不可逆"
            description={
              <>
                您确定要将该项目的所有权转移给成员{" "}
                <Text code strong>
                  {selectedMember?.subjectId}
                </Text>{" "}
                吗？转移后，您的角色将立即自动降级为 <Text strong>维护者</Text>
                ，并失去成员管理和所有权转移权限。
              </>
            }
            type="warning"
            showIcon
          />
        </Space>
      </Modal>
    </Card>
  );
};
