/**
 * What a task can be attached to. A task always belongs to a project, directly or through one of its
 * phases, so its visibility and who may change it follow that project. Anything it is about lives
 * in the project; there are no free-floating to-dos.
 */
export type EntityType = "project" | "phase";

export const ENTITY_TYPES: EntityType[] = ["project", "phase"];
