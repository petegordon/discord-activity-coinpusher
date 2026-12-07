import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyHash, playerIdFromKey } from "../src/net/identityKey";
import { PeerJsTransport } from "../src/net/peerjs";
import { RelayTransport } from "../src/net/relay";
import { Room } from "../src/net/room";
import { FakeSim } from "./fakes";
import { fakeCtx, FakeResponse, FakeSocket } from "./relayFakes";

/**
 * Pins the wire: message types, JSON field names and their order, socket
 * addresses, the phone link, close codes, what the room keeps on each socket,
 * and the browser storage key.
 *
 * Two fixed sessions (a player joins, connects a phone, the phone says hello,
 * aims, drops and shakes, the player makes a new link, then disconnects the
 * phone) run the real client against the real relay room, and against a
 * stand-in PeerJS network. Everything dialled and sent must equal the files in
 * test/fixtures/.
 *
 * The fixtures were recorded again, on purpose, when the wire names moved to
 * the phone-controller vocabulary (controller lab #188): /phone,
 * role "phone-controller", bind-phone-controller { phoneControllerId },
 * unbind-phone-controller, phone-controller-hello, phone-controller-key,
 * join { phoneController }, phoneControllerId and phoneControllerAvailable on
 * a player, `phoneController` on an envelope, `phoneControllers` in the peers
 * packet, and phoneControllerKeyHash on a player's socket. Nothing else in
 * them changed. The browser storage key (dozer.remote.<room>) did not change:
 * stored data outlives a deploy.
 *
 * A diff here means the wire changed. Every deploy updates the table, the
 * phone page and the Worker together, so a change is allowed, but only a
 * deliberate one: record the fixtures again (npx vitest run
 * test/wirePin.test.ts -u) and say what changed and why. Don't record them
 * again just to make this pass.
 */

// The code's names for these things.
const NAMES = {
  linkModule: "../src/phone-controller/link",
  phoneRole: "phone-controller" as const,
  link: (m: Record<string, unknown>) => m.phoneControllerLink as (room: string, transport: "relay" | "peerjs", key: string, origin?: string) => string,
  parseLink: (m: Record<string, unknown>) => m.parsePhoneControllerLink as (href: string) => unknown,
  bind: (room: Room, phoneId: string, hash?: string) => room.bindPlayerControllerSlot(phoneId, hash),
  unbind: (room: Room) => room.unbindPlayerControllerSlot(),
};

/** Real hashing finishes off the timer queue; this lets the tests wait for it. */
const hashing = vi.hoisted(() => new Set<Promise<unknown>>());
vi.mock("../src/net/identityKey", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/net/identityKey")>();
  const track =
    <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    (...a: A) => {
      const p = fn(...a);
      hashing.add(p);
      void p.finally(() => hashing.delete(p)).catch(() => {});
      return p;
    };
  return { ...real, keyHash: track(real.keyHash), playerIdFromKey: track(real.playerIdFromKey), verifyPlayerKey: track(real.verifyPlayerKey) };
});

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

