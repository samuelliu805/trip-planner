import assert from "node:assert/strict";
import {
  authenticatedGuestStorageFixture,
  verifyUnconfirmedGuestPreservation,
} from "./lib/authenticated-guest-storage-fixture.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  dataOrThrow,
  initializeLiveClient,
  loadLiveConfig,
  signInSession,
} from "./lib/cloudbase-pg-live.mjs";
import { runCloudBaseSdkCall } from "./lib/cloudbase-phase-4-live-requests.mjs";
import { verifyCrossVariantClipboard } from "./lib/cross-variant-clipboard-browser.mjs";
import { measureMatrixContentAlignment } from "./lib/public-sharing-table-content.mjs";
import { verifyPublicItineraryExports } from "./lib/public-itinerary-export-live.mjs";
import { verifyEditorItineraryExport } from "./lib/editor-itinerary-export-checks.mjs";
import { compiledServerActionId } from "./lib/compiled-server-action.mjs";
import { stopChild } from "./lib/child-process.mjs";
import { createGuestTripFixture } from "./lib/guest-trip-fixture.mjs";
import { googleFlightsBookingSample } from "./lib/idea-provider-samples.mjs";
import { clickCloudbaseElement, pressCloudbaseElement } from "./lib/cloudbase-ui-click.mjs";
import { waitForTripOutbox } from "./lib/browser-outbox-confirmation.mjs";
import { readTripSettingsBrowserFields } from "./lib/trip-settings-browser-fields.mjs";
import { startLoopbackTlsProxy } from "./lib/loopback-tls-proxy.mjs";
import {
  chromiumProxyArguments,
  resolveCnBrowserOrigin,
} from "./lib/phase-5-cn-browser-origin.mjs";

const requiredSelectors = {
  APP_REGION: "cn",
  AUTH_PROVIDER: "cloudbase",
  DATA_PROVIDER: "cloudbase",
  NEXT_PUBLIC_MAPS_PROVIDER: "amap",
  STORAGE_PROVIDER: "cloudbase",
};
const baseUrl = process.env.PHASE3_APP_BASE_URL ?? "http://127.0.0.1:3100";
const requireAmapSmoke = process.env.PHASE5_REQUIRE_AMAP_SMOKE === "1";
const resolvedBrowserOrigin = resolveCnBrowserOrigin(
  baseUrl,
  process.env.PHASE5_AMAP_ALLOWED_HOSTNAME,
  requireAmapSmoke,
);
let browserBaseUrl = resolvedBrowserOrigin.browserBaseUrl;
const { hostResolverArgument } = resolvedBrowserOrigin;
const runLabel = `phase3-app-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const userA = "19900000101";
const userB = "19900000102";
const browserSessions = new Map();
const dataClients = new Map();
let applicationServerDiagnostics = "";

function safeApplicationDiagnostics(value) {
  return String(value)
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer <redacted>")
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|security[_-]?code|secret|password)\s*[:=]\s*)[^\s,}]+/gi,
      "$1<redacted>",
    )
    .replace(/https?:\/\/\S+/g, "<url>")
    .slice(-4_000);
}

function requireProductionSelectors() {
  for (const [name, expected] of Object.entries(requiredSelectors)) {
    if (process.env[name] !== expected) {
      throw new Error(`${name} must be ${expected} for the Phase 3 application E2E.`);
    }
  }
  if (!process.env.CLOUDBASE_TEST_USER_A_PASSWORD || !process.env.CLOUDBASE_TEST_USER_B_PASSWORD) {
    throw new Error("Both controlled CloudBase test account passwords are required.");
  }
}

function chromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const executable = candidates.find((candidate) => existsSync(candidate));
  if (!executable)
    throw new Error("Chrome or Chromium is required for the Phase 3 application E2E.");
  return executable;
}

class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.diagnostics = [];
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result ?? {});
        return;
      }
      if (
        ["Log.entryAdded", "Network.loadingFailed", "Runtime.exceptionThrown"].includes(
          message.method,
        )
      ) {
        this.diagnostics.push({ method: message.method, params: message.params });
        this.diagnostics = this.diagnostics.slice(-20);
      }
      if (message.method === "Network.responseReceived") {
        try {
          const response = message.params?.response;
          const url = new URL(response?.url);
          if (response.status >= 400) {
            this.diagnostics.push({
              method: message.method,
              params: {
                path: url.pathname
                  .replace(/^\/share\/[^/]+/, "/share/:token")
                  .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ":id"),
                status: response.status,
                type: message.params?.type,
              },
            });
            this.diagnostics = this.diagnostics.slice(-20);
          }
          if (
            url.pathname.startsWith("/_AMapService/") ||
            url.pathname === "/api/maps/amap/places"
          ) {
            const errorHeader = Object.entries(response.headers ?? {}).find(
              ([name]) => name.toLowerCase() === "x-trip-planner-amap-error",
            )?.[1];
            this.diagnostics.push({
              method: message.method,
              params: {
                ...(errorHeader && { providerError: String(errorHeader).slice(0, 64) }),
                path: url.pathname,
                status: response.status,
              },
            });
            this.diagnostics = this.diagnostics.slice(-20);
          }
        } catch {
          // Only well-formed AMap service response metadata is diagnostic evidence.
        }
      }
      const listeners = this.listeners.get(message.method) ?? [];
      for (const listener of listeners) listener(message);
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const result = new Promise((resolve, reject) => this.pending.set(id, { reject, resolve }));
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return result;
  }

  waitForEvent(method, predicate = () => true, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const listeners = this.listeners.get(method) ?? [];
      const timer = setTimeout(() => {
        this.listeners.set(
          method,
          (this.listeners.get(method) ?? []).filter((listener) => listener !== receive),
        );
        reject(new Error(`Timed out waiting for ${method}.`));
      }, timeoutMs);
      const receive = (message) => {
        if (!predicate(message)) return;
        clearTimeout(timer);
        this.listeners.set(
          method,
          (this.listeners.get(method) ?? []).filter((listener) => listener !== receive),
        );
        resolve(message.params ?? {});
      };
      listeners.push(receive);
      this.listeners.set(method, listeners);
    });
  }
}

async function launchBrowser() {
  const profile = await mkdtemp(join(tmpdir(), "trip-phase3-browser-"));
  const child = spawn(
    chromeExecutable(),
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      ...chromiumProxyArguments(process.env, new URL(browserBaseUrl).hostname),
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      ...(browserBaseUrl.startsWith("https:") ? ["--ignore-certificate-errors"] : []),
      ...(hostResolverArgument ? [hostResolverArgument] : []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let diagnostics = "";
  let socket;
  try {
    const websocketUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Chrome did not start. ${diagnostics}`)),
        30_000,
      );
      child.stderr.on("data", (chunk) => {
        diagnostics = `${diagnostics}${chunk}`.slice(-4_000);
        const match = diagnostics.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (!match) return;
        clearTimeout(timer);
        resolve(match[1]);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited before CDP became available (${code}). ${diagnostics}`));
      });
    });
    socket = new WebSocket(websocketUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    const cdp = new CdpClient(socket);
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { flatten: true, targetId });
    await Promise.all([
      cdp.send("Page.enable", {}, sessionId),
      cdp.send("Runtime.enable", {}, sessionId),
      cdp.send("Network.enable", {}, sessionId),
      cdp.send("Log.enable", {}, sessionId),
    ]);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
      sessionId,
    );
    return {
      cdp,
      close: async () => {
        try {
          await cdp.send("Browser.close");
        } catch {
          // The process cleanup below handles a browser that already lost CDP.
        }
        socket.close();
        await stopChild(child);
        await rm(profile, { force: true, maxRetries: 5, recursive: true, retryDelay: 100 });
      },
      sessionId,
    };
  } catch (error) {
    socket?.close();
    await stopChild(child);
    await rm(profile, { force: true, maxRetries: 5, recursive: true, retryDelay: 100 });
    throw error;
  }
}

async function startApplicationIfRequested() {
  if (process.env.PHASE3_START_APP !== "1") return null;
  applicationServerDiagnostics = "";
  const applicationEnvironment = {
    ...process.env,
    PORT: new URL(baseUrl).port || "3100",
  };
  delete applicationEnvironment.CLOUDBASE_TEST_USER_A_PASSWORD;
  delete applicationEnvironment.CLOUDBASE_TEST_USER_B_PASSWORD;
  const child = spawn("npm", ["run", "start"], {
    detached: true,
    env: applicationEnvironment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const capture = (chunk) => {
    applicationServerDiagnostics = `${applicationServerDiagnostics}${chunk}`.slice(-8_000);
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Next.js exited before becoming ready (${child.exitCode ?? child.signalCode}). ${safeApplicationDiagnostics(applicationServerDiagnostics)}`,
      );
    }
    let response;
    try {
      response = await fetch(new URL("/login", baseUrl));
    } catch {
      // The production server is still starting.
    }
    if (response?.ok) {
      // A stale server can answer this request while the process we just spawned is
      // still reporting EADDRINUSE. Give the owned child one event-loop window to
      // prove that it is the server accepting requests before creating fixtures.
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `Next.js exited after the readiness probe (${child.exitCode ?? child.signalCode}). ${safeApplicationDiagnostics(applicationServerDiagnostics)}`,
        );
      }
      return child;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stopChild(child, { processGroup: true });
  throw new Error(
    `Next.js did not become ready. ${safeApplicationDiagnostics(applicationServerDiagnostics)}`,
  );
}

async function verifyAuthRoutes() {
  await new Promise((resolve, reject) => {
    const child = spawn("npm", ["run", "check:auth-routes", "--", baseUrl], {
      env: process.env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`CN auth route check failed (${signal ?? `exit ${code}`}).`));
    });
  });
}

async function evaluate(browser, expression) {
  const result = await browser.cdp.send(
    "Runtime.evaluate",
    { awaitPromise: true, expression, returnByValue: true },
    browser.sessionId,
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? "Browser evaluation failed.");
  }
  return result.result?.value;
}

async function exerciseSharePanelDrag(browser, close) {
  return evaluate(
    browser,
    `(async () => {
    const surface = document.querySelector('.public-share-settings-dialog');
    const handle = surface?.querySelector('[data-pull-up-handle]');
    const overlay = surface?.previousElementSibling;
    if (!surface || !handle || !overlay) return { error: 'panel missing' };
    const rect = handle.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const distance = ${close ? "Math.max(320, surface.getBoundingClientRect().height * 0.55)" : "80"};
    function send(type, delta) {
      const touch = new Touch({ identifier: 1, target: handle, clientX: x, clientY: y + delta });
      handle.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true,
        touches: type === 'touchend' ? [] : [touch],
        targetTouches: type === 'touchend' ? [] : [touch], changedTouches: [touch] }));
    }
    send('touchstart', 0);
    send('touchmove', distance / 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    send('touchmove', distance);
    const during = new DOMMatrixReadOnly(getComputedStyle(surface).transform).m42;
    const opacityAtRelease = Number(getComputedStyle(overlay).opacity);
    if (!${close}) await new Promise((resolve) => setTimeout(resolve, 140));
    send('touchend', distance);
    const observedOpacities = [];
    for (let frame = 0; frame < 42; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (overlay.isConnected) observedOpacities.push(Number(getComputedStyle(overlay).opacity));
    }
    return { close: !surface.isConnected, distance, during,
      overlayReturned: overlay.style.opacity === '',
      panelReturned: surface.style.transform === '',
      opacityAtRelease, maxOpacity: Math.max(0, ...observedOpacities) };
  })()`,
  );
}

