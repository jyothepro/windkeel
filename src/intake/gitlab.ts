import { createHash, timingSafeEqual } from "node:crypto";
import { TRIGGER_LABELS, parseIssueCommand } from "../factory/issue-commands.js";
import type { IntakeSource } from "./pipeline.js";
import { createScmIntakeSource, type ScmIntent, type ScmSourceDeps, type ScmWebhookHost } from "./scm-source.js";

const BOT_USERNAME = /^(?:(?:project|group)_\d+_bot|service_account_)/;

interface GitLabPayload {
  project?: { id?: number };
  user?: { username?: string };
  labels?: Array<{ title?: string }>;
  changes?: { labels?: { previous?: Array<{ title?: string }>; current?: Array<{ title?: string }> } };
  issue?: { iid?: number; confidential?: boolean };
  merge_request?: { iid?: number; source_project_id?: number; target_project_id?: number };
  object_attributes?: {
    id?: number;
    iid?: number;
    action?: string;
    confidential?: boolean;
    internal?: boolean;
    system?: boolean;
    note?: string;
    noteable_type?: string;
    type?: string | null;
    url?: string;
    position?: { new_path?: string; old_path?: string; new_line?: number | null; old_line?: number | null };
    source_project_id?: number;
    target_project_id?: number;
  };
}

const skip = (reason: string): ScmIntent => ({ kind: "ignore", reason });

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

const hasTrigger = (labels: Array<{ title?: string }> | undefined): boolean =>
  (labels ?? []).some((label) => TRIGGER_LABELS.has(label.title ?? ""));

const fromFork = (mr: { source_project_id?: number; target_project_id?: number }): boolean =>
  mr.source_project_id === undefined || mr.source_project_id !== mr.target_project_id;

const gitlabWebhooks: ScmWebhookHost = {
  provider: "gitlab",

  authentic(req, secret) {
    return timingSafeEqual(digest(req.headers["x-gitlab-token"] ?? ""), digest(secret));
  },

  event: (req) => req.headers["x-gitlab-event"] ?? "",

  deliveryId: ({ headers }) => headers["webhook-id"] ?? headers["idempotency-key"] ?? headers["x-gitlab-event-uuid"],

  repositoryId(payload) {
    const id = (payload as GitLabPayload | null)?.project?.id;
    return id === undefined ? null : String(id);
  },

  interpret(event, body) {
    const payload = body as GitLabPayload;
    const actor = payload.user?.username;
    if (!actor) return skip("the event names no user");
    if (BOT_USERNAME.test(actor) && event !== "Merge Request Hook") return skip("events from bots are not acted on");
    if (event === "Issue Hook") return interpretIssue(payload, actor);
    if (event === "Note Hook") return interpretNote(payload, actor);
    if (event === "Merge Request Hook") return interpretMergeRequest(payload, actor);
    return skip(`event ${event || "(none)"} is not acted on`);
  },
};

function interpretIssue(payload: GitLabPayload, actor: string): ScmIntent {
  const { iid, action, confidential } = payload.object_attributes ?? {};
  if (typeof iid !== "number") return skip("the issue event carried no number");
  if (confidential === true) return skip("confidential issues are not read");
  if (action === "open") {
    return hasTrigger(payload.labels)
      ? { kind: "issue", action: "labelled", issueNumber: iid, actor }
      : skip("the issue was opened without the windkeel label");
  }
  const changed = payload.changes?.labels;
  if (action !== "update" || !changed) return skip(`issue ${action ?? "(none)"} is not acted on`);
  const before = hasTrigger(changed.previous);
  const after = hasTrigger(changed.current);
  if (before === after) return skip("the windkeel label did not change");
  return { kind: "issue", action: after ? "labelled" : "unlabelled", issueNumber: iid, actor };
}

function interpretNote(payload: GitLabPayload, actor: string): ScmIntent {
  const note = payload.object_attributes ?? {};
  if (note.system === true || note.internal === true) return skip("system and internal notes are not read");
  if (note.action !== undefined && note.action !== "create") return skip(`note ${note.action} is not acted on`);
  if (note.noteable_type === "Issue") {
    const issue = payload.issue;
    if (typeof issue?.iid !== "number") return skip("the note named no issue");
    if (issue.confidential === true) return skip("confidential issues are not read");
    const parsed = parseIssueCommand(note.note ?? "");
    if (parsed === null) return skip("comment is not a /windkeel command");
    if ("unknown" in parsed) return skip(`unknown command /windkeel ${parsed.unknown}`);
    return { kind: "issue", action: parsed.command, issueNumber: issue.iid, actor };
  }
  const mr = payload.merge_request;
  if (note.noteable_type !== "MergeRequest" || note.type !== "DiffNote" || typeof mr?.iid !== "number") {
    return skip("only commands on issues and comments on a merge request's lines are read");
  }
  if (fromFork(mr)) return skip(`merge request ${mr.iid} is from a fork (ADR-0009 §6)`);
  if (typeof note.id !== "number") return skip("the note carried no id");
  const path = note.position?.new_path ?? note.position?.old_path;
  const line = note.position?.new_line ?? note.position?.old_line;
  return {
    kind: "pr_review",
    pullNumber: mr.iid,
    feedback: {
      kind: "review_comment",
      reviewId: null,
      commentId: note.id,
      author: actor,
      body: note.note ?? "",
      ...(path ? { path } : {}),
      ...(typeof line === "number" ? { line } : {}),
      ...(note.url ? { url: note.url } : {}),
    },
  };
}

function interpretMergeRequest(payload: GitLabPayload, actor: string): ScmIntent {
  const mr = payload.object_attributes ?? {};
  if (typeof mr.iid !== "number") return skip("the merge request event carried no number");
  if (mr.action !== "merge" && mr.action !== "close") return skip(`merge request ${mr.action ?? "(none)"} is not acted on`);
  if (fromFork(mr)) return skip(`merge request ${mr.iid} is from a fork (ADR-0009 §6)`);
  return { kind: "pr_closed", pullNumber: mr.iid, merged: mr.action === "merge", sender: actor };
}

export function createGitLabIntakeSource(deps: ScmSourceDeps): IntakeSource<unknown> {
  return createScmIntakeSource(gitlabWebhooks, deps);
}
