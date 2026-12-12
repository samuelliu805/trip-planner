import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stopChild } from "./lib/child-process.mjs";

function chromeExecutable() {
  return [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"]
    .filter(Boolean)
    .find((candidate) => existsSync(candidate));
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).once("error", reject),
  );
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  assert.equal(typeof address, "object");
  return address.port;
}

async function startApp() {
  const configured = process.env.LANDING_E2E_BASE_URL;
  if (configured) return { baseUrl: configured, close: async () => undefined };
  const port = await availablePort();
  const child = spawn(
    process.execPath,
    ["--use-env-proxy", "node_modules/next/dist/bin/next", "dev", "--webpack", "-p", String(port)],
    {
      cwd: process.cwd(),
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let diagnostics = "";
  child.stderr.on("data", (chunk) => (diagnostics = `${diagnostics}${chunk}`.slice(-2_000)));
  const baseUrl = `http://localhost:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Landing server exited early. ${diagnostics}`);
    try {
      if ((await fetch(baseUrl)).ok) return { baseUrl, close: () => stopChild(child) };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await stopChild(child);
  throw new Error(`Landing server did not become ready. ${diagnostics}`);
}

class CdpClient {
  constructor(socket) {
    this.nextId = 1;
    this.pending = new Map();
    this.errors = [];
    this.failedRequests = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (!message.id) {
        if (message.method === "Runtime.exceptionThrown")
          this.errors.push(message.params.exceptionDetails.text);
        if (message.method === "Log.entryAdded" && message.params.entry.level === "error")
          this.errors.push(message.params.entry.text);
        if (
          message.method === "Network.loadingFailed" &&
          message.params.errorText !== "net::ERR_ABORTED"
        )
          this.failedRequests.push(message.params.errorText);
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result ?? {});
    });
    this.socket = socket;
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const result = new Promise((resolve, reject) => this.pending.set(id, { reject, resolve }));
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return result;
  }
}

