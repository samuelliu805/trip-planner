import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chromium } from "playwright";
import { previewOriginMatchesExactSha } from "../verify-vercel-preview-deployment.mjs";

const preview = "https://mcp-preview.therewego.world";

// Only the dedicated public Preview has a working OAuth issuer and callbacks.
// Never send a cookie or a platform bypass credential to an arbitrary deployment.
export async function isMcpPreviewCandidate(sha) {
  return (
    process.env.PHASE5_TRUSTED_CUSTOM_PREVIEW_ORIGIN === preview &&
    /^[a-f0-9]{40}$/.test(sha) &&
    (await previewOriginMatchesExactSha(preview, sha))
  );
}

export async function verifyMcpPreview({ sha, cookies, userId, tripId }) {
  assert.ok(await isMcpPreviewCandidate(sha), "MCP Preview changed during setup");
  const origin = preview;
  const endpoint = new URL("/mcp", origin);
  const state = randomUUID();
  const callback = createServer((req, res) => {
    res
      .writeHead(req.url?.startsWith("/callback?") ? 200 : 404, {
        "Content-Type": "text/plain",
        "Cache-Control": "no-store",
      })
      .end("Complete");
  });
  callback.listen(0, "127.0.0.1");
  await once(callback, "listening");
  const redirectUrl = "http://127.0.0.1:" + callback.address().port + "/callback";
  let info, tokens, verifier, discovery, authorizationUrl, client, browser;
  const authProvider = {
    redirectUrl,
    clientMetadata: {
      client_name: "Trip Planner MCP Preview CI " + sha.slice(0, 12),
      redirect_uris: [redirectUrl],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "trips:read trips:write",
    },
    state: () => state,
    clientInformation: () => info,
    saveClientInformation: (value) => {
      info = value;
    },
    tokens: () => tokens,
    saveTokens: (value) => {
      tokens = value;
    },
    codeVerifier: () => verifier,
    saveCodeVerifier: (value) => {
      verifier = value;
    },
    redirectToAuthorization: (value) => {
      authorizationUrl = value;
    },
    discoveryState: () => discovery,
    saveDiscoveryState: (value) => {
      discovery = value;
    },
  };
  const transport = () =>
    new StreamableHTTPClientTransport(endpoint, {
      authProvider,
      fetch(input, init) {
        const url = new URL(input instanceof Request ? input.url : input);
        assert.equal(url.origin, origin);
        return fetch(input, { ...init, redirect: "error" });
      },
    });
  const newClient = () => new Client({ name: "Trip Planner Preview", version: "1" });
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError && result.structuredContent, name);
    return result.structuredContent;
  };
  const revoke = async () => {
    const response = await fetch(new URL("/oauth/revoke", origin), {
      method: "POST",
      redirect: "error",
      body: new URLSearchParams({ client_id: info.client_id, token: tokens.access_token }),
      signal: AbortSignal.timeout(20000),
    });
    assert.equal(response.status, 200);
  };
  let stage = "discovery",
    revoked = false,
    failed,
    cleanupFailed = false;
  try {
    client = newClient();
    const first = transport();
    await assert.rejects(client.connect(first));
    assert.equal(authorizationUrl.origin, origin);
    assert.equal(authorizationUrl.pathname, "/oauth/authorize");
    assert.equal(authorizationUrl.searchParams.get("resource"), endpoint.href);
    assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    stage = "native browser consent";
    browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
    });
    // Exercise native POST independently of React hydration.
    const consent = await browser.newContext({ javaScriptEnabled: false });
    const session = cookies.map(({ name, value }) => ({ url: origin, name, value }));
    await consent.addCookies(session);
    const page = await consent.newPage();
    await page.goto(authorizationUrl.href);
    assert.equal(new URL(page.url()).origin, origin);
    for (const field of await page.locator("input[name=scopes]").all()) {
      await field.setChecked(["trips:read", "trips:write"].includes(await field.inputValue()));
    }
    await page.locator('input[name=trip_ids][value="' + tripId + '"]').check();
    await page.locator("button[value=allow]").click();
    await page.waitForURL((url) => url.href.startsWith(redirectUrl + "?"));
    const result = new URL(page.url());
    assert.ok(result.searchParams.get("state") === state);
    stage = "PKCE exchange and reconnect";
    await first.finishAuth(result.searchParams.get("code"));
    await client.close();
    client = newClient();
    await client.connect(transport());
    const account = await call("account_get");
    assert.ok(account.user_id === userId && account.all_trips === false);
    assert.deepEqual(account.scopes.sort(), ["trips:read", "trips:write"]);
    assert.deepEqual(account.trip_ids, [tripId]);
    assert.deepEqual((await client.listResources()).resources, []);
    assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, []);
    const trip = await call("trip_get", { trip_id: tripId });
    const variant = trip.variants[0].id;
    const flight = (op, args = {}) =>
      call("trip_flight_idea_" + op, { trip_id: tripId, variant_id: variant, ...args });
    stage = "MCP comparison create and preview";
    const { idea_id } = await flight("create", {
      fields: {
        title: "MCP Preview NH073",
        adult_count: 2,
        journey_type: "one_way",
        total_price_amount: 1234,
        currency: "USD",
        segments: [
          {
            origin: "HND",
            destination: "CTS",
            departureDate: "2027-02-20",
            serviceNumber: "NH073",
            codeshares: ["UA001"],
          },
        ],
      },
      idempotency_key: randomUUID(),
    });
    const read = () => flight("get", { idea_id });
    const before = await read();
    const reprice = (dry_run) =>
      flight("apply_changes", {
        dry_run,
        idempotency_key: randomUUID(),
        changes: [
          {
            op: "update",
            idea_id,
            expected_revision: before.revision,
            patch: { total_price_amount: 1567 },
          },
        ],
      });
    assert.equal((await reprice(true)).results[0].after.total_price_amount, 1567);
    assert.equal((await read()).total_price_amount, 1234);
    stage = "web read before MCP save";
    const context = await browser.newContext({ locale: "en-US" });
    await context.addCookies(session);
    const editor = await context.newPage();
    await editor.goto(origin + "/trips/" + tripId + "/compare/flights?variant=" + variant, {
      waitUntil: "domcontentloaded",
    });
    const row = editor.getByRole("button", { name: "Edit MCP Preview NH073" }).first();
    assert.match(await row.innerText(), /1,234/);
    stage = "open comparison refresh";
    assert.equal((await reprice(false)).results[0].status, "updated");
    // Wait for the real query to reconcile while the comparison stays open.
    await row.filter({ hasText: /1,567/ }).waitFor({ state: "visible", timeout: 80000 });
    stage = "web update";
    await row.click();
    await editor
      .getByRole("button", { name: /Details/ })
      .first()
      .click();
    await editor.locator("[name=note]:visible").first().fill("Web update");
    await editor.getByRole("button", { name: /^Save/ }).last().click();
    stage = "MCP read after web save";
    let after;
    for (let i = 0; i < 12; i++) {
      after = await read();
      if (after.note === "Web update") break;
      await new Promise((done) => setTimeout(done, 1000));
    }
    assert.equal(after.note, "Web update");
    assert.deepEqual(after.segments[0].codeshares, ["UA001"]);
    assert.equal((await reprice(false)).results[0].status, "conflict");
    assert.equal((await call("trip_get", { trip_id: tripId, section: "items" })).items.length, 0);
    stage = "revocation";
    await revoke();
    revoked = true;
    await assert.rejects(call("account_get"));
    assert.ok(await isMcpPreviewCandidate(sha));
  } catch {
    // Browser and OAuth library exceptions may contain callback URLs and credentials.
    failed = stage;
  } finally {
    if (tokens && !revoked)
      await revoke().catch(() => {
        cleanupFailed = true;
      });
    await client?.close().catch(() => {
      cleanupFailed = true;
    });
    await browser?.close().catch(() => {
      cleanupFailed = true;
    });
    callback.close();
  }
  if (failed || cleanupFailed)
    throw new Error(
      "MCP Preview failure: " + (failed || "none") + ", cleanup failure: " + cleanupFailed,
    );
  console.log(
    "MCP Preview passed DCR, native consent, PKCE, reconnect, scoped SDK calls, bidirectional web editing, conflict and revocation.",
  );
}
