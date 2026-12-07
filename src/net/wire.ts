import type { Envelope, Msg, Role, ServerMsg, Target } from "./protocol";

/**
 * THE WIRE (browser side). Every name that travels between browsers and the
 * relay, or is kept in a browser's storage, is spelled here and nowhere else
 * in src/. The Worker's copy is worker/src/wire.ts.
 *
 * These names are older than the game's vocabulary (docs: PHONE-CONTROLLER.md).
 * They say "remote", "pair" and "online" where the code now says phone
 * controller, bind a PlayerControllerSlot, and Available. They CANNOT be
 * renamed: tabs opened before a deploy stay open and keep talking to the new
 * relay and to newer tabs, and QR codes and shared links keep pointing at
 * /remote. test/wirePin.test.ts fails if anything here changes what is sent.
 *
 *   in the code                         on the wire
 *   ----------------------------------  ---------------------------------------
 *   role "phone-controller"             role=remote (socket address, PeerJS metadata)
 *   msg "bind-player-controller-slot"   { t: "pair", remoteId }
 *   msg "unbind-player-controller-slot" { t: "unpair" }
 *   msg "phone-controller-hello"        { t: "remote-hello" }
 *   player.phoneControllerId            remoteId
 *   player.phoneControllerAvailable     remoteOnline
 *   envelope.fromPhoneController        remote
 *   join.phoneControllerKeyHash         { t: "join", remote }
 *   server msg "phone-controller-key"   { t: "remote-key", hash }
 *   peers: phoneControllerIds           { type: "peers", remotes }
 *   the phone-as-controller page        /remote?room=…&t=…#k=…
 *   the phone's kept key                sessionStorage key (see the end of this file)
 */

// ---------- roles ----------

const WIRE_ROLE: Record<Role, string> = { player: "player", "phone-controller": "remote" };

/** The relay socket's address says a phone controller's role in this parameter; a player's address has none. */
export const RELAY_ROLE_PARAM = "role";
export const wireRole = (role: Role): string => WIRE_ROLE[role];

/** PeerJS connection metadata: who is calling, their key, and their role. */
export const peerMetadata = (selfId: string, key: string, role: Role) => ({ playerId: selfId, key, role: wireRole(role) });

/** The host's reading of a caller's metadata. Nothing in it is trusted before the key is checked. */
export function readPeerMetadata(metadata: unknown): { playerId: unknown; key: unknown; isPhoneController: boolean } {
  const meta = metadata as { playerId?: unknown; key?: unknown; role?: unknown } | undefined;
  return { playerId: meta?.playerId, key: meta?.key, isPhoneController: meta?.role === WIRE_ROLE["phone-controller"] };
}

// ---------- messages ----------

/** Message types that changed name in the code. Every other type is spelled the same on both sides. */
const WIRE_TYPE = {
  "bind-player-controller-slot": "pair",
  "unbind-player-controller-slot": "unpair",
  "phone-controller-hello": "remote-hello",
} as const;
const CODE_TYPE: Record<string, Msg["t"]> = Object.fromEntries(Object.entries(WIRE_TYPE).map(([code, wire]) => [wire, code as Msg["t"]]));

/** Every message type there is, as the wire spells it. Anything else arriving is dropped. */
const WIRE_MSG_TYPES = new Set(["hello", "state", "frame", "aim", "drop", "shake", "pair", "unpair", "remote-hello", "achievement"]);

/** Player fields that changed name in the code: [in the code, on the wire]. */
const PLAYER_FIELDS = [
  ["phoneControllerId", "remoteId"],
  ["phoneControllerAvailable", "remoteOnline"],
] as const;
const PLAYER_TO_WIRE: Record<string, string> = Object.fromEntries(PLAYER_FIELDS);
const PLAYER_FROM_WIRE: Record<string, string> = Object.fromEntries(PLAYER_FIELDS.map(([code, wire]) => [wire, code]));

/** The same object with some keys renamed, in the same order (the order is part of what is sent). */
function renamed(value: unknown, names: Record<string, string>): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[names[k] ?? k] = v;
  return out;
}

export type WireMsg = { t: string } & Record<string, unknown>;
/** `remote` is set by the relay or the PeerJS host when the sender is a phone controller. It is never taken from the sender. */
export type WireEnvelope = { from: string; to: Target; msg: WireMsg; remote?: boolean };

export function encodeMsg(msg: Msg): WireMsg {
  switch (msg.t) {
    case "state":
      return { t: "state", players: msg.players.map((p) => renamed(p, PLAYER_TO_WIRE)), game: msg.game, hostId: msg.hostId };
    case "bind-player-controller-slot":
      return { t: WIRE_TYPE[msg.t], remoteId: msg.phoneControllerId };
    case "unbind-player-controller-slot":
    case "phone-controller-hello":
      return { t: WIRE_TYPE[msg.t] };
    default:
      return msg;
  }
}

