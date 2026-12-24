import type { DataProvider } from "@refinedev/core";
import { clientPath, projectPath, request } from "../../api/client";

async function unsupportedMutation(): Promise<never> {
  throw new Error("Use request() for management mutations");
}

function requireClientProject(resource: string, meta?: Record<string, any>) {
  if (resource !== "clients") {
    throw new Error(`Unhandled resource: ${resource}`);
  }
  const projectId = meta?.projectId as string | undefined;
  if (!projectId) throw new Error("projectId is required in meta");
  return projectId;
}

// Client reads use Refine's query cache. Other pages and all mutations use request().
export const dataProvider: DataProvider = {
  getList: async ({ resource, meta }) => {
    const projectId = requireClientProject(resource, meta);
    const { clients } = await request<{ clients: any[] }>(
      projectPath(projectId, "/clients"),
    );
    return { data: clients, total: clients.length };
  },
  getOne: async ({ resource, id, meta }) => {
    const projectId = requireClientProject(resource, meta);
    const { client } = await request<{ client: any }>(
      clientPath(projectId, id.toString()),
    );
    return { data: client };
  },
  create: unsupportedMutation,
  update: unsupportedMutation,
  deleteOne: unsupportedMutation,
  getApiUrl: () => "/api/management",
};
