/**
 * This backend's own copy of the wire protocol types (frontend/BACKEND_API.md §3-§5, Appendix B).
 * Not imported from the frontend package — the two repos are independent — but must stay a byte
 * for byte match in shape. If you touch this file, cross-check it against
 * `frontend/src/lib/data/types.ts` first.
 */

export type ModelName =
  | "Workspace"
  | "User"
  | "Team"
  | "WorkflowState"
  | "Issue"
  | "Label"
  | "Project"
  | "ProjectUpdate"
  | "Milestone"
  | "Comment"
  | "Activity"
  | "Notification"
  | "Favorite"
  | "ViewPreference"
  | "UserSettings"
  | "Invite"
  | "Initiative"
  | "Cycle"
  | "Stage"
  | "ProjectPhase"
  | "Task"
  | "ProjectFile";

export const MODEL_NAMES: ModelName[] = [
  "Workspace",
  "User",
  "Team",
  "WorkflowState",
  "Issue",
  "Label",
  "Project",
  "ProjectUpdate",
  "Milestone",
  "Comment",
  "Activity",
  "Notification",
  "Favorite",
  "ViewPreference",
  "UserSettings",
  "Invite",
  "Initiative",
  "Cycle",
  "Stage",
  "ProjectPhase",
  "Task",
  "ProjectFile",
];

/** frontend/src/lib/data/types.ts:SCHEMA_VERSION. Bump in lockstep if the wire shape ever changes. */
export const SCHEMA_VERSION = 9;

export type TransactionKind = "create" | "update" | "delete" | "archive" | "unarchive";

export interface TransactionData {
  id: string; // client-generated UUID — the idempotency key
  // Deliberately `string`, not `TransactionKind` — same reasoning as `modelName` below: an
  // unrecognized kind must become a `rejected` entry (§3.2's table), not a 400 at the envelope
  // layer. See applyTransactionBatch.ts's runtime whitelist check.
  kind: string;
  // Deliberately `string`, not `ModelName`: an unrecognized model name is a real, expected input
  // (the client can send anything) that must become a `rejected` entry, not a type-level
  // impossibility — see applyTransactionBatch.ts's runtime MODEL_NAMES check.
  modelName: string;
  modelId: string;
  /** create: full row; update: changed fields. */
  payload?: Record<string, unknown>;
  /** Client-only rollback data — ignored server-side (frontend/BACKEND_API.md §3.2). */
  changeSnapshot?: Record<string, unknown>;
  batchIndex: number;
  createdAt: string;
  status: "queued" | "executing" | "acked";
}

export interface MutationRequest {
  clientId: string;
  transactions: TransactionData[];
}

export interface MutationResponse {
  ok: boolean;
  lastSyncId: number;
  /** transaction id -> human-readable error, for the ones that failed. */
  rejected?: Record<string, string>;
}

export type SyncActionType = "I" | "U" | "A" | "D" | "V"; // insert/update/archive/delete/unarchive

export interface SyncAction {
  id: number; // monotonic syncId (per workspace, §1)
  modelName: ModelName;
  modelId: string;
  action: SyncActionType;
  /** Full row for I; changed fields for U/A/V; absent for D. */
  data?: Record<string, unknown> & { id: string };
}

export interface BootstrapTrailer {
  _trailer: true;
  lastSyncId: number;
  schemaVersion: number;
}

export type BootstrapLine = { model: ModelName; data: Record<string, unknown> } | BootstrapTrailer;

export interface SyncHandshake {
  lastSyncId: number;
  schemaVersion: number;
}
