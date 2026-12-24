import React from "react";
import { Refine } from "@refinedev/core";
import routerProvider from "@refinedev/react-router";
import { BrowserRouter } from "react-router";
import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { dataProvider } from "./providers/data-provider";
import { authProvider } from "./providers/auth-provider";
import { accessControlProvider } from "./providers/access-control-provider";
import { useNotificationProvider } from "./providers/notification-provider";
import { AppRouter } from "./router";
import { getThemeConfig } from "../theme/theme";
import { ThemeModeProvider, useThemeMode } from "../contexts/theme-context";

const AppContent: React.FC = () => {
  const { themeMode } = useThemeMode();
  return (
    <ConfigProvider locale={zhCN} theme={getThemeConfig(themeMode === "dark")}>
      <AntdApp>
        <Refine
          routerProvider={routerProvider}
          dataProvider={dataProvider}
          authProvider={authProvider}
          accessControlProvider={accessControlProvider}
          notificationProvider={useNotificationProvider}
          options={{
            syncWithLocation: true,
            warnWhenUnsavedChanges: false,
            disableTelemetry: true,
          }}
        >
          <AppRouter />
        </Refine>
      </AntdApp>
    </ConfigProvider>
  );
};

export const App: React.FC = () => (
  <BrowserRouter basename="/manage">
    <ThemeModeProvider>
      <AppContent />
    </ThemeModeProvider>
  </BrowserRouter>
);