/** Only renames: like everything off the wire, the result is checked by whoever uses it. */
function decodeMsg(wire: WireMsg): Msg {
  if (wire.t === "state") {
    return { ...wire, players: Array.isArray(wire.players) ? wire.players.map((p) => renamed(p, PLAYER_FROM_WIRE)) : wire.players } as unknown as Msg;
  }
  if (wire.t === WIRE_TYPE["bind-player-controller-slot"]) return { t: "bind-player-controller-slot", phoneControllerId: wire.remoteId } as Msg;
  const t = CODE_TYPE[wire.t];
  return (t ? { t } : wire) as Msg;
}

/** Light structural validation for anything arriving off the wire. */
export function isWireEnvelope(value: unknown): value is WireEnvelope {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const msg = v.msg as Record<string, unknown> | undefined;
  return (
    typeof v.from === "string" &&
    (v.to === "host" || v.to === "all") &&
    !!msg &&
    typeof msg === "object" &&
    typeof msg.t === "string" &&
    WIRE_MSG_TYPES.has(msg.t)
  );
}

/** An envelope as it arrived, in the code's names; null when it isn't one. */
export function decodeEnvelope(value: unknown): Envelope | null {
  if (!isWireEnvelope(value)) return null;
  return { from: value.from, to: value.to, msg: decodeMsg(value.msg), ...(value.remote === true ? { fromPhoneController: true } : {}) };
}

/** PeerJS, a player to the host (or the host to everyone): the sender names itself; the host overwrites it. */
export const peerEnvelope = (from: string, to: Target, msg: Msg): WireEnvelope => ({ from, to, msg: encodeMsg(msg) });

/** PeerJS host: what a connection sent, marked with who that connection really is. Forwarded as it stands. */
export const stampedEnvelope = (received: WireEnvelope, from: string, fromPhoneController: boolean): WireEnvelope => ({ ...received, from, remote: fromPhoneController });

/** Relay: a message for the host or for everyone. The relay adds who sent it. */
export const relayPacket = (to: Target, msg: Msg): string => JSON.stringify({ to, msg: encodeMsg(msg) });

/** Relay: a message for the room itself, never relayed (ServerMsg in protocol.ts). */
export function serverPacket(msg: ServerMsg): string {
  let wire: Record<string, unknown>;
  if (msg.t === "join") {
    wire = {
      t: "join",
      ...(msg.key !== undefined ? { key: msg.key } : {}),
      ...(msg.ht !== undefined ? { ht: msg.ht } : {}),
      ...(msg.phoneControllerKeyHash !== undefined ? { remote: msg.phoneControllerKeyHash } : {}),
    };
  } else if (msg.t === "phone-controller-key") {
    wire = { t: "remote-key", ...(msg.hash !== undefined ? { hash: msg.hash } : {}) };
  } else {
    wire = msg;
  }
  return JSON.stringify({ to: "server", msg: wire });
}

export type RelayPacket =
  /** Who is connected: players in connection order (the first is host), then phone controllers. `accounts` is unchecked. */
  | { type: "peers"; playerIds: string[]; phoneControllerIds: string[]; accounts: unknown }
  | { type: "env"; env: Envelope };

/** What the relay sent, in the code's names; null for anything else. */
export function readRelayPacket(data: unknown): RelayPacket | null {
  const d = data as { type?: string; ids?: unknown; remotes?: unknown; env?: unknown; accounts?: unknown } | null;
  if (!d || typeof d !== "object") return null;
  if (d.type === "peers" && Array.isArray(d.ids)) {
    const strings = (xs: unknown) => (Array.isArray(xs) ? xs.filter((x): x is string => typeof x === "string") : []);
    return { type: "peers", playerIds: strings(d.ids), phoneControllerIds: strings(d.remotes), accounts: d.accounts };
  }
  if (d.type === "env") {
    const env = decodeEnvelope(d.env);
    return env ? { type: "env", env } : null;
  }
  return null;
}

/** The relay closes a phone controller whose key no player has registered with this code (worker/src/wire.ts). */
export const CLOSE_NOT_LINKED = 4003;

// ---------- the phone-as-controller page ----------

/** Where the page is served (remote.html). QR codes and shared links point here. */
export const PHONE_CONTROLLER_PATH = "/remote";
/** The link's parameters: the room and the transport in the query, the phone controller's key after the #. */
export const LINK_PARAM = { room: "room", transport: "t", key: "k" } as const;

/** Where the phone's tab keeps its key (sessionStorage), so a refresh doesn't need the link again. */
export const phoneControllerKeyStorageKey = (room: string) => `dozer.remote.${room}`;
