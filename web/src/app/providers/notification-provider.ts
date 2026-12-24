import type { NotificationProvider } from "@refinedev/core";
import { App } from "antd";

export function useNotificationProvider(): NotificationProvider {
  const { notification } = App.useApp();
  return {
    open: ({ message, key, type, description }) => {
      const method = type === "progress" ? "info" : type;
      notification[method]({ key, title: message, description });
    },
    close: (key) => notification.destroy(key),
  };
}