/** A PeerJS network in memory: ids are taken, connections open a moment later, data arrives as JSON would carry it. */
const peerNet = vi.hoisted(() => {
  type Cb = (...a: unknown[]) => void;
  class Em {
    private h = new Map<string, Cb[]>();
    on(e: string, cb: Cb) {
      this.h.set(e, [...(this.h.get(e) ?? []), cb]);
    }
    off(e: string, cb: Cb) {
      this.h.set(e, (this.h.get(e) ?? []).filter((x) => x !== cb));
    }
    emit(e: string, ...a: unknown[]) {
      for (const cb of [...(this.h.get(e) ?? [])]) cb(...a);
    }
  }
  const net = { peers: new Map<string, Peer>(), log: [] as unknown[], name: (id: string) => id };
  class Conn extends Em {
    open = false;
    other!: Conn;
    constructor(
      readonly label: string,
      readonly metadata: unknown,
    ) {
      super();
    }
    send(data: unknown) {
      const wire = JSON.stringify(data);
      net.log.push({ send: this.label, data: wire });
      setTimeout(() => this.other.open && this.other.emit("data", JSON.parse(wire)), 1);
    }
    close() {
      if (!this.open) return;
      this.open = false;
      this.emit("close");
      this.other.close();
    }
  }
  class Peer extends Em {
    open = false;
    destroyed = false;
    private conns: Conn[] = [];
    constructor(
      readonly id: string,
      _options: unknown,
    ) {
      super();
      net.log.push({ peer: net.name(id) });
      setTimeout(() => {
        if (this.destroyed) return;
        if (net.peers.has(id)) return this.emit("error", { type: "unavailable-id" });
        net.peers.set(id, this);
        this.open = true;
        this.emit("open", id);
      }, 1);
    }
    connect(target: string, options: { metadata?: unknown }) {
      net.log.push({ connect: `${net.name(this.id)} > ${net.name(target)}`, options: JSON.stringify(options) });
      const a = new Conn(`${net.name(this.id)} > ${net.name(target)}`, options.metadata);
      const b = new Conn(`${net.name(target)} > ${net.name(this.id)}`, JSON.parse(JSON.stringify(options.metadata ?? null)));
      a.other = b;
      b.other = a;
      setTimeout(() => {
        const host = net.peers.get(target);
        if (!host) return this.emit("error", { type: "peer-unavailable" });
        this.conns.push(a);
        host.conns.push(b);
        host.emit("connection", b);
        // Long enough for the host to have checked the caller's key, as a real connection is.
        setTimeout(() => {
          a.open = b.open = true;
          b.emit("open");
          a.emit("open");
        }, 20);
      }, 1);
      return a;
    }
    reconnect() {}
    destroy() {
      this.destroyed = true;
      this.open = false;
      if (net.peers.get(this.id) === this) net.peers.delete(this.id);
      for (const c of this.conns) c.close();
    }
  }
  return { net, Peer };
});
vi.mock("peerjs", () => ({ default: peerNet.Peer }));

const T0 = 1_800_000_000_000;
const ROOM = "PINROOM";
const ORIGIN = "https://coins.housetandem.com";
const KEYS = { alice: "0a".repeat(16), bob: "0b".repeat(16), phone1: "c1".repeat(16), phone2: "c2".repeat(16) };
type Who = keyof typeof KEYS;
type Ident = { id: string; key: string; hash: string };

/** The Worker is loaded by a path the type checker doesn't follow (see relayRoom.test.ts). */
const WORKER = "../worker/src/index";
type RelayRoomLike = { fetch(req: Request): Promise<unknown>; webSocketMessage(ws: never, data: string): Promise<void>; webSocketClose(ws: never, code: number): Promise<void> };
type WorkerModule = { RelayRoom: new (ctx: never, env: never) => RelayRoomLike; default: { fetch(req: never, env: never): Promise<unknown> } };

let idents: Record<Who, Ident>;
let nameOf: (id: string) => string;

