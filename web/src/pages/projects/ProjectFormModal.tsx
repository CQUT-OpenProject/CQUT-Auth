import React, { useEffect } from "react";
import { Form, Input, Modal } from "antd";

export interface ProjectFormValues {
  name: string;
  description?: string;
}

export const ProjectFormModal: React.FC<{
  open: boolean;
  title: string;
  okText?: string;
  confirmLoading?: boolean;
  initialValues?: ProjectFormValues;
  onCancel: () => void;
  onSubmit: (values: ProjectFormValues) => Promise<void> | void;
}> = ({
  open,
  title,
  okText,
  confirmLoading,
  initialValues,
  onCancel,
  onSubmit,
}) => {
  const [form] = Form.useForm<ProjectFormValues>();

  useEffect(() => {
    if (!open) return;
    if (initialValues) form.setFieldsValue(initialValues);
    else form.resetFields();
  }, [open, initialValues, form]);

  return (
    <Modal
      title={title}
      okText={okText}
      confirmLoading={confirmLoading}
      open={open}
      onCancel={onCancel}
      onOk={() => form.submit()}
      destroyOnHidden
    >
      <Form form={form} layout="vertical" onFinish={onSubmit}>
        <Form.Item
          label="项目名称"
          name="name"
          rules={[{ required: true, message: "请输入项目名称" }]}
        >
          <Input maxLength={100} />
        </Form.Item>
        <Form.Item label="描述" name="description">
          <Input.TextArea maxLength={1000} showCount rows={3} />
        </Form.Item>
      </Form>
    </Modal>
  );
};
