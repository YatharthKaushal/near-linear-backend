import { randomUUID } from "node:crypto";
import { StageModel } from "./model";
import type { Pipeline, StageCategory } from "./validators";

interface DefaultStage {
  key: string;
  name: string;
  color: string;
  category: StageCategory;
}

/** The stages a workspace starts with, so a team can plan phases before deciding to customise anything. */
export const DEFAULT_STAGES: Record<Pipeline, DefaultStage[]> = {
  phase: [
    { key: "not-started", name: "Not started", color: "#8a8f98", category: "unstarted" },
    { key: "in-progress", name: "In progress", color: "#f2c94c", category: "started" },
    { key: "on-hold", name: "On hold", color: "#f2994a", category: "started" },
    { key: "completed", name: "Completed", color: "#4cb782", category: "completed" },
    { key: "canceled", name: "Canceled", color: "#95a2b3", category: "canceled" },
  ],
};

/** Default stage rows for one workspace, in wire shape. */
export function buildDefaultStages(now: string): Record<string, unknown>[] {
  return (Object.keys(DEFAULT_STAGES) as Pipeline[]).flatMap((pipeline) =>
    DEFAULT_STAGES[pipeline].map((stage, index) => ({
      id: randomUUID(),
      pipeline,
      name: stage.name,
      color: stage.color,
      category: stage.category,
      position: (index + 1) * 1000,
      createdAt: now,
      updatedAt: now,
    })),
  );
}

/**
 * Gives a workspace its default stages for every pipeline that has none yet. Idempotent per
 * pipeline, so it is safe on a workspace that already customised its stages: those are left exactly
 * as they are. Called when a workspace is created and once at server start for existing workspaces.
 */
export async function ensureDefaultStages(workspaceId: string): Promise<number> {
  const now = new Date().toISOString();
  const present = new Set((await StageModel.distinct("pipeline", { workspaceId })).map(String));
  const missing = buildDefaultStages(now).filter((row) => !present.has(row.pipeline as string));
  if (missing.length > 0) {
    await StageModel.insertMany(missing.map((row) => ({ ...row, workspaceId })));
  }
  return missing.length;
}
