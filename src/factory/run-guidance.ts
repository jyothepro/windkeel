

import type { Pool, PoolClient } from "pg";
import { TERMINAL_STATES, type RunState } from "./run-state-machine.js";
import { withTransaction } from "./db/transaction.js";
import { lockEngineeringRunRow } from "./stores/run-store.js";
import {
  bumpPendingGuidanceRows,
  giveUpExhaustedGuidance,
  insertGuidanceRow,
  markGuidanceRowsDelivered,
  markGuidanceRowsUndeliverable,
  selectGuidanceRows,
} from "./stores/guidance-store.js";

type Db = Pool | PoolClient;

export type GuidanceState = "queued" | "delivered" | "undeliverable" | "superseded";

export interface GuidanceAnchor {
  path: string;
  line?: number;
  endLine?: number;
  excerpt?: string;
  candidateSha?: string;
}

export interface GuidanceRecord {
  id: string;
  cursor: string;
  at: Date;
  actor: string;
  message: string;
  anchor: GuidanceAnchor | null;
  state: GuidanceState;
  deliveredAt: Date | null;

  undeliverableReason: string | null;
  deliveryAttempts: number;
}

export interface ClaimedGuidance {
  id: string;
  actor: string;
  message: string;
  anchor?: GuidanceAnchor | null;
}

export async function recordGuidance(
  db: Db,
  input: {
    engineeringRunId: string;
    actor: string;
    actorPrincipalId?: string | null | undefined;
    message: string;
    anchor?: GuidanceAnchor | null | undefined;
  },
): Promise<GuidanceRecord> {
  const row = await insertGuidanceRow(db, {
    engineeringRunId: input.engineeringRunId,
    actor: input.actor,
    message: input.message,
    actorPrincipalId: input.actorPrincipalId ?? null,
    anchor: input.anchor ? { ...input.anchor } : null,
  });

  return mapRow(row, false);
}

export async function listGuidance(
  db: Db,
  engineeringRunId: string,
  runState: RunState | string,
): Promise<GuidanceRecord[]> {
  const rows = await selectGuidanceRows(db, engineeringRunId);
  const terminal = TERMINAL_STATES.has(runState as RunState);
  return rows.map((row) => mapRow(row, terminal));
}

export const MAX_DELIVERY_ATTEMPTS = 3;

export async function claimPendingGuidance(
  pool: Pool,
  engineeringRunId: string,
): Promise<ClaimedGuidance[]> {
  const rows = await withTransaction(pool, async (client) => {
    await lockEngineeringRunRow(client, engineeringRunId);

    await giveUpExhaustedGuidance(client, engineeringRunId, MAX_DELIVERY_ATTEMPTS);
    return bumpPendingGuidanceRows(client, engineeringRunId);
  });

  return rows
    .sort((a, b) => (BigInt(a["seq"] as string) < BigInt(b["seq"] as string) ? -1 : 1))
    .map((row) => ({
      id: row["id"] as string,
      actor: row["actor"] as string,
      message: row["message"] as string,
      anchor: readAnchor(row["anchor"]),
    }));
}

export async function markGuidanceDelivered(db: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await markGuidanceRowsDelivered(db, ids);
}

export async function markGuidanceUndeliverable(
  db: Db,
  ids: readonly string[],
  reason: string,
): Promise<void> {
  if (ids.length === 0) return;
  await markGuidanceRowsUndeliverable(db, ids, reason);
}

export const GUIDANCE_PREAMBLE =
  "The following is guidance from the human operator watching this run. It is binding on *how* " +
  "you do the work. It does not change *what* the task is: the acceptance criteria you were " +
  "given are unchanged and are still what this work will be judged against. If the guidance " +
  "would require changing those criteria, say so in your next message and do not act on it.";

const ANCHORED_GUIDANCE_NOTE =
  "Some of it is a comment on a specific place in your change. The line numbers are from the " +
  "version of the file the person was reading; if you have edited it since, find the place by " +
  "the quoted line rather than trusting the number.";

export function renderGuidance(items: readonly ClaimedGuidance[]): string {
  const body = items.map(renderOne).join("\n\n---\n\n");
  const note = items.some((item) => item.anchor) ? `\n\n${ANCHORED_GUIDANCE_NOTE}` : "";
  return `${GUIDANCE_PREAMBLE}${note}\n\n${body}`;
}