async function waitFor(browser, expression, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await evaluate(browser, expression);
      if (last) return last;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${label}; last result: ${String(last)}`);
}

async function assertRealAmapBrowserAdapter(browser) {
  if (!requireAmapSmoke) return;
  await waitFor(
    browser,
    'Boolean(window.AMap && document.querySelector(".amap-container"))',
    "real AMap JS map",
    45_000,
  );
  const resources = await evaluate(
    browser,
    `performance.getEntriesByType("resource").map((entry) => entry.name)`,
  );
  assert.ok(resources.some((url) => /webapi\.amap\.com\/maps|\/_AMapService\//.test(url)));
  assert.equal(
    resources.some((url) => /googleapis|maps\.google|gstatic/i.test(url)),
    false,
  );
}

async function navigate(browser, path) {
  await evaluate(browser, "window.__phase3NavigationSentinel = true");
  await browser.cdp.send(
    "Page.navigate",
    { url: new URL(path, browserBaseUrl).href },
    browser.sessionId,
  );
  await waitFor(
    browser,
    'window.__phase3NavigationSentinel !== true && document.readyState === "complete"',
    `${path} load`,
  );
}

async function verifyPublicPhoneAuthAtMobileWidths(browser) {
  await clearCookies(browser);
  for (const width of [390, 430]) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 1, height: 844, mobile: true, width },
      browser.sessionId,
    );
    for (const [path, heading] of [
      ["/login", "欢迎回来"],
      ["/signup", "创建账户"],
      ["/forgot-password", "重置密码"],
    ]) {
      await navigate(browser, path);
      try {
        await waitFor(browser, 'Boolean(document.querySelector("#phone"))', `${path} phone form`);
      } catch (error) {
        const diagnostic = await evaluate(
          browser,
          `({
            body: document.body.innerText.slice(0, 800),
            hasNextDialog: Boolean(document.querySelector('[data-nextjs-dialog]')),
            href: location.href,
            title: document.title,
          })`,
        );
        throw new Error(
          `${error instanceof Error ? error.message : error}; public auth diagnostic: ${JSON.stringify(diagnostic)}`,
        );
      }
      const evidence = await evaluate(
        browser,
        `(() => {
          const phone = document.querySelector("#phone");
          const submit = [...document.querySelectorAll('button[type="submit"]')]
            .find((button) => button.getClientRects().length);
          return {
            body: document.body.innerText,
            documentWidth: document.documentElement.scrollWidth,
            heading: document.querySelector("h1,h2")?.textContent?.trim(),
            innerWidth,
            passwordCount: document.querySelectorAll('#password').length,
            phoneHeight: phone?.getBoundingClientRect().height ?? 0,
            submitHeight: submit?.getBoundingClientRect().height ?? 0,
            forbiddenCredential: Boolean(document.querySelector("#credential")),
          };
        })()`,
      );
      assert.equal(
        evidence.heading,
        heading,
        `${path} did not use the CN regional locale default.`,
      );
      assert.equal(evidence.forbiddenCredential, false, `${path} exposed a non-phone credential.`);
      assert.doesNotMatch(evidence.body, /Google|Username|Email address/i);
      assert.equal(
        evidence.passwordCount,
        path === "/login" || path === "/signup" ? 1 : 0,
        `${path} rendered the wrong password step.`,
      );
      assert.ok(evidence.phoneHeight >= 44, `${path} phone input is below 44px.`);
      assert.ok(evidence.submitHeight >= 44, `${path} primary action is below 44px.`);
      assert.ok(
        evidence.documentWidth <= evidence.innerWidth,
        `${path} overflows horizontally at ${width}px.`,
      );
      if (path === "/login") {
        assert.match(evidence.body, /密码/);
        assert.match(evidence.body, /短信验证码/);
        assert.match(evidence.body, /忘记密码/);
        assert.match(evidence.body, /没有账户/);
        assert.match(evidence.body, /创建账户/);
        await clickButtonText(browser, "短信验证码");
        await waitFor(
          browser,
          `Boolean(document.querySelector('button[type="submit"][value="request"]')) && !document.querySelector('#password')`,
          "SMS login method",
        );
      }
    }
  }
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
  await clearCookies(browser);
}

async function verifyNewTripMobileGuidanceAndCityRoute(browser, tripId) {
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 844, mobile: true, width: 390 },
    browser.sessionId,
  );
  await waitFor(browser, `innerWidth === 390`, "Ideas comparison 390px viewport");
  await navigate(browser, `/trips/${tripId}`);
  await waitFor(browser, `Boolean(document.querySelector('[data-add-day]'))`, "mobile Add day");
  const initial = await evaluate(
    browser,
    `(() => {
      const header = document.querySelector('[data-day-header][data-day-number="1"]');
      const button = header?.querySelector('[data-add-day]');
      const headerRect = header?.getBoundingClientRect();
      const matrixDateHeaderRect = document
        .querySelector('.matrix-grid-header .matrix-date-column')
        ?.getBoundingClientRect();
      const buttonRect = button?.getBoundingClientRect();
      return {
        buttonInside:
          Boolean(headerRect && buttonRect) &&
          buttonRect.left >= headerRect.left - 0.5 &&
          buttonRect.right <= headerRect.right + 0.5,
        buttonTextFits: Boolean(button) && button.scrollWidth <= button.clientWidth + 1,
        dateColumnTextFits: Boolean(header) && header.scrollWidth <= header.clientWidth + 1,
        dateColumnWidth: headerRect?.width,
        dateHeaderWidth: matrixDateHeaderRect?.width,
        documentFits: document.documentElement.scrollWidth <= innerWidth,
        hintCount: document.querySelectorAll('[data-day-actions-hint]').length,
        starterCount: document.querySelectorAll('[data-empty-trip-actions]').length,
      };
    })()`,
  );
  assert.deepEqual(initial, {
    buttonInside: true,
    buttonTextFits: true,
    dateColumnTextFits: true,
    dateColumnWidth: 112,
    dateHeaderWidth: 112,
    documentFits: true,
    hintCount: 0,
    starterCount: 1,
  });

  await clickElement(
    browser,
    `document.querySelector('[data-day-header][data-day-number="1"]')`,
    "selected Day 1 date cell",
  );
  await waitFor(
    browser,
    `document.querySelector('[data-day-header][data-day-number="1"]')?.getAttribute('aria-selected') === 'true'`,
    "selected Day 1 before adding a day",
  );
  await clickElement(browser, `document.querySelector('[data-add-day]')`, "unclipped Add day");
  await waitFor(
    browser,
    `Boolean(document.querySelector('[data-day-header][data-day-number="2"]')) &&
      document.querySelectorAll('[data-empty-trip-actions]').length === 2`,
    "new day guidance",
    45_000,
  );
  assert.deepEqual(
    await evaluate(
      browser,
      `({
        dateColumnExpanded: document.querySelector('[role="grid"]')?.dataset.dateColumnExpanded ?? null,
        selected: document.querySelector('[data-day-header][data-day-number="1"]')?.getAttribute('aria-selected'),
      })`,
    ),
    { dateColumnExpanded: null, selected: "false" },
  );
  await clickElement(
    browser,
    `document.querySelector('[data-day-header][data-day-number="2"]')`,
    "Day 2 date cell",
  );
  await waitFor(
    browser,
    `document.querySelector('[role="grid"]')?.dataset.dateColumnExpanded === "true"`,
    "expanded mobile Date column",
  );
  assert.deepEqual(
    await evaluate(
      browser,
      `(() => {
        const body = document.querySelector('[data-day-header][data-day-number="2"]');
        const header = document.querySelector('.matrix-grid-header .matrix-date-column');
        return {
          bodyTextFits: Boolean(body) && body.scrollWidth <= body.clientWidth + 1,
          bodyWidth: body?.getBoundingClientRect().width,
          headerTextFits: Boolean(header) && header.scrollWidth <= header.clientWidth + 1,
          headerWidth: header?.getBoundingClientRect().width,
        };
      })()`,
    ),
    {
      bodyTextFits: true,
      bodyWidth: 152,
      headerTextFits: true,
      headerWidth: 152,
    },
  );
  assert.equal(
    await evaluate(browser, `Boolean(document.querySelector('[data-day-menu]'))`),
    false,
    "The Date column still rendered a second Day overflow menu.",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button[data-i18n-aria-label="Trip menu"]')]
      .find((button) => button.getClientRects().length && !button.disabled)`,
    "Trip overflow action",
  );
  await waitFor(
    browser,
    `[...document.querySelectorAll('button')].some((button) =>
      button.getClientRects().length && /Remove Day 2|移除第?2天/.test(button.textContent.trim())
    )`,
    "Day 2 remove quick action",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button')].find((button) =>
      button.getClientRects().length && /Remove Day 2|移除第?2天/.test(button.textContent.trim())
    )`,
    "Remove Day 2 quick action",
  );
  await waitFor(browser, `Boolean(document.querySelector('[role="alertdialog"]'))`, "remove Day 2");
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="alertdialog"] button')].find((button) =>
      /Remove day|删除当天/.test(button.textContent.trim())
    )`,
    "confirm remove Day 2",
  );
  await waitFor(
    browser,
    `!document.querySelector('[data-day-header][data-day-number="2"]')`,
    "Day 2 removal",
    45_000,
  );

  await clickElement(browser, `document.querySelector('[data-cell="0-0"]')`, "Day 1 city cell");
  await clickElement(
    browser,
    `[...document.querySelectorAll('button[data-i18n-aria-label="Open map and route tools"]')]
      .find((button) => button.getClientRects().length && !button.disabled)`,
    "city-cell map entry",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('.planner-map-sheet[data-state="open"]'))`,
    "city-cell day route map",
  );
  await waitFor(
    browser,
    `(() => {
      const rect = document.querySelector('.planner-map-sheet')?.getBoundingClientRect();
      return Boolean(rect) && rect.left >= -0.5 && rect.right <= innerWidth + 0.5;
    })()`,
    "settled city-cell day route map",
  );
  assert.deepEqual(
    await evaluate(
      browser,
      `(() => {
        const sheet = document.querySelector('.planner-map-sheet');
        const rect = sheet?.getBoundingClientRect();
        return {
          documentFits: document.documentElement.scrollWidth <= innerWidth,
          sheetFits: Boolean(rect) && rect.left >= -0.5 && rect.right <= innerWidth + 0.5,
        };
      })()`,
    ),
    { documentFits: true, sheetFits: true },
  );
  assert.equal(
    await evaluate(
      browser,
      `Boolean([...document.querySelectorAll('[data-map-mode="day_route"][aria-pressed="true"]')]
        .find((button) => button.getClientRects().length))`,
    ),
    true,
    "A city cell opened the map in Whole trip instead of This day.",
  );
  assert.equal(
    await evaluate(browser, `Boolean(document.querySelector('.public-share-settings-dialog'))`),
    false,
    "Opening the map left Share settings open underneath it.",
  );
  await clickElement(
    browser,
    `document.querySelector('.planner-map-sheet [data-sheet-close]')`,
    "close city-cell map",
  );
  await waitFor(browser, `!document.querySelector('.planner-map-sheet')`, "city-cell map close");
  assert.doesNotMatch(
    await evaluate(browser, "document.body.innerText"),
    /This page couldn.t load|This Plan could not be loaded/i,
  );
  assert.equal(
    await evaluate(browser, `Boolean(document.querySelector('.public-share-settings-dialog'))`),
    false,
    "Closing the map revealed Share settings.",
  );
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
}

async function verifyTripSectionNavigation(browser, tripId) {
  await evaluate(browser, "window.__phase3SectionNavigationSentinel = true");
  await clickElement(
    browser,
    `[...document.querySelectorAll('a')].find((link) =>
      link.getClientRects().length && link.textContent.trim() === 'Ideas'
    )`,
    "Plan to Ideas",
  );
  await waitFor(
    browser,
    `location.pathname === ${JSON.stringify(`/trips/${tripId}/compare/flights`)} &&
      window.__phase3SectionNavigationSentinel !== true`,
    "Plan to Ideas document navigation",
    45_000,
  );
  assert.doesNotMatch(
    await evaluate(browser, "document.body.innerText"),
    /This page couldn.t load|This Plan could not be loaded/i,
  );

  await waitFor(browser, `Boolean(document.querySelector('textarea'))`, "Ideas capture input");
  assert.equal(
    await evaluate(browser, `Boolean(document.querySelector('[aria-label="Ideas filters"]'))`),
    false,
    "The old category filter returned above Ideas capture.",
  );
  const googleFlightUrl =
    "https://www.google.com/travel/flights?tfs=CBwQARoeEgoyMDI2LTEwLTIzagcIARIDT1JEcgcIARIDTEFYGh4SCjIwMjYtMTAtMzBqBwgBEgNMQVhyBwgBEgNPUkRAAUgBcAGCAQsI____________AZgBAQ&tfu=KgIIAw";
  const entered = await evaluate(
    browser,
    `(() => {
      const input = document.querySelector('[aria-label="Save an idea"] textarea');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(input, ${JSON.stringify(googleFlightUrl)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  assert.equal(entered, true, "Google Flights capture input was unavailable.");
  await waitFor(
    browser,
    `(() => {
      if (document.body.innerText.includes('ORD → LAX') &&
          document.body.innerText.includes('2026-10-23')) return true;
      const input = document.querySelector('[aria-label="Save an idea"] textarea');
      if (!(input instanceof HTMLTextAreaElement)) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(input, ${JSON.stringify(googleFlightUrl)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return false;
    })()`,
    "Google Flights parsed preview",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button')].find((button) =>
      button.textContent.includes('Save Flight') && !button.disabled)`,
    "save Google Flights idea",
  );
  await waitFor(
    browser,
    `Boolean([...document.querySelectorAll('article')].find((item) =>
      item.innerText.includes('ORD → LAX') && item.innerText.includes('Oct 23')))`,
    "saved Google Flights route and dates",
    45_000,
  );

  await waitFor(
    browser,
    `(() => {
      const text = document.body.innerText;
      if (text.includes('PVG → HND') && text.includes('NH 972 · NH 967') &&
        text.includes('2026-11-20')) return true;
      const input = document.querySelector('textarea');
      if (!(input instanceof HTMLTextAreaElement)) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(googleFlightsBookingSample)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return false;
    })()`,
    "Google Flights booking link preview",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button')].find((button) =>
      button.textContent.includes('Save Flight') && !button.disabled)`,
    "save Google Flights booking link",
  );
  await waitFor(
    browser,
    `Boolean([...document.querySelectorAll('article')].find((item) =>
      item.innerText.includes('PVG → HND') && item.innerText.includes('NH 972 · NH 967')))`,
    "saved Google Flights booking details",
    45_000,
  );
  await clickElement(
    browser,
    `(() => {
      const card = [...document.querySelectorAll('article')].find((item) =>
        item.innerText.includes('PVG → HND') && item.innerText.includes('NH 972 · NH 967'));
      return card?.querySelector('button[aria-label^="Edit "]');
    })()`,
    "edit captured flight dates",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('[data-editor-kind="research"] input[name="segments"]'))`,
    "flight segment dates",
  );
  assert.deepEqual(
    await evaluate(
      browser,
      `JSON.parse(document.querySelector('[data-editor-kind="research"] input[name="segments"]').value).map((segment) => [segment.departureDate, segment.arrivalDate])`,
    ),
    [
      ["2026-11-20", "2026-11-20"],
      ["2026-11-25", "2026-11-25"],
    ],
    "Flight editor did not default each arrival to its departure date.",
  );
  await closePlannerEditor(browser, "captured flight dates editor");
  await clickElement(
    browser,
    `(() => {
      const card = [...document.querySelectorAll('article')].find((item) =>
        item.innerText.includes('PVG → HND') && item.innerText.includes('NH 972 · NH 967'));
      return [...(card?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent.includes('Add to Plan'));
    })()`,
    "add parsed Google flight to Plan",
  );
  await waitFor(
    browser,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"][data-state="open"]')]
        .find((element) => element.getClientRects().length > 0);
      const confirm = [...(dialog?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent.includes('Update this Plan'));
      return Boolean(dialog?.querySelector('[role="combobox"]') && confirm?.disabled &&
        dialog.innerText.includes('Adding to Plan:'));
    })()`,
    "dated Google flight waits for a selected Plan day",
  );
  for (const width of [390, 430]) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        deviceScaleFactor: 2,
        height: width === 390 ? 844 : 932,
        mobile: true,
        width,
      },
      browser.sessionId,
    );
    await waitFor(browser, `innerWidth === ${width}`, `${width}px Idea apply viewport`);
    try {
      await waitFor(
        browser,
        `(() => {
          const rect = document.querySelector('[role="dialog"][data-state="open"]')?.getBoundingClientRect();
          return Boolean(rect) && rect.left >= -0.5 && rect.right <= innerWidth + 0.5 &&
            rect.top >= -0.5 && rect.bottom <= innerHeight + 0.5;
        })()`,
        `${width}px Idea apply dialog layout`,
        10_000,
      );
    } catch (error) {
      const bounds = await evaluate(
        browser,
        `(() => {
          const dialog = document.querySelector('[role="dialog"][data-state="open"]');
          const rect = dialog?.getBoundingClientRect();
          return { innerWidth, innerHeight, visualHeight: visualViewport?.height,
            constraint: dialog?.style.getPropertyValue('--dialog-viewport-height'),
            left: rect?.left, right: rect?.right, top: rect?.top, bottom: rect?.bottom };
        })()`,
      );
      throw new Error(`${error.message}; ${JSON.stringify(bounds)}`, { cause: error });
    }
    const actions = await evaluate(
      browser,
      `(() => {
      const dialog = document.querySelector('[role="dialog"][data-state="open"]');
      const blank = [...(dialog?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent.includes('Create empty Plan + idea'));
      const copy = [...(dialog?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent.includes('Copy Plan + idea'));
      const bounds = dialog?.getBoundingClientRect();
      return { blank: Boolean(blank?.getClientRects().length),
        copy: Boolean(copy?.getClientRects().length),
        fits: Boolean(bounds) && bounds.left >= -0.5 && bounds.right <= innerWidth + 0.5 &&
          bounds.top >= -0.5 && bounds.bottom <= innerHeight + 0.5,
        noHorizontalScroll: document.documentElement.scrollWidth <= innerWidth };
    })()`,
    );
    assert.deepEqual(
      actions,
      { blank: true, copy: true, fits: true, noHorizontalScroll: true },
      `${width}px Idea apply options escaped the viewport`,
    );
  }
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="dialog"] button')].find((button) =>
      button.textContent.includes('Create empty Plan + idea'))`,
    "preview creating an empty Plan with this Idea",
  );
  await waitFor(
    browser,
    `document.querySelector('[role="dialog"]')?.innerText
    .includes('New empty Plan from:')`,
    "empty Plan preview",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="dialog"] button')].find((button) =>
      button.textContent.trim() === 'Back')`,
    "return to existing Plan apply",
  );
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    {
      deviceScaleFactor: 1,
      height: 900,
      mobile: false,
      width: 1280,
    },
    browser.sessionId,
  );
  await clickElement(
    browser,
    `document.querySelector('[role="dialog"] [role="combobox"]')`,
    "open current Plan flight Day selection",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="option"]')].find((option) =>
      option.getClientRects().length && option.textContent.trim().startsWith('Day 1 · '))`,
    "anchor current Plan flight to Day 1",
  );
  await waitFor(
    browser,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"][data-state="open"]')]
        .find((element) => element.getClientRects().length > 0);
      return dialog?.innerText.includes('Plan dates:') &&
        [...(dialog?.querySelectorAll('button') ?? [])].some((button) =>
          button.textContent.includes('Update this Plan') && !button.disabled);
    })()`,
    "dated Google flight Plan date update readiness",
  );
  await clickElement(
    browser,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"][data-state="open"]')]
        .find((element) => element.getClientRects().length > 0);
      return [...(dialog?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent.includes('Update this Plan') && !button.disabled);
    })()`,
    "confirm dated Google flight Plan date update",
  );
  const datedApplyResult = await waitFor(
    browser,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"][data-state="open"]')]
        .find((element) => element.getClientRects().length > 0);
      if (!dialog) return { status: 'closed' };
      const alert = dialog.querySelector('[role="alert"]');
      return alert ? { status: 'error', text: alert.textContent.trim() } : null;
    })()`,
    "dated Google flight submitted to Plan",
  );
  assert.equal(
    datedApplyResult.status,
    "closed",
    `Dated Google flight was not added to Plan: ${datedApplyResult.text ?? "unknown error"}`,
  );
  await waitForTripOutbox(browser, tripId, {
    evaluate,
    waitFor,
    domains: ["idea-workflows"],
    label: "CN flight application confirmed before cold navigation",
  });
  await navigate(browser, `/trips/${tripId}`);
  await waitFor(
    browser,
    `document.body.innerText.includes('PVG – HND') &&
      document.body.innerText.includes('HND – PVG') &&
      document.body.innerText.includes('NH 972') &&
      document.body.innerText.includes('NH 967')`,
    "both dated Google flight directions visible in CN Plan",
  );
  await navigate(browser, `/trips/${tripId}/compare/flights`);
  await waitFor(browser, `Boolean(document.querySelector('textarea'))`, "Ideas capture input");
  await waitForReactHydration(
    browser,
    `document.querySelector('textarea')`,
    "hydrated Ideas capture input",
  );

  const bookingUrl =
    "https://www.booking.com/hotel/jp/kobe-bay-sheraton-hotel-and-towers.zh-cn.html?checkin=2026-12-24&checkout=2026-12-26";
  assert.equal(
    await evaluate(
      browser,
      `(() => {
        const input = document.querySelector('textarea');
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(bookingUrl)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
    ),
    true,
    "Booking.com capture input was unavailable.",
  );
  await waitFor(
    browser,
    `document.querySelector('textarea')?.value === ${JSON.stringify(bookingUrl)} &&
      [...document.querySelectorAll('button')].some((button) => button.textContent.includes('Save Stay'))`,
    "hydrated Booking.com classification",
  );
  await waitFor(
    browser,
    `document.body.innerText.includes('Kobe Bay Sheraton Hotel and Towers') &&
      document.body.innerText.includes('2026-12-24 – 2026-12-26')`,
    "Booking.com property path and dates",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button')].find((button) =>
      button.textContent.includes('Save Stay') && !button.disabled)`,
    "save Booking.com idea",
  );
  await waitFor(
    browser,
    `Boolean([...document.querySelectorAll('article')].find((item) =>
      item.innerText.includes('Kobe Bay Sheraton Hotel and Towers') &&
      item.innerText.includes('Dec 24')))`,
    "saved Booking.com property and dates",
    45_000,
  );
  for (const { height, width } of [
    { height: 844, width: 390 },
    { height: 932, width: 430 },
    { height: 1024, width: 768 },
    { height: 768, width: 1024 },
  ]) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: width < 600 ? 2 : 1, height, mobile: width < 600, width },
      browser.sessionId,
    );
    await waitFor(browser, `innerWidth === ${width}`, `Ideas ${width}px viewport`);
    const layout = await evaluate(
      browser,
      `(() => {
        const capture = document.querySelector('section textarea')?.closest('section');
        const saved = document.querySelector('article');
        const visibleText = [...document.querySelectorAll('.trip-detail-scroller *')]
          .filter((element) => element.getClientRects().length &&
            !element.classList.contains('sr-only') &&
            [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim()));
        const minimumFont = Math.min(...visibleText.map((element) =>
          Number.parseFloat(getComputedStyle(element).fontSize)));
        const actionNodes = saved && [
          saved.querySelector('button[aria-label="Search other booking sites"]'),
          saved.querySelector('a[aria-label="Open original link"]'),
          saved.querySelector('button[title="Delete"]'),
          [...saved.querySelectorAll('button')].find((button) => button.textContent.includes('Add to Plan')),
        ];
        const actionRects = actionNodes?.map((node) => node?.getBoundingClientRect());
        return {
          actionsAligned: Boolean(actionRects?.every(Boolean)) &&
            actionRects.every((rect) => Math.abs(rect.top - actionRects[0].top) <= 2 &&
              rect.left >= saved.getBoundingClientRect().left &&
              rect.right <= saved.getBoundingClientRect().right && rect.height >= 44),
          captureFits: Boolean(capture) && capture.getBoundingClientRect().left >= 0 &&
            capture.getBoundingClientRect().right <= innerWidth,
          documentFits: document.documentElement.scrollWidth <= innerWidth,
          minimumFont,
          savedFits: Boolean(saved) && saved.getBoundingClientRect().left >= 0 &&
            saved.getBoundingClientRect().right <= innerWidth,
        };
      })()`,
    );
    assert.equal(layout.documentFits, true, `Ideas overflowed at ${width}px.`);
    assert.equal(layout.captureFits, true, `Ideas capture escaped the ${width}px viewport.`);
    assert.equal(layout.savedFits, true, `Saved Ideas escaped the ${width}px viewport.`);
    assert.equal(layout.actionsAligned, true, `Saved Ideas actions wrapped at ${width}px.`);
    assert.ok(
      layout.minimumFont >= 14,
      `Ideas rendered ${layout.minimumFont}px text at ${width}px.`,
    );
  }
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 844, mobile: true, width: 390 },
    browser.sessionId,
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button')].find((button) =>
      ['Compare ideas', '比较想法'].includes(button.getAttribute('aria-label')))`,
    "Ideas comparison control",
  );
  await waitFor(browser, `Boolean(document.querySelector('[role="dialog"]'))`, "Ideas comparison");
  await waitFor(
    browser,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"][data-state="open"]')]
        .find((node) => node.getClientRects().length > 0);
      const rect = dialog?.getBoundingClientRect();
      return Boolean(rect) && rect.left >= -0.5 && rect.right <= innerWidth + 0.5 &&
        rect.top >= -0.5 && rect.bottom <= innerHeight + 0.5;
    })()`,
    "settled Ideas comparison viewport",
  );
  await waitFor(
    browser,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"][data-state="open"]')]
        .find((node) => node.getClientRects().length > 0);
      const assignmentButtons = [...(dialog?.querySelectorAll('button[aria-pressed]') ?? [])]
        .filter((button) => button.getClientRects().length > 0);
      return assignmentButtons.length > 0 && assignmentButtons.every((button) =>
        button.getBoundingClientRect().height >= 44 &&
        button.getBoundingClientRect().width >= 44);
    })()`,
    "settled Ideas comparison assignment controls",
  );
  const comparisonLayout = await evaluate(
    browser,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"][data-state="open"]')]
        .find((node) => node.getClientRects().length > 0);
      const rect = dialog?.getBoundingClientRect();
      const assignmentButtons = [...(dialog?.querySelectorAll('button[aria-pressed]') ?? [])]
        .filter((button) => button.getClientRects().length > 0);
      return {
        activeInput: document.activeElement?.tagName === 'INPUT',
        assignmentTouchTargets: assignmentButtons.length > 0 && assignmentButtons.every((button) =>
          button.getBoundingClientRect().height >= 44 && button.getBoundingClientRect().width >= 44),
        documentFits: document.documentElement.scrollWidth <= innerWidth,
        fits: Boolean(rect) && rect.left >= -0.5 && rect.right <= innerWidth + 0.5 &&
          rect.top >= -0.5 && rect.bottom <= innerHeight + 0.5,
      };
    })()`,
  );
  assert.equal(comparisonLayout.activeInput, false, "Comparison focused its optional name.");
  assert.equal(
    comparisonLayout.assignmentTouchTargets,
    true,
    "Comparison assignment controls were below the 44px touch target.",
  );
  assert.equal(comparisonLayout.documentFits, true, "Comparison caused horizontal page overflow.");
  assert.equal(comparisonLayout.fits, true, "Comparison escaped the 390px viewport.");
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "rawKeyDown", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "keyUp", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await waitFor(browser, `!document.querySelector('[role="dialog"]')`, "Ideas comparison close");
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
  const config = loadLiveConfig();
  const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);
  const bookedFlight = await controlledData(
    () =>
      db
        .from("research_items")
        .select("id,origin_text,destination_text,start_date,end_date,journey_type,segments")
        .eq("trip_id", tripId)
        .eq("source_url", googleFlightsBookingSample),
    "saved Google Flights booking fields",
  );
  assert.equal(bookedFlight.length, 1);
  assert.equal(bookedFlight[0].origin_text, "PVG");
  assert.equal(bookedFlight[0].destination_text, "HND");
  assert.equal(bookedFlight[0].start_date, "2026-11-20");
  assert.equal(bookedFlight[0].end_date, "2026-11-25");
  assert.equal(bookedFlight[0].journey_type, "round_trip");
  assert.deepEqual(
    bookedFlight[0].segments.map((leg) => leg.serviceNumber),
    ["972", "967"],
  );
  const appliedFlight = await controlledData(
    () =>
      db
        .from("itinerary_items")
        .select("id,booking_url,details")
        .eq("trip_id", tripId)
        .eq("booking_url", googleFlightsBookingSample),
    "applied Google Flights booking item",
  );
  assert.equal(appliedFlight.length, 2);
  assert.equal(
    appliedFlight.every((item) => item.details.ideaResearchItemId === bookedFlight[0].id),
    true,
    "A split Google Flights direction lost its source Idea reference.",
  );
  assert.deepEqual(
    appliedFlight.map((item) => `${item.details.origin} → ${item.details.destination}`).sort(),
    ["HND → PVG", "PVG → HND"],
  );
  assert.deepEqual(appliedFlight.map((item) => item.details.serviceNumber).sort(), [
    "NH 967",
    "NH 972",
  ]);
  const savedBooking = await controlledData(
    () =>
      db
        .from("research_items")
        .select("location_text,start_date,end_date")
        .eq("trip_id", tripId)
        .eq("source_url", bookingUrl),
    "saved Booking.com parsed fields",
  );
  assert.deepEqual(savedBooking, [
    {
      end_date: "2026-12-26",
      location_text: "Kobe Bay Sheraton Hotel and Towers",
      start_date: "2026-12-24",
    },
  ]);

  await clickElement(
    browser,
    `[...document.querySelectorAll('button')].find((button) =>
      ['More idea actions', '更多想法操作'].includes(button.getAttribute('aria-label')))`,
    "manual Ideas menu",
  );
  await waitFor(
    browser,
    `document.querySelectorAll('[role="menuitem"]').length === 5`,
    "manual Ideas menu entries",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')][1]`,
    "manual stay idea entry",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('[data-editor-kind="research"]'))`,
    "manual stay idea editor",
  );
  assert.equal(
    await evaluate(browser, "location.pathname"),
    `/trips/${tripId}/compare/flights`,
    "Choosing a manual idea type changed the Ideas page.",
  );
  await closePlannerEditor(browser, "manual stay idea editor");

  await waitFor(
    browser,
    `Boolean([...document.querySelectorAll('button[aria-label="Search other booking sites"]')]
      .find((button) => button.getClientRects().length && !button.disabled))`,
    "CN booking sites control",
    45_000,
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button[aria-label="Search other booking sites"]')]
      .find((button) => button.getClientRects().length && !button.disabled)`,
    "CN booking sites",
  );
  await waitFor(browser, `Boolean(document.querySelector('[role="dialog"]'))`, "CN booking sites");
  const bookingSites = await evaluate(
    browser,
    `[...document.querySelectorAll('[role="dialog"] a')].map((link) => ({
      href: link.getAttribute('href'),
      label: link.getAttribute('aria-label'),
      target: link.getAttribute('target'),
      text: link.textContent.trim(),
    }))`,
  );
  assert.equal(bookingSites.length, 8, "CN stay providers did not render one action each.");
  assert.equal(
    bookingSites.some(({ href, label }) =>
      /apps\.apple\.com|download|get the .* app/i.test(`${href} ${label}`),
    ),
    false,
    "CN booking sites still rendered an app-download action.",
  );
  assert.ok(
    bookingSites
      .find(({ text }) => text === "携程旅行")
      ?.href.startsWith("https://m.ctrip.com/webapp/hotels/hotelsearch/listPage"),
    "Ctrip did not expose its safe hotel web fallback.",
  );
  assert.ok(
    bookingSites
      .find(({ text }) => text === "飞猪旅行")
      ?.href.startsWith("https://hotel.fliggy.com/hotel_list.htm"),
    "Fliggy did not expose its safe hotel web fallback.",
  );
  for (const site of bookingSites) {
    assert.match(site.href, /^https:\/\//, `${site.text} did not expose a normal web link.`);
    assert.equal(site.target, "_blank", `${site.text} could replace the Ideas page.`);
  }

  const ideasPath = `/trips/${tripId}/compare/flights`;
  const desktopUserAgent = await evaluate(browser, "navigator.userAgent");
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 820 },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Emulation.setUserAgentOverride",
    {
      platform: "MacIntel",
      userAgent:
        "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
    },
    browser.sessionId,
  );
  await waitFor(
    browser,
    `innerWidth === 820 && matchMedia(${JSON.stringify("(max-width: 1199px)")}).matches`,
    "CN tablet booking-link viewport",
  );
  const tabletBookingLinks = await evaluate(
    browser,
    `[...document.querySelectorAll('[role="dialog"] a')]
      .filter((link) => ['携程旅行', '飞猪旅行'].includes(link.textContent.trim()))
      .map((link) => ({
        href: link.getAttribute('href'),
        target: link.getAttribute('target'),
        visible: Boolean(link.getClientRects().length),
      }))`,
  );
  assert.equal(tabletBookingLinks.length, 2);
  assert.equal(
    tabletBookingLinks.every(({ href }) => href.startsWith("https://")),
    true,
  );
  assert.equal(
    tabletBookingLinks.every(({ target }) => target === "_blank"),
    true,
  );
  assert.equal(
    tabletBookingLinks.every(({ visible }) => visible),
    true,
  );
  assert.equal(await evaluate(browser, "location.pathname"), ideasPath);
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Emulation.setUserAgentOverride",
    { userAgent: desktopUserAgent },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "rawKeyDown", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "keyUp", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await waitFor(browser, `!document.querySelector('[role="dialog"]')`, "CN booking sites close");

  await evaluate(browser, "window.__phase3SectionNavigationSentinel = true");
  await waitFor(
    browser,
    `[...document.querySelectorAll('a')].some((link) =>
      link.getClientRects().length && link.textContent.trim() === 'Plan'
    )`,
    "Ideas to Plan control",
    45_000,
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('a')].find((link) =>
      link.getClientRects().length && link.textContent.trim() === 'Plan'
    )`,
    "Ideas to Plan",
  );
  await waitFor(
    browser,
    `location.pathname === ${JSON.stringify(`/trips/${tripId}`)} &&
      window.__phase3SectionNavigationSentinel !== true`,
    "Ideas to Plan document navigation",
    45_000,
  );
  assert.doesNotMatch(
    await evaluate(browser, "document.body.innerText"),
    /This page couldn.t load|This Plan could not be loaded/i,
  );
}

async function openPlannerCellEditor(browser, cell, label) {
  const cellExpression = `document.querySelector('[data-cell="${cell}"]')`;
  await clickElement(browser, cellExpression, `${label} cell`);
  const addExpression = `[...document.querySelectorAll('[data-cell="${cell}"] [data-add-item]')]
    .find((button) => button.getClientRects().length && !button.disabled && getComputedStyle(button).pointerEvents !== "none")`;
  await waitFor(browser, `Boolean(${addExpression})`, `${label} add control`);
  await clickElement(browser, addExpression, `Add ${label}`);
  await waitFor(browser, "Boolean(document.querySelector('[role=\"dialog\"]'))", `${label} editor`);
}

async function saveOpenItemEditor(browser, label) {
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await clickButtonText(browser, "Save");
    let transition;
    try {
      transition = await waitFor(
        browser,
        `(() => {
          if (!document.querySelector('[role="dialog"]')) return { status: 'saved' };
          const alert = [...document.querySelectorAll('[role="alert"]')]
            .find((candidate) => candidate.getClientRects().length && candidate.textContent.trim());
          if (alert) return { message: alert.textContent.trim().slice(0, 240), status: 'error' };
          const save = [...document.querySelectorAll('[role="dialog"] button')]
            .find((candidate) => candidate.getAttribute('aria-busy') === 'true');
          return save ? { status: 'pending' } : null;
        })()`,
        `${label} save start`,
        5_000,
      );
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt < 3) continue;
      throw error;
    }
    const outcome =
      transition.status === "pending"
        ? await waitFor(
            browser,
            `(() => {
              if (!document.querySelector('[role="dialog"]')) return { status: 'saved' };
              const alert = [...document.querySelectorAll('[role="alert"]')]
                .find((candidate) => candidate.getClientRects().length && candidate.textContent.trim());
              return alert ? { message: alert.textContent.trim().slice(0, 240), status: 'error' } : null;
            })()`,
            `${label} save result`,
            90_000,
          )
        : transition;
    if (outcome.status === "saved") return;
    lastError = outcome.message;
    if (/unexpected end of json/i.test(lastError)) {
      throw new Error(`${label} save reproduced the empty JSON regression: ${lastError}`);
    }
    if (!/could not be saved|fetch failed|network|try again|unavailable/i.test(lastError)) {
      throw new Error(`${label} save failed: ${lastError}`);
    }
    const dismiss = await evaluate(
      browser,
      `(() => {
        const button = [...document.querySelectorAll('button[aria-label="Dismiss message"]')]
          .find((candidate) => candidate.getClientRects().length);
        if (!button) return false;
        button.click();
        return true;
      })()`,
    );
    if (!dismiss) await new Promise((resolve) => setTimeout(resolve, 750));
    await waitFor(
      browser,
      `[...document.querySelectorAll('[role="dialog"] button')]
        .some((button) => button.textContent.trim() === 'Save' && !button.disabled)`,
      `${label} retry control`,
    );
  }
  throw new Error(`${label} save exhausted its retry budget: ${lastError}`);
}

async function saveHotelThroughUi(browser) {
  await openPlannerCellEditor(browser, "0-3", "hotel");
  await setInputValue(browser, 'input[id^="item-title-"]', `${runLabel} hotel`);
  try {
    await saveOpenItemEditor(browser, "hotel");
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({
        body: document.querySelector('[role="dialog"]')?.textContent.slice(0, 1_200),
        href: location.href,
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; hotel save diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
  await waitFor(
    browser,
    `document.querySelectorAll('[data-cell="0-3"] [data-edit-item]').length === 1`,
    "saved hotel",
    75_000,
  );
}

async function saveWalkingTransportThroughUi(browser) {
  await openPlannerCellEditor(browser, "0-2", "transport");
  await clickElement(
    browser,
    `document.querySelector('button[id^="transport-mode-"]')`,
    "transport mode",
  );
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="option"]')].some((option) => option.textContent.trim() === "Walking" && option.getClientRects().length)`,
    "Walking transport option",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="option"]')].find((option) => option.textContent.trim() === "Walking" && option.getClientRects().length)`,
    "Walking transport option",
  );
  const endpointLabels = await evaluate(
    browser,
    `[...document.querySelectorAll('[role="dialog"] label')]
      .filter((label) => label.getClientRects().length)
      .map((label) => label.textContent.trim())`,
  );
  assert.equal(
    endpointLabels.some((label) => label === "From" || label === "To"),
    false,
  );
  await saveOpenItemEditor(browser, "transport");
  try {
    await waitFor(
      browser,
      `[...document.querySelectorAll('[data-cell="0-2"] [data-edit-item]')]
        .filter((item) => item.textContent.trim() === 'Walking').length === 1`,
      "saved Walking transport",
      75_000,
    );
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({
        dialog: document.querySelector('[role="dialog"]')?.textContent.slice(0, 500),
        notices: [...document.querySelectorAll('[role="alert"], [role="status"]')]
          .map((node) => node.textContent.trim()).filter(Boolean).slice(0, 4),
        transportCell: document.querySelector('[data-cell="0-2"]')?.textContent.slice(0, 500),
        transportItems: document.querySelectorAll('[data-cell="0-2"] [data-edit-item]').length,
        visibleItems: [...document.querySelectorAll('[data-edit-item]')]
          .slice(0, 8).map((node) => node.textContent.trim().slice(0, 80)),
      })`,
    ).catch(() => null);
    throw new Error(
      `${error instanceof Error ? error.message : error}; walking diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
}

async function openSavedItemEditor(browser, cell, item = 0) {
  const itemLabel = typeof item === "string" ? item : String(item);
  const rowExpression =
    typeof item === "string"
      ? `[...document.querySelectorAll('[data-cell="${cell}"] [data-edit-item]')]
        .find((candidate) => candidate.getClientRects().length &&
          candidate.textContent.includes(${JSON.stringify(item)}))`
      : `[...document.querySelectorAll('[data-cell="${cell}"] [data-edit-item]')]
        .filter((candidate) => candidate.getClientRects().length)[${item}]`;
  await clickElement(browser, rowExpression, `saved item ${cell}:${itemLabel}`);
  await clickElement(
    browser,
    `(${rowExpression})?.parentElement?.querySelector('button[aria-label^="Actions for"]')`,
    `saved item actions ${cell}:${itemLabel}`,
  );
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')].some((item) =>
      item.textContent.trim() === "Edit item" && item.getClientRects().length
    )`,
    "Edit item menu action",
  );
  await clickButtonText(browser, "Edit item");
  await waitFor(browser, "Boolean(document.querySelector('[role=\"dialog\"]'))", "item editor");
}

async function chooseVisiblePlaceSuggestion(browser, inputSelector, query, label) {
  await waitFor(
    browser,
    `(() => {
      const input = document.querySelector(${JSON.stringify(inputSelector)});
      return input instanceof HTMLInputElement && !input.disabled;
    })()`,
    `${label} enabled place search`,
    45_000,
  );
  await setInputValue(browser, inputSelector, query);
  await waitFor(
    browser,
    `Boolean([...document.querySelectorAll('li[role="option"]')]
      .find((option) => option.getClientRects().length))`,
    `${label} suggestions`,
    45_000,
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('li[role="option"]')]
      .find((option) => option.getClientRects().length)`,
    `${label} suggestion`,
  );
}

