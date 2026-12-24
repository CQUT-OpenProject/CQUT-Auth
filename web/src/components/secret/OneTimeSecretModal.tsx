import React, { useState, useEffect } from "react";
import {
  Modal,
  Button,
  Alert,
  Space,
  Typography,
  App as AntdApp,
  theme,
} from "antd";
import { CopyOutlined } from "@ant-design/icons";

const { Text, Paragraph } = Typography;

interface OneTimeSecretModalProps {
  secret: string | null;
  clientId: string | null;
  onClose: () => void;
}

export const OneTimeSecretModal: React.FC<OneTimeSecretModalProps> = ({
  secret,
  clientId,
  onClose,
}) => {
  const { message } = AntdApp.useApp();
  const { token } = theme.useToken();
  const [localSecret, setLocalSecret] = useState<string | null>(null);

  // Sync to local state when opened, and clear immediately upon close or unmount
  useEffect(() => {
    if (secret) {
      setLocalSecret(secret);
    }
    return () => {
      setLocalSecret(null);
    };
  }, [secret]);

  const handleCopy = async () => {
    if (localSecret) {
      try {
        await navigator.clipboard.writeText(localSecret);
        message.success("已复制客户端密钥");
      } catch {
        message.error("无法访问剪贴板，请手动复制密钥。");
      }
    }
  };

  const handleClose = () => {
    setLocalSecret(null);
    onClose();
  };

  return (
    <Modal
      title="保存客户端密钥"
      open={!!secret}
      onCancel={handleClose}
      footer={[
        <Button
          key="copy"
          type="dashed"
          icon={<CopyOutlined />}
          onClick={handleCopy}
        >
          复制密钥
        </Button>,
        <Button key="close" type="primary" onClick={handleClose}>
          我已安全保存
        </Button>,
      ]}
      destroyOnHidden
      mask={{ closable: false }}
      keyboard={false}
    >
      <Space orientation="vertical" style={{ width: "100%" }} size="medium">
        <Alert
          title="密钥仅显示一次"
          description="关闭后无法再次查看。请先复制密钥并妥善保存。"
          type="warning"
          showIcon
        />
        {clientId && (
          <div>
            <Text type="secondary">客户端 ID: </Text>
            <Text code>{clientId}</Text>
          </div>
        )}
        <div
          style={{
            background: token.colorFillQuaternary,
            padding: "12px",
            borderRadius: token.borderRadius,
            border: `1px solid ${token.colorBorderSecondary}`,
            wordBreak: "break-all",
          }}
        >
          <Paragraph
            copyable={{ text: localSecret || "", tooltips: ["复制", "已复制"] }}
          >
            <Text
              strong
              style={{
                fontFamily: "monospace",
                fontSize: "16px",
                color: token.colorText,
              }}
            >
              {localSecret}
            </Text>
          </Paragraph>
        </div>
      </Space>
    </Modal>
  );
};
