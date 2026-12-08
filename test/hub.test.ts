import vendored from "../src/hub/play-handoff.js?raw";
import { describe, expect, it } from "vitest";
import { goUrl, isNavAction, phoneCommand } from "../src/hub/messages";
import { cycleIndex, keyAction, nextTile, padActions, stepIndex, type KeyContext } from "../src/hub/nav";
import { backToGamesUrl, handoffFragment, hubPhoneUrl, parseHandoff, PLAY_HUB } from "../src/hub/play-handoff.js";
import { hubStartup, readHubSession } from "../src/hub/session";
import { HostAuthority } from "../src/game/host";
import { isEnvelope } from "../src/net/wire";
import { CLIENT_BROADCASTS, type Envelope, type Msg, type NavAction } from "../src/net/protocol";

const ROOM = { code: "ABCD23", hostKey: "a".repeat(32), shared: "b".repeat(32) };
const PHONE = "0123456789abcdef";
const TV = "fedcba9876543210";
const env = (from: string, msg: unknown, phoneController = false): Envelope => ({ from, to: "all", msg: msg as Msg, ...(phoneController ? { phoneController: true } : {}) });

describe("the vendored hand-off helper", () => {
  it("is the lab's handoff.js byte for byte (when the lab is checked out next to this repo)", () => {
    // Empty when only this repo is checked out (CI).
    const lab = Object.values(import.meta.glob<string>("../../tandemonium-controller-lab/play/site/handoff.js", { query: "?raw", import: "default", eager: true }));
    for (const src of lab) expect(vendored).toBe(src);
    expect(vendored).toContain("export function sendPhonesTo(");
  });

  it("round-trips a room and builds the hub's addresses", () => {
    expect(parseHandoff("#" + handoffFragment(ROOM))).toEqual(ROOM);
    expect(backToGamesUrl(ROOM)).toBe(`${PLAY_HUB}#${handoffFragment(ROOM)}`);
    expect(hubPhoneUrl(ROOM)).toBe(`${PLAY_HUB}phone?code=ABCD23#k=${ROOM.shared}`);
  });
});

describe("the hand-off startup decision", () => {
  it("starts a fresh session from a handed room, naming the hub that opened us", () => {
    expect(hubStartup(ROOM, null, "https://play-hub-site-staging.pete-872.workers.dev/x")).toEqual({ room: ROOM, hub: "https://play-hub-site-staging.pete-872.workers.dev/" });
    expect(hubStartup(ROOM, null, "https://evil.example/")).toEqual({ room: ROOM, hub: PLAY_HUB });
  });

  it("a handed room replaces a kept session (the hub opened us again)", () => {
    const kept = JSON.stringify({ room: { ...ROOM, code: "ZZZZ" }, hub: PLAY_HUB, phoneKey: "c".repeat(32), sent: true });
    expect(hubStartup(ROOM, kept, "")).toEqual({ room: ROOM, hub: PLAY_HUB });
  });

  it("with nothing handed, keeps this tab's session across a reload, checked", () => {
    const kept = { room: ROOM, hub: PLAY_HUB, phoneKey: "c".repeat(32), sent: true };
    expect(hubStartup(null, JSON.stringify(kept), "")).toEqual(kept);
    expect(hubStartup(null, null, "https://play.housetandem.com/")).toBeNull();
    expect(readHubSession("not json")).toBeNull();
    expect(readHubSession(JSON.stringify({ ...kept, room: { ...ROOM, hostKey: "short" } }))).toBeNull();
    // A hub address that isn't the hub's is refused, so "← Games" can't be pointed elsewhere.
    expect(readHubSession(JSON.stringify({ ...kept, hub: "https://evil.example/" }))).toBeNull();
    // A bad phone key or sent flag is dropped, the rest kept.
    expect(readHubSession(JSON.stringify({ ...kept, phoneKey: "nope", sent: "yes" }))).toEqual({ room: ROOM, hub: PLAY_HUB });
  });
});

describe("hub messages", () => {
  it("are on the wire and may be broadcast by anyone (the receiver checks the sender)", () => {
    for (const msg of [{ t: "nav", a: "up" }, { t: "games" }, { t: "go", url: PLAY_HUB }]) {
      expect(isEnvelope(env(PHONE, msg))).toBe(true);
      expect(CLIENT_BROADCASTS.has(msg.t)).toBe(true);
    }
  });

  it("nav and games count only from this player's own phone controller", () => {
    expect(phoneCommand(env(PHONE, { t: "nav", a: "left" }, true), PHONE)).toEqual({ kind: "nav", a: "left" });
    expect(phoneCommand(env(PHONE, { t: "games" }, true), PHONE)).toEqual({ kind: "games" });
    expect(phoneCommand(env(PHONE, { t: "nav", a: "jump" }, true), PHONE)).toBeNull();
    expect(phoneCommand(env(PHONE, { t: "nav", a: "ok" }, false), PHONE)).toBeNull(); // a player, not a phone controller
    expect(phoneCommand(env(TV, { t: "nav", a: "ok" }, true), PHONE)).toBeNull(); // someone else's phone
    expect(phoneCommand(env(PHONE, { t: "nav", a: "ok" }, true), null)).toBeNull(); // no phone bound
    expect(phoneCommand(env(PHONE, { t: "go", url: PLAY_HUB }, true), PHONE)).toBeNull();
    expect(["up", "down", "left", "right", "ok", "back"].every(isNavAction)).toBe(true);
  });

  it("go is followed only from the phone's own player and only to an allowed page", () => {
    const own = "https://coins.housetandem.com";
    const hubPhone = hubPhoneUrl(ROOM);
    expect(goUrl(env(TV, { t: "go", url: hubPhone }), TV, own)).toBe(hubPhone);
    expect(goUrl(env(TV, { t: "go", url: "http://localhost:5173/x" }), TV, "http://localhost:5173")).toBe("http://localhost:5173/x");
    expect(goUrl(env(TV, { t: "go", url: "https://evil.example/" }), TV, own)).toBeNull();
    expect(goUrl(env(TV, { t: "go", url: "javascript:alert(1)" }), TV, own)).toBeNull();
    expect(goUrl(env(TV, { t: "go", url: hubPhone }, true), TV, own)).toBeNull(); // a phone controller can't send it
    expect(goUrl(env(PHONE, { t: "go", url: hubPhone }), TV, own)).toBeNull(); // not our player
    expect(goUrl(env(TV, { t: "go", url: hubPhone }), undefined, own)).toBeNull();
    expect(goUrl(env(TV, { t: "go", url: PLAY_HUB + "x".repeat(3000) }), TV, own)).toBeNull();
    expect(goUrl(env(TV, { t: "go" }), TV, own)).toBeNull();
  });

  it("the host keeps a player's hub flag from their hello, and leaves it off otherwise", () => {
    const host = new HostAuthority({ selfId: "a", now: () => 1000 });
    host.join("a", { name: "A" });
    host.join("b", { name: "TV", hub: true });
    host.join("c", { name: "C", hub: "yes" });
    expect(host.players.map((p) => p.hub)).toEqual([undefined, true, undefined]);
    expect("hub" in host.players[0]).toBe(false);
    host.join("b", { name: "TV" });
    expect("hub" in host.players[1]).toBe(false);
  });
});

