import React, { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router";
import { Authenticated, CanAccess } from "@refinedev/core";
import { Alert, Card } from "antd";
import { Login } from "../pages/auth/Login";
import { ProjectProvider } from "../contexts/project-context";

function lazyNamed<T extends Record<K, React.ComponentType>, K extends keyof T>(
  load: () => Promise<T>,
  name: K,
) {
  return lazy(() => load().then((mod) => ({ default: mod[name] })));
}

const DashboardLayout = lazyNamed(
  () => import("../components/layout/DashboardLayout"),
  "DashboardLayout",
);
const ProjectList = lazyNamed(
  () => import("../pages/projects/ProjectList"),
  "ProjectList",
);
const ProjectOverview = lazyNamed(
  () => import("../pages/projects/ProjectOverview"),
  "ProjectOverview",
);
const MemberManager = lazyNamed(
  () => import("../pages/members/MemberManager"),
  "MemberManager",
);
const ClientList = lazyNamed(
  () => import("../pages/clients/ClientList"),
  "ClientList",
);
const ClientCreate = lazyNamed(
  () => import("../pages/clients/ClientCreate"),
  "ClientCreate",
);
const ClientDetail = lazyNamed(
  () => import("../pages/clients/ClientDetail"),
  "ClientDetail",
);
const ProjectAudit = lazyNamed(
  () => import("../pages/audit/ProjectAudit"),
  "ProjectAudit",
);
const SystemSettings = lazyNamed(
  () => import("../pages/admin/SystemSettings"),
  "SystemSettings",
);

const CLIENT_TABS = ["overview", "configuration", "secrets", "safety", "audit"];

export const AppRouter: React.FC = () => (
  <Suspense fallback={<Card loading aria-label="页面加载中" />}>
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route
        element={
          <Authenticated
            key="authenticated-routes"
            fallback={<Navigate to="/login" replace />}
          >
            <ProjectProvider>
              <DashboardLayout />
            </ProjectProvider>
          </Authenticated>
        }
      >
        <Route index element={<Navigate to="/projects" replace />} />
        <Route path="/projects" element={<ProjectList />} />
        <Route
          path="/projects/system/members"
          element={<Navigate to="/projects/system/clients" replace />}
        />
        <Route
          path="/projects/:projectId/overview"
          element={<ProjectOverview />}
        />
        <Route
          path="/projects/:projectId/members"
          element={<MemberManager />}
        />
        <Route path="/projects/:projectId/clients" element={<ClientList />} />
        <Route
          path="/projects/system/clients/new"
          element={<Navigate to="/projects/system/clients" replace />}
        />
        <Route
          path="/projects/:projectId/clients/new"
          element={<ClientCreate />}
        />
        {CLIENT_TABS.map((tab) => (
          <Route
            key={tab}
            path={`/projects/:projectId/clients/:clientId/${tab}`}
            element={<ClientDetail />}
          />
        ))}
        <Route path="/projects/:projectId/audit" element={<ProjectAudit />} />
        <Route
          path="/admin/settings/system"
          element={
            <CanAccess
              resource="systemSettings"
              action="edit"
              fallback={
                <Card title="系统设置">
                  <Alert
                    type="error"
                    showIcon
                    title="需要管理员权限"
                    description="仅系统管理员可以查看和修改系统设置。"
                  />
                </Card>
              }
            >
              <SystemSettings />
            </CanAccess>
          }
        />
        <Route
          path="/admin/projects"
          element={<Navigate to="/projects" replace />}
        />
      </Route>
      <Route path="*" element={<Navigate to="/projects" replace />} />
    </Routes>
  </Suspense>
);
