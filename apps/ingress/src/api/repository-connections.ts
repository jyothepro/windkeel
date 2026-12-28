import type { Page, RepositoryConnection, RepositoryConnectionWithSecret } from "@windkeel/api-contract";
import { deriveWebhookSecret, usableWebhookSigningKey } from "@windkeel/factory/intake";
import {
  checkRepositoryAccess,
  deleteScmConnection,
  gitlabHosts,
  listScmConnections,
  parseRepositoryAddress,
  parseTokens,
  saveScmConnection,
  type ScmConnection,
} from "@windkeel/factory/repositories";
import { type ApiDeps, type ApiError, type ApiResult, type Scope, audited, field, notFound, ok } from "./common.js";
import { signingUnconfigured } from "./integrations.js";

const WEBHOOK_SECRET_VERSION = 1;

export async function repositoryConnections(deps: ApiDeps, scope: Scope): Promise<ApiResult> {
  const items = (await listScmConnections(deps.pool, scope.organizationId)).map(connectionView);
  return ok({ items, endCursor: null, hasNextPage: false } satisfies Page<RepositoryConnection>);
}

export async function connectRepository(deps: ApiDeps, scope: Scope, body: unknown): Promise<ApiResult> {
  const signingKey = usableWebhookSigningKey(deps.webhookSigningKey?.());
  if (!signingKey) return signingUnconfigured();
  const publicKey = deps.secretPublicKey;
  if (!publicKey) {
    return {
      status: 503,
      body: {
        error: "WINDKEEL_SECRET_PUBLIC_KEY is not set, so this deployment cannot seal a repository's tokens",
        code: "secrets_disabled",
      } satisfies ApiError,
    };
  }
  const address = parseRepositoryAddress(field(body, "url"), gitlabHosts());
  const tokens = parseTokens({
    apiToken: field(body, "apiToken"),
    pushToken: field(body, "pushToken"),
    readToken: field(body, "readToken"),
  });
  const checked = await checkRepositoryAccess(address, tokens, { fetch: deps.scmFetch });
  const intake = field(body, "intake") === true;
  const connection = await audited(
    deps,
    scope,
    (tx) =>
      saveScmConnection(tx, {
        organizationId: scope.organizationId,
        createdByPrincipalId: scope.principalId,
        publicKey,
        intake,
        checked,
      }),
    (done) => ({
      action: "repository_connection.created",
      target: { type: "repository", id: done.repositoryId },
      detail: { connectionId: done.id, provider: done.provider, fullName: done.fullName, intake },
    }),
  );
  return {
    status: 201,
    body: {
      connection: connectionView(connection),
      secret: deriveWebhookSecret(signingKey, connection.id, WEBHOOK_SECRET_VERSION),
    } satisfies RepositoryConnectionWithSecret,
  };
}

export async function disconnectRepository(deps: ApiDeps, scope: Scope, connectionId: string): Promise<ApiResult> {
  const removed = await audited(
    deps,
    scope,
    (tx) => deleteScmConnection(tx, scope.organizationId, connectionId),
    (done) =>
      done
        ? { action: "repository_connection.deleted", target: { type: "repository", id: done.repositoryId }, detail: { connectionId } }
        : null,
  );
  return removed ? ok({ deleted: connectionId }) : notFound("repository connection");
}

function connectionView(c: ScmConnection): RepositoryConnection {
  return {
    id: c.id,
    repositoryId: c.repositoryId,
    provider: c.provider,
    host: c.host,
    fullName: c.fullName,
    last4: c.last4,
    webhookPath: `/api/intake/${c.provider}/${c.id}`,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}
