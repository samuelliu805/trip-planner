import type { ToolName } from "../../features/ai/schemas";
const methods = new Set([
  "initialize",
  "notifications/initialized",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "ping",
  "refresh_token",
  "authorization_code",
]);
const results = new Set([
  "authenticated",
  "issued",
  "invalid_token",
  "missing_authorization",
  "expired_token",
  "revoked_token",
  "rotated_token",
  "resource_mismatch",
  "issuer_mismatch",
  "refresh_failure",
  "exchange_failure",
  "rejected",
  "INSUFFICIENT_SCOPE",
  "INVALID_TOKEN",
  "RESOURCE_FORBIDDEN",
  "REGION_AUTHORIZATION_REQUIRED",
  "CROSS_REGION_OPERATION",
  "REGION_SELECTION_REQUIRED",
  "REGION_UNAVAILABLE",
  "REVISION_CONFLICT",
]);
const safe = (value: string) => (results.has(value) ? value : "other");

export function mcpAccessRecord(input: {
  id: string;
  client: "codex" | "chatgpt" | "unknown";
  method: unknown;
  tool?: ToolName;
  status: number;
  outcome: string;
  cause?: string;
}) {
  return {
    event: "mcp_auth",
    request_id: /^[a-f0-9-]{36}$/.test(input.id) ? input.id : undefined,
    client: ["codex", "chatgpt"].includes(input.client) ? input.client : "unknown",
    method: typeof input.method === "string" && methods.has(input.method) ? input.method : "other",
    tool:
      input.tool &&
      /^(account_get|trip_(list|get|create|archive|update|flight_idea_(list|get|create|update|archive|apply_changes))|place_(search|resolve)|idea_(search|save_many|update|archive)|itinerary_apply_changes|change_undo)$/.test(
        input.tool,
      )
        ? input.tool
        : undefined,
    status: Number.isInteger(input.status) ? input.status : undefined,
    outcome: safe(input.outcome),
    cause: input.cause && safe(input.cause),
  };
}