async function launchBrowser() {
  const executable = chromeExecutable();
  assert.ok(executable, "Chrome is required for landing E2E.");
  const profile = await mkdtemp(join(tmpdir(), "plandock-landing-"));
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader-webgl",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let diagnostics = "";
  const websocketUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome CDP timeout. ${diagnostics}`)), 30_000);
    child.stderr.on("data", (chunk) => {
      diagnostics = `${diagnostics}${chunk}`.slice(-2_000);
      const match = diagnostics.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
  });
  const socket = new WebSocket(websocketUrl);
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
    cdp.send("Log.enable", {}, sessionId),
    cdp.send("Network.enable", {}, sessionId),
  ]);
  return {
    cdp,
    sessionId,
    async close() {
      try {
        await cdp.send("Browser.close");
      } catch {}
      socket.close();
      await stopChild(child);
      await rm(profile, { force: true, maxRetries: 5, recursive: true, retryDelay: 100 });
    },
  };
}

async function evaluate(browser, expression) {
  const result = await browser.cdp.send(
    "Runtime.evaluate",
    { awaitPromise: true, expression, returnByValue: true },
    browser.sessionId,
  );
  if (result.exceptionDetails)
    throw new Error(result.exceptionDetails.exception?.description ?? "Browser evaluation failed.");
  return result.result?.value;
}

async function waitFor(browser, expression, label) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(browser, expression)) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function viewport(browser, width, height, mobile = false, coarsePointer = mobile) {
  await browser.cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { deviceScaleFactor: 1, height, mobile, width },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Emulation.setTouchEmulationEnabled",
    { enabled: coarsePointer, maxTouchPoints: coarsePointer ? 5 : 1 },
    browser.sessionId,
  );
}

async function assertLandingFrame(browser) {
  const frame = await evaluate(
    browser,
    `(() => {
      const left = document.querySelector('.plandock-nav .plandock-wordmark').getBoundingClientRect().left;
      const right = document.querySelector('.plandock-nav-actions').getBoundingClientRect().right;
      const sections = [...document.querySelectorAll('.landing-ai-story, .feature-section, .departure-story, .share-section, .landing-final-cta, .plandock-footer')].map(node => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return { name: node.className, left: rect.left + parseFloat(style.paddingLeft), right: rect.right - parseFloat(style.paddingRight) };
      });
      return { left, right, sections, heroLeft: document.querySelector('.hero-copy').getBoundingClientRect().left, width: innerWidth };
    })()`,
  );
  assert.ok(Math.abs(frame.heroLeft - frame.left) <= 1, `${frame.width}px hero frame drifted.`);
  assert.equal(frame.sections.length, 9);
  for (const section of frame.sections) {
    assert.ok(
      Math.abs(section.left - frame.left) <= 1 && Math.abs(section.right - frame.right) <= 1,
      `${frame.width}px ${section.name} does not align with the navigation frame.`,
    );
  }
}

async function navigate(browser, baseUrl, path = "/", expectedWebgl = "ready") {
  await browser.cdp.send("Page.navigate", { url: new URL(path, baseUrl).href }, browser.sessionId);
  const webglCondition = expectedWebgl
    ? ` && document.querySelector('.route-dock-canvas')?.dataset.webglState === ${JSON.stringify(expectedWebgl)}`
    : "";
  await waitFor(
    browser,
    `document.readyState === "complete" && document.querySelector('[data-testid="route-dock-hero"]')?.dataset.dockReady === 'true'${webglCondition}`,
    `${path} load`,
  );
}

async function setProgress(browser, progress) {
  await evaluate(
    browser,
    `(() => { const hero = document.querySelector('[data-testid="route-dock-hero"]'); const stage = document.querySelector('.route-dock-viewport'); scrollTo(0, (hero.offsetHeight - stage.offsetHeight) * ${progress}); window.dispatchEvent(new Event('scroll')); return true; })()`,
  );
  const expected =
    progress < 0.14
      ? "scattered"
      : progress < 0.5
        ? "routing"
        : progress < 0.75
          ? "docking"
          : "assembled";
  await waitFor(
    browser,
    `document.querySelector('[data-testid="route-dock-hero"]').dataset.dockState === ${JSON.stringify(expected)}`,
    `${Math.round(progress * 100)}% ${expected} state`,
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
}

async function screenshot(browser, directory, name) {
  if (!directory) return;
  const { data } = await browser.cdp.send(
    "Page.captureScreenshot",
    { format: "png", fromSurface: true },
    browser.sessionId,
  );
  await writeFile(join(directory, name), Buffer.from(data, "base64"));
}

async function visibleFragmentOverlaps(browser) {
  return evaluate(
    browser,
    `(() => { const fragments = [...document.querySelectorAll('[data-fragment]')].filter((node) => node.getClientRects().length && getComputedStyle(node).display !== 'none' && Number(getComputedStyle(node).opacity) > .05).map((node) => ({ kind: node.dataset.fragment, rect: node.getBoundingClientRect() })); const overlaps = []; for (let index = 0; index < fragments.length; index += 1) { for (let other = index + 1; other < fragments.length; other += 1) { const a = fragments[index]; const b = fragments[other]; const width = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left); const height = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top); if (width > 2 && height > 2) overlaps.push([a.kind, b.kind]); } } return overlaps; })()`,
  );
}

async function overlapsBetween(browser, firstSelector, secondSelector) {
  return evaluate(
    browser,
    `(() => { const visible = (selector) => [...document.querySelectorAll(selector)].filter((node) => node.getClientRects().length && getComputedStyle(node).display !== 'none' && Number(getComputedStyle(node).opacity) > .05); const first = visible(${JSON.stringify(firstSelector)}); const second = visible(${JSON.stringify(secondSelector)}); return first.flatMap((a) => second.flatMap((b) => { const aRect = a.getBoundingClientRect(); const bRect = b.getBoundingClientRect(); const width = Math.min(aRect.right, bRect.right) - Math.max(aRect.left, bRect.left); const height = Math.min(aRect.bottom, bRect.bottom) - Math.max(aRect.top, bRect.top); return width > 2 && height > 2 ? [[a.dataset.fragment ?? a.className, b.dataset.fragment ?? b.className]] : []; })); })()`,
  );
}

const app = await startApp();
const browser = await launchBrowser();
const screenshotDirectory = process.env.LANDING_E2E_SCREENSHOT_DIR;
if (screenshotDirectory) await mkdir(screenshotDirectory, { recursive: true });
try {
  await viewport(browser, 1440, 900);
  await navigate(browser, app.baseUrl);
  await assertLandingFrame(browser);
  const initial = await evaluate(
    browser,
    `({ fragments: [...document.querySelectorAll('[data-fragment]')].filter((node) => node.getClientRects().length && Number(getComputedStyle(node).opacity) > .9).length, navPosition: getComputedStyle(document.querySelector('.plandock-nav')).position, navTop: Math.round(document.querySelector('.plandock-nav').getBoundingClientRect().top), state: document.querySelector('[data-testid="route-dock-hero"]').dataset.dockState, webgl: Boolean(document.querySelector('[data-testid="route-dock-canvas"]')?.getContext('webgl2')) })`,
  );
  assert.deepEqual(initial, {
    fragments: 4,
    navPosition: "fixed",
    navTop: 0,
    state: "scattered",
    webgl: true,
  });
  assert.deepEqual(
    await visibleFragmentOverlaps(browser),
    [],
    "Desktop item cards overlap in the scattered state.",
  );
  const navigation = await evaluate(
    browser,
    `(() => { const center = (node) => { const rect = node.getBoundingClientRect(); return rect.top + rect.height / 2; }; const brand = document.querySelector('.plandock-wordmark'); const descriptor = document.querySelector('.plandock-brand-lockup > span'); const nav = document.querySelector('.plandock-nav'); const items = [...document.querySelectorAll('.plandock-nav-links a, .plandock-nav-actions > *')].map((node) => node.getBoundingClientRect()); const gaps = items.slice(1).map((rect, index) => rect.left - items[index].right); return { brandCenterDelta: Math.abs(center(brand)-center(nav)), descriptorPresent: Boolean(descriptor), gapDelta: Math.max(...gaps)-Math.min(...gaps), howItWorks: Boolean(document.querySelector('a[href="#how-it-works"]')) }; })()`,
  );
  assert.equal(navigation.descriptorPresent, false);
  assert.equal(navigation.howItWorks, false);
  assert.ok(navigation.gapDelta <= 1, `Top navigation gaps diverged: ${navigation.gapDelta}px.`);
  assert.ok(
    navigation.brandCenterDelta <= 2,
    `Brand wordmark is misaligned by ${navigation.brandCenterDelta}px.`,
  );
  const aiPlanning = await evaluate(
    browser,
    `(() => { const navLink = document.querySelector('.plandock-nav a[href="#plan-with-ai"]'); const story = document.querySelector(navLink.getAttribute('href')); return { heading: story.querySelector('h2').textContent.trim(), setupPath: story.querySelector('.landing-ai-link').getAttribute('href'), sampleDays: story.querySelectorAll('ol li').length }; })()`,
  );
  assert.deepEqual(aiPlanning, {
    heading: "Let your AI plan the trip.",
    setupPath: "/account/ai",
    sampleDays: 2,
  });
  const initialDesk = await evaluate(
    browser,
    `(() => { const workspace = document.querySelector('[data-testid="assembled-product"]'); const style = getComputedStyle(document.querySelector('.workspace-stage')); return { opacity: Number(style.opacity), transform: style.transform, visibleWorkspace: workspace.getBoundingClientRect().top < innerHeight, targets: [...document.querySelectorAll('.route-dock-viewport [data-dock-target]')].map((node) => node.dataset.dockTarget).sort() }; })()`,
  );
  assert.ok(initialDesk.opacity >= 0.3);
  assert.notEqual(initialDesk.transform, "none");
  assert.equal(initialDesk.visibleWorkspace, true);
  assert.deepEqual(initialDesk.targets, ["activity", "document", "route", "stay"]);
  const seo = await evaluate(
    browser,
    `(() => { const canonical = document.querySelector('link[rel="canonical"]'); const data = JSON.parse(document.querySelector('script[type="application/ld+json"]').textContent); return { canonicalPath: new URL(canonical.href).pathname, description: document.querySelector('meta[name="description"]').content, graphTypes: data['@graph'].map((entry) => entry['@type']), title: document.title }; })()`,
  );
  assert.equal(seo.canonicalPath, "/");
  assert.match(seo.description, /route/i);
  assert.deepEqual(seo.graphTypes, ["WebSite", "WebApplication"]);
  assert.equal(seo.title, "ThereWeGo行至 - Collaborative trip planner");
  const icons = await evaluate(
    browser,
    `(async () => {
      const link = rel => document.querySelector('link[rel="' + rel + '"]').href;
      const manifest = await (await fetch(link("manifest"))).json();
      const sources = [link("apple-touch-icon"), ...manifest.icons.map(icon => icon.src)];
      const sizes = await Promise.all(sources.map(async src => {
        const image = new Image();
        image.src = src;
        await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      }));
      const favicon = await (await fetch(link("icon"))).text();
      return { sizes, theme: manifest.theme_color, waypoint: favicon.includes("#ff5a36") };
    })()`,
  );
  assert.deepEqual(icons, {
    sizes: [
      [180, 180],
      [192, 192],
      [512, 512],
    ],
    theme: "#15233c",
    waypoint: true,
  });
  const registration = await evaluate(
    browser,
    `(() => { const link = document.querySelector('.plandock-footer .site-registration a'); return { href: link?.href, text: link?.textContent.trim() }; })()`,
  );
  assert.deepEqual(registration, {
    href: "https://beian.miit.gov.cn/",
    text: "沪ICP备2026049500号-1",
  });
  await screenshot(browser, screenshotDirectory, "01-scattered-desktop.png");

  await viewport(browser, 2560, 1389);
  await navigate(browser, app.baseUrl);
  await assertLandingFrame(browser);
  const ultraWide = await evaluate(
    browser,
    `(() => { const nav = document.querySelector('.plandock-wordmark').getBoundingClientRect(); const copy = document.querySelector('.hero-copy').getBoundingClientRect(); const workspace = document.querySelector('.workspace-stage').getBoundingClientRect(); const rail = document.querySelector('.scene-state').getBoundingClientRect(); return { alignment: Math.abs(nav.left-copy.left), headingSize: parseFloat(getComputedStyle(document.querySelector('.hero-copy h1')).fontSize), railBottom: rail.bottom, viewport: innerHeight, workspaceWidth: workspace.width }; })()`,
  );
  assert.ok(
    ultraWide.alignment <= 1,
    `Ultra-wide brand alignment drifted: ${ultraWide.alignment}px.`,
  );
  assert.ok(
    ultraWide.headingSize >= 100,
    `Ultra-wide heading stayed too small: ${ultraWide.headingSize}px.`,
  );
  assert.ok(
    ultraWide.workspaceWidth >= 900,
    `Ultra-wide workspace stayed too small: ${ultraWide.workspaceWidth}px.`,
  );
  assert.ok(
    ultraWide.railBottom <= ultraWide.viewport * 0.82,
    "Ultra-wide state rail fell below the composed scene.",
  );
  await viewport(browser, 1440, 900);
  await navigate(browser, app.baseUrl);

  for (const [progress, expected] of [
    [0.25, "routing"],
    [0.49, "routing"],
    [0.7, "docking"],
  ]) {
    await setProgress(browser, progress);
    assert.equal(
      await evaluate(
        browser,
        `document.querySelector('[data-testid="route-dock-hero"]').dataset.dockState`,
      ),
      expected,
    );
    assert.deepEqual(
      await visibleFragmentOverlaps(browser),
      [],
      `Desktop item cards overlap at ${progress} progress.`,
    );
    if (progress === 0.49) {
      assert.deepEqual(
        await overlapsBetween(browser, "[data-fragment]", ".workspace-header"),
        [],
        "A moving card covers the itinerary title while information is finding its place.",
      );
      assert.deepEqual(
        await overlapsBetween(
          browser,
          '[data-fragment="route"]',
          ".route-dock-viewport .workspace-map .map-route circle",
        ),
        [],
        "The desktop place card covers a route dot while moving into place.",
      );
      await screenshot(browser, screenshotDirectory, "02-routing-desktop.png");
    }
  }
  await setProgress(browser, 0.72);
  const alignment = await evaluate(
    browser,
    `([...document.querySelectorAll('[data-fragment]')].map((fragment) => { const target = document.querySelector('[data-dock-target="' + fragment.dataset.fragment + '"]'); const a = fragment.getBoundingClientRect(); const b = target.getBoundingClientRect(); return { delta: Math.max(Math.abs(a.left-b.left), Math.abs(a.top-b.top), Math.abs(a.width-b.width), Math.abs(a.height-b.height)), opacity: Number(getComputedStyle(fragment).opacity) }; }))`,
  );
  for (const item of alignment) {
    assert.ok(item.delta <= 2, `Dock alignment exceeded 2px: ${JSON.stringify(alignment)}`);
    assert.equal(item.opacity, 1);
  }
  await screenshot(browser, screenshotDirectory, "03-docking-desktop.png");

  for (const progress of [0.9, 1]) {
    await setProgress(browser, progress);
    const assembled = await evaluate(
      browser,
      `(() => { const hero = document.querySelector('[data-testid="route-dock-hero"]'); const product = document.querySelector('[data-testid="assembled-product"]'); const rect = product.getBoundingClientRect(); return { hold: (hero.offsetHeight-innerHeight)*.25 >= innerHeight*.4, nextTop: document.querySelector('.matrix-section').getBoundingClientRect().top, state: hero.dataset.dockState, viewport: innerHeight, visible: rect.bottom > 0 && rect.top < innerHeight && getComputedStyle(product).visibility !== 'hidden' }; })()`,
    );
    assert.equal(assembled.state, "assembled");
    assert.equal(assembled.visible, true);
    assert.equal(assembled.hold, true);
    assert.ok(assembled.nextTop >= assembled.viewport - 1);
    if (progress === 0.9)
      await screenshot(browser, screenshotDirectory, "04-assembled-desktop.png");
  }

  await evaluate(
    browser,
    `document.querySelector('.route-section').scrollIntoView({ block: 'center' }); true`,
  );
  await waitFor(
    browser,
    `document.querySelector('.route-section')?.dataset.revealState === 'visible'`,
    "route story reveal",
  );
  await new Promise((resolve) => setTimeout(resolve, 1_750));
  const routeStory = await evaluate(
    browser,
    `(() => { const story = document.querySelector('[data-testid="landing-route-story"]'); const path = story.querySelector('path'); return { buttons: story.querySelectorAll('.route-stops button').length, disclosure: story.querySelector('.map-disclosure')?.textContent.trim(), labels: [...story.querySelectorAll('.route-stops strong')].map((node) => node.textContent.trim()), pathLength: path.getAttribute('pathLength'), points: story.querySelectorAll('.route-point').length, stops: story.querySelectorAll('.route-stops li').length }; })()`,
  );
  assert.deepEqual(routeStory, {
    buttons: 3,
    disclosure: "Illustrative map · no live map data",
    labels: ["Louvre Museum", "Saint-Germain", "Rive Gauche"],
    pathLength: "1",
    points: 3,
    stops: 3,
  });
  await evaluate(browser, `document.querySelectorAll('.route-stops button')[0].click(); true`);
  await waitFor(
    browser,
    `document.querySelector('.route-demo').dataset.activeStop === '0' && document.querySelectorAll('.route-segment')[0].classList.contains('is-active')`,
    "first route stop selection",
  );
  await screenshot(browser, screenshotDirectory, "05-route-stop-before-desktop.png");
  await evaluate(browser, `document.querySelectorAll('.route-stops button')[0].focus(); true`);
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "ArrowRight", key: "ArrowRight", type: "keyDown" },
    browser.sessionId,
  );
  await browser.cdp.send(
    "Input.dispatchKeyEvent",
    { code: "ArrowRight", key: "ArrowRight", type: "keyUp" },
    browser.sessionId,
  );
  await waitFor(
    browser,
    `document.querySelector('.route-demo').dataset.activeStop === '1'`,
    "keyboard route stop selection",
  );
  await evaluate(browser, `document.querySelectorAll('.route-stops button')[2].click(); true`);
  await waitFor(
    browser,
    `document.querySelector('.route-demo').dataset.activeStop === '2' && document.querySelectorAll('.route-segment')[2].classList.contains('is-active')`,
    "third route stop selection",
  );
  await screenshot(browser, screenshotDirectory, "06-route-stop-after-desktop.png");

  const chapterSeams = await evaluate(
    browser,
    `(() => { const docs=document.querySelector('.documents-section').getBoundingClientRect(); const departure=document.querySelector('.departure-story').getBoundingClientRect(); const share=document.querySelector('.share-section').getBoundingClientRect(); return [departure.top-docs.bottom,share.top-departure.bottom]; })()`,
  );
  for (const gap of chapterSeams)
    assert.ok(Math.abs(gap) <= 1, `A background gap returned between chapters: ${gap}px`);
  const visualChapters = await evaluate(
    browser,
    `(() => { const imageSource = (node) => { const url = new URL(node.currentSrc); return url.searchParams.get('url') ?? url.pathname; }; return { departureImage: imageSource(document.querySelector('.departure-story > img')), hasHeroPostcard: Boolean(document.querySelector('.hero-postcard')), hasIntro: Boolean(document.querySelector('.landing-intro')) }; })()`,
  );
  assert.equal(visualChapters.hasIntro, false);
  assert.equal(visualChapters.hasHeroPostcard, false);
  assert.match(visualChapters.departureImage, /travel-desk\.webp/);

  await evaluate(
    browser,
    `document.querySelector('#share-demo').scrollIntoView({ block: 'center' }); true`,
  );
  await waitFor(
    browser,
    `document.querySelector('.share-story')?.dataset.shareState === 'published' && Number(getComputedStyle(document.querySelector('.landing-public-sheet')).opacity) > .99`,
    "read-only share sample",
  );
  const shareStory = await evaluate(
    browser,
    `(() => { const story = document.querySelector('.share-story'); const sheet = story.querySelector('.landing-public-sheet'); return { accessNotes: story.querySelectorAll('.share-access-note > span').length, brand: sheet.querySelector('.public-brand-wordmark')?.textContent.trim(), hasLocalLabel: Boolean(sheet.querySelector('.landing-public-ribbon small')), hasProductionOverview: Boolean(sheet.querySelector('.public-overview.overview-v4')), hasRoute: Boolean(sheet.querySelector('.landing-public-route svg')), hasSampleEntry: Boolean(story.querySelector('.share-sample-entry')), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, signature: sheet.querySelector('.landing-public-signature strong')?.textContent.trim(), toggles: story.querySelectorAll('.share-view-toggle button').length, visible: getComputedStyle(sheet).visibility === 'visible' && Number(getComputedStyle(sheet).opacity) > .99 }; })()`,
  );
  assert.deepEqual(shareStory, {
    accessNotes: 2,
    brand: "ThereWeGo 行至",
    hasLocalLabel: false,
    hasProductionOverview: true,
    hasRoute: true,
    hasSampleEntry: false,
    overflow: 0,
    signature: "ThereWeGo 行至",
    toggles: 2,
    visible: true,
  });
  const shareRouteAlignment = await evaluate(
    browser,
    `(() => { const plot = document.querySelector('.landing-public-route-plot'); const circles = [...plot.querySelectorAll('circle')]; const labels = [...plot.querySelectorAll('.landing-public-route-labels small')]; const center = (node) => { const rect = node.getBoundingClientRect(); return rect.left + rect.width / 2; }; return { delta: Math.max(...circles.map((circle, index) => Math.abs(center(circle) - center(labels[index])))), labelCount: labels.length, plotWidth: plot.getBoundingClientRect().width }; })()`,
  );
  assert.equal(shareRouteAlignment.labelCount, 3);
  assert.ok(
    shareRouteAlignment.delta <= 1,
    `Share route labels drifted from their dots: ${JSON.stringify(shareRouteAlignment)}.`,
  );
  assert.ok(shareRouteAlignment.plotWidth <= 361);
  await screenshot(browser, screenshotDirectory, "08-share-after-desktop.png");
  await evaluate(
    browser,
    `document.querySelector('.share-view-toggle button[aria-pressed="false"]').click(); true`,
  );
  await waitFor(
    browser,
    `document.querySelector('.share-story').dataset.shareState === 'planning' && getComputedStyle(document.querySelector('.share-planner-source')).visibility === 'visible'`,
    "planning share preview",
  );
  await new Promise((resolve) => setTimeout(resolve, 950));
  await screenshot(browser, screenshotDirectory, "07-share-before-desktop.png");
  assert.equal(await evaluate(browser, `document.querySelector('.share-replay')`), null);
  await evaluate(
    browser,
    `document.querySelectorAll('.share-view-toggle button')[1].click(); true`,
  );
  await waitFor(
    browser,
    `document.querySelector('.share-story').dataset.shareState === 'published'`,
    "share result selected",
  );

  for (const [width, height] of [
    [1280, 800],
    [1024, 768],
    [1180, 820],
    [820, 1180],
    [768, 1024],
    [430, 932],
    [390, 844],
    [360, 800],
  ]) {
    const tablet = width >= 700 && width <= 1366;
    await viewport(browser, width, height, width < 700, width < 700 || tablet);
    await navigate(browser, app.baseUrl);
    await assertLandingFrame(browser);
    if (tablet) {
      assert.equal(
        await evaluate(browser, `matchMedia('(pointer: coarse)').matches`),
        true,
        `${width}px tablet emulation did not expose a coarse pointer.`,
      );
      for (const cardProgress of [0, 0.25, 0.35, 0.4, 0.49]) {
        await setProgress(browser, cardProgress);
        assert.deepEqual(
          await visibleFragmentOverlaps(browser),
          [],
          `${width}px item cards overlap at ${cardProgress} progress.`,
        );
      }
      await setProgress(browser, 0);
      if (height <= 900) {
        const tabletScale = await evaluate(
          browser,
          `(() => { const matrix = new DOMMatrix(getComputedStyle(document.querySelector('.workspace-stage')).transform); return Math.hypot(matrix.a, matrix.b); })()`,
        );
        assert.ok(
          tabletScale <= 0.862,
          `${width}px short tablet workspace grew to ${tabletScale}.`,
        );
      }
      for (const layoutProgress of [0, 0.2, 0.35, 0.49, 0.6, 0.76, 0.9]) {
        await setProgress(browser, layoutProgress);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const tabletGap = await evaluate(
          browser,
          `(() => { const rail = document.querySelector('.scene-state').getBoundingClientRect(); const product = document.querySelector('.workspace-stage').getBoundingClientRect(); return rail.top - product.bottom; })()`,
        );
        assert.ok(
          tabletGap >= 24,
          `${width}px tablet workspace overlaps its state rail at ${layoutProgress}: ${tabletGap}px.`,
        );
        if (width === 1280 && layoutProgress === 0.35) {
          await screenshot(browser, screenshotDirectory, "31-tablet-routing-clearance.png");
        }
      }
      const stateAlignment = await evaluate(
        browser,
        `Math.max(...[...document.querySelectorAll('.scene-state > div')].map((item) => { const dot = item.querySelector(':scope > span').getBoundingClientRect(); const label = item.querySelector('strong').getBoundingClientRect(); return Math.abs((dot.top + dot.bottom) / 2 - (label.top + label.bottom) / 2); }))`,
      );
      assert.ok(
        stateAlignment <= 1,
        `${width}px state dots and labels drifted by ${stateAlignment}px.`,
      );
      await setProgress(browser, 0);
    }
    if (width < 700) {
      await waitFor(
        browser,
        `document.querySelector('.workspace-stage').style.getPropertyValue('--mobile-workspace-scale').length > 0`,
        `${width}px mobile workspace measurement`,
      );
      const visibleFragments = await evaluate(
        browser,
        `[...document.querySelectorAll('[data-fragment]')].filter((node) => node.getClientRects().length && getComputedStyle(node).display !== 'none').length`,
      );
      assert.equal(visibleFragments, 2, `${width}px should keep two readable loose cards.`);
      assert.deepEqual(
        await visibleFragmentOverlaps(browser),
        [],
        `${width}px loose mobile cards overlap.`,
      );
      assert.equal(
        await evaluate(
          browser,
          `Boolean(document.querySelector('[data-testid="route-dock-canvas"]')?.getContext('webgl2'))`,
        ),
        true,
        `${width}px should render the route circle with WebGL.`,
      );
      const initialClearance = await evaluate(
        browser,
        `(() => { const copy = document.querySelector('.hero-copy').getBoundingClientRect(); const workspace = document.querySelector('.workspace-stage').getBoundingClientRect(); const action = document.querySelector('.hero-actions').getBoundingClientRect(); const looseCards = [...document.querySelectorAll('[data-fragment]')].filter((node) => getComputedStyle(node).display !== 'none').map((node) => node.getBoundingClientRect()); return { cardGap: Math.min(...looseCards.map((card) => card.top-action.bottom)), workspaceGap: workspace.top-copy.bottom }; })()`,
      );
      assert.ok(
        initialClearance.workspaceGap >= 28,
        `${width}px workspace overlaps the hero copy: ${JSON.stringify(initialClearance)}`,
      );
      assert.ok(
        initialClearance.cardGap >= 20,
        `${width}px loose card overlaps Start planning: ${JSON.stringify(initialClearance)}`,
      );
    }
    const initialWorkspaceScale = await evaluate(
      browser,
      `(() => { const matrix = new DOMMatrix(getComputedStyle(document.querySelector('.workspace-stage')).transform); return Math.hypot(matrix.a, matrix.b); })()`,
    );
    await setProgress(browser, 0.9);
    const animationEndpoint = await evaluate(
      browser,
      `(() => { const copy = document.querySelector('.hero-copy').getBoundingClientRect(); const product = document.querySelector('[data-testid="assembled-product"]').getBoundingClientRect(); const matrix = new DOMMatrix(getComputedStyle(document.querySelector('.workspace-stage')).transform); return { copyBottom: copy.bottom, productBottom: product.bottom, productTop: product.top, scale: Math.hypot(matrix.a, matrix.b), viewport: innerHeight }; })()`,
    );
    if (width <= 1366) {
      assert.ok(
        Math.abs(animationEndpoint.scale - initialWorkspaceScale) <= 0.002,
        `${width}px workspace changed scale while scrolling.`,
      );
    }
    if (width < 700) {
      assert.ok(
        animationEndpoint.productTop - animationEndpoint.copyBottom >= 23,
        `The ${width}px assembled workspace overlapped the hero copy.`,
      );
      assert.ok(
        animationEndpoint.productBottom <= animationEndpoint.viewport - 12,
        `The ${width}px assembled workspace was cut off at the animation endpoint.`,
      );
    }
    await evaluate(
      browser,
      `(() => { const track = document.querySelector('[data-testid="route-dock-hero"]'); scrollTo(0, track.offsetHeight - innerHeight); window.dispatchEvent(new Event('scroll')); return true; })()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    const responsive = await evaluate(
      browser,
      `(() => { const track = document.querySelector('[data-testid="route-dock-hero"]'); const hero = track.closest('.route-dock-hero'); const stage = hero.querySelector('.route-dock-viewport'); const canvas = hero.querySelector('.route-dock-canvas'); const fragments = hero.querySelector('.fragment-layer'); const signIn = document.querySelector('.nav-sign-in'); return { assembled: document.querySelector('[data-testid="assembled-product"]').getBoundingClientRect().bottom <= innerHeight, canvasHeight: canvas.offsetHeight, fragmentHeight: fragments.offsetHeight, heroHeight: hero.offsetHeight, navPosition: getComputedStyle(document.querySelector('.plandock-nav')).position, navTop: Math.round(document.querySelector('.plandock-nav').getBoundingClientRect().top), nextTop: document.querySelector('.matrix-section').getBoundingClientRect().top, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, signInHeight: signIn?.getBoundingClientRect().height ?? 0, signInVisible: Boolean(signIn?.getClientRects().length), stageHeight: stage.offsetHeight, state: track.dataset.dockState, trackHeight: track.offsetHeight, viewport: innerHeight }; })()`,
    );
    assert.equal(responsive.state, "assembled");
    assert.equal(responsive.assembled, true);
    assert.equal(responsive.navPosition, "fixed");
    assert.equal(responsive.navTop, 0);
    assert.ok(responsive.overflow <= 1, `${width}px overflowed by ${responsive.overflow}px`);
    if (width < 700) {
      assert.equal(responsive.signInVisible, true, `Sign in was hidden at ${width}px.`);
      assert.ok(responsive.signInHeight >= 44, `Sign in was below 44px at ${width}px.`);
      assert.ok(
        Math.abs(responsive.stageHeight - responsive.viewport) <= 1,
        `The ${width}px hero stage no longer matches the visible viewport.`,
      );
      assert.ok(
        Math.abs(responsive.heroHeight - responsive.trackHeight) <= 1,
        `The ${width}px hero and track heights diverged.`,
      );
      assert.ok(Math.abs(responsive.canvasHeight - responsive.stageHeight) <= 1);
      assert.ok(Math.abs(responsive.fragmentHeight - responsive.stageHeight) <= 1);
      assert.ok(
        Math.abs((responsive.trackHeight - responsive.stageHeight) / responsive.viewport - 0.9) <
          0.02,
      );
      assert.ok(responsive.nextTop >= responsive.viewport - 1);
    }
    if (width === 390) await screenshot(browser, screenshotDirectory, "09-assembled-mobile.png");

    // Regression: the state rail owns space below the product, including B on tablets.
    await setProgress(browser, 0.6);
    await new Promise((resolve) => setTimeout(resolve, 750));
    assert.deepEqual(
      await visibleFragmentOverlaps(browser),
      [],
      `${width}px item cards overlap in the docking state.`,
    );
    const clearance = await evaluate(
      browser,
      `(() => { const rail = document.querySelector('.scene-state').getBoundingClientRect(); const product = document.querySelector('.workspace-stage').getBoundingClientRect(); const copy = document.querySelector('.hero-copy').getBoundingClientRect(); return { productGap: rail.top - product.bottom, copyGap: rail.top - copy.bottom }; })()`,
    );
    assert.ok(
      clearance.productGap >= 16,
      `${width}px B product overlaps its state rail: ${JSON.stringify(clearance)}`,
    );
    assert.ok(clearance.copyGap >= 8, `${width}px B copy overlaps its state rail`);

    await evaluate(
      browser,
      `document.querySelector('.share-view-toggle button').click(); document.querySelector('#share-demo').scrollIntoView({block:'start'}); true`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const planningFit = await evaluate(
      browser,
      `(() => { const stage = document.querySelector('.share-stage').getBoundingClientRect(); const source = document.querySelector('.share-planner-source').getBoundingClientRect(); const note = document.querySelector('.share-access-note').getBoundingClientRect(); const sourceContent = document.querySelector('.share-planner-source .plandock-workspace').getBoundingClientRect(); return { blank: stage.height-sourceContent.height, gap: note.top-source.bottom, overflow: document.documentElement.scrollWidth-document.documentElement.clientWidth, state: document.querySelector('.share-story').dataset.shareState }; })()`,
    );
    assert.equal(planningFit.state, "planning");
    assert.ok(
      Math.abs(planningFit.blank) <= 3,
      `${width}px planning view reserves unused space: ${JSON.stringify(planningFit)}`,
    );
    assert.ok(planningFit.gap >= 16 && planningFit.gap <= 40);
    assert.ok(planningFit.overflow <= 1);
    if (width === 1280) {
      await evaluate(
        browser,
        `document.querySelectorAll('.share-view-toggle button')[1].click(); true`,
      );
      await waitFor(
        browser,
        `document.querySelector('.share-story').dataset.shareState === 'published' && Number(getComputedStyle(document.querySelector('.landing-public-sheet')).opacity) > .99 && getComputedStyle(document.querySelector('.landing-public-route')).transform === 'none'`,
        "tablet share result",
      );
      const tabletRouteAlignment = await evaluate(
        browser,
        `(() => { const plot = document.querySelector('.landing-public-route-plot'); const route = document.querySelector('.landing-public-route'); const circles = [...plot.querySelectorAll('circle')]; const labels = [...plot.querySelectorAll('.landing-public-route-labels small')]; const center = (node) => { const rect = node.getBoundingClientRect(); return rect.left + rect.width / 2; }; const routeRect = route.getBoundingClientRect(); const plotRect = plot.getBoundingClientRect(); return { centerDelta: Math.abs(plotRect.left + plotRect.width / 2 - (routeRect.left + routeRect.width / 2)), dotLabelDelta: Math.max(...circles.map((circle, index) => Math.abs(center(circle) - center(labels[index])))), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()`,
      );
      assert.ok(
        tabletRouteAlignment.centerDelta <= 1,
        `Tablet share route plot is not centered with its label: ${JSON.stringify(tabletRouteAlignment)}.`,
      );
      assert.ok(
        tabletRouteAlignment.dotLabelDelta <= 1,
        `Tablet share route labels drifted from their dots: ${JSON.stringify(tabletRouteAlignment)}.`,
      );
      assert.ok(tabletRouteAlignment.overflow <= 1);
      await screenshot(browser, screenshotDirectory, "33-tablet-share-route-alignment.png");
    }
    if (width === 390) {
      await evaluate(
        browser,
        `document.querySelector('.share-story-actions').scrollIntoView({block:'start'}); scrollBy(0,-90); true`,
      );
      await screenshot(browser, screenshotDirectory, "11-planning-mobile.png");
      await evaluate(
        browser,
        `document.querySelectorAll('.share-view-toggle button')[1].click(); true`,
      );
      await waitFor(
        browser,
        `document.querySelector('.share-story').dataset.shareState === 'published'`,
        "compact mobile share result",
      );
      await new Promise((resolve) => setTimeout(resolve, 950));
      const mobileShare = await evaluate(
        browser,
        `(() => { const days = [...document.querySelectorAll('.landing-public-sheet .overview-day-v4')]; const rects = days.map((day) => day.getBoundingClientRect()); return { days: days.length, height: document.querySelector('.landing-public-sheet').offsetHeight, oneColumn: rects.every((rect, index) => index === 0 || rect.top >= rects[index - 1].bottom - 1), overflow: document.documentElement.scrollWidth-document.documentElement.clientWidth }; })()`,
      );
      assert.equal(mobileShare.days, 3);
      assert.equal(mobileShare.oneColumn, true);
      assert.ok(
        mobileShare.height <= 1900,
        `390px share sample is too tall: ${mobileShare.height}px`,
      );
      assert.ok(mobileShare.overflow <= 1);
    }
  }

  await evaluate(
    browser,
    `(() => { const track = document.querySelector('[data-testid="route-dock-hero"]'); scrollTo(0, track.offsetHeight - innerHeight); window.dispatchEvent(new Event('scroll')); return true; })()`,
  );
  await new Promise((resolve) => setTimeout(resolve, 120));
  const canvasTailCoverage = await evaluate(
    browser,
    `(() => { const canvas = document.querySelector('.route-dock-canvas').getBoundingClientRect(); const canvasTrack = document.querySelector('.route-dock-canvas-track').getBoundingClientRect(); const hero = document.querySelector('.route-dock-hero').getBoundingClientRect(); return { canvasBottom: canvas.bottom, canvasTop: canvas.top, canvasTrackBottom: canvasTrack.bottom, heroBottom: hero.bottom, nextTop: document.querySelector('.matrix-section').getBoundingClientRect().top, viewport: innerHeight }; })()`,
  );
  assert.ok(canvasTailCoverage.canvasTop <= 1);
  assert.ok(canvasTailCoverage.canvasBottom >= canvasTailCoverage.viewport - 1);
  assert.ok(Math.abs(canvasTailCoverage.canvasTrackBottom - canvasTailCoverage.heroBottom) <= 1);
  assert.ok(canvasTailCoverage.nextTop >= canvasTailCoverage.viewport - 1);

  await viewport(browser, 390, 844, true);
  await navigate(browser, app.baseUrl);
  await setProgress(browser, 0.25);
  const scrollBeforePageshow = await evaluate(browser, `window.scrollY`);
  await evaluate(
    browser,
    `window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); true`,
  );
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(await evaluate(browser, `window.scrollY`), scrollBeforePageshow);
  assert.equal(
    await evaluate(
      browser,
      `document.querySelector('[data-testid="route-dock-hero"]').dataset.dockState`,
    ),
    "routing",
  );
  await navigate(browser, app.baseUrl);

  await evaluate(
    browser,
    `(() => { const nav = document.querySelector('.plandock-nav'); const account = document.querySelector('.nav-sign-in'); nav.dataset.authenticated = 'true'; account.classList.add('nav-account'); account.innerHTML = '<span class="nav-account-label" dir="ltr">liushu805@gmail.com</span>'; return true; })()`,
  );
  const accountTruncation = await evaluate(
    browser,
    `(() => { const account = document.querySelector('.nav-account'); const label = account.querySelector('.nav-account-label'); const accountRect = account.getBoundingClientRect(); const navRect = document.querySelector('.plandock-nav').getBoundingClientRect(); const style = getComputedStyle(label); return { direction: style.direction, left: accountRect.left, navLeft: navRect.left, navRight: navRect.right, overflowed: label.scrollWidth > label.clientWidth, right: accountRect.right, textOverflow: style.textOverflow }; })()`,
  );
  assert.equal(accountTruncation.direction, "ltr");
  assert.equal(accountTruncation.textOverflow, "ellipsis");
  assert.equal(accountTruncation.overflowed, true);
  assert.ok(accountTruncation.left >= accountTruncation.navLeft);
  assert.ok(accountTruncation.right <= accountTruncation.navRight);
  assert.equal(
    await evaluate(browser, `document.querySelector('.plandock-nav .nav-region-switch')`),
    null,
  );
  assert.equal(
    await evaluate(
      browser,
      `document.querySelector('.plandock-footer .footer-region-switch')?.textContent.trim()`,
    ),
    "Go to China site",
  );
  const mobileEditorialLayout = await evaluate(
    browser,
    `(() => { const section = document.querySelector('.matrix-section'); section.scrollIntoView({block:'start'}); const photo = section.querySelector('.feature-matrix-photo'); const footer = document.querySelector('.plandock-footer'); const footerBrand = footer.querySelector('.plandock-wordmark').getBoundingClientRect(); const footerCopyright = footer.querySelector(':scope > p').getBoundingClientRect(); const footerNav = footer.querySelector(':scope > nav').getBoundingClientRect(); const footerCenters = [footerBrand, footerCopyright, footerNav].map((rect) => (rect.top + rect.bottom) / 2); const navActions = [...document.querySelector('.plandock-nav-actions').children].filter((node) => node.getClientRects().length).map((node) => node.getBoundingClientRect()); const transport = section.querySelector('.feature-matrix-transport'); const icon = transport.querySelector('svg').getBoundingClientRect(); const transportRect = transport.getBoundingClientRect(); const nowrap = [...section.querySelectorAll('.feature-matrix-row:not(.is-header)')].every((row) => [...row.children].slice(1).every((cell) => getComputedStyle(cell).whiteSpace === 'nowrap')); return { footerCenterDelta: Math.abs((footerBrand.left + footerBrand.right) / 2 - document.documentElement.clientWidth / 2), footerRhythmDelta: Math.abs((footerCenters[1] - footerCenters[0]) - (footerCenters[2] - footerCenters[1])), mobilePhotoHidden: getComputedStyle(photo).display === 'none', iconCenterDelta: Math.abs((icon.top + icon.bottom) / 2 - (transportRect.top + transportRect.bottom) / 2), navActionGap: navActions[1].left - navActions[0].right, nowrap, transportDirection: getComputedStyle(transport).flexDirection }; })()`,
  );
  assert.equal(mobileEditorialLayout.mobilePhotoHidden, true);
  await waitFor(
    browser,
    `document.querySelector('.matrix-section')?.dataset.revealState === 'visible'`,
    "mobile feature chapter reveal",
  );
  await new Promise((resolve) => setTimeout(resolve, 450));
  await screenshot(browser, screenshotDirectory, "28-mobile-feature-spacing.png");
  assert.ok(mobileEditorialLayout.footerCenterDelta <= 1);
  assert.ok(mobileEditorialLayout.footerRhythmDelta <= 1);
  assert.ok(mobileEditorialLayout.iconCenterDelta <= 1);
  assert.ok(Math.abs(mobileEditorialLayout.navActionGap - 8) <= 1);
  assert.equal(mobileEditorialLayout.nowrap, true);
  assert.equal(mobileEditorialLayout.transportDirection, "row");
  await evaluate(browser, `scrollTo(0, document.documentElement.scrollHeight); true`);
  await new Promise((resolve) => setTimeout(resolve, 120));
  await screenshot(browser, screenshotDirectory, "32-mobile-footer-rhythm.png");
  await navigate(browser, app.baseUrl);

  const revealBefore = await evaluate(
    browser,
    `(() => { const section = document.querySelector('.landing-reveal-section[data-reveal-state="pending"]'); const target = section.firstElementChild; scrollBy(0, target.getBoundingClientRect().top - innerHeight * 1.04); window.dispatchEvent(new Event('scroll')); return true; })()`,
  );
  assert.equal(revealBefore, true);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(
    await evaluate(
      browser,
      `document.querySelector('.landing-reveal-section')?.dataset.revealState`,
    ),
    "pending",
  );
  await evaluate(
    browser,
    `(() => { const section = document.querySelector('.landing-reveal-section'); const target = section.firstElementChild; scrollBy(0, target.getBoundingClientRect().top - innerHeight * .99); window.dispatchEvent(new Event('scroll')); return true; })()`,
  );
  await waitFor(
    browser,
    `document.querySelector('.landing-reveal-section')?.dataset.revealState === 'visible'`,
    "in-viewport landing section reveal",
  );
  const revealTriggered = await evaluate(
    browser,
    `(() => { const section = document.querySelector('.landing-reveal-section'); const target = section.firstElementChild.getBoundingClientRect(); return { targetTop: target.top, viewport: innerHeight }; })()`,
  );
  assert.ok(revealTriggered.targetTop >= 0);
  assert.ok(revealTriggered.targetTop >= revealTriggered.viewport * 0.92);
  assert.ok(revealTriggered.targetTop <= revealTriggered.viewport);

  await evaluate(
    browser,
    `document.querySelector('.route-section').scrollIntoView({ block: 'start' }); true`,
  );
  const mobileRouteStops = await evaluate(
    browser,
    `(() => { const story = document.querySelector('.route-demo'); const stops = story.querySelector('.route-stops').getBoundingClientRect(); const map = story.querySelector('.route-map').getBoundingClientRect(); return { buttons: [...story.querySelectorAll('.route-stops button')].map((button) => button.getBoundingClientRect().height), mapTop: map.top, stopsBottom: stops.bottom }; })()`,
  );
  assert.ok(mobileRouteStops.stopsBottom <= mobileRouteStops.mapTop + 1);
  for (const height of mobileRouteStops.buttons) assert.ok(height >= 44);

  await browser.cdp.send(
    "Emulation.setEmulatedMedia",
    { features: [{ name: "prefers-reduced-motion", value: "reduce" }] },
    browser.sessionId,
  );
  await viewport(browser, 1440, 900);
  await navigate(browser, app.baseUrl, "/", null);
  await waitFor(
    browser,
    `document.querySelector('[data-testid="route-dock-hero"]').dataset.dockState === 'assembled'`,
    "reduced-motion assembled state",
  );
  assert.equal(
    await evaluate(
      browser,
      `[...document.querySelectorAll('[data-fragment]')].every((node) => Number(getComputedStyle(node).opacity) === 0) && document.querySelector('[data-testid="assembled-product"]').getBoundingClientRect().top < innerHeight`,
    ),
    true,
  );
  await screenshot(browser, screenshotDirectory, "10-reduced-motion.png");

  for (const index of [0, 1]) {
    await evaluate(
      browser,
      `document.querySelectorAll('.share-view-toggle button')[${index}].click(); true`,
    );
    await waitFor(
      browser,
      `getComputedStyle(document.querySelector('${index === 0 ? ".share-planner-source" : ".landing-public-sheet"}')).visibility === 'visible'`,
      "reduced-motion preview selection",
    );
  }

  await browser.cdp.send("Emulation.setEmulatedMedia", { features: [] }, browser.sessionId);
  await navigate(browser, app.baseUrl, "/?webgl=off", "fallback");
  await waitFor(
    browser,
    `document.querySelector('.route-dock-canvas').dataset.webglState === 'fallback'`,
    "WebGL fallback",
  );
  assert.equal(
    await evaluate(
      browser,
      `document.querySelector('[data-testid="route-dock-hero"]').dataset.dockState`,
    ),
    "assembled",
  );
  const routes = await evaluate(
    browser,
    `Promise.all(['/guest','/login','/privacy','/terms','/support','/robots.txt','/sitemap.xml'].map(async (path) => [path, (await fetch(path)).status]))`,
  );
  for (const [path, status] of routes) assert.equal(status, 200, `${path} returned ${status}`);
  const authBranding = await evaluate(
    browser,
    `Promise.all(['/login','/signup'].map(async (path) => { const html = await (await fetch(path)).text(); const page = new DOMParser().parseFromString(html, 'text/html'); page.querySelectorAll('script, style').forEach((node) => node.remove()); return [path, { brand: page.querySelector('header a')?.textContent.trim(), oldBrand: /Trip Planner/i.test(page.body.textContent) }]; }))`,
  );
  for (const [path, branding] of authBranding) {
    assert.equal(branding.brand, "ThereWeGo 行至", `${path} lost the shared brand header.`);
    assert.equal(branding.oldBrand, false, `${path} still exposes the old product name.`);
  }
  const discoveryFiles = await evaluate(
    browser,
    `Promise.all(['/robots.txt','/sitemap.xml'].map(async (path) => [path, await (await fetch(path)).text()]))`,
  );
  const discoveryByPath = Object.fromEntries(discoveryFiles);
  assert.match(discoveryByPath["/robots.txt"], /Disallow: \/api\//);
  assert.match(discoveryByPath["/robots.txt"], /Sitemap: .*\/sitemap\.xml/);
  assert.match(discoveryByPath["/sitemap.xml"], /<loc>.*<\/loc>/);
  assert.match(discoveryByPath["/sitemap.xml"], /\/support<\/loc>/);
  const privateRobots = await evaluate(
    browser,
    `Promise.all(['/guest','/login','/signup','/home'].map(async (path) => { const html = await (await fetch(path)).text(); const page = new DOMParser().parseFromString(html, 'text/html'); return [path, page.querySelector('meta[name="robots"]')?.content.includes('noindex') === true]; }))`,
  );
  for (const [path, noindex] of privateRobots) {
    assert.equal(noindex, true, `${path} did not render noindex metadata`);
  }
  const landingCopy = await evaluate(
    browser,
    `({ cardLabels: [...document.querySelectorAll('.moving-fragment .dock-fragment-copy')].map((node) => node.textContent.trim()), hasHowItWorksLink: document.querySelector('a[href="#how-it-works"]') !== null, hasIntro: Boolean(document.querySelector('.landing-intro')), hasOptionsPanel: Boolean(document.querySelector('.workspace-options-panel')), hasPlannerDescriptor: Boolean(document.querySelector('.plandock-brand-lockup > span')), hasPreviewToggle: document.querySelectorAll('.share-view-toggle button').length === 2, hasSampleEntry: document.querySelector('a[href="#share-preview"]') !== null, hasSampleLink: document.querySelector('a[href="#sample-trip"]') !== null, heroActions: document.querySelectorAll('.hero-actions a').length, heroHeading: document.querySelector('.hero-copy h1')?.textContent.trim(), mentionsOldBrand: document.body.innerText.includes("Plandock"), mentionsOldProductName: /Trip Planner/i.test(document.body.innerText), mentionsSampleTrip: /sample trip/i.test(document.body.innerText), wordmarks: [...document.querySelectorAll('.plandock-wordmark')].filter((node) => node.textContent.trim() === 'ThereWeGo 行至' && node.querySelector('svg circle[fill="#ff5a36"]')).length })`,
  );
  assert.deepEqual(landingCopy, {
    cardLabels: [
      "Louvre Museum",
      "Marriott Rive Gauche",
      "14:30 · Louvre Museum",
      "Louvre timed ticket.pdf",
    ],
    hasHowItWorksLink: false,
    hasIntro: false,
    hasOptionsPanel: false,
    hasPlannerDescriptor: false,
    hasPreviewToggle: true,
    hasSampleEntry: false,
    hasSampleLink: false,
    heroActions: 1,
    heroHeading: "Plan it. Ready to go.",
    mentionsOldBrand: false,
    mentionsOldProductName: false,
    mentionsSampleTrip: false,
    wordmarks: 2,
  });
  await evaluate(browser, `document.querySelector('button[aria-label^="Switch"]')?.click(); true`);
  await waitFor(
    browser,
    `document.documentElement.lang === 'zh-CN' && document.querySelector('h1')?.textContent.includes('规划好')`,
    "Simplified Chinese landing copy",
  );
  await viewport(browser, 390, 844, true);
  await navigate(browser, app.baseUrl);
  await assertLandingFrame(browser);
  const chineseLanding = await evaluate(
    browser,
    `(() => { const h1 = document.querySelector('h1'); const nav = document.querySelector('.plandock-nav').getBoundingClientRect(); const hero = document.querySelector('.hero-copy').getBoundingClientRect(); const copy = document.body.innerText; return { brandMarks: [...document.querySelectorAll('.plandock-wordmark')].filter((node) => node.textContent.trim() === 'ThereWeGo 行至' && node.querySelector('svg circle[fill="#ff5a36"]')).length, h1Lines: h1.getBoundingClientRect().height / parseFloat(getComputedStyle(h1).lineHeight), navClearance: hero.top - nav.bottom, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, untranslatedFixture: ['Day 1','Apr 12','Marriott Rive Gauche','Louvre Museum','Palace of Versailles','Gare du Nord','Saint-Germain','Rive Gauche'].filter((text) => copy.includes(text)) }; })()`,
  );
  assert.equal(chineseLanding.brandMarks, 2);
  assert.ok(
    chineseLanding.h1Lines <= 2.1,
    `Chinese hero wrapped to ${chineseLanding.h1Lines} lines`,
  );
  assert.ok(chineseLanding.navClearance >= 12);
  assert.ok(chineseLanding.overflow <= 1);
  assert.deepEqual(chineseLanding.untranslatedFixture, []);
  assert.equal(
    await evaluate(browser, `document.querySelector('#plan-with-ai h2').textContent.trim()`),
    "让你的 AI 生成下一趟行程。",
  );
  const chineseDocumentHeading = await evaluate(
    browser,
    `(() => { const heading = document.querySelector('.documents-section .feature-heading h2'); return { copy: heading.textContent, whiteSpace: getComputedStyle(heading).whiteSpace }; })()`,
  );
  assert.equal(chineseDocumentHeading.copy, "要用的票据，\n正好就在手边。");
  assert.equal(chineseDocumentHeading.whiteSpace, "pre-line");

  assert.deepEqual(browser.cdp.errors, []);
  assert.deepEqual(browser.cdp.failedRequests, []);
  console.log(
    "Landing E2E passed: WebGL, docking, hold, responsive, fallback, routes, and locales.",
  );
} finally {
  await browser.close();
  await app.close();
}