describe("nextTile", () => {
  // A lobby: Start and the select on one row, two buttons under them, the top bar above.
  const rects = [
    { x: 0, y: 100, w: 100, h: 40 }, // 0 select
    { x: 120, y: 100, w: 100, h: 40 }, // 1 Start
    { x: 0, y: 160, w: 100, h: 40 }, // 2 phone
    { x: 120, y: 160, w: 100, h: 40 }, // 3 sign out
    { x: 300, y: 0, w: 60, h: 40 }, // 4 ← Games (top right)
  ];
  it("moves along a row or column, preferring the nearest in line", () => {
    expect(nextTile(rects, 0, "right")).toBe(1);
    expect(nextTile(rects, 1, "left")).toBe(0);
    expect(nextTile(rects, 0, "down")).toBe(2);
    expect(nextTile(rects, 3, "up")).toBe(1);
    expect(nextTile(rects, 1, "up")).toBe(4);
  });
  it("stays put at an edge", () => {
    expect(nextTile(rects, 2, "down")).toBe(2);
    expect(nextTile(rects, 0, "left")).toBe(0);
  });
});

describe("TV keys", () => {
  const ctx = (o: Partial<KeyContext> = {}): KeyContext => ({ menuOpen: true, gameUsesKeys: false, focused: null, ...o });
  const k = (key: string, c = ctx(), mods = {}) => keyAction({ key, ...mods }, c);

  it("never takes the game's keys in play: arrows, Space and S", () => {
    const play = ctx({ menuOpen: false, gameUsesKeys: true });
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Enter", "Escape", " ", "s", "S"]) expect(k(key, play)).toBeNull();
    // Space and S are never ours, even in a menu.
    expect(k(" ")).toBeNull();
    expect(k("s")).toBeNull();
  });

  it("in a menu (also over play, like the 📱 sheet) arrows move, Escape is back", () => {
    expect(k("ArrowDown")).toBe("down");
    expect(k("ArrowLeft", ctx({ gameUsesKeys: true }))).toBe("left");
    expect(k("Escape")).toBe("back");
    expect(k("Enter")).toBe("ok"); // nothing of ours focused yet
    expect(k("ArrowDown", ctx(), { ctrlKey: true })).toBeNull();
  });

  it("leaves Enter on a button to the browser, and a text field's typing alone", () => {
    expect(k("Enter", ctx({ focused: "control" }))).toBeNull();
    expect(k("Enter", ctx({ focused: "select" }))).toBeNull();
    expect(k("ArrowLeft", ctx({ focused: "select" }))).toBe("left");
    const text = ctx({ focused: "text" });
    expect(k("ArrowLeft", text)).toBeNull();
    expect(k("ArrowRight", text)).toBeNull();
    expect(k("Enter", text)).toBeNull();
    expect(k("ArrowDown", text)).toBe("down");
    expect(k("ArrowUp", text)).toBe("up");
    expect(k("Escape", text)).toBe("back");
  });

  it("select steps stop at the ends; OK from the phone goes round", () => {
    expect(stepIndex(0, 4, -1)).toBe(0);
    expect(stepIndex(3, 4, 1)).toBe(3);
    expect(stepIndex(1, 4, 1)).toBe(2);
    expect(cycleIndex(3, 4)).toBe(0);
    expect(cycleIndex(0, 0)).toBe(0);
  });
});

describe("gamepad", () => {
  const pad = (pressed: number[], axes = [0, 0]) => ({ buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: pressed.includes(i) })), axes });
  it("reports each press once, D-pad and stick alike", () => {
    let held = new Set<NavAction>();
    let r = padActions(pad([12, 0]), held);
    expect(r.pressed.sort()).toEqual(["ok", "up"]);
    held = r.held;
    r = padActions(pad([12, 0]), held);
    expect(r.pressed).toEqual([]);
    r = padActions(pad([], [0.9, 0]), r.held);
    expect(r.pressed).toEqual(["right"]);
    r = padActions(pad([1]), r.held);
    expect(r.pressed).toEqual(["back"]);
  });
});