async function verifyMobileTransportEditorScroll(browser) {
  let currentMode = "Walking";
  for (const { height, width } of [
    { height: 844, width: 390 },
    { height: 932, width: 430 },
  ]) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 2, height, mobile: true, width },
      browser.sessionId,
    );
    await openSavedItemEditor(browser, "0-2", currentMode);
    await clickElement(
      browser,
      `document.querySelector('button[id^="transport-mode-"]')`,
      `${width}px mobile transport mode`,
    );
    await clickElement(
      browser,
      `[...document.querySelectorAll('[role="option"]')]
        .find((option) => option.textContent.trim() === "Bus" && option.getClientRects().length)`,
      `${width}px Bus transport option`,
    );
    await chooseVisiblePlaceSuggestion(
      browser,
      'input[aria-label="From"]',
      "上海虹桥机场",
      `${width}px mobile transport origin`,
    );
    await chooseVisiblePlaceSuggestion(
      browser,
      'input[aria-label="To"]',
      "上海外滩",
      `${width}px mobile transport destination`,
    );
    const actionEvidence = await evaluate(
      browser,
      `(async () => {
        const dialog = document.querySelector('.planner-item-dialog');
        const surface = document.querySelector('[data-planner-editor-scroll]');
        const save = [...document.querySelectorAll('[role="dialog"] button')]
          .find((button) => button.textContent.trim() === "Save" && !button.disabled);
        const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        for (let attempt = 0; attempt < 8; attempt += 1) {
          surface.scrollTop = surface.scrollHeight;
          await nextFrame();
          await nextFrame();
          if (surface.scrollTop >= surface.scrollHeight - surface.clientHeight - 2) break;
        }
        const dialogRect = dialog?.getBoundingClientRect();
        const rect = save?.getBoundingClientRect();
        const hit = rect
          ? document.elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          : [];
        const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
        const viewportTop = window.visualViewport?.offsetTop ?? 0;
        return {
          bottom: rect?.bottom,
          clientHeight: surface.clientHeight,
          cssViewportHeight: Number.parseFloat(
            getComputedStyle(document.documentElement).getPropertyValue('--planner-editor-viewport-height'),
          ),
          dialogBottom: dialogRect?.bottom,
          dialogTop: dialogRect?.top,
          maxScrollTop: surface.scrollHeight - surface.clientHeight,
          saveIsTopmost: Boolean(save && hit.some((node) => node === save || save.contains(node))),
          scrollTop: surface.scrollTop,
          viewportBottom: viewportTop + viewportHeight,
          viewportHeight,
          viewportTop,
        };
      })()`,
    );
    assert.ok(
      actionEvidence.maxScrollTop > 0,
      `${width}px mobile transport editor did not become scrollable.`,
    );
    assert.ok(
      actionEvidence.scrollTop >= actionEvidence.maxScrollTop - 2,
      `${width}px mobile transport editor bounced away from its bottom action: ${JSON.stringify(actionEvidence)}.`,
    );
    assert.ok(
      Math.abs(actionEvidence.cssViewportHeight - actionEvidence.viewportHeight) <= 1,
      `${width}px editor did not track the visual viewport height: ${JSON.stringify(actionEvidence)}.`,
    );
    assert.ok(
      Math.abs(actionEvidence.dialogTop - actionEvidence.viewportTop) <= 1 &&
        Math.abs(actionEvidence.dialogBottom - actionEvidence.viewportBottom) <= 1,
      `${width}px editor did not fit the visual viewport: ${JSON.stringify(actionEvidence)}.`,
    );
    assert.ok(
      actionEvidence.bottom <= actionEvidence.viewportBottom + 1,
      `${width}px mobile transport Save action remained below the visual viewport: ${JSON.stringify(actionEvidence)}.`,
    );
    assert.equal(
      actionEvidence.saveIsTopmost,
      true,
      `${width}px mobile transport Save action was obstructed: ${JSON.stringify(actionEvidence)}.`,
    );
    await saveOpenItemEditor(browser, `${width}px mobile transport edit`);
    currentMode = "Bus";
  }
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 844, mobile: true, width: 390 },
    browser.sessionId,
  );
  await openSavedItemEditor(browser, "0-2", currentMode);
  await clickElement(
    browser,
    `document.querySelector('button[id^="transport-mode-"]')`,
    "390px transport mode",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="option"]')]
      .find((option) => option.textContent.trim() === "Subway / metro" && option.getClientRects().length)`,
    "390px Subway / metro option",
  );
  await saveOpenItemEditor(browser, "390px Subway / metro transport edit");
  await waitFor(
    browser,
    `[...document.querySelectorAll('[data-cell="0-2"] .matrix-transport-mode-label')]
      .some((label) => label.textContent.trim() === "Subway / metro")`,
    "390px Subway / metro Matrix summary",
  );
  const transportSummary = await evaluate(
    browser,
    `(() => {
      const cell = document.querySelector('[data-cell="0-2"]');
      const label = [...(cell?.querySelectorAll('.matrix-transport-mode-label') ?? [])]
        .find((node) => node.textContent.trim() === 'Subway / metro');
      const summary = label?.closest('.matrix-transport-summary');
      const icon = summary?.querySelector('svg');
      const iconRect = icon?.getBoundingClientRect();
      const labelRect = label?.getBoundingClientRect();
      return {
        cellWidth: cell?.getBoundingClientRect().width ?? 0,
        centerDelta: iconRect && labelRect
          ? Math.abs(iconRect.top + iconRect.height / 2 - labelRect.top - labelRect.height / 2)
          : Number.POSITIVE_INFINITY,
      };
    })()`,
  );
  assert.ok(transportSummary.cellWidth >= 208, "Transport column did not retain its wider width.");
  assert.ok(
    transportSummary.centerDelta <= 1,
    `Subway / metro wrapped away from its icon: ${JSON.stringify(transportSummary)}.`,
  );
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
}

async function uploadAttachmentThroughUi(browser) {
  await openSavedItemEditor(browser, "0-1");
  const linksStepExpression = `document.querySelector(
    '[role="dialog"] button[data-step-id="files"]',
  )`;
  try {
    await waitFor(browser, `Boolean(${linksStepExpression})`, "Links step", 30_000);
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({
        buttons: [...document.querySelectorAll('[role="dialog"] button')]
          .filter((button) => button.getClientRects().length)
          .map((button) => button.textContent.trim()).slice(0, 20),
        dialogs: [...document.querySelectorAll('[role="dialog"]')]
          .filter((dialog) => dialog.getClientRects().length)
          .map((dialog) => dialog.textContent.trim().slice(0, 600)),
        path: location.pathname,
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; Links step diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
  const openedFilesStep = await evaluate(
    browser,
    `(() => {
      const button = ${linksStepExpression};
      if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
      button.click();
      return true;
    })()`,
  );
  assert.equal(openedFilesStep, true, "Links step was not available.");
  await waitFor(
    browser,
    `Boolean(document.querySelector('[role="dialog"] input[type="file"]'))`,
    "attachment file input",
  );
  const queued = await evaluate(
    browser,
    `(() => {
      window.__phase3UploadRequests = [];
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...arguments_) => {
        const request = arguments_[0];
        const requestUrl = new URL(
          typeof request === "string" || request instanceof URL ? request : request.url,
          location.href,
        );
        const relevant =
          requestUrl.pathname.includes("/attachments/") ||
          requestUrl.pathname.includes("/object/upload/sign/");
        try {
          const response = await originalFetch(...arguments_);
          if (relevant) {
            let responseError;
            if (requestUrl.origin === location.origin) {
              const payload = await response
                .clone()
                .json()
                .catch(() => null);
              responseError =
                payload && typeof payload === "object" && typeof payload.error === "string"
                  ? payload.error.slice(0, 160)
                  : undefined;
            }
            window.__phase3UploadRequests.push({
              ...(responseError ? { error: responseError } : {}),
              host: requestUrl.hostname,
              path: requestUrl.pathname,
              status: response.status,
              type: response.type,
            });
          }
          return response;
        } catch (error) {
          if (relevant) {
            window.__phase3UploadRequests.push({
              error: error instanceof Error ? error.name : "unknown",
              host: requestUrl.hostname,
              path: requestUrl.pathname,
            });
          }
          throw error;
        }
      };
      const binary = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      const input = document.querySelector('[role="dialog"] input[type="file"]');
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "phase3-upload.png", { type: "image/png" }));
      input.files = transfer.files;
      const queuedCount = input.files.length;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return queuedCount;
    })()`,
  );
  assert.equal(queued, 1, "The browser did not queue the attachment fixture.");
  // The header includes queued files. Only a confirmed card proves that upload,
  // verification and session binding finished before this scenario saves the editor.
  const confirmedAttachment = `Boolean(document.querySelector(
    '[role="dialog"] [data-attachment-editor] article button[aria-label="Open phase3-upload.png"]',
  )?.getClientRects().length)`;
  try {
    const uploadOutcome = await waitFor(
      browser,
      `(() => {
        const dialog = document.querySelector('[role="dialog"]');
        if (dialog?.innerText.includes("1/5") && !dialog.innerText.includes("Failed") &&
            ${confirmedAttachment}) {
          return "complete";
        }
        return [...document.querySelectorAll('[role="dialog"] button')].some((button) =>
          button.textContent.trim() === "Retry" && !button.disabled && button.getClientRects().length
        ) ? "retry" : "";
      })()`,
      "signed browser attachment upload outcome",
      60_000,
    );
    if (uploadOutcome === "retry") {
      await clickElement(
        browser,
        `[...document.querySelectorAll('[role="dialog"] button')].find((button) =>
          button.textContent.trim() === "Retry" && !button.disabled && button.getClientRects().length
        )`,
        "Retry signed browser attachment upload",
      );
    }
    await waitFor(
      browser,
      `document.querySelector('[role="dialog"]')?.innerText.includes("1/5") &&
       !document.querySelector('[role="dialog"]')?.innerText.includes("Failed") &&
       ${confirmedAttachment}`,
      "signed browser attachment upload",
      60_000,
    );
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({
        body: document.querySelector('[role="dialog"]')?.innerText.slice(0, 1_600),
        failures: performance.getEntriesByType('resource')
          .filter((entry) => entry.name.includes('/attachments/') || entry.name.includes('/object/upload/sign/'))
          .slice(-4)
          .map((entry) => ({ duration: Math.round(entry.duration), name: new URL(entry.name).pathname })),
        requests: window.__phase3UploadRequests,
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; attachment upload diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
  await saveOpenItemEditor(browser, "activity attachment");
  try {
    await waitFor(
      browser,
      `Boolean(document.querySelector('[data-cell="0-1"] [aria-label="1 attachment(s)"]'))`,
      "committed activity attachment",
      45_000,
    );
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({ body: document.body.innerText.slice(-2_000), requests: window.__phase3UploadRequests })`,
    );
    throw new Error(
      `${error.message}; attachment commit diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
}

async function verifyMobileMapBackNavigation(browser) {
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 932, mobile: true, width: 430 },
    browser.sessionId,
  );
  const before = await evaluate(browser, "location.href");
  assert.equal(
    await evaluate(browser, "Boolean(document.querySelector('.planner-mobile-map-fab'))"),
    false,
    "The old map FAB still obstructs the bottom Matrix row.",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button[data-i18n-aria-label="Open map and route tools"]')]
      .find((button) => button.getClientRects().length && !button.disabled)`,
    "mobile map icon",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('.planner-map-sheet[data-state="open"]'))`,
    "mobile map sheet",
  );
  await evaluate(
    browser,
    "window.__phase3MatrixBeforeMapBack = document.querySelector('.planner-matrix'); true",
  );
  await evaluate(browser, "history.back(); true");
  await waitFor(
    browser,
    `!document.querySelector('.planner-map-sheet')`,
    "browser Back closes mobile map",
  );
  assert.equal(await evaluate(browser, "location.href"), before);
  assert.equal(
    await evaluate(
      browser,
      "window.__phase3MatrixBeforeMapBack === document.querySelector('.planner-matrix')",
    ),
    true,
    "Closing the map remounted the Matrix instead of revealing the existing table.",
  );
  assert.doesNotMatch(await evaluate(browser, "document.body.innerText"), /could not be loaded/i);
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
}

async function verifyPublicShareMapAndDialog(browser) {
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 932, mobile: true, width: 430 },
    browser.sessionId,
  );
  await navigate(browser, await evaluate(browser, "location.pathname + location.search"));
  await waitFor(
    browser,
    `[...document.querySelectorAll('.public-share-button')].some((button) =>
      button.getClientRects().length && !button.disabled
    )`,
    "visible public Share",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('.public-share-button')]
      .find((button) => button.getClientRects().length && !button.disabled)`,
    "public Share",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('.public-viewer-share-dialog[data-state="open"]'))`,
    "public Share dialog",
  );
  const shareDialog = await evaluate(
    browser,
    `(() => {
      const dialog = document.querySelector('.public-viewer-share-dialog');
      const close = dialog?.querySelector('[data-dialog-close]');
      const handle = dialog?.querySelector('[data-pull-up-handle]');
      return {
        forbiddenOwnerActions: [...(dialog?.querySelectorAll('button,a') ?? [])].some((action) =>
          /Save trip image|Create image|Manage image link|保存行程长图|创建长图|管理长图链接/.test(action.textContent ?? '')
        ),
        handleVisible: Boolean(handle?.getClientRects().length),
        topRightCloseVisible: Boolean(close?.getClientRects().length),
      };
    })()`,
  );
  assert.deepEqual(shareDialog, {
    forbiddenOwnerActions: false,
    handleVisible: true,
    topRightCloseVisible: false,
  });
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "rawKeyDown", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "keyUp", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await waitFor(
    browser,
    `!document.querySelector('.public-viewer-share-dialog')`,
    "public Share close",
  );

  await clickElement(
    browser,
    `document.querySelector('.public-mobile-map-control')`,
    "public map entry",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('.public-mobile-map[data-state="open"]'))`,
    "public map sheet",
  );
  await waitFor(
    browser,
    `(() => {
      const rect = document.querySelector('.public-mobile-map')?.getBoundingClientRect();
      return Boolean(rect) && rect.left >= -0.5 && rect.right <= innerWidth + 0.5;
    })()`,
    "settled public map sheet",
  );
  assert.deepEqual(
    await evaluate(
      browser,
      `(() => {
        const sheet = document.querySelector('.public-mobile-map');
        const rect = sheet?.getBoundingClientRect();
        return {
          documentFits: document.documentElement.scrollWidth <= innerWidth,
          sheetFits: Boolean(rect) && rect.left >= -0.5 && rect.right <= innerWidth + 0.5,
        };
      })()`,
    ),
    { documentFits: true, sheetFits: true },
  );
  await waitFor(
    browser,
    `document.querySelector('.public-mobile-map .public-map-panel-toggle')?.getAttribute('aria-expanded') === 'true'`,
    "expanded public route panel",
  );
  const sharedRoute = await evaluate(
    browser,
    `(() => {
      const panel = document.querySelector('.public-mobile-map .public-map-panel');
      const canvas = document.querySelector('.public-mobile-map .public-map-canvas');
      const logo = document.querySelector('.public-mobile-map .amap-logo');
      const summary = panel?.querySelector('[data-shared-route-summary]');
      return {
        amapBelowPanel:
          !logo || Number.parseInt(getComputedStyle(logo).zIndex || '0', 10) <
            Number.parseInt(getComputedStyle(panel).zIndex || '0', 10),
        canvasZ: getComputedStyle(canvas).zIndex,
        hasRemovedOverviewHeading: /Overview connections|全程连接/.test(panel?.innerText ?? ''),
        hasRemovedStopSummary: Boolean(summary?.querySelector('ol:not([data-i18n-aria-label="Route leg details"])')),
        panelZ: getComputedStyle(panel).zIndex,
      };
    })()`,
  );
  assert.deepEqual(sharedRoute, {
    amapBelowPanel: true,
    canvasZ: "0",
    hasRemovedOverviewHeading: false,
    hasRemovedStopSummary: false,
    panelZ: "20",
  });
  await clickElement(
    browser,
    `[...document.querySelectorAll('.public-mobile-map button')].find((button) =>
      /Edit route|编辑路线/.test(button.textContent.trim())
    )`,
    "public Edit route",
  );
  await waitFor(
    browser,
    `document.querySelectorAll('.public-mobile-map [data-route-leg-mode]').length >= 1 &&
      document.querySelectorAll('.public-mobile-map [data-shared-route-summary]').length === 0`,
    "per-leg public route editor",
  );
  assert.ok(
    (await evaluate(
      browser,
      `document.querySelectorAll('.public-mobile-map [data-route-leg-mode] [role="combobox"]').length`,
    )) >= 1,
    "The public day route did not expose a travel-mode Select after each usable stop.",
  );
  assert.ok(
    (await evaluate(
      browser,
      `document.querySelectorAll('.public-mobile-map [role="checkbox"]').length`,
    )) >= 2,
    "The public day route did not let visitors choose stops.",
  );
  const editableRoute = await evaluate(
    browser,
    `(() => {
      const panel = document.querySelector('.public-mobile-map .public-map-panel');
      const stopRows = [...panel.querySelectorAll('[data-public-route-stop]')];
      const checkboxes = [...panel.querySelectorAll('[role="checkbox"]')];
      return {
        disallowedCopy: /Start|previous Hotel|today.?s Hotel|起点|前一天住宿|当天住宿/.test(
          panel.innerText,
        ),
        hasReorderControl: [...panel.querySelectorAll('button')].some((button) =>
          /Move .* (earlier|later)|前移|后移/.test(button.getAttribute('aria-label') ?? ''),
        ),
        selectableStopCount: checkboxes.filter((checkbox) => !checkbox.disabled).length,
        stopOrder: stopRows.map((row) => row.getAttribute('data-public-route-stop')),
      };
    })()`,
  );
  assert.equal(editableRoute.disallowedCopy, false, "Public daily route exposed hotel role copy.");
  assert.equal(
    editableRoute.hasReorderControl,
    false,
    "Public daily route allowed stop reordering.",
  );
  assert.equal(
    editableRoute.selectableStopCount,
    editableRoute.stopOrder.length,
    "Every mapped public daily-route stop should be selectable.",
  );
  await clickElement(
    browser,
    `document.querySelector('.public-mobile-map [data-public-route-stop] [role="checkbox"]')`,
    "toggle first public route stop",
  );
  assert.deepEqual(
    await evaluate(
      browser,
      `[...document.querySelectorAll('.public-mobile-map [data-public-route-stop]')]
        .map((row) => row.getAttribute('data-public-route-stop'))`,
    ),
    editableRoute.stopOrder,
    "Selecting public daily-route stops changed their itinerary order.",
  );
  await clickElement(
    browser,
    `document.querySelector('.public-mobile-map button[aria-label="返回"], .public-mobile-map button[aria-label="Back"]')`,
    "close public map",
  );
  await waitFor(browser, `!document.querySelector('.public-mobile-map')`, "public map close");
  const closedMapBody = await evaluate(browser, "document.body.innerText");
  if (/This page couldn.t load|This Plan could not be loaded/i.test(closedMapBody)) {
    const exceptionDiagnostics = browser.cdp.diagnostics
      .filter(({ method }) => method === "Runtime.exceptionThrown")
      .map(({ params }) =>
        String(params?.exceptionDetails?.exception?.description ?? params?.exceptionDetails?.text)
          .split("\n")[0]
          .slice(0, 500),
      );
    const responseDiagnostics = browser.cdp.diagnostics.filter(
      ({ method }) => method === "Network.responseReceived",
    );
    throw new Error(
      `Closing the public map rendered the route error boundary: ${JSON.stringify({
        exceptions: exceptionDiagnostics,
        pathKind: (await evaluate(browser, "location.pathname")).startsWith("/share/")
          ? "/share/:token"
          : await evaluate(browser, "location.pathname"),
        responses: responseDiagnostics,
      })}`,
    );
  }
  assert.equal(
    await evaluate(browser, `Boolean(document.querySelector('.public-viewer-share-dialog'))`),
    false,
    "Closing the public map revealed the Share dialog.",
  );
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
}

async function verifyFeedbackCountdown(browser) {
  await waitFor(
    browser,
    `Boolean(document.querySelector('.alert-countdown-progress'))`,
    "alert countdown progress",
  );
  const hitbox = await evaluate(
    browser,
    `(() => {
      const button = document.querySelector('button[aria-label="Dismiss message"]');
      const alert = button?.closest('[role="alert"], [role="status"]');
      if (!button) return null;
      const rect = button.getBoundingClientRect();
      return {
        backgroundColor: alert ? getComputedStyle(alert).backgroundColor : "",
        height: rect.height,
        width: rect.width,
      };
    })()`,
  );
  assert.ok(hitbox?.height >= 44 && hitbox?.width >= 44, "Alert close target is below 44px.");
  assert.doesNotMatch(
    hitbox?.backgroundColor ?? "",
    /transparent|rgba\([^)]*,\s*0\s*\)$/,
    "Alert background is transparent.",
  );
  await waitFor(
    browser,
    `!document.querySelector('.alert-countdown-progress')`,
    "alert auto-dismiss",
    10_000,
  );
}

async function verifyVariantNavigationThroughUi(browser) {
  const triggerExpression = `[...document.querySelectorAll('button[aria-label^="Open Plans for"]')]
    .find((button) => button.getClientRects().length && !button.disabled)`;
  const triggerLabel = await evaluate(
    browser,
    `(${triggerExpression})?.getAttribute('aria-label')`,
  );
  const priorPlan = triggerLabel?.match(/Current Plan: (.+)$/)?.[1];
  assert.ok(priorPlan, "The active Plan label was unavailable.");
  await clickElement(browser, triggerExpression, "Plans menu");
  await clickButtonText(browser, "New empty Plan");
  try {
    await waitFor(
      browser,
      `Boolean(document.querySelector('[role="dialog"] input'))`,
      "new Plan editor",
    );
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({
        body: document.body.innerText.slice(0, 1_200),
        dialogs: [...document.querySelectorAll('[role="dialog"]')].map((node) => node.textContent.slice(0, 240)),
        href: location.href,
        menuitems: [...document.querySelectorAll('[role="menuitem"]')].map((node) => ({ disabled: node.getAttribute('data-disabled'), text: node.textContent.trim(), visible: Boolean(node.getClientRects().length) })),
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; Plan editor diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
  const planName = `${runLabel}-plan`;
  await setInputValue(browser, '[role="dialog"] input', planName);
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="dialog"] button')]
      .some((button) => button.textContent.trim() === "Create Plan" && !button.disabled)`,
    "enabled Create Plan action",
  );
  const submitted = await evaluate(
    browser,
    `(() => {
      const button = [...document.querySelectorAll('[role="dialog"] button')]
        .find((candidate) => candidate.textContent.trim() === "Create Plan" && !candidate.disabled);
      const form = button?.closest('form');
      if (!(button instanceof HTMLButtonElement) || !(form instanceof HTMLFormElement)) return false;
      form.requestSubmit(button);
      return true;
    })()`,
  );
  assert.equal(submitted, true, "Create Plan form was not submit-ready.");
  let createOutcome;
  try {
    createOutcome = await waitFor(
      browser,
      `(() => {
        const variant = new URLSearchParams(location.search).get('variant');
        const created = [...document.querySelectorAll('button[aria-label^="Open Plans for"]')]
          .some((button) => button.getClientRects().length && button.getAttribute('aria-label')?.includes(${JSON.stringify(`Current Plan: ${planName}`)}));
        if (variant && created && document.querySelector('[data-i18n-aria-label="Editable trip planning matrix"]')) return 'created';
        return [...document.querySelectorAll('[role="dialog"] button')]
          .some((button) => button.textContent.trim() === 'Reload latest' && !button.disabled)
          ? 'conflict' : '';
      })()`,
      "created Plan navigation or conflict",
      60_000,
    );
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({
        alerts: [...document.querySelectorAll('[role="alert"],[role="status"]')].map((node) => node.textContent.trim()),
        body: document.body.innerText.slice(0, 1600),
        dialogs: [...document.querySelectorAll('[role="dialog"]')].map((node) => node.textContent.slice(0, 600)),
        href: location.href,
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; ${JSON.stringify(diagnostic)}`,
    );
  }
  if (createOutcome === "conflict") {
    await clickButtonText(browser, "Reload latest");
    await waitFor(
      browser,
      `document.querySelector('[role="dialog"] input')?.value === ${JSON.stringify(planName)} &&
        [...document.querySelectorAll('[role="dialog"] [role="status"]')]
          .some((node) => node.textContent.includes('Latest loaded'))`,
      "Plan draft preservation after local reload",
    );
    await evaluate(
      browser,
      `(() => {
        const button = [...document.querySelectorAll('[role="dialog"] button')]
          .find((candidate) => candidate.textContent.trim() === "Create Plan" && !candidate.disabled);
        button?.closest('form')?.requestSubmit(button);
      })()`,
    );
  }
  const createdVariantId = await waitFor(
    browser,
    `(() => {
      const variant = new URLSearchParams(location.search).get('variant');
      const planButton = [...document.querySelectorAll('button[aria-label^="Open Plans for"]')]
        .find((button) => button.getClientRects().length && button.getAttribute('aria-label')?.includes(${JSON.stringify(`Current Plan: ${planName}`)}));
      return variant && planButton && document.querySelector('[data-i18n-aria-label="Editable trip planning matrix"]') ? variant : '';
    })()`,
    "created Plan full navigation",
    60_000,
  );
  assert.doesNotMatch(await evaluate(browser, "document.body.innerText"), /could not be loaded/i);
  assert.equal(
    await evaluate(browser, 'Boolean(document.querySelector("[data-nextjs-dialog]"))'),
    false,
  );

  await clickElement(browser, triggerExpression, "Plans menu after create");
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')]
      .find((item) => item.getClientRects().length && item.textContent.includes(${JSON.stringify(priorPlan)}))`,
    `switch to ${priorPlan}`,
  );
  const priorVariantId = await waitFor(
    browser,
    `(() => {
      const variant = new URLSearchParams(location.search).get('variant');
      const planButton = [...document.querySelectorAll('button[aria-label^="Open Plans for"]')]
        .find((button) => button.getClientRects().length && button.getAttribute('aria-label')?.includes(${JSON.stringify(`Current Plan: ${priorPlan}`)}));
      return variant && variant !== ${JSON.stringify(createdVariantId)} && planButton && document.querySelector('[data-i18n-aria-label="Editable trip planning matrix"]') ? variant : '';
    })()`,
    "switch to original Plan",
    60_000,
  );
  assert.ok(priorVariantId);
  await verifyCrossVariantClipboard({
    browser,
    tripId: new URL(await evaluate(browser, "location.href")).pathname.split("/")[2],
    sourceName: priorPlan,
    sourceVariantId: priorVariantId,
    targetName: planName,
    targetVariantId: createdVariantId,
    clickElement,
    evaluate,
    waitFor,
  });
  await clickElement(browser, triggerExpression, "Plans menu after clipboard");
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')]
    .find((item) => item.getClientRects().length && item.textContent.includes(${JSON.stringify(priorPlan)}))`,
    "original Plan after clipboard",
  );
  await waitFor(
    browser,
    `new URLSearchParams(location.search).get('variant') === ${JSON.stringify(priorVariantId)}`,
    "original Plan restored",
  );
  await clickElement(browser, triggerExpression, "Plans menu after original switch");
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')]
      .find((item) => item.getClientRects().length && item.textContent.includes(${JSON.stringify(planName)}))`,
    `switch to ${planName}`,
  );
  await waitFor(
    browser,
    `new URLSearchParams(location.search).get('variant') === ${JSON.stringify(createdVariantId)}
      && [...document.querySelectorAll('button[aria-label^="Open Plans for"]')]
        .some((button) => button.getClientRects().length && button.getAttribute('aria-label')?.includes(${JSON.stringify(`Current Plan: ${planName}`)}))
      && Boolean(document.querySelector('[data-i18n-aria-label="Editable trip planning matrix"]'))`,
    "switch back to created Plan",
    60_000,
  );
  assert.doesNotMatch(await evaluate(browser, "document.body.innerText"), /could not be loaded/i);
  assert.equal(
    await evaluate(browser, 'Boolean(document.querySelector("[data-nextjs-dialog]"))'),
    false,
  );
  return { createdVariantId, planName, priorPlanName: priorPlan, priorVariantId };
}

async function openVariantDeleteConfirmation(browser, planName) {
  const deleteActionExpression = `document.querySelector(${JSON.stringify(
    `button[aria-label="Delete ${planName}"]`,
  )})`;
  await clickElement(
    browser,
    `[...document.querySelectorAll('button[aria-label^="Open Plans for"]')]
      .find((button) => button.getClientRects().length && !button.disabled)`,
    "Plans menu for delete",
  );
  await waitForClickableElement(
    browser,
    `[...document.querySelectorAll('button')]
      .find((button) => button.textContent.trim() === "Manage Plans" && !button.disabled)`,
    "settled Manage Plans action",
  );
  await clickButtonText(browser, "Manage Plans");
  await waitForClickableElement(browser, deleteActionExpression, "Manage Plans delete action");
  await clickElement(browser, deleteActionExpression, `Delete ${planName}`);
  await waitForClickableElement(
    browser,
    `document.querySelector('[role="alertdialog"]')`,
    "settled Plan delete confirmation",
  );
}

async function openManageVariantsDialog(browser) {
  await clickElement(
    browser,
    `[...document.querySelectorAll('button[aria-label^="Open Plans for"]')]
      .find((button) => button.getClientRects().length && !button.disabled)`,
    "Plans menu for management",
  );
  await waitForClickableElement(
    browser,
    `[...document.querySelectorAll('button')]
      .find((button) => button.textContent.trim() === "Manage Plans" && !button.disabled)`,
    "settled Manage Plans action",
  );
  await clickButtonText(browser, "Manage Plans");
  await waitForClickableElement(
    browser,
    `[...document.querySelectorAll('[role="dialog"] button')]
      .find((button) => button.textContent.trim() === "Set as primary" && !button.disabled)`,
    "settled Set as primary action",
  );
}

async function assertMobileManagePlansResult(browser, width) {
  const evidence = await evaluate(
    browser,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')]
        .find((node) => node.textContent.includes('Manage Plans'));
      const overlay = dialog?.previousElementSibling;
      const status = dialog?.querySelector('[role="status"]');
      const dialogRect = dialog?.getBoundingClientRect();
      const statusRect = status?.getBoundingClientRect();
      const frozen = document.querySelector('.matrix-grid-header');
      return {
        dialogZ: Number.parseInt(getComputedStyle(dialog).zIndex, 10),
        documentFits: document.documentElement.scrollWidth <= innerWidth,
        fits: Boolean(dialogRect) && dialogRect.left >= 0 && dialogRect.right <= innerWidth && dialogRect.top >= 0 && dialogRect.bottom <= innerHeight,
        frozenZ: frozen ? Number.parseInt(getComputedStyle(frozen).zIndex, 10) : 0,
        overlayZ: Number.parseInt(getComputedStyle(overlay).zIndex, 10),
        statusFits: Boolean(dialogRect && statusRect) && statusRect.left >= dialogRect.left && statusRect.right <= dialogRect.right,
        statusVisible: Boolean(status && status.getClientRects().length),
      };
    })()`,
  );
  assert.equal(evidence.fits, true, `Manage Plans escaped ${width}px viewport.`);
  assert.equal(evidence.documentFits, true, `Manage Plans overflowed at ${width}px.`);
  assert.equal(evidence.statusVisible, true, `Manage Plans result was unavailable at ${width}px.`);
  assert.equal(evidence.statusFits, true, `Manage Plans result escaped at ${width}px.`);
  assert.ok(
    evidence.overlayZ > evidence.frozenZ,
    `Manage Plans overlay was under Matrix at ${width}px.`,
  );
  assert.ok(
    evidence.dialogZ > evidence.overlayZ,
    `Manage Plans was below its overlay at ${width}px.`,
  );
}

