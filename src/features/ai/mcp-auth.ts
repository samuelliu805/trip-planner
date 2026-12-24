import type { aiScopes } from "./config";
import type { ToolName } from "./schemas";

type Scope = (typeof aiScopes)[number];

const scopes: Record<ToolName, Scope[]> = {
  account_get: [],
  trip_flight_idea_list: ["trips:read"],
  trip_flight_idea_get: ["trips:read"],
  trip_flight_idea_create: ["trips:write", "trips:read"],
  trip_flight_idea_update: ["trips:write", "trips:read"],
  trip_flight_idea_apply_changes: ["trips:write", "trips:read"],
  trip_flight_idea_archive: ["trips:write", "trips:read"],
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

type Denial = "INVALID_TOKEN" | "INSUFFICIENT_SCOPE" | "RESOURCE_FORBIDDEN";
export function bearerChallenge(origin: string, name?: ToolName, reason: Denial = "INVALID_TOKEN") {
  const permissions = name && scopes[name].join(" ");
  const scopeError = reason === "INSUFFICIENT_SCOPE";
  return [
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    ...(reason === "RESOURCE_FORBIDDEN"
      ? []
      : [
          scopeError ? 'error="insufficient_scope"' : 'error="invalid_token"',
          scopeError
            ? 'error_description="Grant the required permissions."'
            : 'error_description="Connect Trip Planner to access your account."',
          ...(permissions ? [`scope="${permissions}"`] : []),
        ]),
  ].join(", ");
}

export function connectionRequired(
  origin: string,
  name: ToolName,
  reason: Denial = "INVALID_TOKEN",
) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: reason === "INVALID_TOKEN" ? "Connect Trip Planner to use this tool." : reason,
      },
    ],
    structuredContent: { error: { code: reason } },
    ...(reason !== "RESOURCE_FORBIDDEN" && {
      _meta: { "mcp/www_authenticate": [bearerChallenge(origin, name, reason)] },
    }),
  };
}
