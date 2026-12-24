import type { ProjectMember } from "../api/types";

export const projectRoles = {
  owner: "所有者",
  maintainer: "维护者",
  viewer: "查看者",
} satisfies Record<ProjectMember["role"], string>;
