import React, { createContext, useContext, useEffect, useState } from "react";
import { useLocation } from "react-router";
import type { Project } from "../api/types";
import { request } from "../api/client";

const projectIdFromPath = (pathname: string) => {
  const match = pathname.match(/^\/projects\/([^/]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
};

interface ProjectContextType {
  projects: Project[];
  activeProject: Project | null;
  loading: boolean;
  refreshProjects: () => Promise<void>;
  selectProject: (projectId: string) => void;
}

const ProjectContext = createContext<ProjectContextType | undefined>(undefined);

export const ProjectProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProject, setActiveProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const location = useLocation();

  const refreshProjects = async () => {
    setLoading(true);
    try {
      const { projects: list } = await request<{ projects: Project[] }>(
        "/projects",
      );
      setProjects(list);
      const routeId = projectIdFromPath(location.pathname);
      setActiveProject(
        list.find((p) => p.projectId === routeId) ??
          list.find((p) => p.projectId === activeProject?.projectId) ??
          list.find((p) => p.projectId !== "system") ??
          null,
      );
    } catch (error) {
      console.error("Failed to fetch projects:", error);
    } finally {
      setLoading(false);
    }
  };

  const selectProject = (projectId: string) =>
    setActiveProject(projects.find((p) => p.projectId === projectId) ?? null);

  useEffect(() => {
    void refreshProjects();
  }, []);

  useEffect(() => {
    const routeId = projectIdFromPath(location.pathname);
    if (!routeId || routeId === activeProject?.projectId) return;
    const project = projects.find((item) => item.projectId === routeId);
    if (project) setActiveProject(project);
  }, [location.pathname, projects]);

  return (
    <ProjectContext.Provider
      value={{
        projects,
        activeProject,
        loading,
        refreshProjects,
        selectProject,
      }}
    >
      {children}
    </ProjectContext.Provider>
  );
};

export const useProject = () => {
  const context = useContext(ProjectContext);
  if (!context) {
    throw new Error("useProject must be used within a ProjectProvider");
  }
  return context;
};
