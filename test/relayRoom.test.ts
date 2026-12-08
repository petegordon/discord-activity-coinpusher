import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyHash, newIdentity } from "../src/net/identityKey";
import { MESSAGE_BURST } from "../worker/src/limits";
import { JOIN_DEADLINE_MS, MAX_WAITING, PHONE_CONTROLLER_GRACE_MS } from "../worker/src/phoneControllers";
import { discordRoom, roomTicket, TICKET_TTL_MS } from "../worker/src/roomTicket";
import { driver, fakeCtx, FakeResponse, FakeSocket, stubRuntime } from "./relayFakes";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

const T0 = 1_800_000_000_000;

/**
 * The Worker is loaded by a path the type checker doesn't follow: it is written
 * against the Workers runtime types (worker/tsconfig.json), the tests against the DOM's.
 */
const WORKER = "../worker/src/index";
type Room = { fetch(req: Request): Promise<unknown>; webSocketMessage(ws: never, data: string): Promise<void>; webSocketClose(ws: never, code: number): Promise<void>; alarm?(): Promise<void> };
type WorkerModule = { RelayRoom: new (ctx: never, env: never) => Room; default: { fetch(req: never, env: never): Promise<unknown> } };
const loadWorker = async () => (await import(/* @vite-ignore */ WORKER)) as WorkerModule;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  stubRuntime();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Ht = { verifySession: (t: string) => Promise<{ userId: number; loginId?: number; name: string } | null>; recordPlay: (...a: unknown[]) => Promise<unknown> };

async function setup(opts: { roomName?: string; ht?: Partial<Ht> } = {}) {
  const { RelayRoom } = await loadWorker();
  const ctx = fakeCtx();
  const plays: unknown[][] = [];
  const sessions: string[] = [];
  const HT = {
    verifySession: async (t: string) => {
      sessions.push(t);
      return t === "good" ? { userId: 42, loginId: 7, name: "P" } : null;
    },
    recordPlay: async (...a: unknown[]) => void plays.push(a),
    gameProfile: async () => ({ earned: [], stats: {} }),
    recordGame: async () => ({ newlyEarned: [] }),
    ...opts.ht,
  };
  const room = new RelayRoom(ctx as never, { HT } as never);
  await Promise.resolve();
  const d = driver(room, ctx, opts.roomName);
  /** The room looks over its sockets whenever it relays something. */
  const sweep = (from: FakeSocket) => d.say(from, aim);
  return { room, ctx, plays, sessions, sweep, ...d };
}

/**
 * These tests talk to the room as a browser does (worker/src/wire.ts):
 * role=phone-controller is a phone controller's socket, "bind-phone-controller"
 * asks the host to bind a PlayerControllerSlot, "phone-controller-key" registers
 * a phone link's key, and `phoneControllers` lists the phone controllers.
 */

/** A phone link: its key, the phone controller's id and the key's hash. */
async function link() {
  const { id, key } = await newIdentity();
  return { id, key, hash: await keyHash(key) };
}

const peersOf = (ws: FakeSocket) => ws.got.filter((m) => m.type === "peers").at(-1);
/** Envelopes of type `t` the room passed on to this socket. */
const heard = (ws: FakeSocket, t: string) => ws.got.filter((m) => m.env?.msg.t === t).map((m) => m.env!);
const hello = { to: "host", msg: { t: "hello", player: { name: "P" } } };
const aim = { to: "all", msg: { t: "aim", aim: 0.1 } };