async function verifySetPrimaryConflictRetryThroughUi(browser, tripId, createdVariant) {
  const config = loadLiveConfig();
  const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);

  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 844, mobile: true, width: 390 },
    browser.sessionId,
  );
  await openManageVariantsDialog(browser);

  const before = await controlledData(
    () =>
      db
        .from("route_variants")
        .select("id,name,color,version")
        .eq("id", createdVariant.createdVariantId),
    "Set Primary conflict V1 lookup",
  );
  assert.equal(before.length, 1, "The Set Primary target was unavailable at V1.");
  const v2Name = `${createdVariant.planName}-primary-v2`;
  const primaryAction = (name) => `(() => {
    const edit = document.querySelector(${JSON.stringify(`button[aria-label="Edit ${name}"]`)});
    const card = edit?.closest('.rounded-lg.border');
    return [...(card?.querySelectorAll('button') ?? [])]
      .find((button) => button.textContent.trim() === 'Set as primary' && !button.disabled);
  })()`;
  await browser.cdp.send(
    "Fetch.enable",
    { patterns: [{ requestStage: "Request", urlPattern: `*trips/${tripId}*` }] },
    browser.sessionId,
  );
  let pausedRequest;
  let continued = false;
  try {
    const pendingServerAction = (async () => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const paused = await browser.cdp.waitForEvent("Fetch.requestPaused", () => true, 15_000);
        const headers = Object.keys(paused.request?.headers ?? {}).map((name) =>
          name.toLowerCase(),
        );
        if (paused.request?.method === "POST" && headers.includes("next-action")) return paused;
        await browser.cdp.send(
          "Fetch.continueRequest",
          { requestId: paused.requestId },
          browser.sessionId,
        );
      }
      throw new Error("The Set Primary server action request was not observed.");
    })();
    await clickElement(
      browser,
      primaryAction(createdVariant.planName),
      `Set ${createdVariant.planName} as primary`,
    );
    pausedRequest = await pendingServerAction;
    await controlledData(
      () =>
        db.rpc("update_route_variant_v2", {
          expected_version: before[0].version,
          target_operation_id: randomUUID(),
          target_trip_id: tripId,
          target_variant_id: createdVariant.createdVariantId,
          variant_color: before[0].color,
          variant_name: v2Name,
        }),
      "Set Primary conflict V2 update",
    );
    await browser.cdp.send(
      "Fetch.continueRequest",
      { requestId: pausedRequest.requestId },
      browser.sessionId,
    );
    continued = true;
  } finally {
    if (pausedRequest && !continued) {
      await browser.cdp
        .send("Fetch.continueRequest", { requestId: pausedRequest.requestId }, browser.sessionId)
        .catch(() => undefined);
    }
    await browser.cdp.send("Fetch.disable", {}, browser.sessionId).catch(() => undefined);
  }

  const retryResult = await waitFor(
    browser,
    `(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')]
        .find((node) => node.textContent.includes('Manage Plans'));
      const alert = dialog?.querySelector('[role="alert"]');
      if (alert?.textContent.trim()) return { kind: 'error', text: alert.textContent.trim() };
      const status = dialog?.querySelector('[role="status"]');
      return status?.textContent.trim() && status.textContent.trim() !== 'Saved locally'
        ? { kind: 'status', text: status.textContent.trim() } : null;
    })()`,
    "Set Primary automatic retry result",
    45_000,
  );
  assert.deepEqual(retryResult, { kind: "status", text: `${v2Name} is now the primary Plan.` });
  for (const width of [390, 430]) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 1, height: width === 390 ? 844 : 932, mobile: true, width },
      browser.sessionId,
    );
    await assertMobileManagePlansResult(browser, width);
  }
  assert.equal(
    await evaluate(
      browser,
      `[...document.querySelectorAll('[role="dialog"]')]
        .some((node) => node.textContent.includes('Manage Plans'))`,
    ),
    true,
    "Manage Plans closed after Set Primary automatic retry.",
  );
  const primary = await controlledData(
    () =>
      db.from("route_variants").select("id,is_primary").eq("id", createdVariant.createdVariantId),
    "Set Primary automatic retry evidence",
  );
  assert.deepEqual(primary, [{ id: createdVariant.createdVariantId, is_primary: true }]);

  await waitFor(
    browser,
    `![...document.querySelectorAll('[role="dialog"] [role="status"]')]
      .some((node) => node.textContent.includes('is now the primary Plan.'))`,
    "Set Primary success notice dismissed before restoring the original",
    15_000,
  );
  await clickElement(
    browser,
    primaryAction(createdVariant.priorPlanName),
    `Restore ${createdVariant.priorPlanName} as primary`,
  );
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="dialog"] [role="status"]')]
      .some((node) => node.textContent.includes('is now the primary Plan.'))`,
    "restore original primary Plan result",
    45_000,
  );
  const restoredPrimary = await controlledData(
    () =>
      db
        .from("route_variants")
        .select("id,is_primary")
        .in("id", [createdVariant.priorVariantId, createdVariant.createdVariantId])
        .order("id"),
    "restore original primary Plan evidence",
  );
  assert.equal(
    restoredPrimary.find(({ id }) => id === createdVariant.priorVariantId)?.is_primary,
    true,
    "The original Plan was not restored as primary.",
  );
  assert.equal(
    restoredPrimary.find(({ id }) => id === createdVariant.createdVariantId)?.is_primary,
    false,
    "The temporary Plan remained primary after restoration.",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector(${JSON.stringify(`button[aria-label="Delete ${v2Name}"]`)}))`,
    "restored primary Plan controls",
    45_000,
  );
  await clickButtonText(browser, "Done");
  await waitFor(
    browser,
    `![...document.querySelectorAll('[role="dialog"]')]
      .some((node) => node.textContent.includes('Manage Plans'))`,
    "Manage Plans close after Set Primary retry",
  );
  return { ...createdVariant, planName: v2Name };
}

async function assertMobileDeleteConfirmation(browser, width, actionText) {
  const evidence = await evaluate(
    browser,
    `(() => {
      const dialog = document.querySelector('[role="alertdialog"]');
      const overlay = dialog?.previousElementSibling;
      const rect = dialog?.getBoundingClientRect();
      const actions = [...(dialog?.querySelectorAll('button') ?? [])]
        .filter((button) => ["Cancel", ${JSON.stringify(actionText)}].includes(button.textContent.trim()))
        .map((button) => button.getBoundingClientRect().height);
      return {
        actions,
        dialogZ: Number.parseInt(getComputedStyle(dialog).zIndex, 10),
        documentFits: document.documentElement.scrollWidth <= innerWidth,
        fits: Boolean(rect) && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
        overlayZ: Number.parseInt(getComputedStyle(overlay).zIndex, 10),
      };
    })()`,
  );
  assert.equal(evidence.fits, true, `${actionText} confirmation escaped ${width}px viewport.`);
  assert.equal(evidence.documentFits, true, `${actionText} confirmation overflowed at ${width}px.`);
  assert.equal(evidence.actions.length, 2, `${actionText} confirmation actions were missing.`);
  assert.ok(
    evidence.actions.every((height) => height >= 44),
    `${actionText} action was below 44px.`,
  );
  assert.ok(evidence.dialogZ > evidence.overlayZ, `${actionText} dialog was below its overlay.`);
}

async function verifyVariantDeleteRefreshThroughUi(browser, tripId, createdVariant) {
  const config = loadLiveConfig();
  const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);

  for (const width of [390, 430]) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 1, height: width === 390 ? 844 : 932, mobile: true, width },
      browser.sessionId,
    );
    await openVariantDeleteConfirmation(browser, createdVariant.planName);
    await assertMobileDeleteConfirmation(browser, width, "Delete Plan");
    if (width === 390) {
      await clickButtonText(browser, "Cancel");
      await waitFor(
        browser,
        "!document.querySelector('[role=\"alertdialog\"]')",
        "390px Plan delete confirmation close",
      );
    }
  }

  const before = await controlledData(
    () =>
      db
        .from("route_variants")
        .select("id,name,color,version,content_version,days_version,items_version")
        .eq("id", createdVariant.createdVariantId),
    "Plan delete conflict V1 lookup",
  );
  assert.equal(before.length, 1, "The conflict Plan was unavailable before its V2 update.");
  const v2Name = `${createdVariant.planName}-v2`;
  await controlledData(
    () =>
      db.rpc("update_route_variant_v2", {
        expected_version: before[0].version,
        target_operation_id: randomUUID(),
        target_trip_id: tripId,
        target_variant_id: createdVariant.createdVariantId,
        variant_color: before[0].color,
        variant_name: v2Name,
      }),
    "Plan delete conflict V2 update",
  );
  const after = await controlledData(
    () =>
      db.from("route_variants").select("id,name,version").eq("id", createdVariant.createdVariantId),
    "Plan delete conflict V2 evidence",
  );
  assert.equal(after.length, 1, "The conflict Plan disappeared during its V2 update.");
  assert.equal(after[0].name, v2Name, "The conflict Plan V2 name was not persisted.");
  assert.ok(
    after[0].version > before[0].version,
    "The conflict Plan V2 update did not advance its version.",
  );

  await clickButtonText(browser, "Delete Plan");
  await waitFor(
    browser,
    `new URLSearchParams(location.search).get('variant') === ${JSON.stringify(createdVariant.priorVariantId)}`,
    "Plan delete with refreshed version",
    45_000,
  );
  await waitForTripOutbox(browser, tripId, {
    evaluate,
    waitFor,
    domains: ["variants"],
    label: "Plan deletion confirmed after navigation",
  });
  const deleted = await controlledData(
    () => db.from("route_variants").select("id").eq("id", createdVariant.createdVariantId),
    "Plan delete with refreshed version evidence",
  );
  assert.deepEqual(deleted, []);
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
}

async function clearCookies(browser) {
  await browser.cdp.send("Network.clearBrowserCookies", {}, browser.sessionId);
}

async function setCookie(browser, name, value, options = {}) {
  const result = await browser.cdp.send(
    "Network.setCookie",
    { name, url: browserBaseUrl, value, ...options },
    browser.sessionId,
  );
  assert.equal(result.success, true, `Could not set ${name}.`);
}

async function cookieNames(browser) {
  const result = await browser.cdp.send("Network.getAllCookies", {}, browser.sessionId);
  return result.cookies.map((cookie) => cookie.name);
}

async function cookieMetadata(browser) {
  const result = await browser.cdp.send("Network.getAllCookies", {}, browser.sessionId);
  return result.cookies.map(({ domain, expires, httpOnly, name, path, secure }) => ({
    domain,
    expires,
    httpOnly,
    name,
    path,
    secure,
  }));
}

function browserSessionIdentityLabel(username) {
  const session = browserSessions.get(username);
  const payload = session?.access_token?.split(".")[1];
  if (!payload) throw new Error(`${username} browser session identity is unavailable.`);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  const metadata = claims.user_metadata ?? {};
  for (const value of [
    claims.email,
    claims.phone,
    claims.phone_number,
    metadata.username,
    metadata.full_name,
    metadata.name,
  ]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  throw new Error(`${username} browser session has no approachable account identity.`);
}

async function login(browser, username, password) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await clearCookies(browser);
      await setCookie(browser, "trip-planner-locale", "en");
      let session = browserSessions.get(username);
      if (!session) {
        const config = loadLiveConfig();
        const { auth } = initializeLiveClient(config);
        session = await signInSession(auth, username, password);
        browserSessions.set(username, session);
      }
      assert.equal(
        typeof session?.access_token,
        "string",
        "Controlled login lacks an access token.",
      );
      assert.equal(
        typeof session?.refresh_token,
        "string",
        "Controlled login lacks a refresh token.",
      );
      const cookieOptions = { httpOnly: true, sameSite: "Lax" };
      await setCookie(browser, "tp-cn-access-token", session.access_token, cookieOptions);
      await setCookie(browser, "tp-cn-refresh-token", session.refresh_token, cookieOptions);
      await navigate(browser, "/trips");
      await waitFor(browser, 'location.pathname === "/trips"', `${username} login`, 20_000);
      return;
    } catch (error) {
      lastError = error;
      browserSessions.delete(username);
      await clearCookies(browser);
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
  throw lastError;
}

async function controlledDataClient(username, password) {
  let client = dataClients.get(username);
  if (client) return client;
  client = initializeLiveClient(loadLiveConfig());
  const session = await signInSession(client.auth, username, password);
  client.userId = String(session?.user?.id ?? session?.user?.sub ?? session?.sub ?? "");
  dataClients.set(username, client);
  return client;
}

async function controlledData(operation, label) {
  const result = await runCloudBaseSdkCall(operation, label, {
    attempts: 3,
    backoffMilliseconds: 500,
    timeoutMilliseconds: 30_000,
  });
  return dataOrThrow(result, label);
}

async function verifyCloudBaseGuestImport(fixture) {
  const config = loadLiveConfig();
  const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);
  fixture.payload.trip.owner_id = "untrusted-client-owner";
  const parameters = {
    guest_draft_id: fixture.draftId,
    guest_locale: "zh-CN",
    guest_payload: fixture.payload,
  };
  await runCloudBaseSdkCall(() => db.rpc("import_guest_trip_v1", parameters), "guest import", {
    attempts: 1,
    timeoutMilliseconds: 30_000,
  });
  const imported = await controlledData(
    () =>
      db
        .from("trips")
        .select("id,owner_id,title,guest_draft_id")
        .eq("guest_draft_id", fixture.draftId),
    "guest import lookup",
  );
  assert.equal(imported.length, 1, "CN guest import did not create exactly one Trip.");
  const tripId = imported[0].id;
  assert.notEqual(imported[0].owner_id, "untrusted-client-owner");
  assert.ok(imported[0].owner_id, "CN guest import did not use the authenticated owner.");
  assert.equal(imported[0].title, fixture.title);

  await runCloudBaseSdkCall(
    () => db.rpc("import_guest_trip_v1", parameters),
    "guest import replay",
    { attempts: 1, timeoutMilliseconds: 30_000 },
  );
  const replayed = await controlledData(
    () => db.from("trips").select("id").eq("guest_draft_id", fixture.draftId),
    "guest import replay lookup",
  );
  assert.deepEqual(replayed, [{ id: tripId }], "CN guest import replay duplicated the Trip.");

  // The CloudBase Node adapter shares one authenticated transport per client.
  // Keep the evidence reads sequential so retries cannot race that transport.
  const variants = await controlledData(
    () => db.from("route_variants").select("id,name").eq("trip_id", tripId),
    "guest variant evidence",
  );
  const days = await controlledData(
    () => db.from("trip_days").select("id,title,notes").eq("variant_id", fixture.variantId),
    "guest day evidence",
  );
  const items = await controlledData(
    () =>
      db
        .from("itinerary_items")
        .select("id,title,notes,price_amount,price_currency,place_id")
        .eq("trip_id", tripId)
        .order("sort_order"),
    "guest item evidence",
  );
  const places = await controlledData(
    () =>
      db
        .from("places")
        .select("id,source,provider_place_id,coordinate_system")
        .eq("trip_id", tripId),
    "guest place evidence",
  );
  const links = await controlledData(
    () => db.from("itinerary_item_links").select("id,label,url").eq("item_id", fixture.itemId),
    "guest link evidence",
  );
  assert.deepEqual(variants, [{ id: fixture.variantId, name: "Main plan" }]);
  assert.deepEqual(days, [{ id: fixture.dayId, notes: "Guest day note", title: "Arrival" }]);
  assert.deepEqual(
    items.map((item) => ({
      ...item,
      price_amount: item.price_amount === null ? null : Number(item.price_amount),
    })),
    [
      {
        id: fixture.itemId,
        notes: "Guest import fixture",
        place_id: fixture.placeId,
        price_amount: 42.5,
        price_currency: "CNY",
        title: `${runLabel} guest activity`,
      },
      {
        id: fixture.duplicateItemId,
        notes: "Repeated provider place fixture",
        place_id: fixture.placeId,
        price_amount: null,
        price_currency: null,
        title: `${runLabel} guest repeated activity`,
      },
    ],
  );
  assert.deepEqual(places, [
    {
      coordinate_system: "wgs84",
      id: fixture.placeId,
      provider_place_id: fixture.providerPlaceId,
      source: "amap",
    },
  ]);
  assert.deepEqual(links, [
    { id: fixture.linkId, label: "Details", url: "https://example.com/details" },
  ]);

  const anonymous = initializeLiveClient(config);
  const anonymousImport = await runCloudBaseSdkCall(
    () => anonymous.db.rpc("import_guest_trip_v1", parameters),
    "anonymous guest import denial",
    { attempts: 1, timeoutMilliseconds: 30_000 },
  );
  assert.ok(anonymousImport.error, "CN anonymous client invoked guest import.");
  return tripId;
}

async function waitForClickableElement(browser, elementExpression, label, timeoutMs = 30_000) {
  await waitFor(
    browser,
    `(() => {
      const element = (${elementExpression});
      if (!element || !element.getClientRects().length || element.disabled) return false;
      for (let node = element; node; node = node.parentElement) {
        if (node.getAnimations().some((animation) => ["pending", "running"].includes(animation.playState))) {
          return false;
        }
      }
      element.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
      const hit = document.elementFromPoint(x, y);
      return hit === element || element.contains(hit);
    })()`,
    label,
    timeoutMs,
  );
}

async function waitForReactHydration(browser, elementExpression, label) {
  await waitFor(
    browser,
    `(() => {
      const element = (${elementExpression});
      return Boolean(element) && Object.keys(element).some(
        (key) => key.startsWith("__reactFiber$") || key.startsWith("__reactProps$"),
      );
    })()`,
    label,
  );
}

async function clickElement(
  browser,
  elementExpression,
  label,
  button = "left",
  movePointer = false,
) {
  await waitForClickableElement(browser, elementExpression, label);
  return clickCloudbaseElement(browser, elementExpression, label, {
    evaluate,
    waitFor,
    button,
    movePointer,
  });
}

