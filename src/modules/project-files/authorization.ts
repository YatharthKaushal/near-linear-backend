import { attribute, type AuthzRequirement } from "../../core/sync-engine/authorization";
import type { TransactionKind } from "../../core/sync-engine/wireTypes";

/**
 * Project files are working material, like a project's documents (modules/documents/authorization.ts):
 * whoever may write issues in the project uploads and edits them, a project viewer sees and
 * downloads them, and deleting follows `issue:delete:own` (the uploader, `creatorId`) or
 * `issue:delete:any`. Shared by the upload route and the sync engine.
 */
export function projectFileAuthorizationFor(kind: TransactionKind): AuthzRequirement {
  if (kind === "create") return attribute("issue:create");
  if (kind === "delete") return attribute("issue:delete:any", "issue:delete:own");
  return attribute("issue:update");
}