describe("a phone controller joining a relay room", () => {
  it("is taken only with a key a player there registered, and then plays for that player", async () => {
    const { connect, say, toRoom } = await setup();
    const host = (await connect("a")) as FakeSocket;
    const b = (await connect("b")) as FakeSocket;
    await toRoom(b, { t: "join" });
    const l = await link();
    await toRoom(b, { t: "phone-controller-key", hash: l.hash });
    await say(b, { to: "host", msg: { t: "bind-phone-controller", phoneControllerId: l.id } });
    expect(heard(host, "bind-phone-controller")).toHaveLength(1);

    const r = (await connect(l.id, "phone-controller")) as FakeSocket;
    expect(r.sent).toEqual([]);
    expect(peersOf(host)?.phoneControllers).toEqual([]);
    await toRoom(r, { t: "join", key: l.key });
    expect(r.closed).toBeNull();
    expect(peersOf(host)?.phoneControllers).toEqual([l.id]);
    expect(peersOf(r)?.phoneControllers).toEqual([l.id]);
    expect((r.deserializeAttachment() as { owner: string }).owner).toBe("b");
    // What it sends the host is marked as a phone controller's.
    await say(r, { to: "host", msg: { t: "drop", aim: 0, power: 0.5, spin: 0 } });
    expect(heard(host, "drop").at(-1)).toMatchObject({ from: l.id, phoneController: true });
  });

  it("with a key nobody registered is closed at once and is sent nothing", async () => {
    const { connect, toRoom } = await setup();
    const a = (await connect("a")) as FakeSocket;
    await toRoom(a, { t: "join" });
    const before = a.sent.length;
    const l = await link();

    const r = (await connect(l.id, "phone-controller")) as FakeSocket;
    await toRoom(r, { t: "join", key: l.key });
    expect(r.closed?.code).toBe(4003);
    expect(r.sent).toEqual([]);
    // Nobody at the table heard of it either.
    expect(a.sent.length).toBe(before);

    // A key that is someone's, presented under another id.
    const other = await link();
    await toRoom(a, { t: "phone-controller-key", hash: other.hash });
    const r2 = (await connect(l.id, "phone-controller")) as FakeSocket;
    await toRoom(r2, { t: "join", key: other.key });
    expect(r2.closed?.code).toBe(4003);
    expect(r2.sent).toEqual([]);
  });

  it("that says anything but its key first, or nothing in time, is closed and is sent nothing", async () => {
    const { connect, say, toRoom, sweep } = await setup();
    const a = (await connect("a")) as FakeSocket;
    await toRoom(a, { t: "join" });
    const before = a.sent.length;

    const l = await link();
    await toRoom(a, { t: "phone-controller-key", hash: l.hash });
    const chatty = (await connect(l.id, "phone-controller")) as FakeSocket;
    await say(chatty, { to: "host", msg: { t: "phone-controller-hello" } });
    expect(chatty.closed?.code).toBe(4003);
    expect(chatty.sent).toEqual([]);

    const quiet = (await connect(l.id, "phone-controller")) as FakeSocket;
    vi.setSystemTime(T0 + JOIN_DEADLINE_MS + 1);
    await sweep(a);
    expect(quiet.closed?.code).toBe(4002);
    expect(quiet.sent).toEqual([]);
    expect(a.sent.length).toBe(before);
  });

  it("waits with only a few others, and does not use up places at the table", async () => {
    const { connect } = await setup();
    await connect("a");
    for (let i = 0; i < MAX_WAITING; i++) expect(await connect(`r${i}`, "phone-controller")).toBeInstanceOf(FakeSocket);
    expect(await connect("r-more", "phone-controller")).toBe(429);
    // Players still get in, and those waiting are let go after the deadline.
    expect(await connect("b")).toBeInstanceOf(FakeSocket);
    vi.setSystemTime(T0 + JOIN_DEADLINE_MS + 1);
    expect(await connect("r-later", "phone-controller")).toBeInstanceOf(FakeSocket);
  });

  it("a waiting phone controller can't take the place of the socket whose id it names", async () => {
    const { connect } = await setup();
    const a = (await connect("a")) as FakeSocket;
    await connect("a", "phone-controller");
    expect(a.closed).toBeNull();
  });
});

