import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { boundedBody, errorResponse, privateHeaders, rateLimit } from "./http";
import { credentialHash, oauthModel } from "./oauth-model";
import { AiError, callRpc, type Rpc, type PlacesToolRunner } from "./service";
import { bearerChallenge, connectionRequired } from "./mcp-auth";
import { isToolName, type ToolName } from "./schemas";
import { createMcpServer } from "./mcp-server";
import { authTrace } from "./auth-trace";
import type { ToolRunner } from "./regional-gateway";

export async function handleMcp(
  request: Request,
  rpc: Rpc,
  config: {
    origin: string;
    resource: string;
    issuer: string;
    rateLimit: number;
  },
  places?: PlacesToolRunner,
  runner?: ToolRunner,
) {
  try {
    const origin = request.headers.get("origin");
    const allowedOrigins = [
      config.origin,
      ...(process.env.MCP_ALLOWED_ORIGINS ?? "https://chatgpt.com,https://claude.ai").split(","),
    ];
    if (origin && !allowedOrigins.includes(origin))
      return Response.json({ error: "INVALID_ORIGIN" }, { status: 403, headers: privateHeaders });
    if (request.method === "OPTIONS")
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin ?? "*",
          "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
          "Access-Control-Allow-Headers":
            "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id",
          "Access-Control-Expose-Headers": "WWW-Authenticate, MCP-Session-Id",
          ...privateHeaders,
        },
      });
    await rateLimit(rpc, request, config.rateLimit, "mcp");
    const parsedBody =
      request.method === "POST" ? JSON.parse(await boundedBody(request)) : undefined;
    const header = request.headers.get("authorization");
    const token = /^Bearer ([A-Za-z0-9._~-]{20,2048})$/i.exec(header ?? "")?.[1];
    const tool =
      typeof parsedBody?.params?.name === "string" && isToolName(parsedBody.params.name)
        ? (parsedBody.params.name as ToolName)
        : undefined;
    const oauth = oauthModel(rpc, config);
    const credential = token ? await oauth.model.getAccessToken(token) : false;
    const trace = authTrace(request, parsedBody?.method, tool);
    const challenge = (
      reason: "INVALID_TOKEN" | "INSUFFICIENT_SCOPE" | "RESOURCE_FORBIDDEN",
      detail: string,
    ) => {
      const status = reason === "INVALID_TOKEN" ? 401 : 403;
      trace(status, detail);
      const body =
        parsedBody?.method === "tools/call" &&
        tool &&
        ["number", "string"].includes(typeof parsedBody.id)
          ? {
              jsonrpc: "2.0",
              id: parsedBody.id,
              result: connectionRequired(config.origin, tool, reason),
            }
          : { error: reason };
      return Response.json(body, {
        status,
        headers: {
          ...privateHeaders,
          "Access-Control-Allow-Origin": origin ?? "*",
          "Access-Control-Expose-Headers": "WWW-Authenticate, X-Request-Id",
          "X-Request-Id": trace.id,
          "WWW-Authenticate": bearerChallenge(config.origin, tool, reason),
        },
      });
    };
    if (
      !credential &&
      request.method === "GET" &&
      request.headers.get("accept")?.includes("text/event-stream")
    ) {
      // Standalone SSE is optional. Opening it must not initiate a separate OAuth flow.
      return new Response(null, {
        status: 405,
        headers: {
          ...privateHeaders,
          Allow: "POST, OPTIONS",
          "Access-Control-Allow-Origin": origin ?? "*",
        },
      });
    }
    if (!credential || !token) {
      const reason =
        header === null
          ? "missing_authorization"
          : token
            ? await oauth.diagnose("access", token)
            : "invalid_token";
      return challenge("INVALID_TOKEN", reason);
    }
    const allowed = await callRpc(rpc, "ai_oauth_store_v1", {
      action: "rate",
      input: {
        key: `connection:${credentialHash(
          JSON.stringify([
            credential.user.connection_id,
            credential.user.id,
            config.issuer,
            config.resource,
          ]),
        )}`,
        limit: config.rateLimit,
      },
    });
    if (!allowed) throw new AiError("RATE_LIMITED");
    let outcome = "authenticated";
    const server = createMcpServer(
      rpc,
      config.origin,
      { hash: credentialHash(token), resource: config.resource, issuer: config.issuer },
      (code) => {
        outcome = code;
      },
      places,
      runner,
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request, { parsedBody });
      if (
        outcome === "INVALID_TOKEN" ||
        outcome === "INSUFFICIENT_SCOPE" ||
        outcome === "RESOURCE_FORBIDDEN"
      )
        return challenge(outcome, outcome);
      trace(response.status, outcome);
      response.headers.set("X-Request-Id", trace.id);
      for (const [key, value] of Object.entries(privateHeaders)) response.headers.set(key, value);
      response.headers.set("Access-Control-Allow-Origin", origin ?? "*");
      return response;
    } finally {
      await server.close();
    }
  } catch (error) {
    return errorResponse(error);
  }
}