async function verifyMatrixContextMenus(browser) {
  const activity = `[...document.querySelectorAll('[data-cell="0-1"] [data-edit-item]')]
    .find((item) => item.getClientRects().length)`;
  await clickElement(browser, activity, "activity context menu", "right");
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent.trim() === "Copy item")`,
    "activity copy action on right click",
  );
  await clickButtonText(browser, "Copy item");
  await clickElement(
    browser,
    `document.querySelector('[data-cell="0-5"]')`,
    "meal cell context menu",
    "right",
  );
  await waitFor(
    browser,
    `["Delete cell", "Copy cell", "Paste", "Delete day", "Add day before", "Add day after"]
      .every((label) => [...document.querySelectorAll('[role="menuitem"]')]
        .some((item) => item.textContent.trim() === label))`,
    "cell context actions on right click",
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "rawKeyDown", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "keyUp", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await clickElement(browser, activity, "selected activity after context menu");
  await waitFor(
    browser,
    `(${activity})?.getAttribute('aria-pressed') === 'true'`,
    "selected activity",
  );
  await evaluate(browser, `(${activity})?.focus()`);
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "rawKeyDown", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "keyUp", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await waitFor(
    browser,
    `(${activity})?.getAttribute('aria-pressed') === 'false' &&
      document.activeElement?.getAttribute('data-cell') === '0-1' &&
      document.activeElement?.getAttribute('aria-selected') === 'true'`,
    "Escape returns item selection to its cell",
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "rawKeyDown", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "keyUp", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await waitFor(
    browser,
    `document.querySelector('[data-cell="0-1"]')?.getAttribute('aria-selected') === 'false'`,
    "Escape clears cell selection",
  );
}

async function verifyRapidPasteThenEdit(browser, tripId, variantId) {
  await evaluate(
    browser,
    `(() => {
      window.__rapidClipboardWrites = [];
      window.__rapidPasteSignals = [];
      const clipboard = navigator.clipboard;
      if (clipboard?.writeText) {
        const writeText = clipboard.writeText.bind(clipboard);
        clipboard.writeText = (value) => {
          window.__rapidClipboardWrites.push(value);
          return writeText(value);
        };
      }
      new MutationObserver(() => {
        const signals = [...document.querySelectorAll('[role="alert"], [role="status"]')]
          .map((item) => item.textContent.trim()).filter(Boolean);
        for (const signal of signals) {
          if (!window.__rapidPasteSignals.includes(signal)) window.__rapidPasteSignals.push(signal);
        }
      }).observe(document.body, { childList: true, subtree: true });
    })()`,
  );
  const dayCount = await evaluate(browser, `document.querySelectorAll('[data-cell$="-1"]').length`);
  await clickElement(
    browser,
    `document.querySelector('[data-cell="0-5"]')`,
    "day cell menu",
    "right",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')].find((item) =>
      item.textContent.trim() === 'Add day after' && item.getClientRects().length)`,
    "cell Add day after action",
    "left",
    true,
  );
  await waitFor(
    browser,
    `document.querySelectorAll('[data-cell$="-1"]').length === ${dayCount + 1}`,
    "new day persisted in the Matrix",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[data-cell="0-1"] [data-edit-item]')]
      .find((item) => item.getClientRects().length)`,
    "activity to copy after adding a day",
    "right",
  );
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')]
      .some((item) => item.textContent.trim() === 'Copy item' && item.getClientRects().length)`,
    "item Copy action after adding a day",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')].find((item) =>
      item.textContent.trim() === 'Copy item' && item.getClientRects().length)`,
    "item Copy action",
    "left",
    true,
  );
  await clickElement(
    browser,
    `document.querySelector('[data-cell="1-1"]')`,
    "new activity cell menu",
    "right",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')].find((item) =>
      item.textContent.trim() === 'Paste' && item.getClientRects().length)`,
    "cell Paste action",
    "left",
    true,
  );
  try {
    const result = await waitFor(
      browser,
      `(() => {
        const item = document.querySelector('[data-cell="1-1"] [data-item-row]');
        const saved = item && /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(item.dataset.itemRow ?? '') &&
          ![...document.querySelectorAll('[role="status"]')]
            .some((status) => status.textContent.includes('Updating selected cells'));
        const error = [...document.querySelectorAll('[role="alert"]')]
          .map((alert) => alert.textContent.trim()).find(Boolean);
        return saved ? { saved: true } : error ? { error } : null;
      })()`,
      "persisted pasted activity or paste error",
      30_000,
    );
    assert.equal(result.saved, true, `Paste failed: ${JSON.stringify(result)}`);
  } catch (error) {
    let persisted;
    try {
      const config = loadLiveConfig();
      const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);
      const items = await controlledData(
        () => db.from("itinerary_items").select("id,day_id,variant_id").eq("trip_id", tripId),
        "rapid paste item snapshot",
      );
      const days = await controlledData(
        () =>
          db
            .from("trip_days")
            .select("id,day_number,items_version,variant_id")
            .in("variant_id", [...new Set(items.map((item) => item.variant_id))]),
        "rapid paste day snapshot",
      );
      persisted = days.slice(0, 6).map((day) => ({
        dayNumber: day.day_number,
        variantId: day.variant_id,
        itemsVersion: day.items_version,
        itemIds: items.filter((item) => item.day_id === day.id).map((item) => item.id),
      }));
    } catch (lookupError) {
      persisted = lookupError instanceof Error ? lookupError.message : String(lookupError);
    }
    const diagnostic = await evaluate(
      browser,
      `({
        selected: [...document.querySelectorAll('[data-cell][aria-selected="true"]')]
          .map((cell) => cell.dataset.cell).slice(0, 4),
        dayOneItems: [...document.querySelectorAll('[data-cell="0-1"] [data-item-row]')]
          .map((item) => item.dataset.itemRow).slice(0, 4),
        dayTwoItems: [...document.querySelectorAll('[data-cell="1-1"] [data-item-row]')]
          .map((item) => item.dataset.itemRow).slice(0, 4),
        notices: [...document.querySelectorAll('[role="alert"], [role="status"]')]
          .map((item) => item.textContent.trim().slice(0, 180)).filter(Boolean).slice(0, 4),
        clipboardWrites: (window.__rapidClipboardWrites ?? []).map((value) => {
          try {
            const parsed = JSON.parse(value);
            return { kind: parsed.kind, itemId: parsed.itemId, cells: parsed.cells?.length };
          } catch { return { kind: 'other' }; }
        }),
        signals: (window.__rapidPasteSignals ?? []).slice(-6),
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; paste state: ${JSON.stringify(diagnostic)}; persisted: ${JSON.stringify(persisted)}`,
    );
  }
  await openSavedItemEditor(browser, "1-1");
  const editedTitle = `${runLabel} rapid pasted activity`;
  await setInputValue(browser, 'input[id^="item-title-"]', editedTitle);
  await saveOpenItemEditor(browser, "rapid pasted activity");
  await waitFor(
    browser,
    `document.querySelector('[data-cell="1-1"]')?.textContent.includes(${JSON.stringify(editedTitle)})`,
    "pasted activity edited without a reload",
  );
  await clickElement(
    browser,
    `document.querySelector('[data-cell="1-5"]')`,
    "new day menu",
    "right",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')].find((item) =>
      item.textContent.trim() === 'Delete day' && item.getClientRects().length)`,
    "cell Delete day action",
    "left",
    true,
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('[role="alertdialog"]'))`,
    "delete new day",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="alertdialog"] button')].find((button) =>
      /Remove day|删除当天/.test(button.textContent.trim()))`,
    "confirm new day deletion",
  );
  await waitFor(
    browser,
    `document.querySelectorAll('[data-cell$="-1"]').length === ${dayCount} &&
      ![...document.querySelectorAll('[data-item-row]')]
        .some((item) => item.textContent.includes(${JSON.stringify(editedTitle)}))`,
    "new day and pasted activity removed",
  );
  await waitForTripOutbox(browser, tripId, {
    evaluate,
    waitFor,
    domains: [variantId],
    label: "rapid copied activity edit and day deletion confirmed",
  });
}

async function pressElement(browser, elementExpression, label) {
  await pressCloudbaseElement(browser, elementExpression, label, { waitFor });
}

async function clickButtonText(browser, text) {
  await clickElement(
    browser,
    `(() => {
      const expected = ${JSON.stringify(text)};
      return [...document.querySelectorAll('button,[role="menuitem"],a')].find(
        (candidate) => candidate.textContent.trim() === expected && !candidate.disabled && candidate.getClientRects().length,
      );
    })()`,
    `Button ${text}`,
  );
}

async function setInputValue(browser, selector, value) {
  const changed = await evaluate(
    browser,
    `(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      if (!(input instanceof HTMLInputElement) || !input.getClientRects().length) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`,
  );
  assert.equal(changed, true, `${selector} was not available.`);
}

async function readBoundedAmapSuggestionDiagnostic(browser) {
  try {
    return await evaluate(
      browser,
      `(() => {
        const serviceRequests = performance.getEntriesByType("resource")
          .flatMap((entry) => {
            try {
              const url = new URL(entry.name);
              if (
                !url.pathname.startsWith("/_AMapService/") &&
                url.pathname !== "/api/maps/amap/places"
              ) return [];
              return [{
                path: url.pathname,
                status: Number.isInteger(entry.responseStatus) ? entry.responseStatus : 0,
              }];
            } catch {
              return [];
            }
          });
        return {
          amapLoaded: Boolean(window.AMap),
          serviceRequestCount: serviceRequests.length,
          serviceRequests: serviceRequests.slice(-5),
        };
      })()`,
    );
  } catch {
    return { category: "diagnostic-unavailable" };
  }
}

async function readBoundedActivitySaveDiagnostic(browser) {
  try {
    return await evaluate(
      browser,
      `(() => ({
        alerts: [...document.querySelectorAll('[role="alert"]')]
          .filter((element) => element.getClientRects().length)
          .map((element) => element.textContent?.trim().slice(0, 160))
          .filter(Boolean)
          .slice(-3),
        dialogButtons: [...document.querySelectorAll('[role="dialog"] button')]
          .filter((button) => button.getClientRects().length)
          .map((button) => ({
            disabled: button.disabled,
            text: button.textContent?.trim().slice(0, 80),
          }))
          .slice(-8),
        path: location.pathname,
      }))()`,
    );
  } catch {
    return { category: "diagnostic-unavailable" };
  }
}

async function addAmapActivityThroughUi(browser, query, expectedCount) {
  const addActivityExpression = `[...document.querySelectorAll('[data-cell="0-1"] [data-add-item]')].find((button) =>
      button.getClientRects().length && !button.disabled &&
      getComputedStyle(button).pointerEvents !== "none"
    )`;
  try {
    await waitFor(
      browser,
      `Boolean(${addActivityExpression})`,
      "hydrated Add activity control",
      45_000,
    );
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({
        addItemCount: document.querySelectorAll('[data-add-item]').length,
        activityAddItemCount: document.querySelectorAll('[data-cell="0-1"] [data-add-item]').length,
        body: document.body.innerText.slice(0, 1200),
        dialogOpen: Boolean(document.querySelector('[role="dialog"]')),
        matrixReady: Boolean(document.querySelector('[data-i18n-aria-label="Editable trip planning matrix"]')),
        path: location.pathname,
        selectedCellCount: document.querySelectorAll('[role="gridcell"][aria-selected="true"]').length,
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; bounded planner diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
  await waitForReactHydration(browser, addActivityExpression, "Add activity React hydration");
  await clickElement(browser, addActivityExpression, "Add activity");
  const placeSelector = 'input[aria-label="Place or activity name"]';
  try {
    await waitFor(
      browser,
      `(() => {
      const input = document.querySelector(${JSON.stringify(placeSelector)});
      return input instanceof HTMLInputElement && !input.disabled;
    })()`,
      "activity place search",
      45_000,
    );
  } catch (error) {
    const activity = await readBoundedActivitySaveDiagnostic(browser);
    const pointer = await evaluate(browser, "window.__phase3LastClick ?? {}").catch(() => ({}));
    throw new Error(
      `${error.message}; activity opening diagnostic: ${JSON.stringify({ activity, pointer })}`,
      { cause: error },
    );
  }
  await setInputValue(browser, placeSelector, query);
  try {
    await waitFor(
      browser,
      `Boolean([...document.querySelectorAll('li[role="option"]')].find((option) => option.getClientRects().length))`,
      `AMap suggestions for ${query}`,
      45_000,
    );
  } catch (error) {
    const diagnostic = await readBoundedAmapSuggestionDiagnostic(browser);
    const visibleError = await evaluate(
      browser,
      `document.querySelector('[role="alert"]')?.textContent?.trim().slice(0, 160) ?? ""`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; bounded AMap diagnostic: ${JSON.stringify(
        {
          browser: browser.cdp.diagnostics
            .filter((entry) => entry.method === "Network.responseReceived")
            .slice(-5),
          diagnostic,
          visibleError,
        },
      )}`,
    );
  }
  const visibleSuggestion =
    `[...document.querySelectorAll('li[role="option"]')]` +
    `.find((option) => option.getClientRects().length)`;
  let resolutionDiagnostic;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) {
      await setInputValue(browser, placeSelector, "");
      await setInputValue(browser, placeSelector, query);
      await waitFor(
        browser,
        `Boolean(${visibleSuggestion})`,
        `retried AMap suggestions for ${query}`,
        20_000,
      );
    }
    await clickElement(browser, visibleSuggestion, `AMap suggestion for ${query}`);
    try {
      await waitFor(
        browser,
        "Boolean(document.querySelector('button[aria-label=\"Clear map place\"]'))",
        `resolved AMap POI for ${query}`,
        12_000,
      );
      resolutionDiagnostic = undefined;
      break;
    } catch {
      resolutionDiagnostic = {
        attempt,
        browser: browser.cdp.diagnostics
          .filter((entry) => entry.method === "Network.responseReceived")
          .slice(-5),
        place: await readBoundedAmapSuggestionDiagnostic(browser),
      };
    }
  }
  if (resolutionDiagnostic) {
    throw new Error(
      `Timed out waiting for resolved AMap POI for ${query}; bounded retry diagnostic: ${JSON.stringify(
        resolutionDiagnostic,
      )}`,
    );
  }
  const title = await evaluate(
    browser,
    `document.querySelector('input[id^="item-title-"]')?.value?.trim()`,
  );
  assert.ok(title, `AMap selection for ${query} did not populate the activity name.`);

  const action = await evaluate(
    browser,
    `(() => [...document.querySelectorAll('[role="dialog"] button')]
      .find((button) => ["Confirm order", "Save"].includes(button.textContent.trim()) && !button.disabled)
      ?.textContent.trim())()`,
  );
  assert.ok(action, `The activity editor for ${query} was not saveable.`);
  if (action === "Confirm order") {
    await clickButtonText(browser, action);
    await waitFor(
      browser,
      `[...document.querySelectorAll('[role="dialog"] button')]
        .some((button) => button.textContent.trim() === "Save" && !button.disabled)`,
      "activity order confirmation",
    );
  }
  try {
    await saveOpenItemEditor(browser, "activity");
  } catch (error) {
    const diagnostic = await readBoundedActivitySaveDiagnostic(browser);
    throw new Error(
      `${error instanceof Error ? error.message : error}; bounded activity-save diagnostic: ${JSON.stringify(
        diagnostic,
      )}`,
    );
  }
  await waitFor(
    browser,
    `document.querySelectorAll('[data-edit-item]').length >= ${expectedCount}`,
    `saved activity ${expectedCount}`,
    45_000,
  );
  return title;
}