describe("a phone controller's registration", () => {
  /** A player with a phone controller bound and in the room. */
  async function bound() {
    const s = await setup();
    const host = (await s.connect("h")) as FakeSocket;
    const a = (await s.connect("a")) as FakeSocket;
    const l = await link();
    await s.toRoom(a, { t: "join", phoneController: l.hash });
    await s.say(a, { to: "host", msg: { t: "bind-phone-controller", phoneControllerId: l.id } });
    const r = (await s.connect(l.id, "phone-controller")) as FakeSocket;
    await s.toRoom(r, { t: "join", key: l.key });
    expect(r.closed).toBeNull();
    return { ...s, host, a, l, r };
  }

  it("goes with a new link: the old phone controller is closed and its key no longer works", async () => {
    const { connect, toRoom, a, l, r } = await bound();
    const next = await link();
    await toRoom(a, { t: "phone-controller-key", hash: next.hash });
    expect(r.closed?.code).toBe(4003);
    const again = (await connect(l.id, "phone-controller")) as FakeSocket;
    await toRoom(again, { t: "join", key: l.key });
    expect(again.closed?.code).toBe(4003);
    const fresh = (await connect(next.id, "phone-controller")) as FakeSocket;
    await toRoom(fresh, { t: "join", key: next.key });
    expect(fresh.closed).toBeNull();
  });

  it("goes when the player unbinds", async () => {
    const { toRoom, a, r } = await bound();
    await toRoom(a, { t: "phone-controller-key" });
    expect(r.closed?.code).toBe(4003);
  });

  it("outlasts a short drop of the player's connection, and goes when the player stays away", async () => {
    const { connect, toRoom, hangUp, sweep, host, a, l, r } = await bound();
    await hangUp(a);
    expect(r.closed).toBeNull();
    // Meanwhile the same phone controller may reconnect.
    const r2 = (await connect(l.id, "phone-controller")) as FakeSocket;
    await toRoom(r2, { t: "join", key: l.key });
    expect(r2.closed).toBeNull();
    expect(r.closed?.code).toBe(4000);

    // The player comes back and says its key again: the phone controller stays.
    vi.setSystemTime(T0 + PHONE_CONTROLLER_GRACE_MS - 1000);
    const back = (await connect("a")) as FakeSocket;
    await toRoom(back, { t: "join", phoneController: l.hash });
    vi.setSystemTime(T0 + PHONE_CONTROLLER_GRACE_MS * 3);
    await sweep(host);
    expect(r2.closed).toBeNull();

    // The player leaves for good.
    await hangUp(back);
    vi.setSystemTime(T0 + PHONE_CONTROLLER_GRACE_MS * 4 + 1);
    await sweep(host);
    expect(r2.closed?.code).toBe(4003);
    const late = (await connect(l.id, "phone-controller")) as FakeSocket;
    await toRoom(late, { t: "join", key: l.key });
    expect(late.closed?.code).toBe(4003);
  });

  it("is each player's own: nobody binds a phone controller whose key they didn't register", async () => {
    const { connect, say, toRoom, host, l, r } = await bound();
    const b = (await connect("b")) as FakeSocket;
    await toRoom(b, { t: "join" });
    const binds = () => heard(host, "bind-phone-controller").map((e) => e.from);
    expect(binds()).toEqual(["a"]);

    // b asks for a's phone controller without a registration, then with one made up to match its id.
    await say(b, { to: "host", msg: { t: "bind-phone-controller", phoneControllerId: l.id } });
    await toRoom(b, { t: "phone-controller-key", hash: l.id + "0".repeat(48) });
    await say(b, { to: "host", msg: { t: "bind-phone-controller", phoneControllerId: l.id } });
    expect(binds()).toEqual(["a"]);
    expect(r.closed).toBeNull();
    expect((b.deserializeAttachment() as { phoneControllerKeyHash?: string }).phoneControllerKeyHash).toBeUndefined();
    expect((r.deserializeAttachment() as { owner: string }).owner).toBe("a");

    // b's own link works for b.
    const mine = await link();
    await toRoom(b, { t: "phone-controller-key", hash: mine.hash });
    await say(b, { to: "host", msg: { t: "bind-phone-controller", phoneControllerId: mine.id } });
    expect(binds()).toEqual(["a", "b"]);
  });
});