function describeAnchor(anchor: GuidanceAnchor): string {
  const lines =
    anchor.line === undefined
      ? ""
      : anchor.endLine !== undefined && anchor.endLine !== anchor.line
        ? ` lines ${anchor.line}-${anchor.endLine}`
        : ` line ${anchor.line}`;
  const at = anchor.candidateSha ? ` (as of ${anchor.candidateSha.slice(0, 12)})` : "";
  return `${anchor.path}${lines}${at}`;
}

function renderOne(item: ClaimedGuidance): string {
  if (!item.anchor) return `${item.actor} said:\n${item.message}`;
  const quote = item.anchor.excerpt
    ? `\n${item.anchor.excerpt.split("\n").map((line) => `> ${line}`).join("\n")}`
    : "";
  return `${item.actor} commented on ${describeAnchor(item.anchor)}:${quote}\n${item.message}`;
}

function readAnchor(value: unknown): GuidanceAnchor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw["path"] !== "string" || raw["path"] === "") return null;
  const anchor: GuidanceAnchor = { path: raw["path"] };
  if (typeof raw["line"] === "number") anchor.line = raw["line"];
  if (typeof raw["endLine"] === "number") anchor.endLine = raw["endLine"];
  if (typeof raw["excerpt"] === "string") anchor.excerpt = raw["excerpt"];
  if (typeof raw["candidateSha"] === "string") anchor.candidateSha = raw["candidateSha"];
  return anchor;
}

function mapRow(row: Record<string, unknown>, runTerminal: boolean): GuidanceRecord {
  const deliveredAt = (row["delivered_at"] as Date | null) ?? null;
  const undeliverableReason = (row["undeliverable_reason"] as string | null) ?? null;
  const state: GuidanceState = deliveredAt
    ? "delivered"
    : undeliverableReason
      ? "undeliverable"
      : runTerminal
        ? "superseded"
        : "queued";
  return {
    id: row["id"] as string,
    cursor: String(row["seq"]),
    at: row["at"] as Date,
    actor: row["actor"] as string,
    message: row["message"] as string,
    anchor: readAnchor(row["anchor"]),
    state,
    deliveredAt,
    undeliverableReason,
    deliveryAttempts: Number(row["delivery_attempts"] ?? 0),
  };
}

const ANCHOR_LIMITS = { path: 1000, excerpt: 2000, line: 10_000_000 } as const;

export class GuidanceAnchorError extends Error {
  readonly code = "invalid_anchor";
}

export function parseGuidanceAnchor(value: unknown): GuidanceAnchor | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new GuidanceAnchorError("anchor must be an object: { path, line?, endLine?, excerpt?, candidateSha? }");
  }
  const raw = value as Record<string, unknown>;
  const path = raw["path"];
  if (typeof path !== "string" || path.trim() === "") throw new GuidanceAnchorError("anchor.path is required");
  if (path.length > ANCHOR_LIMITS.path) throw new GuidanceAnchorError(`anchor.path is longer than ${ANCHOR_LIMITS.path} characters`);
  if (/[\u0000-\u001f]/.test(path)) throw new GuidanceAnchorError("anchor.path may not contain control characters");
  const anchor: GuidanceAnchor = { path: path.trim() };
  const line = lineNumber(raw["line"], "line");
  const endLine = lineNumber(raw["endLine"], "endLine");
  if (endLine !== undefined && line === undefined) throw new GuidanceAnchorError("anchor.endLine needs anchor.line");
  if (line !== undefined && endLine !== undefined && endLine < line) {
    throw new GuidanceAnchorError("anchor.endLine may not be before anchor.line");
  }
  if (line !== undefined) anchor.line = line;
  if (endLine !== undefined && endLine !== line) anchor.endLine = endLine;
  const excerpt = raw["excerpt"];
  if (excerpt !== undefined && excerpt !== null) {
    if (typeof excerpt !== "string") throw new GuidanceAnchorError("anchor.excerpt must be a string");
    if (excerpt.length > ANCHOR_LIMITS.excerpt) {
      throw new GuidanceAnchorError(`anchor.excerpt is longer than ${ANCHOR_LIMITS.excerpt} characters`);
    }
    if (excerpt.trim() !== "") anchor.excerpt = excerpt;
  }
  const sha = raw["candidateSha"];
  if (sha !== undefined && sha !== null) {
    if (typeof sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(sha)) {
      throw new GuidanceAnchorError("anchor.candidateSha must be a hex commit id");
    }
    anchor.candidateSha = sha.toLowerCase();
  }
  return anchor;
}

function lineNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > ANCHOR_LIMITS.line) {
    throw new GuidanceAnchorError(`anchor.${field} must be a whole number from 1`);
  }
  return value;
}
