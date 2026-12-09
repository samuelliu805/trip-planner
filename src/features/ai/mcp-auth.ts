import type { aiScopes } from "./config";
import type { ToolName } from "./schemas";

type Scope = (typeof aiScopes)[number];

const scopes: Record<ToolName, Scope[]> = {
  account_get: [],
  trip_list: ["trips:read"],
  trip_get: ["trips:read"],
  trip_create: ["trips:write"],
  trip_update: ["trips:write"],
  trip_archive: ["trips:write"],
  idea_search: ["ideas:read"],
  idea_save_many: ["ideas:write"],
  idea_update: ["ideas:write"],
  idea_archive: ["ideas:write"],
  itinerary_apply_changes: ["trips:write"],
  // The database checks the write scope of the original change.
  change_undo: [],
  place_search: ["places:read"],
  place_resolve: ["places:read"],
};

export function toolSecurity(name: ToolName) {
  const securitySchemes = [{ type: "oauth2", scopes: scopes[name] }];
  return { securitySchemes, _meta: { securitySchemes } };
}

export function bearerChallenge(origin: string, name?: ToolName) {
  const permissions = name && scopes[name].join(" ");
  return [
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    'error="invalid_token"',
    'error_description="Connect Trip Planner to access your account."',
    ...(permissions ? [`scope="${permissions}"`] : []),
  ].join(", ");
}

export function connectionRequired(origin: string, name: ToolName) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: "Connect Trip Planner to use this tool." }],
    _meta: { "mcp/www_authenticate": [bearerChallenge(origin, name)] },
  };
}

const discoveryMethods = new Set(["initialize", "notifications/initialized", "tools/list", "ping"]);

export function canHandleWithoutToken(body: unknown, hasAuthorization: boolean) {
  if (!body || typeof body !== "object" || !("method" in body)) return false;
  if (typeof body.method !== "string") return false;
  return discoveryMethods.has(body.method) || (body.method === "tools/call" && !hasAuthorization);
}
