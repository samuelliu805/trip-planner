import { randomUUID } from "node:crypto";
import type { ToolName } from "./schemas";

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

// Never log request bodies, headers, identifiers from the client, or exception messages.
export function authTrace(request: Request, method: unknown, tool?: ToolName) {
  const id = randomUUID();
  const client = /codex/i.test(request.headers.get("user-agent") ?? "")
    ? "codex"
    : /chatgpt/i.test(request.headers.get("user-agent") ?? "")
      ? "chatgpt"
      : "unknown";
  return Object.assign(
    (status: number, outcome: string, cause?: string) => {
      console.info(
        JSON.stringify({
          event: "mcp_auth",
          id,
          client,
          method: typeof method === "string" && methods.has(method) ? method : "other",
          tool,
          status,
          outcome: safe(outcome),
          cause: cause && safe(cause),
        }),
      );
    },
    { id },
  );
}
