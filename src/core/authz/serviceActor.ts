// Only the server can construct this identity. JSON fields never grant service rights.
export class McpServiceActor {
  readonly id = "ninehawk:mcp-service";
  readonly userId = this.id;
  readonly displayName = "Ninehawk MCP service";
  constructor(readonly workspaceId: string) {}
}