describe("a House Tandem session on a relay socket", () => {
  const playtime = { t: "playtime", s: 30 };

  it("arrives in the first message; until the account service confirms it the socket is a guest", async () => {
    let confirm: (() => void) | undefined;
    const { connect, toRoom, plays } = await setup({
      ht: {
        verifySession: (t) =>
          new Promise((resolve) => {
            confirm = () => resolve(t === "good" ? { userId: 42, loginId: 7, name: "P" } : null);
          }),
      },
    });
    const a = (await connect("a")) as FakeSocket;
    await toRoom(a, playtime);
    expect(plays).toEqual([]);
    expect(peersOf(a)?.accounts).toEqual({});

    const joining = toRoom(a, { t: "join", ht: "good" });
    await Promise.resolve();
    await toRoom(a, playtime);
    expect(plays).toEqual([]);
    expect(peersOf(a)?.accounts).toEqual({});
    confirm!();
    await joining;
    expect(peersOf(a)?.accounts).toEqual({ a: "42" });
    await toRoom(a, playtime);
    expect(plays).toEqual([["42", "coins", 30, 7]]);
  });

  it("is read once per socket; a session the service doesn't know leaves a guest who can still play", async () => {
    const { connect, say, toRoom, plays, sessions } = await setup();
    const a = (await connect("a")) as FakeSocket;
    const b = (await connect("b")) as FakeSocket;
    await toRoom(b, { t: "join", ht: "stale" });
    await toRoom(b, { t: "join", ht: "good" });
    expect(sessions).toEqual(["stale"]);
    await toRoom(b, playtime);
    expect(plays).toEqual([]);
    expect(peersOf(a)?.accounts).toEqual({});
    await say(b, hello);
    expect(heard(a, "hello").map((e) => e.from)).toEqual(["b"]);
  });

  it("is not asked for in a Discord room (the ticket says who the player is), nor from a phone controller", async () => {
    const { connect, toRoom, sessions } = await setup({ roomName: "d" + "0".repeat(30) });
    const a = (await connect("a", "player", { "x-ht-user": "9" })) as FakeSocket;
    await toRoom(a, { t: "join", ht: "good" });
    const g = (await connect("g")) as FakeSocket;
    await toRoom(g, { t: "join", ht: "good" });
    expect(sessions).toEqual([]);
    expect((a.deserializeAttachment() as { userId: string }).userId).toBe("9");
    expect((g.deserializeAttachment() as { userId?: string }).userId).toBeUndefined();
  });
});

describe("message limits per socket", () => {
  it("drops what is over the limit, and closes a socket that keeps going", async () => {
    const { connect, say, toRoom } = await setup();
    const a = (await connect("a")) as FakeSocket;
    const b = (await connect("b")) as FakeSocket;
    await toRoom(b, { t: "join" });
    await say(b, hello);
    // Two messages are already spent; the rest of the allowance, then as much again unheard.
    for (let i = 0; i < MESSAGE_BURST * 2 - 2; i++) await say(b, aim);
    expect(b.closed).toBeNull();
    for (let i = 0; i < 5; i++) await say(b, aim);
    expect(b.closed?.code).toBe(4008);
    // The other player is unaffected.
    await say(a, aim);
    expect(a.closed).toBeNull();
  });

  it("refills with time, so steady play is never limited", async () => {
    const { connect, say } = await setup();
    const a = (await connect("a")) as FakeSocket;
    const b = (await connect("b")) as FakeSocket;
    // A host at its busiest: 40 messages a second for a minute.
    for (let i = 0; i < 2400; i++) {
      vi.setSystemTime(T0 + i * 25);
      await say(a, { to: "all", msg: { t: "frame", f: {} } });
    }
    expect(a.closed).toBeNull();
    expect(heard(b, "frame")).toHaveLength(2400);
  });

  it("ignores a message over the size limit", async () => {
    const { connect, say } = await setup();
    const a = (await connect("a")) as FakeSocket;
    const b = (await connect("b")) as FakeSocket;
    const before = a.sent.length;
    await say(b, JSON.stringify({ to: "host", msg: { t: "hello", player: { name: "x".repeat(70_000) } } }));
    expect(a.sent.length).toBe(before);
    expect(b.closed).toBeNull();
  });
});

