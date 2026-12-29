export type McpKind = "task" | "appointment";
export type McpInput = {
  endpoint: string;
  credential?: string;
  account: string;
  resource: string;
  kind: McpKind;
  start: string;
  end: string;
};
export type McpTool = { name: string; supported: boolean };
export type McpDiscovery = { identity: string; tools: McpTool[] };
export type McpEntry = { id: string; revision: string; start: string; end: string; zone: string; status: "active" | "cancelled" };
export type McpReview = { review: string; identity: string; tool: string; destination: string; sample: McpEntry[]; partial: boolean };
export type McpSource = {
  id: string;
  endpoint: string;
  identity: string;
  account: string;
  resource: string;
  kind: McpKind;
  tool: string;
  destination: string;
  authenticated: boolean;
  testedAt: string;
  state: "active" | "review";
};
