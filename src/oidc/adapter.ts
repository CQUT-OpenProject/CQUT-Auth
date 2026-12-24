import type {
  ActiveOidcClientRecord,
  OidcArtifactRepository,
  OidcClientRepository,
} from "../persistence/contracts.js";
import {
  captureAuthorizationGeneration,
  currentAuthorizationGeneration,
} from "./authorization-context.js";

const internalGenerationKey = "__cqutAuthorizationGeneration";
const internalClientIdKey = "__cqutAuthorizationClientId";

function providerClientMetadata(client: ActiveOidcClientRecord) {
  return {
    client_id: client.clientId,
    client_name: client.displayName,
    application_type: "web",
    token_endpoint_auth_method: client.tokenEndpointAuthMethod,
    redirect_uris: client.redirectUris,
    post_logout_redirect_uris: client.postLogoutRedirectUris,
    grant_types: client.grantTypes,
    response_types: client.responseTypes,
    scope: client.scopeWhitelist.join(" "),
    allowRefreshTokenForPublicClient: client.allowRefreshTokenForPublicClient,
    clientSecretDigests: client.clientSecretDigests,
    requirePkce: client.requirePkce,
    ...(client.clientType === "web"
      ? {
          client_secret: `placeholder:${client.clientId}`,
          client_secret_expires_at: 0,
        }
      : {}),
  };
}

export function createAdapter(persistence: {
  artifacts: OidcArtifactRepository;
  clients: OidcClientRepository;
}) {
  const { artifacts, clients } = persistence;
  return class PostgresAdapter {
    constructor(readonly modelName: string) {}

    upsert(id: string, payload: Record<string, unknown>, expiresIn: number) {
      if (this.modelName === "Client") {
        throw new Error("Client adapter upsert is disabled in managed profile");
      }
      return artifacts.upsertArtifact(
        `${this.modelName}:${id}`,
        this.modelName,
        payload,
        expiresIn,
        typeof payload["clientId"] === "string"
          ? currentAuthorizationGeneration(payload["clientId"])
          : undefined,
      );
    }

    async find(id: string) {
      if (this.modelName === "Client") {
        const client = await clients.findOidcClient(id);
        if (!client || client.lifecycleStatus !== "active") return undefined;
        captureAuthorizationGeneration(
          client.clientId,
          client.authorizationGeneration,
        );
        return providerClientMetadata(client);
      }
      return this.captureArtifactContext(
        await artifacts.findArtifact(`${this.modelName}:${id}`),
      );
    }

    async findByUid(uid: string) {
      const payload = this.captureArtifactContext(
        await artifacts.findArtifactByUid(uid, this.modelName),
      );
      return payload?.["kind"] === this.modelName ? payload : undefined;
    }

    async findByUserCode(userCode: string) {
      return this.captureArtifactContext(
        await artifacts.findArtifactByUserCode(userCode),
      );
    }

    destroy(id: string) {
      return artifacts.destroyArtifact(`${this.modelName}:${id}`);
    }

    consume(id: string) {
      return artifacts.consumeArtifact(`${this.modelName}:${id}`);
    }

    revokeByGrantId(grantId: string) {
      return artifacts.revokeArtifactsByGrantId(grantId);
    }

    captureArtifactContext(payload: Record<string, unknown> | undefined) {
      if (!payload) return undefined;
      const clientId = payload[internalClientIdKey];
      const generation = payload[internalGenerationKey];
      if (typeof clientId === "string" && typeof generation === "number") {
        captureAuthorizationGeneration(clientId, generation);
      }
      delete payload[internalClientIdKey];
      delete payload[internalGenerationKey];
      return payload;
    }
  };
}
