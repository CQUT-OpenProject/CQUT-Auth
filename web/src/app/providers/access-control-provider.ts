import type { AccessControlProvider } from "@refinedev/core";
import { request, setCsrfToken } from "../../api/client";
import type { AuthContext, User } from "../../api/types";

let currentUser: User | null = null;

export const accessControlProvider: AccessControlProvider = {
  can: async ({ resource }) => {
    if (!currentUser) {
      try {
        const data = await request<AuthContext>("/auth/context");
        setCsrfToken(data.csrfToken);
        if (!data.authenticated) return { can: false, reason: "Unauthorized" };
        currentUser = data.user;
      } catch {
        return { can: false, reason: "Unauthorized" };
      }
    }
    return resource === "systemSettings"
      ? { can: Boolean(currentUser.isAdmin) }
      : { can: false, reason: "No matching capability mapping" };
  },
};