describe("the Worker in front of the room", () => {
  const SECRET = "s3cret";

  async function worker(env: Record<string, unknown> = {}) {
    const mod = (await loadWorker()).default;
    const reached: Request[] = [];
    const full = {
      DISCORD_CLIENT_ID: "123",
      DISCORD_CLIENT_SECRET: SECRET,
      RELAY: { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => (reached.push(r), new FakeResponse(null, { status: 101 })) }) },
      ASSETS: { fetch: async () => new FakeResponse("", { status: 200 }) },
      ...env,
    };
    const call = (url: string, init: RequestInit = {}) =>
      mod.fetch(new Request(url, { ...init, headers: { "cf-connecting-ip": "203.0.113.5", ...(init.headers as Record<string, string>) } }) as never, full as never) as unknown as Promise<FakeResponse>;
    return { call, reached };
  }
  const ws = { Upgrade: "websocket" };

  it("limits token exchanges and new room connections per address, and only when the bindings exist", async () => {
    const seen: string[] = [];
    const limiter = (allow: number) => ({
      limit: async ({ key }: { key: string }) => {
        seen.push(key);
        return { success: allow-- > 0 };
      },
    });
    const { id, key } = await newIdentity();
    const limited = await worker({ TOKEN_RATE: limiter(0), ROOM_RATE: limiter(1) });
    expect((await limited.call("https://x/api/token", { method: "POST", body: "{}" })).status).toBe(429);
    expect((await limited.call(`https://x/api/relay/ROOM?id=${id}&key=${key}`, { headers: ws })).status).toBe(101);
    expect((await limited.call(`https://x/api/relay/ROOM?id=${id}&key=${key}`, { headers: ws })).status).toBe(429);
    expect(limited.reached).toHaveLength(1);
    expect(seen).toEqual(["203.0.113.5", "203.0.113.5", "203.0.113.5"]);

    const open = await worker();
    expect((await open.call("https://x/api/token", { method: "POST", body: "{}" })).status).toBe(400);
    for (let i = 0; i < 5; i++) expect((await open.call(`https://x/api/relay/ROOM?id=${id}&key=${key}`, { headers: ws })).status).toBe(101);
  });

  it("passes a phone controller on without a key in the address, and still asks players for theirs", async () => {
    const { id, key } = await newIdentity();
    const { call, reached } = await worker();
    expect((await call(`https://x/api/relay/ROOM?id=${id}&role=phone-controller`, { headers: ws })).status).toBe(101);
    expect((await call(`https://x/api/relay/ROOM?id=${id}`, { headers: ws })).status).toBe(403);
    expect((await call(`https://x/api/relay/ROOM?id=${id}&key=${key}`, { headers: ws })).status).toBe(101);
    expect(reached).toHaveLength(2);
  });

  it("after a deploy: redirects the phone page's old address, and refuses the old role instead of taking it for a player", async () => {
    const { id, key } = await newIdentity();
    const { call, reached } = await worker();
    // A QR code still on a screen, or a phone tab left open and reloaded: one redirect to the page's new address.
    const moved = await call("https://x/remote?room=AB12&t=relay");
    expect(moved.status).toBe(302);
    expect(moved.headers.get("Location")).toBe("https://x/phone?room=AB12&t=relay");
    // A phone page loaded before the deploy still dials with role=remote.
    const refused = await call(`https://x/api/relay/ROOM?id=${id}&role=remote`, { headers: ws });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "bad role" });
    expect((await call(`https://x/api/relay/ROOM?id=${id}&key=${key}&role=remote`, { headers: ws })).status).toBe(400);
    expect(reached).toHaveLength(0);
  });

  it("takes a ticket for a Discord room until it expires, and names the account only from the ticket", async () => {
    const { id, key } = await newIdentity();
    const room = await discordRoom(SECRET, "inst");
    const { call, reached } = await worker();
    const url = (ticket: string, extra = "") => `https://x/api/relay/${room}?id=${id}&key=${key}&ticket=${ticket}${extra}`;

    const good = await roomTicket(SECRET, room, id, "42", 7);
    expect((await call(url(good, "&ht=tok"), { headers: { ...ws, "x-ht-user": "1" } })).status).toBe(101);
    expect(reached[0].headers.get("x-ht-user")).toBe("42");
    expect(reached[0].headers.get("x-ht-login")).toBe("7");

    const old = await roomTicket(SECRET, room, id, "42", 7, Date.now() - 1000);
    const res = await call(url(old), { headers: ws });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "ticket expired" });
    vi.setSystemTime(T0 + TICKET_TTL_MS + 1000);
    expect((await call(url(good), { headers: ws })).status).toBe(403);
    expect((await call(url(""), { headers: ws })).status).toBe(403);
    expect(reached).toHaveLength(1);
  });

  describe("token exchange", () => {
    /** Discord, as the Worker sees it. `instance`: what the activity-instance call answers. */
    function discord(instance: () => { status: number; users?: string[] } | "down") {
      const asked: string[] = [];
      vi.stubGlobal("fetch", async (url: string, init: { headers?: Record<string, string> } = {}) => {
        asked.push(url);
        const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
        if (url.endsWith("/oauth2/token")) return reply(200, { access_token: "at" });
        if (url.endsWith("/users/@me")) return reply(200, { id: "555", username: "p" });
        if (url.includes("/activity-instances/")) {
          expect(init.headers?.authorization).toBe("Bot bot-token");
          const r = instance();
          if (r === "down") throw new Error("network");
          return reply(r.status, { users: r.users });
        }
        throw new Error("unexpected " + url);
      });
      return asked;
    }
    const exchange = async (env: Record<string, unknown>) => {
      const { call } = await worker(env);
      const pending = call("https://x/api/token", { method: "POST", body: JSON.stringify({ code: "c", instanceId: "i-1", playerId: "abcd" }) });
      await vi.runAllTimersAsync();
      const res = await pending;
      return { status: res.status, body: (await res.json()) as { ticket?: string; room?: string; retry?: boolean; access_token?: string } };
    };
    const BOT = { DISCORD_BOT_TOKEN: "bot-token" };

    it("with the bot token set, gives a ticket only to a user Discord lists in that instance", async () => {
      const asked = discord(() => ({ status: 200, users: ["111", "555"] }));
      const { status, body } = await exchange(BOT);
      expect(status).toBe(200);
      expect(body.room).toBe(await discordRoom(SECRET, "i-1"));
      expect(body.ticket).toBeTruthy();
      expect(asked.some((u) => u.endsWith("/applications/123/activity-instances/i-1"))).toBe(true);
    });

    it("refuses when the user isn't in the instance, or there is no such instance, after asking twice", async () => {
      for (const answer of [{ status: 200, users: ["111"] }, { status: 404 }]) {
        const asked = discord(() => answer);
        const { status, body } = await exchange(BOT);
        expect(status).toBe(403);
        expect(body.ticket).toBeUndefined();
        expect(body.access_token).toBeUndefined();
        expect(asked.filter((u) => u.includes("/activity-instances/"))).toHaveLength(2);
      }
    });

    it("takes a user who shows up in the instance on the second ask", async () => {
      let n = 0;
      discord(() => ({ status: 200, users: n++ ? ["555"] : [] }));
      expect((await exchange(BOT)).status).toBe(200);
    });

    it("refuses with a retryable error when Discord can't be reached or is busy, and plainly on any other answer", async () => {
      for (const answer of ["down", { status: 503 }, { status: 429 }] as const) {
        discord(() => answer);
        const { status, body } = await exchange(BOT);
        expect(status).toBe(503);
        expect(body.retry).toBe(true);
        expect(body.ticket).toBeUndefined();
      }
      discord(() => ({ status: 401 }));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect((await exchange(BOT)).status).toBe(403);
      warn.mockRestore();
    });

    it("without the bot token, issues the ticket unchecked and says so in the log", async () => {
      const asked = discord(() => ({ status: 404 }));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { status, body } = await exchange({});
      expect(status).toBe(200);
      expect(body.ticket).toBeTruthy();
      expect(asked.some((u) => u.includes("/activity-instances/"))).toBe(false);
      expect(warn.mock.calls.flat().join(" ")).toContain("DISCORD_BOT_TOKEN");
      warn.mockRestore();
    });
  });

  it("a web room's socket is a guest whatever the address says", async () => {
    const { id, key } = await newIdentity();
    const { call, reached } = await worker({ HT: { verifySession: async () => ({ userId: 42, name: "P", avatar: null }) } });
    expect((await call(`https://x/api/relay/ROOM?id=${id}&key=${key}&ht=good`, { headers: { ...ws, "x-ht-user": "1" } })).status).toBe(101);
    expect(reached[0].headers.get("x-ht-user")).toBeNull();
  });
});

