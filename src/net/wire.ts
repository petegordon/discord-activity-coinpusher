import type { Envelope, Msg, Role, ServerMsg, Target } from "./protocol";

/**
 * THE WIRE (browser side): how the messages in protocol.ts are packed for the
 * relay and for a PeerJS connection, how what arrives is checked, and the
 * address of the phone-as-controller page. The Worker's side is
 * worker/src/wire.ts.
 *
 * The code and the wire use the same words (PHONE-CONTROLLER.md): a Msg, a
 * ServerMsg and an Envelope are sent exactly as protocol.ts types them, so
 * nothing here renames anything. test/wirePin.test.ts pins what is sent.
 */

// ---------- roles ----------

/** The relay socket's address says a phone controller's role in this parameter; a player's address has none. */
export const RELAY_ROLE_PARAM = "role";

/**
 * What a connection's declared role means. A missing role is a player. `null`:
 * a value this version doesn't know (a page loaded before a deploy; a phone
 * controller used to say "remote"), so the connection is refused.
 */
export function readRole(declared: unknown): Role | null {
  if (declared === undefined || declared === null || declared === "player") return "player";
  return declared === "phone-controller" ? "phone-controller" : null;
}

/** PeerJS connection metadata: who is calling, their key, and their role. */
export const peerMetadata = (selfId: string, key: string, role: Role) => ({ playerId: selfId, key, role });

/** The host's reading of a caller's metadata. Nothing in it is trusted before the key is checked. `role` is null for one this version doesn't know. */
export function readPeerMetadata(metadata: unknown): { playerId: unknown; key: unknown; role: Role | null } {
  const meta = metadata as { playerId?: unknown; key?: unknown; role?: unknown } | undefined;
  return { playerId: meta?.playerId, key: meta?.key, role: readRole(meta?.role) };
}

// ---------- messages ----------

/** Every message type there is. Anything else arriving is dropped. */
const MSG_TYPES = new Set<string>([
  "hello",
  "state",
  "frame",
  "aim",
  "drop",
  "shake",
  "bind-phone-controller",
  "unbind-phone-controller",
  "phone-controller-hello",
  "nav",
  "games",
  "go",
  "achievement",
] satisfies Msg["t"][]);

/** Light structural validation for anything arriving off the wire. Whoever uses the message checks its fields. */
export function isEnvelope(value: unknown): value is Envelope {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const msg = v.msg as Record<string, unknown> | undefined;
  return (
    typeof v.from === "string" &&
    (v.to === "host" || v.to === "all") &&
    !!msg &&
    typeof msg === "object" &&
    typeof msg.t === "string" &&
    MSG_TYPES.has(msg.t)
  );
}

/** PeerJS, a player to the host (or the host to everyone): the sender names itself; the host overwrites it. */
export const peerEnvelope = (from: string, to: Target, msg: Msg): Envelope => ({ from, to, msg });

/** PeerJS host: what a connection sent, marked with who that connection really is. Forwarded as it stands. */
export const stampedEnvelope = (received: Envelope, from: string, fromPhoneController: boolean): Envelope => ({ ...received, from, phoneController: fromPhoneController });

/** Relay: a message for the host or for everyone. The relay adds who sent it. */
export const relayPacket = (to: Target, msg: Msg): string => JSON.stringify({ to, msg });

/** Relay: a message for the room itself, never relayed (ServerMsg in protocol.ts). */
export const serverPacket = (msg: ServerMsg): string => JSON.stringify({ to: "server", msg });

export type RelayPacket =
  /** Who is connected: players in connection order (the first is host), then phone controllers. `accounts` is unchecked. */
  | { type: "peers"; ids: string[]; phoneControllers: string[]; accounts: unknown }
  | { type: "env"; env: Envelope };

/** What the relay sent, with its lists checked; null for anything else. */
export function readRelayPacket(data: unknown): RelayPacket | null {
  const d = data as { type?: string; ids?: unknown; phoneControllers?: unknown; env?: unknown; accounts?: unknown } | null;
  if (!d || typeof d !== "object") return null;
  if (d.type === "peers" && Array.isArray(d.ids)) {
    const strings = (xs: unknown) => (Array.isArray(xs) ? xs.filter((x): x is string => typeof x === "string") : []);
    return { type: "peers", ids: strings(d.ids), phoneControllers: strings(d.phoneControllers), accounts: d.accounts };
  }
  if (d.type === "env") return isEnvelope(d.env) ? { type: "env", env: d.env } : null;
  return null;
}

/** The relay closes a phone controller whose key no player has registered with this code (worker/src/wire.ts). */
export const CLOSE_NOT_LINKED = 4003;

// ---------- the phone-as-controller page ----------

/** Where the page is served (phone.html). QR codes and shared links point here. */
export const PHONE_CONTROLLER_PATH = "/phone";
/**
 * Where that page was before the wire names were changed. The Worker
 * redirects it, query string and all, so a QR code already on a screen or a
 * phone tab left open still gets to the page.
 */
export const FORMER_PHONE_CONTROLLER_PATH = "/remote";
/** The link's parameters: the room and the transport in the query, the phone controller's key after the #. */
export const LINK_PARAM = { room: "room", transport: "t", key: "k" } as const;

/**
 * Where the phone's tab keeps its key (sessionStorage), so a refresh doesn't
 * need the link again. Stored data outlives a deploy, so this key keeps the
 * old word "remote".
 */
export const phoneControllerKeyStorageKey = (room: string) => `dozer.remote.${room}`;
