import { verifyHmacSha256 } from "./hmac.js";
import type { IntakeSource } from "./pipeline.js";
import { createScmIntakeSource, type ScmIntent, type ScmSourceDeps, type ScmWebhookHost } from "./scm-source.js";

interface BitbucketPayload {
  actor?: { nickname?: string; display_name?: string; type?: string };
  repository?: { uuid?: string };
  pullrequest?: {
    id?: number;
    source?: { repository?: { uuid?: string } | null };
    destination?: { repository?: { uuid?: string } };
  };
  comment?: {
    id?: number;
    content?: { raw?: string };
    inline?: { path?: string; to?: number | null; from?: number | null };
    links?: { html?: { href?: string } };
  };
}

const skip = (reason: string): ScmIntent => ({ kind: "ignore", reason });

const bitbucketWebhooks: ScmWebhookHost = {
  provider: "bitbucket",

  authentic(req, secret) {
    return verifyHmacSha256({
      secret,
      body: req.rawBody,
      signature: req.headers["x-hub-signature"],
      prefix: "sha256=",
      encoding: "hex",
    });
  },

  event: (req) => req.headers["x-event-key"] ?? "",

  deliveryId: (req) => req.headers["x-request-uuid"],

  repositoryId: (payload) => (payload as BitbucketPayload | null)?.repository?.uuid ?? null,

  interpret(event, body) {
    const payload = body as BitbucketPayload;
    const pull = payload.pullrequest;
    if (!event.startsWith("pullrequest:")) return skip(`event ${event || "(none)"} is not acted on`);
    if (typeof pull?.id !== "number") return skip("the pull request event carried no number");
    const source = pull.source?.repository?.uuid;
    if (!source || source !== pull.destination?.repository?.uuid) {
      return skip(`pull request ${pull.id} is from a fork (ADR-0009 §6)`);
    }
    const sender = payload.actor?.nickname ?? payload.actor?.display_name;
    if (event === "pullrequest:fulfilled" || event === "pullrequest:rejected") {
      return { kind: "pr_closed", pullNumber: pull.id, merged: event === "pullrequest:fulfilled", sender };
    }
    if (event === "pullrequest:comment_created") return interpretComment(payload, pull.id, sender);
    return skip(`event ${event} is not acted on`);
  },
};

function interpretComment({ actor, comment }: BitbucketPayload, pullNumber: number, author: string | undefined): ScmIntent {
  if (actor?.type !== "user" || !author) return skip("only comments by people are learned from");
  if (typeof comment?.id !== "number" || !comment.inline) return skip("only comments on a line are learned from");
  const { path, to, from } = comment.inline;
  const line = to ?? from;
  const url = comment.links?.html?.href;
  return {
    kind: "pr_review",
    pullNumber,
    feedback: {
      kind: "review_comment",
      reviewId: null,
      commentId: comment.id,
      author,
      body: comment.content?.raw ?? "",
      ...(path ? { path } : {}),
      ...(typeof line === "number" ? { line } : {}),
      ...(url ? { url } : {}),
    },
  };
}

export function createBitbucketIntakeSource(deps: ScmSourceDeps): IntakeSource<unknown> {
  return createScmIntakeSource(bitbucketWebhooks, deps);
}