describe("the games hub messages on a relay room (src/hub/messages.ts)", () => {
  it("carry a phone controller's Menu presses to its player's screen, and that player's go to the phone, stamped by the room", async () => {
    const m = await import("../src/hub/messages");
    const phoneCommand = (e: unknown, id: string) => m.phoneCommand(e as never, id);
    const goUrl = (e: unknown, id: string, origin: string) => m.goUrl(e as never, id, origin);
    const { connect, say, toRoom } = await setup();
    const host = (await connect("a")) as FakeSocket;
    const tv = (await connect("b")) as FakeSocket;
    await toRoom(host, { t: "join" });
    await toRoom(tv, { t: "join" });
    const l = await link();
    await toRoom(tv, { t: "phone-controller-key", hash: l.hash });
    const phone = (await connect(l.id, "phone-controller")) as FakeSocket;
    await toRoom(phone, { t: "join", key: l.key });

    // The TV isn't the host; the phone's broadcast still reaches it, marked as the phone controller's.
    await say(phone, { to: "all", msg: { t: "nav", a: "ok" } });
    await say(phone, { to: "all", msg: { t: "games" } });
    const navs = heard(tv, "nav");
    expect(navs.at(-1)).toMatchObject({ from: l.id, phoneController: true });
    expect(phoneCommand(navs.at(-1)!, l.id)).toEqual({ kind: "nav", a: "ok" });
    expect(phoneCommand(heard(tv, "games").at(-1)!, l.id)).toEqual({ kind: "games" });
    // Another player's screen hears it too, and ignores it: it isn't their phone controller.
    expect(phoneCommand(heard(host, "nav").at(-1)!, "0000000000000000")).toBeNull();

    // The TV's go reaches its phone controller, from the TV.
    const url = "https://play.housetandem.com/phone?code=ABCD#k=" + "0".repeat(32);
    await say(tv, { to: "all", msg: { t: "go", url } });
    expect(goUrl(heard(phone, "go").at(-1)!, "b", "https://coins.housetandem.com")).toBe(url);
    // A go from someone else at the table is not followed.
    await say(host, { to: "all", msg: { t: "go", url: "https://play.housetandem.com/" } });
    expect(goUrl(heard(phone, "go").at(-1)!, "b", "https://coins.housetandem.com")).toBeNull();
  });
});