async function calculateAmapRouteThroughUi(browser, tripId, variantId) {
  const selectedPlaceOpen = await evaluate(
    browser,
    `Boolean(document.querySelector('button[aria-label="Close place details"]'))`,
  );
  if (selectedPlaceOpen) {
    await clickElement(
      browser,
      `document.querySelector('button[aria-label="Close place details"]')`,
      "close selected place details",
    );
    await waitFor(
      browser,
      `Boolean(document.querySelector('button[aria-label="Open map details"]'))`,
      "reopen day route panel control",
    );
    await clickElement(
      browser,
      `document.querySelector('button[aria-label="Open map details"]')`,
      "reopen day route panel",
    );
  }
  try {
    await waitFor(
      browser,
      "Boolean(document.querySelector('button[aria-label=\"Compute route\"]'))",
      "compute day route control",
    );
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({
        controls: [...document.querySelectorAll('button[aria-label]')]
          .filter((button) => button.getClientRects().length)
          .map((button) => button.getAttribute('aria-label'))
          .filter((label) => label?.toLowerCase().includes('route') || label?.toLowerCase().includes('map'))
          .slice(-12),
        mapMarkerCount: Number(document.querySelector('[data-amap-marker-count]')?.dataset.amapMarkerCount ?? -1),
        path: location.pathname,
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; bounded route-control diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
  await clickElement(
    browser,
    `document.querySelector('button[aria-label="Compute route"]')`,
    "Compute route with all eligible stops",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('button[aria-label="Edit route"]')) &&
      !document.querySelector('button[aria-label="Compute route"]') &&
      Number(document.querySelector('[data-amap-line-count]')?.dataset.amapLineCount) > 0`,
    "computed route replaces Compute with Edit",
    60_000,
  );
  await waitForTripOutbox(browser, tripId, {
    evaluate,
    waitFor,
    domains: [variantId],
    label: "initial real AMap route confirmed",
  });
  const initialRoute = await loadPersistedAmapEvidence(tripId);
  assert.ok(
    initialRoute.items.every((item) => initialRoute.stops.some((stop) => stop.item_id === item.id)),
    "The default route should include every saved activity.",
  );
  await clickElement(
    browser,
    `document.querySelector('button[aria-label="Edit route"]')`,
    "Edit computed route",
  );
  await waitFor(
    browser,
    `[...document.querySelectorAll('button')].some((button) =>
      button.textContent.trim() === "Save & calculate" && !button.disabled
    )`,
    "save and calculate AMap route",
  );
  const routeLegCount = await evaluate(
    browser,
    `document.querySelectorAll('button[aria-label^="Travel mode for leg"]').length`,
  );
  for (let index = 0; index < routeLegCount; index += 1) {
    await clickElement(
      browser,
      `document.querySelector('button[aria-label="Travel mode for leg ${index + 1}"]')`,
      `travel mode for AMap leg ${index + 1}`,
    );
    await waitFor(
      browser,
      `[...document.querySelectorAll('[role="option"]')].some((option) =>
        ["Drive", "Driving", "驾车"].includes(option.textContent.trim()) && option.getClientRects().length
      )`,
      `driving option for AMap leg ${index + 1}`,
    );
    await clickElement(
      browser,
      `[...document.querySelectorAll('[role="option"]')].find((option) =>
        ["Drive", "Driving", "驾车"].includes(option.textContent.trim()) && option.getClientRects().length
      )`,
      `Driving for AMap leg ${index + 1}`,
    );
  }
  await clickButtonText(browser, "Save & calculate");
  try {
    await waitFor(
      browser,
      `!document.querySelector('[data-i18n-aria-label="Edit Route A"]') &&
        Number(document.querySelector('[data-amap-line-count]')?.dataset.amapLineCount) > 0`,
      "calculated AMap route",
      60_000,
    );
  } catch (error) {
    const browserDiagnostic = await evaluate(
      browser,
      `({
        alerts: [...document.querySelectorAll('[role="alert"]')]
          .filter((element) => element.getClientRects().length)
          .map((element) => element.textContent?.trim().slice(0, 160))
          .filter(Boolean)
          .slice(-3),
        editorOpen: Boolean(document.querySelector('[data-i18n-aria-label="Edit Route A"]')),
        lineCount: Number(document.querySelector('[data-amap-line-count]')?.dataset.amapLineCount ?? -1),
        saveAction: (() => {
          const button = [...document.querySelectorAll('button')]
            .find((candidate) => ['Save & calculate', 'Saving…'].includes(candidate.textContent.trim()));
          return button ? { disabled: button.disabled, text: button.textContent.trim() } : null;
        })(),
      })`,
    );
    const persisted = await loadPersistedAmapEvidence(tripId);
    const persistedDiagnostic = {
      calculationCount: persisted.calculations.length,
      legCounts: persisted.calculations.map(({ calculated_legs: legs }) =>
        Array.isArray(legs) ? legs.length : 0,
      ),
    };
    throw new Error(
      `${error instanceof Error ? error.message : error}; bounded route-calculation diagnostic: ${JSON.stringify(
        { browser: browserDiagnostic, persisted: persistedDiagnostic },
      )}`,
    );
  }
  await waitForTripOutbox(browser, tripId, {
    evaluate,
    waitFor,
    domains: [variantId],
    label: "edited real AMap driving route confirmed",
  });
}

async function verifyAddedActivityRefreshesAmapRoute(browser, tripId, previousEvidence, variantId) {
  await addAmapActivityThroughUi(browser, "上海人民广场", 4);
  const selectedPlaceOpen = await evaluate(
    browser,
    `Boolean(document.querySelector('button[aria-label="Close place details"]'))`,
  );
  if (selectedPlaceOpen) {
    await clickElement(
      browser,
      `document.querySelector('button[aria-label="Close place details"]')`,
      "close newly-added route place details",
    );
  }
  await waitFor(
    browser,
    `Boolean(document.querySelector('button[aria-label="Compute route"]')) &&
      !document.querySelector('button[aria-label="Edit route"]') &&
      ![...document.querySelectorAll('[role="alert"]')].some((alert) =>
        alert.getClientRects().length && alert.textContent.trim())`,
    "route refresh control after adding an activity",
    45_000,
  );
  await waitForTripOutbox(browser, tripId, {
    evaluate,
    waitFor,
    domains: [variantId],
    label: "new route activity confirmed",
  });
  const pendingEvidence = await loadPersistedAmapEvidence(tripId);
  assert.equal(pendingEvidence.items.length, 4);
  assert.equal(
    pendingEvidence.stops.length,
    previousEvidence.stops.length,
    "The new activity should remain a straight-line preview until the user updates the route.",
  );
  await clickElement(
    browser,
    `document.querySelector('button[aria-label="Compute route"]')`,
    "Compute route after adding an activity",
  );
  try {
    await waitFor(
      browser,
      `!document.querySelector('button[aria-label="Compute route"]') &&
        Boolean(document.querySelector('button[aria-label="Edit route"]')) &&
        Number(document.querySelector('[data-amap-line-count]')?.dataset.amapLineCount) > 0`,
      "updated AMap route after adding an activity",
      60_000,
    );
  } catch (error) {
    const browserDiagnostic = await evaluate(
      browser,
      `({
        alerts: [...document.querySelectorAll('[role="alert"]')]
          .filter((element) => element.getClientRects().length)
          .map((element) => element.textContent?.trim().slice(0, 200))
          .filter(Boolean)
          .slice(-3),
        lineCount: Number(document.querySelector('[data-amap-line-count]')?.dataset.amapLineCount ?? -1),
        updateAction: (() => {
          const button = document.querySelector('button[aria-label="Compute route"]');
          return button ? {
            disabled: button.disabled,
            label: button.getAttribute('aria-label'),
            text: button.textContent.trim(),
          } : null;
        })(),
      })`,
    );
    const persisted = await loadPersistedAmapEvidence(tripId);
    throw new Error(
      `${error instanceof Error ? error.message : error}; bounded route-refresh diagnostic: ${JSON.stringify(
        {
          browser: browserDiagnostic,
          persisted: {
            calculationCount: persisted.calculations.length,
            itemCount: persisted.items.length,
            legCounts: persisted.calculations.map(({ calculated_legs: legs }) =>
              Array.isArray(legs) ? legs.length : 0,
            ),
            stopCount: persisted.stops.length,
          },
        },
      )}`,
    );
  }
  await waitForTripOutbox(browser, tripId, {
    evaluate,
    waitFor,
    domains: [variantId],
    label: "updated AMap route with added activity confirmed",
  });
  const refreshed = await loadPersistedAmapEvidence(tripId);
  assert.equal(refreshed.stops.length, previousEvidence.stops.length + 1);
  assert.ok(
    refreshed.items.every((item) => refreshed.stops.some((stop) => stop.item_id === item.id)),
    "The refreshed route did not include every saved activity.",
  );
  assert.equal(
    refreshed.calculations[0]?.calculated_legs?.length,
    refreshed.stops.length - 1,
    "The refreshed route calculation did not cover every adjacent stop.",
  );
}

async function verifyDeletedActivityLeavesMapAndRoute(browser, tripId, variantId) {
  const before = await evaluate(
    browser,
    `({
      itemCount: document.querySelectorAll('[data-cell="0-1"] [data-edit-item]').length,
      markerCount: Number(document.querySelector('[data-amap-marker-count]')?.dataset.amapMarkerCount ?? -1),
    })`,
  );
  assert.ok(before.itemCount >= 3, "The deletion regression needs three saved activities.");
  assert.ok(before.markerCount >= 3, "The deletion regression needs mapped activities.");
  const rowExpression = `[...document.querySelectorAll('[data-cell="0-1"] [data-edit-item]')]
    .find((item) => item.getClientRects().length)`;
  await clickElement(
    browser,
    `(${rowExpression})?.parentElement?.querySelector('button[aria-label^="Actions for"]')`,
    "activity actions before delete",
  );
  await clickButtonText(browser, "Delete item");
  await waitFor(
    browser,
    `document.querySelectorAll('[data-cell="0-1"] [data-edit-item]').length === ${before.itemCount - 1} &&
      Number(document.querySelector('[data-amap-marker-count]')?.dataset.amapMarkerCount) < ${before.markerCount}`,
    "deleted activity removed from Matrix and map",
    60_000,
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button[aria-label="Show the selected day"]')]
      .find((button) => button.getClientRects().length)`,
    "reopen selected day route after activity delete",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('button[aria-label="Compute route"]')) &&
      !document.querySelector('button[aria-label="Edit route"]') &&
      ![...document.querySelectorAll('[role="alert"]')].some((alert) =>
        alert.getClientRects().length && alert.textContent.trim())`,
    "deleted activity invalidates the route without a warning",
  );
  await clickElement(
    browser,
    `document.querySelector('button[aria-label="Compute route"]')`,
    "Compute route after activity delete",
  );
  await waitFor(
    browser,
    `[...document.querySelectorAll('button')].some((button) =>
      button.getAttribute("aria-label") === "Edit route" &&
      button.getClientRects().length
    )`,
    "route recovery control after activity delete",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('button')].find((button) =>
      button.getAttribute("aria-label") === "Edit route" &&
      button.getClientRects().length
    )`,
    "edit or recreate route after activity delete",
  );
  await waitFor(
    browser,
    `Boolean(document.querySelector('[data-i18n-aria-label="Edit Route A"]')) &&
      !document.querySelector('[data-i18n-aria-label="Edit Route A"]')?.innerText.includes("Deleted item")`,
    "route draft without deleted activity",
  );
  await clickButtonText(browser, "Save & calculate");
  const observedAlerts = new Set();
  const routeDeadline = Date.now() + 60_000;
  let diagnostic;
  while (Date.now() < routeDeadline) {
    diagnostic = await evaluate(
      browser,
      `({
        alerts: [...document.querySelectorAll('[role="alert"]')]
          .filter((element) => element.getClientRects().length)
          .map((element) => element.textContent?.trim().slice(0, 160))
          .filter(Boolean)
          .slice(-3),
        editorOpen: Boolean(document.querySelector('[data-i18n-aria-label="Edit Route A"]')),
        lineCount: Number(document.querySelector('[data-amap-line-count]')?.dataset.amapLineCount ?? -1),
        saveAction: (() => {
          const button = [...document.querySelectorAll('button')]
            .find((candidate) => ['Save & calculate', 'Saving…'].includes(candidate.textContent.trim()));
          return button ? { disabled: button.disabled, text: button.textContent.trim() } : null;
        })(),
        complete: !document.querySelector('[data-i18n-aria-label="Edit Route A"]') &&
          Number(document.querySelector('[data-amap-line-count]')?.dataset.amapLineCount) > 0,
      })`,
    );
    diagnostic.alerts.forEach((message) => observedAlerts.add(message));
    if (diagnostic.complete) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!diagnostic?.complete)
    throw new Error(
      `Timed out waiting for route recalculated after activity delete; bounded route-recalculation diagnostic: ${JSON.stringify({ ...diagnostic, observedAlerts: [...observedAlerts].slice(-3) })}`,
    );
  await waitForTripOutbox(browser, tripId, {
    evaluate,
    waitFor,
    domains: [variantId],
    label: "deleted activity and AMap recalculation confirmed",
  });
  const persisted = await loadPersistedAmapEvidence(tripId);
  assert.equal(persisted.items.length, before.itemCount - 1);
  assert.equal(persisted.calculations.length, 1);
  assert.equal(persisted.stops.length, persisted.items.length);
  assert.ok(
    persisted.stops.every((stop) => persisted.items.some((item) => item.id === stop.item_id)),
    "The recalculated route retained a deleted activity.",
  );
  assert.equal(persisted.calculations[0]?.calculated_legs?.length, persisted.stops.length - 1);
}

async function generateLongImageThroughUi(browser) {
  const advancedSettings = `[...document.querySelectorAll('.public-share-settings-dialog[data-state="open"] summary')]
    .find((summary) => summary.textContent.trim() === "Advanced settings" && summary.getClientRects().length)`;
  const alreadyOpen = await evaluate(
    browser,
    `Boolean((${advancedSettings})?.closest('details')?.open)`,
  );
  if (!alreadyOpen) await clickElement(browser, advancedSettings, "Advanced share settings");
  await waitFor(
    browser,
    `Boolean((${advancedSettings})?.closest('details')?.open)`,
    "open Advanced share settings",
    10_000,
  );
  let imageActionVisible;
  try {
    imageActionVisible = await waitFor(
      browser,
      `(async () => {
        const dialog = [...document.querySelectorAll('.public-share-settings-dialog[data-state="open"]')]
          .find((candidate) => candidate.getClientRects().length);
        const button = [...(dialog?.querySelectorAll('button') ?? [])]
          .find((candidate) =>
            candidate.textContent.trim() === "Save trip image" && candidate.getClientRects().length
          );
        const scroller = button?.closest('.overflow-y-auto');
        if (!button || !scroller || scroller.clientHeight < button.offsetHeight) return false;
        const current = button.getBoundingClientRect();
        const boundary = scroller.getBoundingClientRect();
        const centeredTop =
          scroller.scrollTop + current.top - boundary.top -
          (scroller.clientHeight - current.height) / 2;
        scroller.scrollTop = Math.max(
          0,
          Math.min(centeredTop, scroller.scrollHeight - scroller.clientHeight),
        );
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const revealed = button.getBoundingClientRect();
        const settledBoundary = scroller.getBoundingClientRect();
        return revealed.top >= settledBoundary.top - 1 &&
          revealed.bottom <= settledBoundary.bottom + 1;
      })()`,
      "reachable Save trip image action",
      15_000,
    );
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `(() => {
        const dialog = [...document.querySelectorAll('.public-share-settings-dialog')]
          .find((candidate) => candidate.dataset.state === "open" && candidate.getClientRects().length);
        const button = [...(dialog?.querySelectorAll('button') ?? [])]
          .find((candidate) => candidate.textContent.trim() === "Save trip image");
        const scroller = button?.closest('.overflow-y-auto');
        return {
          buttonRect: button?.getBoundingClientRect().toJSON() ?? null,
          buttonVisible: Boolean(button?.getClientRects().length),
          detailsOpen: Boolean(button?.closest('details')?.open),
          dialogRect: dialog?.getBoundingClientRect().toJSON() ?? null,
          scroller: scroller ? {
            clientHeight: scroller.clientHeight,
            rect: scroller.getBoundingClientRect().toJSON(),
            scrollHeight: scroller.scrollHeight,
            scrollTop: scroller.scrollTop,
          } : null,
          viewport: { height: innerHeight, width: innerWidth },
        };
      })()`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; long-image action diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
  assert.equal(
    imageActionVisible,
    true,
    "Save trip image was not reachable in its dialog scroller.",
  );
  await clickButtonText(browser, "Save trip image");
  try {
    await waitFor(
      browser,
      `[...document.querySelectorAll('[role="dialog"] button')].some((button) =>
        ["Create image", "Create image & download"].some((label) =>
          button.textContent.includes(label)
        ) &&
        !button.disabled && button.getClientRects().length
      )`,
      "long image creation action",
      45_000,
    );
  } catch (error) {
    const diagnostic = await evaluate(
      browser,
      `({
        body: document.querySelector('[role="dialog"]')?.innerText.slice(0, 2_000),
        alerts: [...document.querySelectorAll('[role="dialog"] [role="alert"]')]
          .map((element) => element.textContent?.trim())
          .filter(Boolean),
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; long-image workspace diagnostic: ${JSON.stringify(diagnostic)}`,
    );
  }
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="dialog"] button')].find((button) =>
      ["Create image", "Create image & download"].some((label) =>
        button.textContent.includes(label)
      ) &&
      !button.disabled && button.getClientRects().length
    )`,
    "Create trip long image",
  );
  try {
    await waitFor(
      browser,
      `[...document.querySelectorAll('[role="dialog"] button')].some((button) =>
        ["Open image", "Download image"].includes(button.textContent.trim()) &&
        button.getClientRects().length
      )`,
      "generated trip long image",
      150_000,
    );
  } catch (error) {
    const imageJobs = await evaluate(
      browser,
      `new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ unavailable: true }), 2_000);
        const finish = (value) => { clearTimeout(timer); resolve(value); };
        const open = indexedDB.open('trip-planner-image-exports', 1);
        open.onerror = open.onblocked = () => finish({ unavailable: true });
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('jobs')) { db.close(); finish([]); return; }
          const read = db.transaction('jobs').objectStore('jobs').getAll();
          read.onerror = () => { db.close(); finish({ unavailable: true }); };
          read.onsuccess = () => {
            const jobs = read.result.filter((job) => job.scope?.[2] === location.pathname.split('/')[2])
              .slice(-1).map((job) => ({ finalizing: job.finalizing, versionId: job.prepared?.versionId,
                parts: job.parts?.slice(0, 20).map((part) => ({ uploaded: part.uploaded,
                  byteSize: part.metadata.byteSize, actualBytes: part.blob?.size,
                  storagePath: part.metadata.storagePath })) }));
            db.close(); finish(jobs);
          };
        };
      })`,
    ).catch(() => ({ unavailable: true }));
    const diagnostic = await evaluate(
      browser,
      `({
        body: document.querySelector('[role="dialog"]')?.innerText.slice(0, 2_000),
        storageRequests: performance.getEntriesByType('resource')
          .filter((entry) => entry.name.includes('/storages/'))
          .slice(-6)
          .map((entry) => ({ duration: Math.round(entry.duration), name: new URL(entry.name).pathname })),
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error}; long-image diagnostic: ${JSON.stringify({ ...diagnostic, imageJobs })}`,
    );
  }
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="dialog"] summary')]
      .find((summary) => summary.textContent.trim() === "Manage image link")`,
    "Manage generated image link",
  );
  await clickButtonText(browser, "Revoke image link…");
  await waitFor(
    browser,
    `Boolean(document.querySelector('[role="alertdialog"]'))`,
    "revoke image confirmation",
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('[role="alertdialog"] button')]
      .find((button) => button.textContent.trim() === "Revoke image link" && !button.disabled)`,
    "Revoke generated image link",
  );
  await waitFor(
    browser,
    `!document.querySelector('[role="alertdialog"]') &&
      [...document.querySelectorAll('[role="dialog"] button')].some((button) =>
        button.textContent.includes("Create image") && !button.disabled
      )`,
    "generated image storage cleanup",
    60_000,
  );
}

async function publishThroughUi(browser, tripId) {
  await openTripMenu(browser);
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')].some((item) =>
      item.textContent.trim() === "Share trip" && !item.disabled
    )`,
    "Share trip menu item",
  );
  await clickButtonText(browser, "Share trip");
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="dialog"] button')].some((button) =>
      button.textContent.trim() === "Create and publish" &&
      !button.disabled &&
      button.getClientRects().length
    )`,
    "share publish control",
  );
  const journalOption = `[...document.querySelectorAll('[role="option"]')].find((option) =>
    ["Journal", "手记"].includes(option.textContent.trim()) && option.getClientRects().length
  )`;
  let journalSelected = false;
  for (let attempt = 0; attempt < 3 && !journalSelected; attempt += 1) {
    await clickElement(browser, `document.querySelector("#public-share-template")`, "share style");
    try {
      await waitFor(browser, `Boolean(${journalOption})`, "Journal share style", 10_000);
      await clickElement(browser, journalOption, "Journal share style");
      await waitFor(
        browser,
        `["Journal", "手记"].includes(document.querySelector("#public-share-template")?.textContent.trim())`,
        "selected Journal share style",
        10_000,
      );
      journalSelected = true;
    } catch {
      const selectIsOpen = await evaluate(
        browser,
        `document.querySelector("#public-share-template")?.getAttribute("aria-expanded") === "true"`,
      );
      if (selectIsOpen) {
        await browser.cdp.send(
          "Input.dispatchKeyEvent",
          { code: "Escape", key: "Escape", type: "rawKeyDown", windowsVirtualKeyCode: 27 },
          browser.sessionId,
        );
        await browser.cdp.send(
          "Input.dispatchKeyEvent",
          { code: "Escape", key: "Escape", type: "keyUp", windowsVirtualKeyCode: 27 },
          browser.sessionId,
        );
      }
    }
  }
  assert.equal(journalSelected, true, "Journal share style could not be selected.");
  const activated = await evaluate(
    browser,
    `(() => {
      const button = [...document.querySelectorAll('[role="dialog"] button')].find((candidate) =>
        candidate.textContent.trim() === "Create and publish" &&
        !candidate.disabled &&
        candidate.getClientRects().length
      );
      if (!button) return false;
      button.click();
      return true;
    })()`,
  );
  assert.equal(activated, true, "Create and publish was not available.");
  try {
    await waitFor(
      browser,
      `[...document.querySelectorAll('[role="dialog"] button')].some((button) =>
        button.textContent.trim() === "Publishing…"
      ) ||
      Boolean(document.querySelector('[aria-label="Published shareable page"]')) ||
      Boolean(document.querySelector('[role="dialog"] [aria-live]'))`,
      "share publish activation",
      10_000,
    );
    await waitForTripOutbox(browser, tripId, {
      evaluate,
      waitFor,
      domains: ["sharing"],
      label: "share publishing confirmation",
    });
    await waitFor(
      browser,
      `Boolean(document.querySelector('[aria-label="Published shareable page"]')) ||
       [...document.querySelectorAll('[role="dialog"] [role="alert"]')].some((element) =>
         element.getClientRects().length && element.textContent?.trim()
       )`,
      "share publish result",
      60_000,
    );
    assert.equal(
      await evaluate(
        browser,
        `Boolean(document.querySelector('[aria-label="Published shareable page"]'))`,
      ),
      true,
      "The share publish action returned visible feedback without a published page.",
    );
  } catch (error) {
    const browserDiagnostic = await evaluate(
      browser,
      `({
        dialogOpen: Boolean(document.querySelector('[role="dialog"]')),
        liveMessages: [...document.querySelectorAll('[role="dialog"] [aria-live]')]
          .filter((element) => element.getClientRects().length)
          .map((element) => element.textContent?.trim().slice(0, 200))
          .filter(Boolean)
          .slice(-3),
        publishAction: (() => {
          const button = [...document.querySelectorAll('[role="dialog"] button')]
            .find((candidate) => ['Create and publish', 'Publishing…'].includes(candidate.textContent.trim()));
          return button ? { disabled: button.disabled, text: button.textContent.trim() } : null;
        })(),
      })`,
    );
    const persisted = await loadPersistedShareCount(tripId);
    throw new Error(
      `${error instanceof Error ? error.message : error}; bounded share-publish diagnostic: ${JSON.stringify(
        { browser: browserDiagnostic, persisted },
      )}`,
    );
  }
  const publicUrl = await evaluate(
    browser,
    `(() => {
      const panel = document.querySelector('[aria-label="Published shareable page"]');
      return [...panel.querySelectorAll('button')]
        .map((button) => button.textContent.trim())
        .find((text) => /^https?:\\/\\//.test(text));
    })()`,
  );
  assert.ok(publicUrl, "The published page URL was not rendered by the application UI.");
  const token = new URL(publicUrl).pathname.split("/").filter(Boolean).at(-1);
  assert.ok(token, "The application UI returned an invalid public page URL.");
  await verifyEditorItineraryExport({ browser, evaluate, waitFor, publicUrl });
  const openPage = await evaluate(
    browser,
    `(() => {
      const link = [...document.querySelectorAll('[role="dialog"] a')]
        .find((candidate) => candidate.textContent.trim() === "Open page");
      return link ? { href: link.href, target: link.target } : null;
    })()`,
  );
  assert.deepEqual(
    openPage,
    { href: publicUrl, target: "_blank" },
    "Open page must launch the unscrolled share URL in a new tab.",
  );
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 932, mobile: true, width: 430 },
    browser.sessionId,
  );
  assert.deepEqual(
    await evaluate(
      browser,
      `(() => {
        const dialog = document.querySelector('.public-share-settings-dialog');
        return {
          handleVisible: Boolean(dialog?.querySelector('[data-pull-up-handle]')?.getClientRects().length),
          topRightCloseVisible: Boolean(dialog?.querySelector('[data-dialog-close]')?.getClientRects().length),
        };
      })()`,
    ),
    { handleVisible: true, topRightCloseVisible: false },
    "Mobile Share settings must use the pull-up handle without a second top-right X.",
  );
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
  await generateLongImageThroughUi(browser);
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 844, mobile: true, width: 390 },
    browser.sessionId,
  );
  const returnedDrag = await exerciseSharePanelDrag(browser, false);
  assert.ok(
    Math.abs(returnedDrag.during - returnedDrag.distance) <= 2,
    `390px pull-up panel did not follow the finger: ${JSON.stringify(returnedDrag)}`,
  );
  assert.equal(returnedDrag.close, false, "a paused short drag closed the panel");
  assert.equal(
    returnedDrag.panelReturned && returnedDrag.overlayReturned,
    true,
    "390px pull-up panel did not settle with its overlay",
  );
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 932, mobile: true, width: 430 },
    browser.sessionId,
  );
  const closedDrag = await exerciseSharePanelDrag(browser, true);
  assert.ok(
    Math.abs(closedDrag.during - closedDrag.distance) <= 2,
    `430px pull-up panel did not follow the finger: ${JSON.stringify(closedDrag)}`,
  );
  assert.equal(closedDrag.close, true, "a downward sheet drag did not close the dialog");
  assert.ok(
    closedDrag.maxOpacity <= closedDrag.opacityAtRelease + 0.08,
    `the backdrop darkened again while the panel closed: ${JSON.stringify(closedDrag)}`,
  );
  await waitFor(browser, "!document.querySelector('[role=\"dialog\"]')", "share dialog close");
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
  return token;
}

async function openTripMenu(browser) {
  const surfaceExpression = `document.querySelector('[role="menu"]') ??
    [...document.querySelectorAll('[role="dialog"]')]
      .find((dialog) => dialog.textContent.includes("More actions"))`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await clickElement(
        browser,
        `[...document.querySelectorAll('button[data-i18n-aria-label="Trip menu"]')]
          .find((candidate) => candidate.getClientRects().length && !candidate.disabled)`,
        "Trip menu",
      );
      await waitForClickableElement(browser, surfaceExpression, "Trip menu", 2_000);
      return;
    } catch {
      // React may still be hydrating after the streamed planner first appears.
    }
  }
  const diagnostics = await evaluate(
    browser,
    `({
      body: document.body.innerText.slice(0, 1200),
      dialogs: [...document.querySelectorAll('[role="dialog"]')].map((node) => node.textContent.trim().slice(0, 200)),
      menus: [...document.querySelectorAll('[role="menu"]')].length,
      nextError: Boolean(document.querySelector('[data-nextjs-dialog]')),
      resources: performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/_next/')).slice(-20).map((entry) => ({
        duration: Math.round(entry.duration),
        name: entry.name.split('/').slice(-2).join('/'),
        size: entry.transferSize,
      })),
      triggers: [...document.querySelectorAll('button[data-i18n-aria-label="Trip menu"]')].map((button) => ({
        expanded: button.getAttribute('aria-expanded'),
        rects: button.getClientRects().length,
        state: button.getAttribute('data-state'),
      })),
    })`,
  );
  throw new Error(
    `Trip menu did not open after hydration: ${JSON.stringify({
      ...diagnostics,
      cdp: browser.cdp.diagnostics,
    })}`,
  );
}

async function closePlannerEditor(browser, label) {
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "rawKeyDown", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "Escape", key: "Escape", type: "keyUp", windowsVirtualKeyCode: 27 },
    browser.sessionId,
  );
  await waitFor(browser, `!document.querySelector('[data-editor-kind]')`, `${label} close`);
}

async function verifyAuthenticatedLandingGuestBoundary(browser) {
  const identityLabel = browserSessionIdentityLabel(userA);
  const guestKeys = [
    "trip-planner:guest-trip:global:active",
    "trip-planner:guest-trip:global:intent",
    "trip-planner:guest-trip:global:imported",
    "trip-planner:guest-trip:cn:active",
    "trip-planner:guest-trip:cn:intent",
    "trip-planner:guest-trip:cn:imported",
  ];
  await evaluate(
    browser,
    `Object.entries(${JSON.stringify(authenticatedGuestStorageFixture())}).forEach(([key,value]) => localStorage.setItem(key,value)); true`,
  );
  await navigate(browser, "/guest?claim=1");
  await waitFor(
    browser,
    `location.pathname === '/trips' &&
      ${JSON.stringify(guestKeys)}.every((key) => localStorage.getItem(key) === null)`,
    "CN authenticated guest redirect and storage cleanup",
  );
  await verifyUnconfirmedGuestPreservation({
    evaluate: (expression) => evaluate(browser, expression),
    visit: () => navigate(browser, "/guest?claim=1"),
    waitFor: (expression, label) => waitFor(browser, expression, label),
  });
  await navigate(browser, "/");
  await waitFor(
    browser,
    `[...document.querySelectorAll('a')].some((link) =>
      link.getClientRects().length && new URL(link.href).pathname === '/account' &&
      link.textContent.includes(${JSON.stringify(identityLabel)}))`,
    "CN authenticated landing account link",
  );
  const landingLinks = await evaluate(
    browser,
    `(() => {
      const visible = [...document.querySelectorAll('a')].filter((link) => link.getClientRects().length);
      return {
        hasSignIn: visible.some((link) => link.textContent.trim() === 'Sign in'),
        startPaths: visible.filter((link) => link.textContent.trim() === 'Start planning')
          .map((link) => new URL(link.href).pathname),
      };
    })()`,
  );
  assert.equal(landingLinks.hasSignIn, false);
  assert.ok(landingLinks.startPaths.length > 0);
  assert.deepEqual([...new Set(landingLinks.startPaths)], ["/trips"]);
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 844, mobile: true, width: 390 },
    browser.sessionId,
  );
  const mobileLanding = await evaluate(
    browser,
    `(() => {
      const account = [...document.querySelectorAll('a')].find((link) =>
        new URL(link.href).pathname === '/account' && link.textContent.includes(${JSON.stringify(identityLabel)}));
      return {
        accountVisible: Boolean(account?.getClientRects().length),
        documentFits: document.documentElement.scrollWidth <= innerWidth,
      };
    })()`,
  );
  assert.deepEqual(mobileLanding, { accountVisible: true, documentFits: true });
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
  await clickElement(
    browser,
    `[...document.querySelectorAll('a')].find((link) =>
      link.getClientRects().length && link.textContent.trim() === 'Start planning')`,
    "CN authenticated Start planning",
  );
  await waitFor(browser, `location.pathname === '/trips'`, "CN Start planning destination");
}

async function verifyPeopleHistoryAndPlannerLogout(browser, tripId) {
  await openTripMenu(browser);
  const menuText = await evaluate(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent.trim())`,
  );
  assert.ok(menuText.includes("Invite"), "Invite is not a separate CN Trip menu item.");
  assert.ok(menuText.includes("History"), "History is not available from the CN Trip menu.");
  await clickButtonText(browser, "Invite");
  await waitFor(
    browser,
    `document.querySelector('[data-editor-kind="trip-people"]')?.innerText.includes(${JSON.stringify(userA)})`,
    "CN People account identity",
  );
  const peopleEditor = await evaluate(
    browser,
    `(() => {
      const editor = document.querySelector('[data-editor-kind="trip-people"]');
      return {
        hasIdentifierInput: Boolean(editor?.querySelector('#trip-person-identifier')),
        hasSharedEditorScroller: Boolean(editor?.querySelector('[data-planner-editor-scroll]')),
        text: editor?.innerText ?? '',
      };
    })()`,
  );
  assert.equal(peopleEditor.hasIdentifierInput, true);
  assert.equal(peopleEditor.hasSharedEditorScroller, true);
  assert.equal(peopleEditor.text.includes("Traveler"), false);
  for (const { height, width } of [
    { height: 844, width: 390 },
    { height: 932, width: 430 },
  ]) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 2, height, mobile: true, width },
      browser.sessionId,
    );
    await waitFor(
      browser,
      `(() => {
        const editor = document.querySelector('[data-editor-kind="trip-people"]');
        const root = getComputedStyle(document.documentElement);
        const height = Number.parseFloat(root.getPropertyValue('--planner-editor-viewport-height'));
        const top = Number.parseFloat(root.getPropertyValue('--planner-editor-viewport-top'));
        return Boolean(editor) &&
          Math.abs(height - (visualViewport?.height ?? innerHeight)) < 1 &&
          Math.abs(top - (visualViewport?.offsetTop ?? 0)) < 1 &&
          !editor.getAnimations().some((animation) => ["pending", "running"].includes(animation.playState));
      })()`,
      `CN People viewport synchronization at ${width}px`,
      5_000,
    );
    const mobilePeople = await evaluate(
      browser,
      `(() => {
        const editor = document.querySelector('[data-editor-kind="trip-people"]');
        const overlay = document.querySelector('[data-sheet-overlay]');
        const frozen = document.querySelector('.matrix-grid-header');
        const input = editor?.querySelector('#trip-person-identifier');
        const rect = editor?.getBoundingClientRect();
        return {
          documentFits: document.documentElement.scrollWidth <= innerWidth,
          editorZ: Number.parseInt(getComputedStyle(editor).zIndex, 10),
          fits: Boolean(rect) && rect.left >= 0 && rect.right <= innerWidth &&
            rect.top >= 0 && rect.bottom <= innerHeight,
          frozenZ: frozen ? Number.parseInt(getComputedStyle(frozen).zIndex, 10) : 0,
          inputHeight: input?.getBoundingClientRect().height ?? 0,
          overlayZ: Number.parseInt(getComputedStyle(overlay).zIndex, 10),
        };
      })()`,
    );
    assert.equal(mobilePeople.documentFits, true, `CN People overflowed at ${width}px.`);
    assert.equal(mobilePeople.fits, true, `CN People escaped the ${width}px viewport.`);
    assert.ok(mobilePeople.inputHeight >= 44, `CN Invite input was below 44px at ${width}px.`);
    assert.ok(mobilePeople.overlayZ > mobilePeople.frozenZ);
    assert.ok(mobilePeople.editorZ > mobilePeople.overlayZ);
  }
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
  await closePlannerEditor(browser, "CN People editor");

  await openTripMenu(browser);
  await clickButtonText(browser, "Trip settings");
  await waitFor(browser, `Boolean(document.querySelector('#trip-title'))`, "CN Trip settings");
  assert.equal(
    await evaluate(
      browser,
      `Boolean(document.querySelector('[data-editor-kind="trip-settings"] #trip-person-identifier')) ||
        document.querySelector('[data-editor-kind="trip-settings"]')?.innerText.includes('People with access')`,
    ),
    false,
    "People controls are still embedded in CN Trip settings.",
  );
  await closePlannerEditor(browser, "CN Trip settings");

  await openTripMenu(browser);
  const historyHref = await evaluate(
    browser,
    `[...document.querySelectorAll('[role="menu"][data-state="open"] a[role="menuitem"]')]
      .find((item) => item.getClientRects().length && item.textContent.trim() === 'History')?.href`,
  );
  assert.equal(new URL(historyHref).pathname, `/trips/${tripId}/history`);
  await navigate(browser, historyHref);
  await waitFor(
    browser,
    `location.pathname === ${JSON.stringify(`/trips/${tripId}/history`)} &&
      document.body.innerText.includes(${JSON.stringify(userA)})`,
    "CN History account identity",
  );
  await waitFor(
    browser,
    `(() => {
      const visibleFilter = [...document.querySelectorAll('#history-filter')]
        .find((node) => node.getClientRects().length > 0);
      const visiblePagination = [...document.querySelectorAll('[data-history-pagination]')]
        .find((node) => node.getClientRects().length > 0);
      return visibleFilter?.getBoundingClientRect().height === 44 && Boolean(visiblePagination);
    })()`,
    "CN History visible controls",
  );
  const historyBody = await evaluate(browser, "document.body.innerText");
  assert.equal(historyBody.includes("Traveler"), false);
  assert.equal(historyBody.includes("Storage usage"), false);
  assert.equal(historyBody.includes('{"'), false, "CN History still exposes raw JSON.");
  assert.deepEqual(
    await evaluate(
      browser,
      `(() => {
        const filter = [...document.querySelectorAll('#history-filter')]
          .find((node) => node.getClientRects().length > 0);
        const pagination = [...document.querySelectorAll('[data-history-pagination]')]
          .find((node) => node.getClientRects().length > 0);
        const options = [...(filter?.options ?? [])].map((option) => option.value);
        return {
          filterHeight: filter?.getBoundingClientRect().height ?? 0,
          filterValue: filter?.value,
          hasActorOption: options.some((value) => value.startsWith('email:')),
          hasManualDetailControls: Boolean(
            document.querySelector('#history-detail-field, #history-filter-value')),
          hasStaticCategories: ['all', 'plans', 'itinerary', 'people', 'sharing', 'ideas']
            .every((value) => options.includes(value)),
          pagination: Boolean(pagination),
          paginationLabels: [...(pagination?.children ?? [])]
            .map((node) => node.textContent.trim()),
          showsPerPageCopy: document.body.innerText.includes('per page'),
        };
      })()`,
    ),
    {
      filterHeight: 44,
      filterValue: "all",
      hasActorOption: true,
      hasManualDetailControls: false,
      hasStaticCategories: true,
      pagination: true,
      paginationLabels: ["Older", "Page 1", "Newer"],
      showsPerPageCopy: false,
    },
  );
  await evaluate(
    browser,
    `(() => {
      const filter = [...document.querySelectorAll('#history-filter')]
        .find((node) => node.getClientRects().length > 0);
      filter.value = [...filter.options].find((option) =>
        option.value.startsWith('email:') &&
        decodeURIComponent(option.value.slice('email:'.length)) === ${JSON.stringify(userA)}
      ).value;
      filter.form.requestSubmit();
    })()`,
  );
  await waitFor(
    browser,
    `new URLSearchParams(location.search).get('filter')?.startsWith('email:') && (() => {
        const actors = [...document.querySelectorAll('[data-history-actor]')];
        return actors.length > 0 && actors.every((node) =>
          node.textContent.trim() === ${JSON.stringify(userA)});
      })()`,
    "CN History exact email results",
  );

  await navigate(browser, `/trips/${tripId}`);
  await waitFor(
    browser,
    `Boolean(document.querySelector('[data-i18n-aria-label="Editable trip planning matrix"]'))`,
    "CN planner before logout",
  );
  await openTripMenu(browser);
  await clickButtonText(browser, "Log out");
  await waitFor(browser, `location.pathname === '/'`, "CN planner logout home", 45_000);
  assert.equal(
    (await cookieNames(browser)).some((name) => name.startsWith("tp-cn-")),
    false,
    "CN planner logout retained an application session cookie.",
  );
  await navigate(browser, "/trips");
  assert.equal(await evaluate(browser, "location.pathname"), "/login");
  await login(browser, userA, process.env.CLOUDBASE_TEST_USER_A_PASSWORD);
  await navigate(browser, `/trips/${tripId}`);
}

async function updateTripTitle(browser, nextTitle) {
  await openTripMenu(browser);
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent.includes("Trip settings"))`,
    "Trip settings menu item",
  );
  await clickButtonText(browser, "Trip settings");
  await waitFor(
    browser,
    'Boolean(document.querySelector("#trip-title")) && !document.querySelector("#trip-title").matches(":disabled")',
    "fresh Trip settings editor",
  );
  await evaluate(
    browser,
    `(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      const set = (selector, value) => {
        const input = document.querySelector(selector);
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      };
      set("#trip-title", ${JSON.stringify(nextTitle)});
      set("#trip-day-count", "12");
      return true;
    })()`,
  );
  assert.equal(
    await evaluate(
      browser,
      'new FormData(document.querySelector("#trip-title").form).get("title")',
    ),
    nextTitle,
    "Trip settings form did not contain the updated title.",
  );
  assert.equal(
    await evaluate(
      browser,
      'new FormData(document.querySelector("#trip-title").form).get("day_count")',
    ),
    "12",
    "Trip settings form did not contain the updated duration.",
  );
  const submittedContentVersion = await evaluate(
    browser,
    'new FormData(document.querySelector("#trip-title").form).get("expected_content_version")',
  );
  await evaluate(browser, 'document.querySelector("#trip-title").form.requestSubmit()');
  await waitFor(
    browser,
    `!document.querySelector("#trip-title") || [...document.querySelectorAll("button")]
      .some((button) => button.textContent.trim() === "Reload latest")`,
    "Trip settings save or conflict",
    45_000,
  );
  if (await evaluate(browser, 'Boolean(document.querySelector("#trip-title"))')) {
    const conflict = await evaluate(
      browser,
      `({
        alerts: [...document.querySelectorAll('[role="alert"]')].map((node) => node.textContent.trim()),
        expectedContentVersion: new FormData(document.querySelector('#trip-title').form)
          .get('expected_content_version'),
        submittedContentVersion: ${JSON.stringify(submittedContentVersion)},
      })`,
    );
    throw new Error(`Trip settings unexpectedly conflicted: ${JSON.stringify(conflict)}`);
  }
  try {
    await waitFor(browser, '!document.querySelector("#trip-title")', "Trip settings save", 45_000);
  } catch (error) {
    const diagnostics = await evaluate(
      browser,
      `({
        alerts: [...document.querySelectorAll('[role="alert"]')].map((node) => node.textContent.trim()),
        form: document.querySelector('#trip-title')
          ? Object.fromEntries([...new FormData(document.querySelector('#trip-title').form).entries()].map(([key, value]) => [key, String(value)]))
          : null,
      })`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : error} ${JSON.stringify(diagnostics)}`,
    );
  }
  await waitFor(
    browser,
    `Boolean([...document.querySelectorAll('.trip-app-bar span')].find((node) =>
    node.textContent.trim() === ${JSON.stringify(nextTitle)} && node.getBoundingClientRect().width > 1 &&
    node.getBoundingClientRect().height > 1))`,
    "Trip title updates without reloading",
  );
  const detailPath = await evaluate(browser, "location.pathname");
  await waitForTripOutbox(browser, detailPath.split("/")[2], {
    evaluate,
    waitFor,
    domains: ["settings"],
    label: "Trip settings confirmed before cold navigation",
  });
  await navigate(browser, detailPath);
  try {
    await waitFor(
      browser,
      `document.body.innerText.includes(${JSON.stringify(nextTitle)})`,
      "updated trip title",
      45_000,
    );
  } catch (error) {
    const diagnostics = await evaluate(
      browser,
      "({ body: document.body.innerText.slice(0, 1800), path: location.pathname })",
    );
    throw new Error(
      `${error instanceof Error ? error.message : error} ${JSON.stringify(diagnostics)}`,
    );
  }
}

const tabletViewports = [
  { height: 1024, label: "768px portrait", width: 768 },
  { height: 600, label: "768px landscape", width: 768 },
  { height: 1180, label: "820px portrait", width: 820 },
  { height: 600, label: "820px landscape", width: 820 },
  { height: 1366, label: "1024px portrait", width: 1024 },
  { height: 700, label: "1024px landscape", width: 1024 },
];

