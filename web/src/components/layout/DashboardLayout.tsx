import React, { useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router";
import { useGetIdentity, useLogout } from "@refinedev/core";
import {
  Badge,
  Breadcrumb,
  Button,
  Drawer,
  Layout,
  Menu,
  Select,
  Space,
  theme,
  Typography,
} from "antd";
import {
  AuditOutlined,
  DesktopOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MoonOutlined,
  ProjectOutlined,
  SettingOutlined,
  SunOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import { useProject } from "../../contexts/project-context";
import { useThemeMode } from "../../contexts/theme-context";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { projectPath } from "../../api/client";
import type { User } from "../../api/types";
import logoMonoLight from "../../assets/logo-mono-light.svg";
import logoColor from "../../assets/logo-color.svg";
import packageJson from "../../../../package.json";

const { Header, Sider, Content } = Layout;
const { Text } = Typography;

export const DashboardLayout: React.FC = () => {
  const { projects, activeProject, selectProject } = useProject();
  const navigate = useNavigate();
  const location = useLocation();
  const { data: identity } = useGetIdentity<User>();
  const { mutate: logout } = useLogout();
  const { themeMode, toggleTheme } = useThemeMode();
  const { token } = theme.useToken();
  const { isMobile, isDesktop } = useBreakpoint();
  const usesDrawer = !isDesktop;

  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const visibleProjects = projects.filter((p) => p.projectId !== "system");
  const isSystem = activeProject?.projectId === "system";
  const go = (path: string) => () => void navigate(path);

  const mapNav = (
    entries: Array<[string, React.ComponentType, string, string]>,
  ) =>
    entries.map(([key, Icon, label, path]) => ({
      key,
      icon: <Icon />,
      label,
      onClick: go(path),
    }));

  const paths = location.pathname.split("/").filter(Boolean);
  const crumbList: Array<[string, string]> = [["管理台", "/projects"]];
  if (paths.includes("projects")) {
    crumbList.push(["我的项目", "/projects"]);
    if (activeProject) {
      crumbList.push([
        isSystem ? "系统客户端" : activeProject.name,
        isSystem
          ? "/projects/system/clients"
          : projectPath(activeProject.projectId, "/overview"),
      ]);
    }
  }
  if (paths.includes("admin"))
    crumbList.push(["管理员面板", "/admin/settings/system"]);

  const projectEntries: Array<[string, React.ComponentType, string, string]> =
    isSystem
      ? [
          [
            "current-system-overview",
            DesktopOutlined,
            "项目概览",
            "/projects/system/overview",
          ],
          [
            "current-system-audit",
            AuditOutlined,
            "审计日志",
            "/projects/system/audit",
          ],
        ]
      : activeProject
        ? [
            [
              "overview",
              DesktopOutlined,
              "项目概览",
              projectPath(activeProject.projectId, "/overview"),
            ],
            [
              "clients",
              DesktopOutlined,
              "OIDC 客户端",
              projectPath(activeProject.projectId, "/clients"),
            ],
            [
              "members",
              TeamOutlined,
              "成员管理",
              projectPath(activeProject.projectId, "/members"),
            ],
            [
              "audit",
              AuditOutlined,
              "审计日志",
              projectPath(activeProject.projectId, "/audit"),
            ],
          ]
        : [];

  const menuItems: any[] = [
    ...mapNav([["projects-list", ProjectOutlined, "我的项目", "/projects"]]),
    {
      key: "project-group",
      label: `当前项目【${isSystem ? "系统客户端" : (activeProject?.name ?? "未选择")}】`,
      type: "group",
      children: mapNav(projectEntries),
    },
    ...(identity?.isAdmin
      ? [
          {
            key: "admin-group",
            label: "系统管理员",
            type: "group",
            children: [
              {
                key: "system-clients",
                icon: <DesktopOutlined />,
                label: "系统客户端",
                onClick: () => {
                  selectProject("system");
                  void navigate("/projects/system/clients");
                },
              },
              ...mapNav([
                [
                  "system-settings",
                  SettingOutlined,
                  "系统设置",
                  "/admin/settings/system",
                ],
              ]),
            ],
          },
        ]
      : []),
  ];

  const menuElement = (
    <Menu
      theme="dark"
      mode="inline"
      selectedKeys={[location.pathname]}
      items={menuItems}
      style={{ borderRight: 0, flex: 1, minHeight: 0, overflowY: "auto" }}
      onClick={() => setDrawerOpen(false)}
    />
  );

  const versionElement = (
    <div
      aria-label="应用版本"
      style={{
        borderTop: "1px solid rgba(255, 255, 255, 0.12)",
        padding: "12px 16px",
        textAlign: collapsed ? "center" : "left",
      }}
    >
      <Text style={{ color: "rgba(255, 255, 255, 0.65)", fontSize: 12 }}>
        {collapsed
          ? `v${packageJson.version}`
          : `当前版本 v${packageJson.version}`}
      </Text>
    </div>
  );

  return (
    <Layout
      className="dashboard-shell"
      style={{ height: "100dvh", overflow: "hidden" }}
    >
      <a className="skip-link" href="#dashboard-main-content">
        跳到主要内容
      </a>
      <Sider
        className="dashboard-sidebar"
        breakpoint="lg"
        collapsedWidth="0"
        trigger={null}
        collapsible
        collapsed={collapsed}
        style={{
          overflow: "hidden",
          height: "100dvh",
          position: "sticky",
          top: 0,
          left: 0,
          display: usesDrawer ? "none" : "flex",
          flexDirection: "column",
        }}
      >
        <div
          style={{ padding: "16px", display: "flex", justifyContent: "center" }}
        >
          <img
            src={logoMonoLight}
            alt="CQUT-Auth"
            width={160}
            height={40}
            style={{ maxWidth: "100%" }}
          />
        </div>
        {menuElement}
        {versionElement}
      </Sider>

      <Layout
        className="dashboard-inner-layout"
        style={{ height: "100dvh", minHeight: 0 }}
      >
        <Header
          className="dashboard-header"
          style={{
            background: token.colorBgContainer,
            padding: "0 24px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            borderBottom: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          <Space
            className="dashboard-header-main"
            size={isMobile ? "small" : "medium"}
          >
            <Button
              type="text"
              icon={
                usesDrawer || collapsed ? (
                  <MenuUnfoldOutlined />
                ) : (
                  <MenuFoldOutlined />
                )
              }
              onClick={() =>
                usesDrawer ? setDrawerOpen(true) : setCollapsed(!collapsed)
              }
              aria-label={
                usesDrawer
                  ? "打开导航菜单"
                  : collapsed
                    ? "展开侧边栏"
                    : "收起侧边栏"
              }
            />
            {!isMobile && visibleProjects.length > 0 && (
              <Select
                value={isSystem ? undefined : activeProject?.projectId}
                onChange={(value) => {
                  selectProject(value);
                  void navigate(projectPath(value, "/overview"));
                  setDrawerOpen(false);
                }}
                style={{ width: 200 }}
                aria-label="切换项目"
                placeholder="切换项目"
                options={visibleProjects.map(({ projectId, name }) => ({
                  value: projectId,
                  label: name,
                }))}
              />
            )}
          </Space>

          <Space
            className="dashboard-header-actions"
            size={isMobile ? 4 : "medium"}
          >
            {identity && !isMobile && (
              <Space size={8}>
                <Space size={4}>
                  <Text strong>{identity.displayName}</Text>
                  {identity.isAdmin && (
                    <Badge status="success" text="系统管理员" />
                  )}
                </Space>
                <Text
                  type="secondary"
                  copyable={{ tooltips: ["复制 Subject ID", "已复制"] }}
                  style={{ fontSize: "12px", fontFamily: "monospace" }}
                >
                  {identity.subjectId}
                </Text>
              </Space>
            )}
            <Button
              type="text"
              icon={themeMode === "dark" ? <SunOutlined /> : <MoonOutlined />}
              onClick={toggleTheme}
              aria-label={
                themeMode === "dark" ? "切换到浅色模式" : "切换到深色模式"
              }
              style={{
                fontSize: isMobile ? "14px" : "16px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            />
            <Button
              type="text"
              danger
              icon={<LogoutOutlined />}
              onClick={() => logout()}
              aria-label="退出管理台"
            >
              {!isMobile && "退出"}
            </Button>
          </Space>
        </Header>

        <Drawer
          title={
            <img src={logoColor} alt="CQUT-Auth" width={128} height={32} />
          }
          placement="left"
          onClose={() => setDrawerOpen(false)}
          open={usesDrawer && drawerOpen}
          styles={{
            body: {
              padding: 0,
              background: "#0b1f33",
              display: "flex",
              flexDirection: "column",
            },
          }}
          size="min(320px, calc(100vw - 24px))"
        >
          {menuElement}
          {versionElement}
        </Drawer>

        <div
          className="dashboard-page-scroll"
          style={
            {
              flex: 1,
              minHeight: 0,
              overflow: "auto",
              "--scrollbar-thumb": token.colorBorder,
              "--scrollbar-track": token.colorBgLayout,
            } as React.CSSProperties
          }
        >
          <Content
            id="dashboard-main-content"
            tabIndex={-1}
            className="dashboard-content dashboard-main-content"
            style={{ margin: "24px 24px 0" }}
          >
            <div
              className="dashboard-breadcrumb"
              style={{ marginBottom: isMobile ? "12px" : "16px" }}
            >
              <Breadcrumb
                items={crumbList.map(([title, path]) => ({
                  title: (
                    <Button
                      type="link"
                      onClick={go(path)}
                      style={{ height: "auto", padding: 0 }}
                    >
                      {title}
                    </Button>
                  ),
                }))}
              />
            </div>
            <div style={{ minHeight: 360 }}>
              <Outlet />
            </div>
          </Content>
        </div>
      </Layout>
    </Layout>
  );
};
