import React, { useEffect, useState } from "react";
import { Alert, Input, Modal, Space, Typography } from "antd";

const { Text } = Typography;

export const ConfirmActionModal: React.FC<{
  title: string;
  visible: boolean;
  content: string;
  expectedValue: string;
  confirmPlaceholder?: string;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
  confirmDanger?: boolean;
}> = ({
  title,
  visible,
  content,
  expectedValue,
  confirmPlaceholder = "请输入对应的标识以确认",
  onConfirm,
  onCancel,
  confirmDanger = true,
}) => {
  const [inputValue, setInputValue] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (visible) setInputValue("");
  }, [visible]);

  const handleOk = async () => {
    if (loading || inputValue !== expectedValue) return;
    setLoading(true);
    try {
      await onConfirm();
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      title={title}
      open={visible}
      onOk={() => void handleOk()}
      onCancel={onCancel}
      okText={title}
      cancelText="取消"
      closable={!loading}
      keyboard={!loading}
      mask={{ closable: !loading }}
      cancelButtonProps={{ disabled: loading }}
      okButtonProps={{
        danger: confirmDanger,
        disabled: inputValue !== expectedValue,
        loading,
      }}
      destroyOnHidden
    >
      <Space orientation="vertical" style={{ width: "100%" }} size="medium">
        <Alert
          title={confirmDanger ? "此操作会影响现有访问权限" : "请确认操作"}
          description={content}
          type="error"
          showIcon
        />
        <label htmlFor="confirm-action-value">
          <Text>请输入 </Text>
          <Text strong code>
            {expectedValue}
          </Text>
          <Text> 以确认此操作：</Text>
        </label>
        <Input
          id="confirm-action-value"
          disabled={loading}
          placeholder={confirmPlaceholder}
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          status={
            inputValue && inputValue !== expectedValue ? "error" : undefined
          }
        />
      </Space>
    </Modal>
  );
};