async function verifyTabletMatrixViewport(browser, options) {
  const { appBarSelector, bottomNavigationSelector, matrixSelector, surface } = options;
  await waitFor(
    browser,
    `document.querySelectorAll(${JSON.stringify(
      `${matrixSelector} [role="row"]:not(.matrix-grid-header)`,
    )}).length === 12`,
    `${surface} twelve-day matrix`,
    45_000,
  );

  for (const viewport of tabletViewports) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 1, height: viewport.height, mobile: false, width: viewport.width },
      browser.sessionId,
    );
    await waitFor(
      browser,
      `(() => {
        const matrix = document.querySelector(${JSON.stringify(matrixSelector)});
        return matrix && matrix.getBoundingClientRect().height > 0;
      })()`,
      `${surface} ${viewport.label} layout`,
      45_000,
    );
    const alignment = await evaluate(
      browser,
      `(${measureMatrixContentAlignment.toString()})(document.querySelector(${JSON.stringify(matrixSelector)}))`,
    );
    assert(
      alignment.length > 0 && alignment.every(({ delta }) => Math.abs(delta) <= 1),
      `${surface} Matrix first-line alignment: ${JSON.stringify(alignment)}`,
    );
    const result = await waitFor(
      browser,
      `(async () => {
        const matrix = document.querySelector(${JSON.stringify(matrixSelector)});
        const appBar = document.querySelector(${JSON.stringify(appBarSelector)});
        const bottomNavigation = document.querySelector(${JSON.stringify(
          bottomNavigationSelector,
        )});
        const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        window.scrollTo(0, 96);
        await nextFrame();
        await nextFrame();
        matrix.scrollLeft = 0;
        matrix.scrollTop = 0;
        await nextFrame();
        const header = matrix.querySelector('.matrix-grid-header');
        const rows = [...matrix.querySelectorAll('[role="row"]:not(.matrix-grid-header)')];
        const frozenHeader = header.querySelector('[role="columnheader"]:first-child');
        const firstFrozenBody = rows[0].querySelector('[role="rowheader"]:first-child');
        const headerAtOrigin = header.getBoundingClientRect();
        const firstRowAtOrigin = rows[0].getBoundingClientRect();
        const matrixAtOrigin = matrix.getBoundingClientRect();
        const visibleBottomNavigation = bottomNavigation?.getClientRects().length
          ? bottomNavigation.getBoundingClientRect()
          : null;
        const targetBottom = visibleBottomNavigation?.top ?? innerHeight;
        const targetLeft = Math.min(360, matrix.scrollWidth - matrix.clientWidth);
        const targetTop = Math.min(140, matrix.scrollHeight - matrix.clientHeight);
        for (let attempt = 0; attempt < 4; attempt += 1) {
          matrix.scrollLeft = targetLeft;
          matrix.scrollTop = targetTop;
          matrix.dispatchEvent(new Event('scroll', { bubbles: true }));
          await nextFrame();
          if (matrix.scrollLeft > 0 && (targetTop === 0 || matrix.scrollTop > 0)) break;
        }
        await nextFrame();
        if (!matrix.isConnected || !header.isConnected || rows.some((row) => !row.isConnected))
          return null;
        const matrixRect = matrix.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        const visibleBodyRow = rows.find((row) => {
          const rect = row.getBoundingClientRect();
          return rect.bottom > headerRect.bottom + 2 && rect.top < matrixRect.bottom - 2;
        });
        if (!visibleBodyRow)
          throw new Error('The connected Matrix has no visible body row after scrolling.');
        const frozenBody = visibleBodyRow.querySelector('[role="rowheader"]:first-child');
        const bodyCells = [...visibleBodyRow.querySelectorAll('[role="gridcell"]')];
        const frozenRect = frozenBody.getBoundingClientRect();
        const frozenHeaderRect = frozenHeader.getBoundingClientRect();
        const firstFrozenBodyRect = firstFrozenBody.getBoundingClientRect();
        const bodyBehindFrozen = bodyCells.some((cell) => {
          const rect = cell.getBoundingClientRect();
          return rect.left < frozenRect.right && rect.right > frozenRect.left;
        });
        const visibleFrozenTop = Math.max(frozenRect.top, headerRect.bottom + 1);
        const visibleFrozenBottom = Math.min(frozenRect.bottom, matrixRect.bottom - 1);
        const rowHeaderAtFrozenPoint = document
          .elementsFromPoint(
            frozenRect.left + frozenRect.width / 2,
            visibleFrozenTop + (visibleFrozenBottom - visibleFrozenTop) / 2,
          )
          .map((element) => element.closest('[role="rowheader"]'))
          .find(Boolean);
        const columnHeaderAtHeaderPoint = document
          .elementsFromPoint(matrixRect.left + Math.min(250, matrixRect.width - 2), headerRect.top + headerRect.height / 2)
          .map((element) => element.closest('[role="columnheader"]'))
          .find(Boolean);
        const bodyBehindHeader = [...matrix.querySelectorAll('[role="gridcell"]')].some((cell) => {
          const rect = cell.getBoundingClientRect();
          return rect.top < headerRect.bottom && rect.bottom > headerRect.top;
        });
        matrix.scrollTop = matrix.scrollHeight - matrix.clientHeight;
        await nextFrame();
        if (!matrix.isConnected || !header.isConnected || rows.some((row) => !row.isConnected))
          return null;
        const lastRowRect = rows.at(-1).getBoundingClientRect();
        const matrixContentBottom = matrixRect.top + matrix.clientTop + matrix.clientHeight;
        return {
          appBarTop: appBar?.getBoundingClientRect().top,
          bodyBehindFrozen,
          bodyBehindHeader,
          bodyHeight: document.body.scrollHeight,
          bodyWidth: document.body.scrollWidth,
          documentHeight: document.documentElement.scrollHeight,
          documentWidth: document.documentElement.scrollWidth,
          firstRowGap: firstRowAtOrigin.top - headerAtOrigin.bottom,
          frozenBodyCover: getComputedStyle(frozenBody, '::before').backgroundColor,
          frozenBodyIsTop: rowHeaderAtFrozenPoint === frozenBody,
          frozenGeometry: {
            bodyLeft: firstFrozenBodyRect.left,
            bodyRight: firstFrozenBodyRect.right,
            bodyWidth: firstFrozenBodyRect.width,
            headerLeft: frozenHeaderRect.left,
            headerRight: frozenHeaderRect.right,
            headerWidth: frozenHeaderRect.width,
          },
          frozenHeaderCover: getComputedStyle(frozenHeader, '::before').backgroundColor,
          headerIsTop: Boolean(columnHeaderAtHeaderPoint),
          innerHeight,
          innerWidth,
          lastRowGap: matrixContentBottom - lastRowRect.bottom,
          matrixBottomGap: targetBottom - matrixAtOrigin.bottom,
          scrollLeft: matrix.scrollLeft,
          scrollTop: matrix.scrollTop,
          targetTop,
          windowScrollY: scrollY,
        };
      })()`,
      `${surface} ${viewport.label} connected Matrix measurement`,
      45_000,
    );
    const message = `${surface} ${viewport.label}`;
    assert(result.scrollLeft > 0, `${message} Matrix did not scroll horizontally.`);
    assert.equal(
      result.bodyBehindFrozen,
      true,
      `${message} cells did not move under frozen column.`,
    );
    if (result.targetTop > 0) {
      assert.equal(result.bodyBehindHeader, true, `${message} cells did not move under header.`);
      assert(result.scrollTop > 0, `${message} Matrix did not scroll vertically.`);
    }
    assert.equal(result.frozenBodyIsTop, true, `${message} body painted above frozen column.`);
    assert.equal(result.headerIsTop, true, `${message} body painted above frozen header.`);
    assert.doesNotMatch(result.frozenBodyCover, /transparent|rgba\(0, 0, 0, 0\)/);
    assert.doesNotMatch(result.frozenHeaderCover, /transparent|rgba\(0, 0, 0, 0\)/);
    assert(Math.abs(result.appBarTop) <= 1, `${message} app bar moved from top 0.`);
    assert.equal(result.windowScrollY, 0, `${message} allowed document scrolling.`);
    assert(
      result.documentHeight <= result.innerHeight + 1,
      `${message} document exceeds viewport.`,
    );
    assert(result.bodyHeight <= result.innerHeight + 1, `${message} body exceeds viewport.`);
    assert(
      result.documentWidth <= result.innerWidth + 1,
      `${message} document overflows horizontally.`,
    );
    assert(result.bodyWidth <= result.innerWidth + 1, `${message} body overflows horizontally.`);
    assert(Math.abs(result.firstRowGap) <= 1, `${message} left a gap below the table header.`);
    assert(
      Math.abs(result.lastRowGap) <= 1,
      `${message} left a gap below the final row: ${JSON.stringify(result)}.`,
    );
    assert(Math.abs(result.matrixBottomGap) <= 1, `${message} Matrix misses its bottom boundary.`);
    for (const property of ["Left", "Right", "Width"]) {
      assert(
        Math.abs(
          result.frozenGeometry[`header${property}`] - result.frozenGeometry[`body${property}`],
        ) <= 1,
        `${message} frozen header/body ${property.toLowerCase()} differs.`,
      );
    }
  }
}

async function verifyTabletFrozenLayers(browser) {
  await verifyTabletMatrixViewport(browser, {
    appBarSelector: ".trip-app-bar",
    bottomNavigationSelector: ".trip-mobile-tab-bar",
    matrixSelector: '[data-i18n-aria-label="Editable trip planning matrix"]',
    surface: "Owner",
  });
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
}

async function verifyPublicTabletViewportMatrix(browser, publicToken) {
  await navigate(browser, `/share/${publicToken}?view=table`);
  await waitFor(
    browser,
    `Boolean(document.querySelector('[data-i18n-aria-label="Read-only itinerary matrix"]'))`,
    "public read-only Table",
    45_000,
  );
  await verifyTabletMatrixViewport(browser, {
    appBarSelector: ".public-itinerary-header",
    bottomNavigationSelector: ".public-template-region-view-navigation",
    matrixSelector: '[data-i18n-aria-label="Read-only itinerary matrix"]',
    surface: "Public",
  });
  for (const viewport of tabletViewports) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 1, height: viewport.height, mobile: false, width: viewport.width },
      browser.sessionId,
    );
    const journalNavigation = await evaluate(
      browser,
      `(() => {
        const shell = document.querySelector('.public-itinerary-shell');
        const navigation = document.querySelector('.public-template-region-view-navigation');
        const switcher = document.querySelector('.public-view-switcher');
        const navigationStyle = getComputedStyle(navigation);
        return {
          availableWidth: navigation.getBoundingClientRect().width -
            Number.parseFloat(navigationStyle.paddingLeft) -
            Number.parseFloat(navigationStyle.paddingRight),
          switcherWidth: switcher.getBoundingClientRect().width,
          template: shell?.dataset.publicTemplate,
        };
      })()`,
    );
    assert.equal(journalNavigation.template, "journal");
    assert(
      Math.abs(journalNavigation.switcherWidth - journalNavigation.availableWidth) <= 1,
      `Journal selector did not fill ${viewport.label}: ${JSON.stringify(journalNavigation)}.`,
    );
    await clickElement(
      browser,
      `[...document.querySelectorAll('.public-share-button')]
        .find((button) => button.getClientRects().length && !button.disabled)`,
      `public Share at ${viewport.label}`,
    );
    await waitFor(
      browser,
      `Boolean(document.querySelector('.public-viewer-share-dialog[data-state="open"]'))`,
      `public Share dialog at ${viewport.label}`,
    );
    await waitFor(
      browser,
      `(() => {
        const rect = document.querySelector('.public-viewer-share-dialog')?.getBoundingClientRect();
        return Boolean(rect) && rect.left >= -0.5 && rect.right <= innerWidth + 0.5 &&
          rect.top >= -0.5 && rect.bottom <= innerHeight + 0.5;
      })()`,
      `settled public Share dialog at ${viewport.label}`,
      5_000,
    );
    const overlay = await evaluate(
      browser,
      `(() => {
        const content = document.querySelector('.public-viewer-share-dialog');
        const overlay = document.querySelector('[data-dialog-overlay]');
        const frozen = document.querySelector('.public-matrix .matrix-grid-header [role="columnheader"]:first-child');
        const rect = content.getBoundingClientRect();
        return {
          contentPosition: getComputedStyle(content).position,
          contentZ: Number.parseInt(getComputedStyle(content).zIndex, 10),
          fits: rect.left >= -0.5 && rect.right <= innerWidth + 0.5 && rect.top >= -0.5 && rect.bottom <= innerHeight + 0.5,
          frozenZ: Number.parseInt(getComputedStyle(frozen).zIndex, 10),
          overlayPosition: getComputedStyle(overlay).position,
          overlayZ: Number.parseInt(getComputedStyle(overlay).zIndex, 10),
        };
      })()`,
    );
    assert.equal(overlay.contentPosition, "fixed");
    assert.equal(overlay.overlayPosition, "fixed");
    assert.equal(overlay.fits, true, `Public ${viewport.label} Share dialog escaped viewport.`);
    assert(overlay.overlayZ > overlay.frozenZ, `Public ${viewport.label} overlay is under Matrix.`);
    assert(
      overlay.contentZ > overlay.overlayZ,
      `Public ${viewport.label} dialog is under overlay.`,
    );
    await browser.cdp.send(
      "Input.dispatchKeyEvent",
      { code: "Escape", key: "Escape", type: "rawKeyDown", windowsVirtualKeyCode: 27 },
      browser.sessionId,
    );
    await browser.cdp.send(
      "Input.dispatchKeyEvent",
      { code: "Escape", key: "Escape", type: "keyUp", windowsVirtualKeyCode: 27 },
      browser.sessionId,
    );
    await waitFor(
      browser,
      `!document.querySelector('.public-viewer-share-dialog')`,
      `public Share close at ${viewport.label}`,
    );
  }
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
  const desktopJournalNavigation = await evaluate(
    browser,
    `(() => {
      const navigation = document.querySelector('.public-template-region-view-navigation');
      const switcher = document.querySelector('.public-view-switcher');
      const navigationStyle = getComputedStyle(navigation);
      return {
        availableWidth: navigation.getBoundingClientRect().width -
          Number.parseFloat(navigationStyle.paddingLeft) -
          Number.parseFloat(navigationStyle.paddingRight),
        switcherWidth: switcher.getBoundingClientRect().width,
      };
    })()`,
  );
  assert(
    Math.abs(desktopJournalNavigation.switcherWidth - desktopJournalNavigation.availableWidth) <= 1,
    `Journal selector did not fill the desktop navigation: ${JSON.stringify(desktopJournalNavigation)}.`,
  );
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 2, height: 844, mobile: true, width: 390 },
    browser.sessionId,
  );
  await navigate(browser, `/share/${publicToken}?view=timeline`);
  await waitFor(
    browser,
    `document.querySelectorAll('#public-timeline-panel .journal-page .edition-transport').length > 0`,
    "Journal scrolling transport rows",
  );
  const journalTimelineTransport = await evaluate(
    browser,
    `(() => {
      const header = document.querySelector('#public-timeline-panel .journal-page .edition-day-heading');
      const rows = [...document.querySelectorAll('#public-timeline-panel .journal-page .edition-transport')];
      return {
        flowCount: rows.length,
        headerPosition: getComputedStyle(header).position,
        headerTransportCount: document.querySelectorAll('#public-timeline-panel .edition-day-heading .edition-transfer').length,
        rowsOutsideHeaders: rows.every((row) => !row.closest('.edition-day-heading')),
        rowsStatic: rows.every((row) => getComputedStyle(row).position === 'static'),
      };
    })()`,
  );
  assert(journalTimelineTransport.flowCount > 0);
  assert.equal(journalTimelineTransport.headerPosition, "static");
  assert.equal(journalTimelineTransport.headerTransportCount, 0);
  assert.equal(journalTimelineTransport.rowsOutsideHeaders, true);
  assert.equal(journalTimelineTransport.rowsStatic, true);
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
}

async function captureMutationForms(browser, tripId) {
  await openTripMenu(browser);
  await clickButtonText(browser, "Trip settings");
  await waitFor(
    browser,
    'Boolean(document.querySelector("#trip-title")) && !document.querySelector("#trip-title").matches(":disabled")',
    "fresh Trip settings editor",
  );
  const fields = await readTripSettingsBrowserFields(browser, { evaluate });
  const config = loadLiveConfig();
  const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);
  const trips = await controlledData(
    () => db.from("trips").select("id,timezone,version,content_version").eq("id", tripId),
    "owned settings authorization baseline",
  );
  assert.equal(trips.length, 1, "The owned authorization baseline must exist.");
  const updateInput = {
    ...fields,
    dayCount: Number(fields.dayCount),
    tripId,
    timezone: trips[0].timezone,
    expectedVersion: Number(trips[0].version),
    expectedContentVersion: Number(trips[0].content_version),
  };
  const cancelDispatched = await evaluate(
    browser,
    `(() => {
      const button = [...document.querySelectorAll('[role="dialog"] button')]
        .find((candidate) => candidate.textContent.trim() === "Cancel" && !candidate.matches(":disabled"));
      if (!button) return false;
      button.click();
      return true;
    })()`,
  );
  assert.equal(cancelDispatched, true, "Trip settings Cancel was not available.");
  await waitFor(browser, '!document.querySelector("#trip-title")', "Trip settings close");

  await openTripMenu(browser);
  await clickButtonText(browser, "Delete trip");
  await waitFor(
    browser,
    `(() => {
      const input = document.querySelector('input[name="trip_id"]');
      return input && [...input.form.querySelectorAll('button,[role="menuitem"]')].some(
        (button) => button.textContent.trim() === "Delete trip" && !button.disabled,
      );
    })()`,
    "delete confirmation",
  );
  const deleteEntries = await evaluate(
    browser,
    `(() => {
      const candidates = [...document.querySelectorAll('input[name="trip_id"]')];
      const input = candidates.find((candidate) =>
        [...candidate.form.querySelectorAll('button,[role="menuitem"]')].some(
          (button) => button.textContent.trim() === "Delete trip",
        ),
      );
      return [...new FormData(input.form).entries()].map(([name, value]) => [name, String(value)]);
    })()`,
  );
  await clickButtonText(browser, "Cancel");
  await waitFor(
    browser,
    `!document.querySelector('[role="alertdialog"]') && !document.querySelector('input[name="trip_id"]')`,
    "delete confirmation close",
  );
  return { deleteEntries, updateInput };
}

async function forgeForm(browser, path, entries, replacements = {}) {
  const fields = {
    ...(Array.isArray(entries) ? Object.fromEntries(entries) : entries),
    ...replacements,
  };
  const settings = "title" in fields;
  const exportedName = settings ? "saveTripSettings" : "runTripBackgroundAction";
  const manifest = JSON.parse(
    await readFile(".next/server/server-reference-manifest.json", "utf8"),
  );
  const actionId = compiledServerActionId(manifest, exportedName);
  const input = {
    tripId: settings ? fields.tripId : fields.trip_id,
    expectedVersion: Number(settings ? fields.expectedVersion : fields.expected_version),
    expectedContentVersion: Number(
      settings ? fields.expectedContentVersion : fields.expected_content_version,
    ),
    operationId: randomUUID(),
  };
  const args = settings
    ? [
        {
          ...input,
          title: fields.title,
          timezone: fields.timezone,
          currency: fields.currency,
          startDate: fields.startDate,
          endDate: fields.endDate,
          dayCount: fields.dayCount,
        },
      ]
    : [{ kind: "trip.delete", input }];
  const result = await evaluate(
    browser,
    `(async () => {
      const response = await fetch(${JSON.stringify(path)}, {
        body: JSON.stringify(${JSON.stringify(args)}),
        headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Next-Action': ${JSON.stringify(actionId)} },
        credentials: "include",
        method: "POST",
        redirect: "manual",
      });
      const text = await response.text();
      return {
        status: response.status,
        hasError: /"error"\\s*:/.test(text),
        invalidAction: /Failed to find Server Action|invalid.*(?:UUID|input|action)|Sign in|Authentication required/i.test(text),
      };
    })()`,
  );
  assert.equal(result.status, 200, `${exportedName} must reach its actual authorization boundary.`);
  assert.equal(result.hasError, true, `${exportedName} must reject user B's write.`);
  assert.equal(
    result.invalidAction,
    false,
    `${exportedName} must test the authenticated authorization boundary.`,
  );
  return result;
}

async function deleteTripThroughUi(browser, tripId) {
  const config = loadLiveConfig();
  const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);
  for (const width of [390, 430]) {
    await browser.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { deviceScaleFactor: 1, height: width === 390 ? 844 : 932, mobile: true, width },
      browser.sessionId,
    );
    await openTripMenu(browser);
    await clickButtonText(browser, "Delete trip");
    await waitForClickableElement(
      browser,
      `[...document.querySelectorAll('[role="alertdialog"] button')]
        .find((button) => button.textContent.trim() === "Delete trip" && !button.disabled)`,
      `settled ${width}px trip delete confirmation`,
    );
    await assertMobileDeleteConfirmation(browser, width, "Delete trip");
    if (width === 390) {
      await clickButtonText(browser, "Cancel");
      await waitFor(
        browser,
        "!document.querySelector('[role=\"alertdialog\"]')",
        "390px trip delete confirmation close",
      );
    }
  }

  const initialDeleteVersion = await evaluate(
    browser,
    `document.querySelector('[role="alertdialog"] input[name="expected_version"]')?.value`,
  );
  assert.match(initialDeleteVersion ?? "", /^\d+$/, "Trip delete V1 token was unavailable.");
  const trip = await controlledData(
    () => db.from("trips").select("id,status,version").eq("id", tripId),
    "Trip delete session conflict V1 lookup",
  );
  assert.equal(trip.length, 1, "The Trip delete target was unavailable at V1.");
  const statusOperationId = randomUUID();
  const statusUpdate = await runCloudBaseSdkCall(
    () =>
      db.rpc("update_trip_status", {
        expected_version: trip[0].version,
        target_operation_id: statusOperationId,
        target_trip_id: tripId,
        target_status: trip[0].status === "open" ? "done" : "open",
      }),
    "Trip delete session conflict V2 update",
    { attempts: 3, backoffMilliseconds: 500, timeoutMilliseconds: 30_000 },
  );
  if (
    statusUpdate.error &&
    !/(?:SyntaxError:.*JSON|not valid JSON|JSON at position)/i.test(
      String(statusUpdate.error.message ?? ""),
    )
  ) {
    dataOrThrow(statusUpdate, "Trip delete session conflict V2 update");
  }
  const updatedTrip = await controlledData(
    () => db.from("trips").select("version").eq("id", tripId),
    "Trip delete session conflict V2 evidence",
  );
  assert.equal(updatedTrip.length, 1, "The Trip delete target disappeared during V2 update.");
  assert.ok(
    updatedTrip[0].version > trip[0].version,
    "The Trip delete V2 update did not advance its version.",
  );
  await clickButtonText(browser, "Delete trip");
  await waitFor(
    browser,
    `!document.querySelector('[role="alertdialog"]')`,
    "accepted Trip deletion closes",
  );
  await assert.rejects(
    waitForTripOutbox(browser, tripId, {
      evaluate,
      waitFor,
      domains: ["trip-card"],
      label: "Trip delete session captured conflict",
    }),
    /failed; outbox:.*"status":"conflict"/,
  );
  await openTripMenu(browser);
  await clickButtonText(browser, "Delete trip");
  await waitFor(
    browser,
    `[...document.querySelectorAll('[role="alertdialog"] button')]
      .some((button) => button.textContent.trim() === "Reload latest" && !button.disabled)`,
    "Trip delete session structured conflict",
    45_000,
  );
  await clickButtonText(browser, "Reload latest");
  await waitFor(
    browser,
    `document.querySelector('[role="alertdialog"]')?.textContent.includes('Latest trip loaded. You can retry deletion.') &&
      document.querySelector('input[name="expected_version"]')?.value !== ${JSON.stringify(initialDeleteVersion)}`,
    "Trip delete session V2 reload",
  );
  assert.equal(
    await evaluate(
      browser,
      `Boolean(document.querySelector('[role="alertdialog"] [role="alert"]'))`,
    ),
    false,
  );
  await clickButtonText(browser, "Cancel");
  await waitFor(
    browser,
    "!document.querySelector('[role=\"alertdialog\"]')",
    "Trip delete conflicted session close",
  );

  await openTripMenu(browser);
  await clickButtonText(browser, "Delete trip");
  await waitForClickableElement(
    browser,
    `[...document.querySelectorAll('[role="alertdialog"] button')]
      .find((button) => button.textContent.trim() === "Delete trip" && !button.disabled)`,
    "reopened Trip delete session",
  );
  const reopenedSession = await evaluate(
    browser,
    `(() => {
      const dialog = document.querySelector('[role="alertdialog"]');
      return {
        expectedVersion: dialog?.querySelector('input[name="expected_version"]')?.value,
        hasOldConflict: Boolean(dialog?.querySelector('[role="alert"]')),
        hasOldReloadSuccess: dialog?.textContent.includes('Latest trip loaded. You can retry deletion.'),
      };
    })()`,
  );
  assert.deepEqual(reopenedSession, {
    expectedVersion: initialDeleteVersion,
    hasOldConflict: true,
    hasOldReloadSuccess: false,
  });
  await clickButtonText(browser, "Cancel");
  await waitFor(
    browser,
    "!document.querySelector('[role=\"alertdialog\"]')",
    "reopened Trip delete session close",
  );
  await navigate(browser, `/trips/${tripId}`);
  await waitFor(
    browser,
    `Boolean([...document.querySelectorAll('button[data-i18n-aria-label="Trip menu"]')]
      .find((button) => button.getClientRects().length && !button.disabled))`,
    "refreshed Trip before final deletion",
    45_000,
  );
  await openTripMenu(browser);
  await clickButtonText(browser, "Delete trip");
  await waitForClickableElement(
    browser,
    `[...document.querySelectorAll('[role="alertdialog"] button')]
      .find((button) => button.textContent.trim() === "Delete trip" && !button.disabled)`,
    "final refreshed Trip delete confirmation",
  );
  await clickButtonText(browser, "Reload latest");
  await waitFor(
    browser,
    `document.querySelector('[role="alertdialog"]')?.textContent.includes('Latest trip loaded. You can retry deletion.') &&
      Number(document.querySelector('input[name="expected_version"]')?.value) === ${updatedTrip[0].version}`,
    "final reviewed Trip delete tokens",
  );
  await clickButtonText(browser, "Delete trip");
  await waitFor(browser, 'location.pathname === "/trips"', "trip deletion", 45_000);
  assert.equal(
    (
      await controlledData(
        () => db.from("trips").select("id").eq("id", tripId),
        "UI Trip deletion database confirmation",
      )
    ).length,
    0,
  );
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height: 900, mobile: false, width: 1280 },
    browser.sessionId,
  );
}

// Recover only a named interrupted run on the disposable target. Match
// the authenticated owner, generated label and guest marker before deletion.
async function recoverInterruptedRouteTest() {
  if (!process.env.PHASE3_INTERRUPTED_RUN_AT) return;
  const start = Date.parse(process.env.PHASE3_INTERRUPTED_RUN_AT);
  assert.ok(Number.isFinite(start) && start < Date.now(), "Invalid fixture recovery time");
  const config = loadLiveConfig();
  const { db, userId } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);
  assert.ok(userId, "Expected a controlled owner for fixture recovery");
  const candidates = await controlledData(
    () =>
      db
        .from("trips")
        .select("id,title,guest_draft_id")
        .eq("owner_id", userId)
        .like("title", `phase3-app-${String(start).slice(0, 7)}%`),
    "interrupted route fixture lookup",
  );
  const owned = candidates.flatMap(({ id, title, guest_draft_id }) => {
    const match =
      /^(phase3-app-(\d{13})-[0-9a-f]+)(-saved-right-after-share| guest guest trip)$/.exec(title);
    return match &&
      Math.abs(Number(match[2]) - start) < 30_000 &&
      Boolean(guest_draft_id) === (match[3] === " guest guest trip")
      ? [{ id, label: match[1] }]
      : [];
  });
  assert.ok(
    owned.length <= 2 && new Set(owned.map((row) => row.label)).size <= 1,
    "Ambiguous interrupted fixture set",
  );
  for (const { id } of owned) await cleanupFixture(id);
  console.log(`Interrupted route fixture cleanup verified: matched=${owned.length}, remaining=0.`);
}