beforeEach(async () => {
  idents = {} as Record<Who, Ident>;
  for (const who of Object.keys(KEYS) as Who[]) idents[who] = { key: KEYS[who], id: await playerIdFromKey(KEYS[who]), hash: await keyHash(KEYS[who]) };
  const names = new Map(Object.entries(idents).map(([who, i]) => [i.id, who]));
  nameOf = (id) => names.get(id) ?? id;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(T0);
  vi.stubGlobal("location", { href: `${ORIGIN}/`, origin: ORIGIN, search: "", pathname: "/", hash: "" });
  let game = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-00000000000${++game}`);
  vi.spyOn(crypto, "getRandomValues").mockImplementation((a) => {
    if (a) new Uint8Array(a.buffer, a.byteOffset, a.byteLength).fill(7);
    return a;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Let `ms` pass, with every hash asked for on the way finished before the clock moves on. */
async function pass(ms: number, settled: () => Promise<void> = async () => {}) {
  const settle = async () => {
    for (let quiet = 0; quiet < 3; ) {
      if (hashing.size) {
        await Promise.allSettled([...hashing]);
        quiet = 0;
      } else quiet++;
      await settled();
      await vi.advanceTimersByTimeAsync(0);
    }
  };
  await settle();
  for (let t = 0; t < ms; t += 10) {
    await vi.advanceTimersByTimeAsync(Math.min(10, ms - t));
    await settle();
  }
}

/** The session both transports are put through. `step` names where the transcript is. */
async function session(
  join: (who: Who, phone: boolean) => Room,
  step: (name: string) => void,
  wait: (ms: number) => Promise<void>,
  opts: { registerKeys: boolean },
) {
  const hashOf = (who: Who) => (opts.registerKeys ? idents[who].hash : undefined);

  step("alice opens the table");
  const alice = join("alice", false);
  await wait(200);

  step("bob joins");
  const bob = join("bob", false);
  await wait(200);

  step("bob binds phone1");
  NAMES.bind(bob, idents.phone1.id, hashOf("phone1"));
  await wait(200);

  step("phone1 connects and says hello");
  const phone1 = join("phone1", true);
  await wait(300);

  step("alice starts the game");
  alice.start(30);
  await wait(200);

  step("phone1 aims");
  phone1.aim(0.25);
  await wait(100);
  phone1.aim(-0.5);
  await wait(100);

  step("bob aims with his own screen");
  bob.aim(0.3);
  await wait(100);

  step("phone1 drops");
  phone1.drop(-0.5, 0.6, -0.2);
  await wait(300);

  step("phone1 shakes");
  phone1.shake();
  await wait(700);

  step("bob makes a new link (phone2); phone1's stops working");
  NAMES.bind(bob, idents.phone2.id, hashOf("phone2"));
  await wait(1500);
  phone1.drop(0, 0.5, 0);
  await wait(200);

  step("phone2 connects, aims and drops");
  const phone2 = join("phone2", true);
  await wait(300);
  phone2.aim(0.1);
  phone2.drop(0.1, 0.4, 0.3);
  await wait(300);

  step("bob unbinds");
  NAMES.unbind(bob);
  await wait(1500);
  phone2.drop(0, 0.5, 0);
  await wait(200);

  step("everyone leaves");
  phone1.leave();
  phone2.leave();
  bob.leave();
  await wait(100);
  alice.leave();
  await wait(100);

  return { alice, bob };
}

const pretty = (log: unknown[]) => log.map((e) => JSON.stringify(e)).join("\n") + "\n";

describe("the wire, pinned to what was deployed before the phone controller rename", () => {
  it("relay: addresses dialled, every message both ways, close codes and what the room keeps per socket", async () => {
    const log: unknown[] = [];
    const { RelayRoom, default: worker } = (await import(/* @vite-ignore */ WORKER)) as WorkerModule;
    const ctx = fakeCtx();
    vi.stubGlobal("Response", FakeResponse);
    vi.stubGlobal(
      "WebSocketPair",
      class {
        0 = new FakeSocket();
        1 = new FakeSocket();
      },
    );
    vi.stubGlobal("WebSocketRequestResponsePair", class {});
    const room = new RelayRoom(ctx as never, {} as never);
    const env = { RELAY: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => room.fetch(r) }) }, ASSETS: { fetch: async () => new FakeResponse("", { status: 404 }) } };

    // Everything the room does happens in order, as in the one-threaded runtime.
    let chain: Promise<unknown> = Promise.resolve();
    const inOrder = (fn: () => unknown) => (chain = chain.then(fn).catch((e) => log.push({ error: String(e) })));
    let dials = 0;

    /** The browser's end of a socket, joined to the room's end. */
    class Bridge {
      static OPEN = 1;
      readyState = 0;
      onopen?: () => void;
      onmessage?: (e: { data: string }) => void;
      onclose?: (e?: { code?: number }) => void;
      private server: FakeSocket | null = null;
      private readonly label: string;
      constructor(readonly url: string) {
        this.label = `${nameOf(new URL(url).searchParams.get("id") ?? "?")}#${++dials}`;
        log.push({ dial: this.label, url });
        inOrder(async () => {
          const before = ctx.sockets.length;
          const res = (await worker.fetch(new Request(url.replace(/^ws/, "http"), { headers: { Upgrade: "websocket" } }) as never, env as never)) as FakeResponse;
          if (res.status !== 101 || ctx.sockets.length === before) {
            log.push({ refused: this.label, status: res.status, body: await res.json() });
            this.readyState = 3;
            this.onclose?.({});
            return;
          }
          const server = (this.server = ctx.sockets.at(-1)!);
          const send = server.send.bind(server);
          const deliver = (d: string) => {
            log.push({ toClient: this.label, data: d });
            this.onmessage?.({ data: d });
          };
          server.send = (d: string) => {
            send(d);
            deliver(d);
          };
          const close = server.close.bind(server);
          server.close = (code?: number, reason?: string) => {
            if (server.readyState !== 1) return;
            close(code, reason);
            server.readyState = 3;
            if (this.readyState === 3) return;
            log.push({ closedByRoom: this.label, code, reason });
            this.readyState = 3;
            this.onclose?.({ code });
          };
          this.readyState = 1;
          this.onopen?.();
          // What the room sent while accepting the socket (the first peers message).
          for (const early of [...server.sent]) deliver(early);
        });
      }
      send(d: string) {
        log.push({ toRoom: this.label, data: d });
        if (d === "ping") return void this.onmessage?.({ data: "pong" }); // the runtime answers pings itself
        const server = this.server!;
        inOrder(() => server.readyState === 1 && room.webSocketMessage(server as never, d));
      }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        log.push({ closedByClient: this.label });
        const server = this.server;
        if (server) inOrder(() => room.webSocketClose(server as never, 1000).then(() => void (server.readyState = 3)));
      }
    }
    vi.stubGlobal("WebSocket", Bridge);

    const kept = () => log.push({ keptOnSockets: ctx.sockets.filter((s) => s.readyState === 1).map((s) => s.deserializeAttachment()) });
    const join = (who: Who, phone: boolean) => {
      const { id, key } = idents[who];
      const transport = new RelayTransport(ROOM, id, key, "/api", phone ? { role: NAMES.phoneRole } : {});
      const r = new Room(transport, { id, key, name: who }, Date.now, phone ? NAMES.phoneRole : "player");
      r.makeSim = async () => new FakeSim();
      void r.join().catch(() => {});
      return r;
    };
    let started = false;
    const step = (name: string) => {
      if (started) kept();
      started = true;
      log.push({ step: name });
    };
    const wait = (ms: number) =>
      pass(ms, async () => {
        let seen;
        do await (seen = chain);
        while (seen !== chain);
      });

    const { bob } = await session(join, step, wait, { registerKeys: true });
    kept();
    expect(log.filter((e) => (e as { error?: string }).error)).toEqual([]);
    expect(bob.players.map((p) => p.name)).toEqual(["alice", "bob"]);
    await expect(pretty(log)).toMatchFileSnapshot("./fixtures/wire-relay.jsonl");
  });

  it("peerjs: peer ids, connection metadata and every message", async () => {
    const { net } = peerNet;
    net.peers.clear();
    net.log.length = 0;
    net.name = (id) => id.replace(/[0-9a-f]{16}/g, (m) => nameOf(m));
    const join = (who: Who, phone: boolean) => {
      const { id, key } = idents[who];
      const transport = new PeerJsTransport(ROOM, id, key, {}, phone ? NAMES.phoneRole : "player");
      const r = new Room(transport, { id, key, name: who }, Date.now, phone ? NAMES.phoneRole : "player");
      r.makeSim = async () => new FakeSim();
      void r.join().catch(() => {});
      return r;
    };
    const { bob } = await session(
      join,
      (name) => net.log.push({ step: name }),
      (ms) => pass(ms),
      { registerKeys: false },
    );
    expect(bob.players.map((p) => p.name)).toEqual(["alice", "bob"]);
    await expect(pretty(net.log)).toMatchFileSnapshot("./fixtures/wire-peerjs.jsonl");
  });

  it("the phone link, and the one place the phone page's storage key is spelled", async () => {
    const link = await import(/* @vite-ignore */ NAMES.linkModule);
    const made = {
      relay: NAMES.link(link)("AbC123", "relay", KEYS.phone1, ORIGIN),
      peerjs: NAMES.link(link)("AbC123", "peerjs", KEYS.phone1, ORIGIN),
      defaultOrigin: NAMES.link(link)("AbC123", "relay", KEYS.phone1),
    };
    const sources = import.meta.glob(["../src/**/*.ts", "../worker/src/**/*.ts", "!../src/vendor/**"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const storageKeys = Object.values(sources).flatMap((text) => text.match(/[`"']dozer\.[^`"']*[`"']/g) ?? []);
    const pinned = {
      made,
      parsed: { relay: NAMES.parseLink(link)(made.relay), peerjs: NAMES.parseLink(link)(made.peerjs), noKey: NAMES.parseLink(link)(`${ORIGIN}/phone?room=AbC123`) },
      storageKeys: [...new Set(storageKeys)].sort(),
    };
    await expect(JSON.stringify(pinned, null, 2) + "\n").toMatchFileSnapshot("./fixtures/wire-links.json");
  });
});
