// End-to-end test for the games hub hand-off (src/hub/README.md).
// Usage: node scripts/e2e-hub.mjs [baseUrl]
// Expects `npm run preview` (wrangler dev) to be serving baseUrl.
//
// The hub's pad relay (wss://tandemonium-remote.housetandem.com) is never dialled: a stand-in
// socket in the TV page plays it, with one hub phone waiting. The hub's pages are stand-ins too.
//
// 1. The TV opens with #play=…: no name prompt, the room leaves the address bar, "← Games" shows,
//    and the hub's first phone is sent a phone-controller link.
// 2. A reload keeps all of that and does not send the hub's phones again; the link still works.
// 3. The phone connects; its Menu presses OK on the TV (focus Start, then press it).
// 4. During play the TV's arrows still aim (focus doesn't take them).
// 5. "← Games" on the phone: the TV goes to the hub with the room, the phone to the hub's phone page.
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const ROOM = { code: "HUBE2E", hostKey: "a".repeat(32), shared: "b".repeat(32) };
const HUB = "https://play.housetandem.com/";

const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const errors = [];
const watch = (page, label) => {
  page.on("pageerror", (e) => errors.push(`[${label}] ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !/ERR_|status of 4/.test(m.text()) && errors.push(`[${label}] console: ${m.text()}`));
};
const fail = (msg) => {
  throw new Error(msg);
};
const poll = { polling: 200, timeout: 15000 };

/** Stand-in for the hub's pad relay: one phone (number 1) is waiting. Records what the game sends it. */
const fakePadRelay = () => {
  const Real = WebSocket;
  window.__pad = [];
  window.WebSocket = function (url, ...rest) {
    if (!String(url).startsWith("wss://tandemonium-remote.housetandem.com")) return new Real(url, ...rest);
    window.__pad.push({ url: String(url) });
    const ws = { send: (d) => window.__pad.push(JSON.parse(d)), close: () => {}, onmessage: null, onclose: null, onerror: null };
    setTimeout(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: "phone-controller-joined", phoneController: 1 }) });
      ws.onmessage?.({ data: JSON.stringify({ type: "relay" }) });
    }, 50);
    return ws;
  };
  // The game reads WebSocket.OPEN and friends.
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.WebSocket.prototype = Real.prototype;
};

const hubPage = (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>hub</title>hub" });

try {
  const tvCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await tvCtx.route(`${HUB}**`, hubPage);
  const tv = await tvCtx.newPage();
  watch(tv, "tv");
  await tv.addInitScript(fakePadRelay);
  await tv.goto(`${base}/?t=relay#play=1.${ROOM.code}.${ROOM.hostKey}.${ROOM.shared}`, { referer: HUB });

  // 1.
  await tv.waitForFunction(() => window.__pad?.some((m) => m.type === "to-phone-controller"), null, poll);
  const sent = await tv.evaluate(() => window.__pad);
  const go = sent.find((m) => m.type === "to-phone-controller");
  if (go.phoneController !== 1 || go.msg.type !== "go") fail(`hub phone not sent: ${JSON.stringify(go)}`);
  const phoneLink = go.msg.url;
  if (!phoneLink.startsWith(`${base}/phone?room=`) || !/#k=[0-9a-f]{32}$/.test(phoneLink)) fail(`odd phone link ${phoneLink}`);
  if (!sent[0].url.includes(`code=${ROOM.code}`) || !sent[0].url.includes(`k=${ROOM.hostKey}`)) fail(`pad relay address ${sent[0].url}`);
  if (sent.filter((m) => m.type === "phone-controller-key").length !== 4) fail("hub room keys not replaced");
  if (await tv.locator("#name-prompt:not([hidden])").count()) fail("name prompt shown on a hub TV");
  if ((await tv.evaluate(() => location.hash)).includes("play=")) fail("room left in the address bar");
  await tv.locator("#games-btn:not([hidden])").waitFor({ timeout: 5000 });
  console.log("1 ok: hand-off taken, phone sent", phoneLink.replace(/#.*/, "#k=…"));

  // 2.
  if (!process.env.NO_RELOAD) await tv.reload();
  await tv.locator("#games-btn:not([hidden])").waitFor({ timeout: 10000 });
  await tv.waitForTimeout(1500);
  if (!process.env.NO_RELOAD && (await tv.evaluate(() => window.__pad.length)) !== 0) fail("hub phones sent again after a reload");
  console.log("2 ok: reload keeps the hub session, no second send");

  // 3.
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  await phoneCtx.route(`${HUB}**`, hubPage);
  const phone = await phoneCtx.newPage();
  watch(phone, "phone");
  await phone.goto(phoneLink);
  await phone.click("#r-connect");
  await phone.locator("#r-conn.ok").waitFor({ timeout: 20000 }).catch(async (e) => {
    console.log("phone:", await phone.locator("#r-conn").textContent(), await phone.locator("#r-msg-title").textContent(), "tv:", await tv.evaluate(() => sessionStorage.getItem("dozer.hub")));
    throw e;
  });
  await phone.locator("#r-menu:not([hidden])").waitFor({ timeout: 10000 });
  await phone.click("#r-menu");
  await phone.locator("#r-games:not([hidden])").waitFor({ timeout: 5000 });
  await phone.click('#r-nav [data-nav="ok"]');
  await tv.waitForFunction(() => document.activeElement?.id === "start" && document.activeElement.classList.contains("tv-focus"), null, poll);
  await phone.click('#r-nav [data-nav="down"]');
  await tv.waitForFunction(() => document.activeElement?.id !== "start", null, poll);
  await phone.click('#r-nav [data-nav="up"]');
  await tv.waitForFunction(() => document.activeElement?.id === "start", null, poll);
  await phone.click('#r-nav [data-nav="ok"]');
  await tv.locator("#hud:not([hidden])").waitFor({ timeout: 10000 });
  console.log("3 ok: phone Menu moved the TV's focus and pressed Start");

  // 4. Close the phone's Menu.
  await phone.click("#r-nav-close");
  if (!(await phone.locator("#r-nav[hidden]").count())) fail("Menu didn't close");
  console.log("4 ok: Menu closes");

  // 5.
  await phone.click("#r-menu");
  await phone.click("#r-games");
  await tv.waitForURL((u) => u.href.startsWith(HUB), { timeout: 10000 });
  const tvUrl = tv.url();
  if (!tvUrl.includes(`#play=1.${ROOM.code}.${ROOM.hostKey}.${ROOM.shared}`)) fail(`TV went to ${tvUrl}`);
  await phone.waitForURL((u) => u.href.startsWith(`${HUB}phone`), { timeout: 10000 });
  if (phone.url() !== `${HUB}phone?code=${ROOM.code}#k=${ROOM.shared}`) fail(`phone went to ${phone.url()}`);
  console.log("5 ok: ← Games took the TV and the phone back to the hub");

  // 6. Keys in play on a plain TV (no phone): arrows aim, focus leaves them alone.
  const solo = await tvCtx.newPage();
  watch(solo, "solo");
  await solo.addInitScript(fakePadRelay);
  await solo.goto(`${base}/?t=relay&debug#play=1.SOLO22.${ROOM.hostKey}.${ROOM.shared}`, { referer: HUB });
  await solo.locator("#lobby:not([hidden])").waitFor({ timeout: 15000 });
  await solo.keyboard.press("ArrowDown");
  const first = await solo.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
  if (!first || first === "BODY") fail("keyboard didn't focus the lobby");
  // Start by keyboard: focus Start, Enter.
  await solo.evaluate(() => document.getElementById("start").focus());
  await solo.keyboard.press("Enter");
  await solo.locator("#hud:not([hidden])").waitFor({ timeout: 10000 });
  await solo.waitForTimeout(500);
  const before = await solo.evaluate(() => window.dozer?.controller?.aim ?? null);
  await solo.keyboard.press("ArrowLeft");
  await solo.keyboard.press("ArrowLeft");
  const after = await solo.evaluate(() => ({ active: document.activeElement?.id || document.activeElement?.tagName, aim: window.dozer.controller.aim }));
  if (!(after.aim < before)) fail(`arrows didn't aim: ${before} -> ${after.aim}`);
  if (after.active !== "BODY" && after.active !== "zone") fail(`focus took arrows in play: ${after.active}`);
  console.log(`6 ok: in play the arrows stay the game's (aim ${before} -> ${after.aim})`);

  if (errors.length) fail(`page errors:\n${errors.join("\n")}`);
  console.log("PASS");
} finally {
  await browser.close();
}
