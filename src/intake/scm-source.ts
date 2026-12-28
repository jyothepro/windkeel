import { applyPullRequestClosed, type PullRequestSignaller } from "../factory/pull-request-events.js";
import { suggestFromReview, type ReviewFeedback } from "../factory/knowledge-review.js";
import { getScmConnection } from "../scm/connect.js";
import type { HostedProvider, ScmConnection } from "../scm/connections.js";
import { IntakeRejection, ignore, type AfterCommit, type IntakeSource, type IntakeTransaction, type RawRequest } from "./pipeline.js";
import type { ScmIssueEvent } from "./scm-issue-event.js";
import { deriveWebhookSecret, usableWebhookSigningKey, webhookSigningKeyFromEnv } from "./webhook-endpoints.js";

const MAX_DELIVERY_ID_LENGTH = 200;
const WEBHOOK_SECRET_VERSION = 1;

export type ScmIntent =
  | ({ kind: "issue" } & Pick<ScmIssueEvent, "issueNumber" | "actor" | "action">)
  | { kind: "pr_closed"; pullNumber: number; merged: boolean; sender?: string | undefined }
  | { kind: "pr_review"; pullNumber: number; feedback: ReviewFeedback }
  | { kind: "ignore"; reason: string };

export interface ScmWebhookHost {
  provider: HostedProvider;
  authentic(req: RawRequest, secret: string): boolean;
  event(req: RawRequest): string;
  deliveryId(req: RawRequest): string | undefined;
  repositoryId(payload: unknown): string | null;
  interpret(event: string, payload: unknown): ScmIntent;
}

export interface ScmSourceDeps {
  control: PullRequestSignaller;
  startIssueEvent(event: ScmIssueEvent): Promise<unknown>;
  signingKey?: () => string | undefined;
}

export function createScmIntakeSource(host: ScmWebhookHost, deps: ScmSourceDeps): IntakeSource<unknown> {
  const signingKey = deps.signingKey ?? (() => webhookSigningKeyFromEnv());
  const verified = new WeakMap<RawRequest, ScmConnection>();
  const connectionOf = (req: RawRequest): ScmConnection => {
    const connection = verified.get(req);
    if (!connection) throw new Error("a webhook reached the pipeline without a verified connection");
    return connection;
  };

  return {
    name: host.provider,

    async verify(req, { db }) {
      const key = usableWebhookSigningKey(signingKey());
      if (!key) return { ok: false, status: 503, error: "webhook_signing_unconfigured" };
      const target = req.target ?? "";
      const found = await getScmConnection(db, target);
      const connection = found?.provider === host.provider ? found : null;
      const authentic = host.authentic(req, deriveWebhookSecret(key, connection?.id ?? target, WEBHOOK_SECRET_VERSION));
      if (!connection || !authentic) return { ok: false, status: 401, error: "webhook verification failed" };
      verified.set(req, connection);
      return { ok: true };
    },

    parse(req) {
      try {
        return JSON.parse(req.rawBody.toString()) as unknown;
      } catch {
        throw new IntakeRejection("body is not valid JSON");
      }
    },

    deliveryKey(req) {
      const id = host.deliveryId(req)?.trim() ?? "";
      if (id === "" || id.length > MAX_DELIVERY_ID_LENGTH) throw new IntakeRejection("the delivery carried no usable id");
      return `${connectionOf(req).id}:${id}`;
    },

    async interpret(payload, { req, deliveryKey }) {
      const connection = connectionOf(req);
      const event = host.event(req);
      const meta = { event, organizationId: connection.organizationId };
      if (host.repositoryId(payload) !== connection.externalId) {
        return ignore("the event is about another repository than this webhook's", meta);
      }
      const intent = host.interpret(event, payload);
      if (intent.kind === "ignore") return ignore(intent.reason, meta);
      return {
        kind: "act",
        intent: intent.kind === "issue" ? intent.action : intent.kind,
        ...meta,
        act: (tx) => act(deps, connection, intent, deliveryKey, tx),
      };
    },
  };
}

async function act(
  deps: ScmSourceDeps,
  connection: ScmConnection,
  intent: Exclude<ScmIntent, { kind: "ignore" }>,
  deliveryKey: string,
  tx: IntakeTransaction,
): Promise<AfterCommit | void> {
  if (intent.kind === "issue") {
    const { issueNumber, actor, action } = intent;
    return () => deps.startIssueEvent({ connectionId: connection.id, deliveryKey, issueNumber, actor, action });
  }
  const { repositoryId } = connection;
  if (intent.kind === "pr_review") {
    const { pullNumber, feedback } = intent;
    const outcome = await suggestFromReview(tx.db, { repositoryId, pullNumber, deliveryId: deliveryKey, feedback });
    if (outcome.kind === "ignored") return tx.ignore(outcome.reason);
    return tx.record({ intent: "pr_review:suggested" });
  }
  const { outcome, afterCommit } = await applyPullRequestClosed(
    { db: tx.db, control: deps.control },
    {
      repositoryId,
      pullNumber: intent.pullNumber,
      merged: intent.merged,
      sender: intent.sender,
      via: connection.provider,
    },
  );
  await tx.record({ intent: `pr_closed:${outcome.kind}` });
  return afterCommit;
}
