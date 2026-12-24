import { randomUUID } from "node:crypto";
import type { ToolName } from "./schemas";

import { logMcpAccess } from "../../lib/telemetry/logger";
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
      logMcpAccess({ id, client, method, tool, status, outcome, cause });
    },
    { id },
  );
}