async function cleanupFixture(tripId) {
  if (!tripId) return { deleted: 0, remaining: 0 };
  const config = loadLiveConfig();
  const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);
  const before = await controlledData(
    () => db.from("trips").select("id,version,content_version").eq("id", tripId),
    "application E2E cleanup lookup",
  );
  let deleted = 0;
  if (Array.isArray(before) && before.length) {
    await controlledData(
      () =>
        db.rpc("delete_trip_v3", {
          expected_content_version: before[0].content_version,
          expected_version: before[0].version,
          target_operation_id: randomUUID(),
          target_trip_id: tripId,
        }),
      "application E2E cleanup delete",
    );
    deleted = 1;
  }
  const after = await controlledData(
    () => db.from("trips").select("id").eq("id", tripId),
    "application E2E cleanup verification",
  );
  const remaining = Array.isArray(after) ? after.length : 0;
  if (remaining) throw new Error("Application E2E fixture remained after cleanup.");
  return { deleted, remaining };
}

async function loadPersistedAmapEvidence(tripId) {
  const config = loadLiveConfig();
  const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);
  const items = await controlledData(
    () =>
      db
        .from("itinerary_items")
        .select("id,place_id,title,details,day_id,sort_order")
        .eq("trip_id", tripId)
        .eq("type", "activity"),
    "application E2E AMap activities",
  );
  const activityRows = Array.isArray(items) ? items : [items];
  const flightStops = activityRows.filter(({ details }) => details?.flightEndpointRole);
  const ordinaryActivities = activityRows.filter(({ details }) => !details?.flightEndpointRole);
  const placeIds = ordinaryActivities.map(({ place_id: placeId }) => placeId).filter(Boolean);
  const places = placeIds.length
    ? await controlledData(
        () =>
          db
            .from("places")
            .select(
              "id,source,provider_place_id,google_place_id,display_name,formatted_address,latitude,longitude,coordinate_system",
            )
            .in("id", placeIds),
        "application E2E persisted AMap places",
      )
    : [];
  const plans = await controlledData(
    () => db.from("day_route_plans").select("id").eq("trip_id", tripId),
    "application E2E AMap day route",
  );
  const planIds = (Array.isArray(plans) ? plans : [plans]).map(({ id }) => id).filter(Boolean);
  const calculations = planIds.length
    ? await controlledData(
        () =>
          db
            .from("day_route_calculations")
            .select("plan_id,calculated_legs")
            .in("plan_id", planIds),
        "application E2E calculated AMap route",
      )
    : [];
  const stops = planIds.length
    ? await controlledData(
        () =>
          db
            .from("day_route_stops")
            .select("plan_id,item_id,position")
            .in("plan_id", planIds)
            .order("position", { ascending: true }),
        "application E2E persisted AMap route stops",
      )
    : [];
  return {
    calculations: Array.isArray(calculations) ? calculations : [calculations],
    flightStops,
    items: ordinaryActivities,
    places: Array.isArray(places) ? places : [places],
    stops: Array.isArray(stops) ? stops : [stops],
  };
}

async function loadPersistedShareCount(tripId) {
  const config = loadLiveConfig();
  const { db } = await controlledDataClient(userA, config.CLOUDBASE_TEST_USER_A_PASSWORD);
  try {
    const result = await controlledData(
      () => db.rpc("list_share_pages_v2", { target_trip_id: tripId }),
      "application E2E persisted share count",
    );
    return { count: Array.isArray(result) ? result.length : null, lookupOk: true };
  } catch {
    return { count: null, lookupOk: false };
  }
}

function assertPersistedAmapPlaces(evidence) {
  assert.equal(evidence.items.length, 3, "The real UI did not persist all AMap activities.");
  assert.equal(evidence.places.length, 3, "The real UI did not persist all AMap place rows.");
  assert.equal(evidence.flightStops.length, 4, "The flights did not create both endpoint stops.");
  for (const parentId of new Set(
    evidence.flightStops.map(({ details }) => details.flightEndpointParentId),
  )) {
    const stops = evidence.flightStops.filter(
      ({ details }) => details.flightEndpointParentId === parentId,
    );
    assert.deepEqual(stops.map(({ details }) => details.flightEndpointRole).sort(), [
      "arrival",
      "departure",
    ]);
    assert.equal(stops[0].day_id, stops[1].day_id, "Flight stops moved to different Plan days.");
    assert.ok(
      stops.find(({ details }) => details.flightEndpointRole === "departure").sort_order <
        stops.find(({ details }) => details.flightEndpointRole === "arrival").sort_order,
      "Flight arrival appears before departure.",
    );
  }
  for (const place of evidence.places) {
    assert.equal(place.source, "amap");
    assert.equal(place.coordinate_system, "wgs84");
    assert.equal(place.google_place_id, null);
    assert.ok(place.provider_place_id, "An AMap place lost its provider place ID.");
    assert.ok(place.display_name, "An AMap place lost its display name.");
    assert.ok(place.formatted_address, "An AMap place lost its formatted address.");
    assert.ok(Number.isFinite(place.latitude) && Math.abs(place.latitude) <= 90);
    assert.ok(Number.isFinite(place.longitude) && Math.abs(place.longitude) <= 180);
  }
}

function assertPersistedAmapRoute(evidence) {
  assert.equal(evidence.calculations.length, 1, "The real UI did not persist one day route.");
  const legs = evidence.calculations[0]?.calculated_legs;
  assert.ok(Array.isArray(legs) && legs.length > 0, "The persisted AMap route has no legs.");
  for (const leg of legs) {
    assert.deepEqual(
      {
        coordinateSystem: leg.geometry?.coordinateSystem,
        provider: leg.geometry?.provider,
        source: leg.geometry?.source,
      },
      { coordinateSystem: "wgs84", provider: "amap", source: "encoded" },
      `Real AMap leg: ${JSON.stringify({ position: leg.position, mode: leg.mode, fallbackReason: leg.fallbackReason })}`,
    );
    assert.ok(leg.geometry?.encodedPolyline, "The persisted AMap route has no encoded geometry.");
  }
}

async function run() {
  requireProductionSelectors();
  let server;
  let browserTlsProxy;
  let browser;
  let tripId;
  let guestFixture;
  let guestTripId;
  let assertionError;
  let cleanup;
  try {
    server = await startApplicationIfRequested();
    if (server) await verifyAuthRoutes();
    if (requireAmapSmoke) {
      browserTlsProxy = await startLoopbackTlsProxy({
        browserHostname: new URL(resolvedBrowserOrigin.browserBaseUrl).hostname,
        upstreamBaseUrl: baseUrl,
      });
      browserBaseUrl = browserTlsProxy.browserBaseUrl;
    }
    browser = await launchBrowser();
    await verifyPublicPhoneAuthAtMobileWidths(browser);
    await navigate(browser, "/trips");
    assert.equal(await evaluate(browser, "location.pathname"), "/login");

    await clearCookies(browser);
    await browser.cdp.send(
      "Network.setExtraHTTPHeaders",
      {
        headers: {
          "x-trip-planner-cloudbase-user": encodeURIComponent(
            JSON.stringify({ id: "forged-browser-user" }),
          ),
        },
      },
      browser.sessionId,
    );
    await navigate(browser, "/trips");
    assert.equal(await evaluate(browser, "location.pathname"), "/login");
    await browser.cdp.send("Network.setExtraHTTPHeaders", { headers: {} }, browser.sessionId);

    await setCookie(browser, "sb-phase3-auth-token", "must-not-authenticate-cn");
    await navigate(browser, "/trips");
    assert.equal(await evaluate(browser, "location.pathname"), "/login");
    await clearCookies(browser);

    // Acquire both controlled sessions before creating a fixture. Reusing these short-lived
    // tokens avoids making later authorization assertions depend on a transient auth-gateway call.
    await login(browser, userB, process.env.CLOUDBASE_TEST_USER_B_PASSWORD);
    await clearCookies(browser);
    await login(browser, userA, process.env.CLOUDBASE_TEST_USER_A_PASSWORD);
    await verifyAuthenticatedLandingGuestBoundary(browser);
    await recoverInterruptedRouteTest();
    guestFixture = createGuestTripFixture("cn", `${runLabel} guest`);
    guestTripId = await verifyCloudBaseGuestImport(guestFixture);
    let names = await cookieNames(browser);
    assert(names.includes("tp-cn-access-token"));
    assert(names.includes("tp-cn-refresh-token"));
    assert(!names.some((name) => name.startsWith("sb-")));

    const cookiesBeforeRestore = await cookieMetadata(browser);
    await navigate(browser, "/trips");
    const restoredPath = await evaluate(browser, "location.pathname");
    if (restoredPath !== "/trips") {
      throw new Error(
        `Session restore redirected to ${restoredPath}: ${JSON.stringify({
          after: await cookieMetadata(browser),
          before: cookiesBeforeRestore,
        })}`,
      );
    }
    assert.equal(
      await evaluate(browser, 'document.querySelector("h1")?.textContent.trim()'),
      "Trips",
    );
    await waitFor(
      browser,
      `[...document.querySelectorAll('button,a')].some(
        (candidate) => candidate.textContent.trim() === "New trip" && candidate.getClientRects().length,
      )`,
      "new trip control",
    );
    await clickButtonText(browser, "New trip");
    let detailPath;
    try {
      detailPath = await waitFor(
        browser,
        "/^\\/trips\\/[0-9a-f-]{36}$/.test(location.pathname) && location.pathname",
        "created trip redirect",
        60_000,
      );
    } catch (error) {
      const diagnostics = await evaluate(
        browser,
        "({ body: document.body.innerText.slice(0, 2000), path: location.pathname })",
      );
      throw new Error(
        `${error instanceof Error ? error.message : error} ${JSON.stringify(diagnostics)}`,
      );
    }
    tripId = detailPath.split("/").at(-1);
    try {
      let workspaceReady = false;
      for (let attempt = 0; attempt < 3 && !workspaceReady; attempt += 1) {
        const outcome = await waitFor(
          browser,
          `(() => {
            if (document.querySelector('[data-i18n-aria-label="Editable trip planning matrix"]')) return 'ready';
            const retry = [...document.querySelectorAll('button')]
              .find((button) => button.textContent.trim() === 'Try again' && button.getClientRects().length);
            return retry ? 'retry' : '';
          })()`,
          "real planner workspace or bounded retry",
          60_000,
        );
        workspaceReady = outcome === "ready";
        if (!workspaceReady) await clickButtonText(browser, "Try again");
      }
      assert.equal(
        workspaceReady,
        true,
        "The planner did not recover from its bounded load error.",
      );
    } catch (error) {
      const page = await evaluate(
        browser,
        "({ body: document.body.innerText.slice(0, 2000), nextError: Boolean(document.querySelector('[data-nextjs-dialog]')), path: location.pathname })",
      );
      throw new Error(
        `${error instanceof Error ? error.message : error} ${JSON.stringify({
          browser: browser.cdp.diagnostics.slice(-10),
          page,
        })}`,
      );
    }
    const body = await evaluate(browser, "document.body.innerText");
    assert.doesNotMatch(body, /Missing required environment variable: (?:NEXT_PUBLIC_)?SUPABASE/);
    assert.equal(
      await evaluate(browser, 'Boolean(document.querySelector("[data-nextjs-dialog]"))'),
      false,
    );
    await assertRealAmapBrowserAdapter(browser);
    await verifyNewTripMobileGuidanceAndCityRoute(browser, tripId);

    let updatedTitle = `${runLabel}-owned-by-a`;
    await updateTripTitle(browser, updatedTitle);
    await verifyPeopleHistoryAndPlannerLogout(browser, tripId);
    await waitFor(
      browser,
      `document.body.innerText.includes(${JSON.stringify(updatedTitle)})`,
      "reauthenticated CN trip",
    );
    await verifyTripSectionNavigation(browser, tripId);
    await addAmapActivityThroughUi(browser, "上海外滩", 1);
    await addAmapActivityThroughUi(browser, "上海人民广场", 2);
    await addAmapActivityThroughUi(browser, "Shanghai Hongqiao airport", 3);
    await saveHotelThroughUi(browser);
    await verifyFeedbackCountdown(browser);
    await saveWalkingTransportThroughUi(browser);
    await verifyMobileTransportEditorScroll(browser);
    let createdVariant = await verifyVariantNavigationThroughUi(browser);
    createdVariant = await verifySetPrimaryConflictRetryThroughUi(browser, tripId, createdVariant);
    await verifyVariantDeleteRefreshThroughUi(browser, tripId, createdVariant);
    await navigate(browser, `/trips/${tripId}`);
    await navigate(browser, `/trips/${tripId}`);
    await waitFor(
      browser,
      `[...document.querySelectorAll('[data-cell="0-1"] [data-edit-item]')]
        .filter((item) => item.getClientRects().length).length >= 2`,
      "refreshed saved activities",
      60_000,
    );
    await verifyMatrixContextMenus(browser);
    await verifyRapidPasteThenEdit(browser, tripId, createdVariant.priorVariantId);
    await uploadAttachmentThroughUi(browser);
    await verifyMobileMapBackNavigation(browser);
    await clickElement(
      browser,
      `[...document.querySelectorAll('[data-cell="0-1"] [data-edit-item]')]
        .find((item) => item.getClientRects().length)`,
      "first refreshed saved activity",
    );
    await clickElement(
      browser,
      `[...document.querySelectorAll('button[aria-label="Show the selected day"]')]
        .find((button) => button.getClientRects().length)`,
      "selected day map scope",
    );
    try {
      await waitFor(
        browser,
        `Number(document.querySelector('[data-amap-marker-count]')?.dataset.amapMarkerCount) >= 2`,
        "refreshed AMap markers",
        60_000,
      );
    } catch (error) {
      const diagnostic = await evaluate(
        browser,
        `({
          activityCount: document.querySelectorAll('[data-cell="0-1"] [data-edit-item]').length,
          mapMarkerCount: Number(document.querySelector('[data-amap-marker-count]')?.dataset.amapMarkerCount ?? -1),
          mapModeButtons: [...document.querySelectorAll('[aria-label^="Show the"]')]
            .map((button) => ({ label: button.getAttribute('aria-label'), pressed: button.getAttribute('aria-pressed') })),
          path: location.pathname,
        })`,
      );
      throw new Error(
        `${error instanceof Error ? error.message : error}; bounded refreshed-map diagnostic: ${JSON.stringify(diagnostic)}`,
      );
    }
    const amapEvidence = await loadPersistedAmapEvidence(tripId);
    assertPersistedAmapPlaces(amapEvidence);
    const renderedMarkers = await evaluate(
      browser,
      `[...document.querySelectorAll('[data-coordinate-system="wgs84"]')].map((marker) => ({
        coordinateSystem: marker.dataset.coordinateSystem,
        latitude: Number(marker.dataset.wgs84Latitude),
        longitude: Number(marker.dataset.wgs84Longitude),
      }))`,
    );
    assert.ok(
      renderedMarkers.length >= 2,
      "The refreshed AMap canvas did not render both markers.",
    );
    for (const place of amapEvidence.places) {
      assert.ok(
        renderedMarkers.some(
          (marker) =>
            marker.coordinateSystem === "wgs84" &&
            Math.abs(marker.latitude - Number(place.latitude)) < 1e-8 &&
            Math.abs(marker.longitude - Number(place.longitude)) < 1e-8,
        ),
        `The refreshed AMap marker did not retain WGS-84 place ${place.id}.`,
      );
    }
    await calculateAmapRouteThroughUi(browser, tripId, createdVariant.priorVariantId);
    const routeEvidence = await loadPersistedAmapEvidence(tripId);
    assertPersistedAmapRoute(routeEvidence);
    await assertRealAmapBrowserAdapter(browser);
    await verifyAddedActivityRefreshesAmapRoute(
      browser,
      tripId,
      routeEvidence,
      createdVariant.priorVariantId,
    );
    await verifyDeletedActivityLeavesMapAndRoute(browser, tripId, createdVariant.priorVariantId);
    const publicToken = await publishThroughUi(browser, tripId);
    const publishedTitle = updatedTitle;
    updatedTitle = `${runLabel}-saved-right-after-share`;
    await updateTripTitle(browser, updatedTitle);
    await verifyTabletFrozenLayers(browser);
    const forms = await captureMutationForms(browser, tripId);

    await evaluate(browser, "window.__phase3BackNavigationSentinel = true");
    await clickElement(
      browser,
      `document.querySelector('button[data-i18n-aria-label="Back to Trips"]')`,
      "Back to Trips hard navigation",
    );
    await waitFor(
      browser,
      `location.pathname === "/trips" && window.__phase3BackNavigationSentinel !== true`,
      "Back to Trips document load",
      45_000,
    );
    assert.doesNotMatch(
      await evaluate(browser, "document.body.innerText"),
      /This page couldn.t load|This Plan could not be loaded/i,
    );
    await waitFor(
      browser,
      `Boolean(document.querySelector(${JSON.stringify(
        `button[aria-label="Actions for ${updatedTitle}"]`,
      )}))`,
      "Created trip actions",
      45_000,
    );
    await pressElement(
      browser,
      `document.querySelector(${JSON.stringify(`button[aria-label="Actions for ${updatedTitle}"]`)})`,
      "Created trip actions",
    );
    await clickButtonText(browser, "Mark complete");
    await waitFor(browser, "!document.querySelector('[role=\"menu\"]')", "status action close");
    await waitFor(
      browser,
      `Boolean(document.querySelector('[role="alert"]')) || !document.body.innerText.includes(${JSON.stringify(updatedTitle)}) || document.body.innerText.includes("Completed")`,
      "status action result",
      45_000,
    );
    const statusError = await evaluate(
      browser,
      "document.querySelector('[role=\"alert\"]')?.textContent.trim() ?? null",
    );
    if (statusError) throw new Error(`Status update failed: ${statusError}`);
    await waitForTripOutbox(browser, tripId, {
      evaluate,
      waitFor,
      domains: ["trip-card"],
      label: "Trip status confirmed before cold navigation",
    });
    await navigate(browser, "/trips?status=done");
    await waitFor(
      browser,
      `document.body.innerText.includes(${JSON.stringify(updatedTitle)}) && document.body.innerText.includes("Completed")`,
      "status update",
    );

    await clearCookies(browser);
    await login(browser, userB, process.env.CLOUDBASE_TEST_USER_B_PASSWORD);
    await navigate(browser, `/trips/${tripId}`);
    await waitFor(
      browser,
      "/This page could not be found|404/.test(document.body.innerText)",
      "B trip access denial",
    );
    const deniedTripBody = await evaluate(browser, "document.body.innerText");
    assert.match(deniedTripBody, /This page could not be found|404/);
    assert.equal(deniedTripBody.includes(updatedTitle), false);

    const forgedTitle = `${runLabel}-forged-by-b`;
    await forgeForm(browser, `/trips/${tripId}`, forms.updateInput, { title: forgedTitle });
    await forgeForm(browser, `/trips/${tripId}`, forms.deleteEntries);

    await clearCookies(browser);
    await login(browser, userA, process.env.CLOUDBASE_TEST_USER_A_PASSWORD);
    await navigate(browser, `/trips/${tripId}`);
    await waitFor(
      browser,
      `document.body.innerText.includes(${JSON.stringify(updatedTitle)})`,
      "A trip after B mutation attempts",
    );
    assert.doesNotMatch(
      await evaluate(browser, "document.body.innerText"),
      new RegExp(forgedTitle),
    );

    await clearCookies(browser);
    await verifyPublicItineraryExports(baseUrl, publicToken, {
      title: updatedTitle,
      forbidden: [publishedTitle, forgedTitle],
    });
    await navigate(browser, `/share/${publicToken}`);
    await waitFor(
      browser,
      `document.querySelector('#public-overview-panel')?.getClientRects().length > 0 &&
        document.body.innerText.includes(${JSON.stringify(updatedTitle)}) &&
        !document.body.innerText.includes(${JSON.stringify(publishedTitle)})`,
      "new CN share opens in Overview with saved edits without republishing",
    );
    // Timeline defaults the public map to the saved day-route scope. The overview
    // scope intentionally collapses adjacent POIs in the same locality, so two
    // Shanghai stops can correctly produce no whole-trip line.
    await navigate(browser, `/share/${publicToken}?view=timeline`);
    await waitFor(
      browser,
      `document.body.innerText.includes(${JSON.stringify(updatedTitle)}) &&
        !document.body.innerText.includes(${JSON.stringify(publishedTitle)})`,
      "CN anonymous public share reflects saved edits",
    );
    assert.equal(await evaluate(browser, 'location.pathname.startsWith("/share/")'), true);
    assert.equal(
      (await cookieNames(browser)).some((name) => name.startsWith("tp-cn-")),
      false,
    );
    await verifyPublicTabletViewportMatrix(browser, publicToken);
    await navigate(browser, `/share/${publicToken}?view=timeline`);
    await waitFor(
      browser,
      `document.body.innerText.includes(${JSON.stringify(updatedTitle)}) &&
        !document.body.innerText.includes(${JSON.stringify(publishedTitle)})`,
      "CN anonymous public timeline retains saved edits after tablet checks",
    );
    if (requireAmapSmoke) {
      await waitFor(
        browser,
        'Boolean(window.AMap && document.querySelector(".amap-container")) && Number(document.querySelector("[data-amap-line-count]")?.dataset.amapLineCount) > 0',
        "public AMap route canvas",
      );
      const publicResources = await evaluate(
        browser,
        'performance.getEntriesByType("resource").map((entry) => entry.name)',
      );
      assert.equal(
        publicResources.some((url) => /googleapis|maps\.google|gstatic/i.test(url)),
        false,
      );
    }
    await verifyPublicShareMapAndDialog(browser);

    await login(browser, userA, process.env.CLOUDBASE_TEST_USER_A_PASSWORD);
    await navigate(browser, `/trips/${tripId}`);
    await waitFor(
      browser,
      `document.body.innerText.includes(${JSON.stringify(updatedTitle)}) &&
        Boolean([...document.querySelectorAll('button[data-i18n-aria-label="Trip menu"]')]
          .find((button) => button.getClientRects().length && !button.disabled))`,
      "owner trip before UI deletion",
      45_000,
    );
    await deleteTripThroughUi(browser, tripId);
    await navigate(browser, "/trips");
    await waitForReactHydration(
      browser,
      "document.querySelector('button[data-i18n-aria-label=\"Account menu\"]')",
      "hydrated trip list account menu",
    );
    await clickElement(
      browser,
      "document.querySelector('button[data-i18n-aria-label=\"Account menu\"]')",
      "Account menu",
    );
    try {
      await waitFor(
        browser,
        "Boolean(document.querySelector('button[data-i18n-aria-label=\"Log out\"]'))",
        "trip list logout control",
      );
    } catch (error) {
      const diagnostics = await evaluate(
        browser,
        "({ body: document.body.innerText.slice(0, 1600), path: location.pathname, url: location.href })",
      );
      throw new Error(
        `${error instanceof Error ? error.message : error} ${JSON.stringify({
          ...diagnostics,
          cookies: await cookieMetadata(browser),
        })}`,
      );
    }
    await waitForReactHydration(
      browser,
      "document.querySelector('button[data-i18n-aria-label=\"Log out\"]')",
      "hydrated trip list logout control",
    );
    await clickElement(
      browser,
      "document.querySelector('button[data-i18n-aria-label=\"Log out\"]')",
      "Log out",
    );
    await waitFor(browser, 'location.pathname === "/"', "logout");
    names = await cookieNames(browser);
    assert(!names.some((name) => name.startsWith("tp-cn-")));
    await navigate(browser, "/trips");
    assert.equal(await evaluate(browser, "location.pathname"), "/login");
  } catch (error) {
    const diagnostics = safeApplicationDiagnostics(applicationServerDiagnostics);
    const message = safeApplicationDiagnostics(
      error instanceof Error ? (error.stack ?? error.message) : error,
    );
    assertionError = diagnostics
      ? new Error(`${message}\nNext.js diagnostics:\n${diagnostics}`, { cause: error })
      : new Error(message, { cause: error });
  } finally {
    const recordCleanupFailure = (error) => {
      assertionError = new AggregateError(
        [assertionError, error].filter(Boolean),
        "Phase 3 application E2E or fixture cleanup failed.",
      );
    };
    try {
      const guestRecoveryId =
        guestTripId ||
        (guestFixture
          ? await (async () => {
              const config = loadLiveConfig();
              const { db } = await controlledDataClient(
                userA,
                config.CLOUDBASE_TEST_USER_A_PASSWORD,
              );
              const rows = await controlledData(
                () => db.from("trips").select("id").eq("guest_draft_id", guestFixture.draftId),
                "guest cleanup recovery",
              );
              return rows[0]?.id;
            })()
          : undefined);
      const results = [];
      for (const fixtureId of [tripId, guestRecoveryId]) {
        if (fixtureId && !results.some(({ id }) => id === fixtureId))
          results.push({ id: fixtureId, result: await cleanupFixture(fixtureId) });
      }
      cleanup = results.reduce(
        (total, entry) => ({
          deleted: total.deleted + entry.result.deleted,
          remaining: total.remaining + entry.result.remaining,
        }),
        { deleted: 0, remaining: 0 },
      );
    } catch (error) {
      recordCleanupFailure(error);
    }
    try {
      if (browser) await browser.close();
    } catch (error) {
      recordCleanupFailure(error);
    }
    try {
      if (browserTlsProxy) await browserTlsProxy.close();
    } catch (error) {
      recordCleanupFailure(error);
    }
    try {
      if (server) await stopChild(server, { processGroup: true });
    } catch (error) {
      recordCleanupFailure(error);
    }
  }
  if (cleanup) {
    console.log(
      `Fixture cleanup verified: deleted=${cleanup.deleted}, remaining=${cleanup.remaining}.`,
    );
  }
  if (assertionError) throw assertionError;
  console.log(`Phase 3 application E2E passed for controlled users A and B (${tripId}).`);
  console.log(
    "Owner and public Tablet Matrix viewport, edge, and frozen-layer contracts passed at 768/820/1024px in portrait and landscape layouts.",
  );
  console.log("CN accepted only tp-cn-* session cookies and logout cleared them.");
  if (requireAmapSmoke) {
    console.log(
      "Real UI AMap search/select/save/refresh/route/publish/public-route smoke passed with WGS-84 persistence and zero Google requests.",
    );
  }
  console.log("A list/create/detail/update/status/delete and B read/update/delete denial passed.");
  console.log("CN anonymous public-share application smoke passed without a session cookie.");
}

run().then(
  () => process.exit(0),
  (error) => {
    const render = (value) =>
      value instanceof AggregateError
        ? `${value.message}\n${value.errors.map((entry) => render(entry)).join("\n")}`
        : value instanceof Error
          ? (value.stack ?? value.message)
          : String(value);
    console.error(render(error));
    process.exit(1);
  },
);
