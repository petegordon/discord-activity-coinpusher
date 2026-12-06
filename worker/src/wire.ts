/**
 * THE WIRE AND THE STORE (Worker side). Every name that reaches or leaves the
 * relay, or that the room keeps on a hibernating socket, is spelled here and
 * nowhere else in worker/src. The browser's copy is src/net/wire.ts.
 *
 * These names are older than the game's vocabulary (PHONE-CONTROLLER.md).
 * They say "remote" and "pair" where the code now says phone controller and
 * bind a PlayerControllerSlot. They CANNOT be renamed: tabs opened before a
 * deploy stay open and keep talking to the new relay, rooms wake from
 * hibernation with the attachments they stored, and QR codes and shared links
 * keep pointing at /remote. test/wirePin.test.ts fails if anything here
 * changes what is sent or kept.
 *
 *   in the code                         on the wire / in the store
 *   ----------------------------------  ---------------------------------------
 *   a phone controller's socket         …/api/relay/<room>?id=…&role=remote
 *   Attachment role, phone controller   role: "remote"
 *   phoneControllerKeyHashOf(att)       Attachment remoteHash
 *   a bind request                      { t: "pair", remoteId }
 *   a player's first message            { t: "join", ht?, remote? }  (remote: its phone link's key hash)
 *   a phone controller's first message  { t: "join", key }
 *   a new or cleared phone link         { t: "remote-key", hash? }
 *   an envelope from a phone controller { type: "env", env: { …, remote: true } }
 *   peers: the phone controllers        { type: "peers", ids, remotes, accounts }
 */

// ---------- the socket's address ----------

const ROLE_PARAM = "role";
const PHONE_CONTROLLER_ROLE = "remote";
export type SocketRole = "player" | typeof PHONE_CONTROLLER_ROLE;

/** A socket is a phone controller's only when its address says so; anything else is a player's. */
export const isPhoneControllerAddress = (url: URL): boolean => url.searchParams.get(ROLE_PARAM) === PHONE_CONTROLLER_ROLE;
export const socketRole = (phoneController: boolean): SocketRole => (phoneController ? PHONE_CONTROLLER_ROLE : "player");

// ---------- what the room keeps on each socket ----------

/**
 * Serialized onto the socket (it survives hibernation), so the field names
 * and the role's spelling are storage: they stay as they are.
 */
export type Attachment = {
  id: string;
  joinedAt: number;
  lastAim?: number;
  role?: SocketRole;
  userId?: string;
  /** Which of the account's logins signed in, when the account service says. */
  loginId?: number;
  /** When this socket last reported time in game (worker/src/playtime.ts). */
  lastPlaytime?: number;
  /** Player: the room has read its first message (see ServerMsg "join" in src/net/protocol.ts). */
  joined?: boolean;
  /** Player: not a Discord room, so its first message may carry a House Tandem session. */
  web?: boolean;
  /** Player: the SHA-256 of the key in its current phone link (worker/src/phoneControllers.ts). Read and written through the two functions below. */
  remoteHash?: string;
  /** Phone controller: still to send its key; not part of the room yet. */
  pending?: boolean;
  /** Phone controller: the hash of the key it presented, and the player who registered it. */
  keyHash?: string;
  owner?: string;
  /** Phone controller: since when its player has had no connection. */
  orphanedAt?: number;
};

/** Attachments from before roles existed count as players. */
export const isPhoneController = (att: { role?: string }): boolean => att.role === PHONE_CONTROLLER_ROLE;

/** Player: the hash of the key in its current phone link, if it registered one. */
export const phoneControllerKeyHashOf = (att: Attachment): string | undefined => att.remoteHash;

/** The player's attachment with that registration replaced (`hash`) or cleared (null). */
export function withPhoneControllerKeyHash(att: Attachment, hash: string | null): Attachment {
  const { remoteHash: _old, ...rest } = att;
  return { ...rest, ...(hash ? { remoteHash: hash } : {}) };
}

// ---------- messages ----------

/** Messages for the room itself (`to: "server"`), by their `t`. */
export const SERVER_MSG = { join: "join", phoneControllerKey: "remote-key", playtime: "playtime" } as const;

/** A room message's fields, unchecked. */
export type ServerMsgFields = { t?: unknown; key?: unknown; ht?: unknown; hash?: unknown; s?: unknown; phoneControllerKeyHash?: unknown };

/** A message for the room, with the one field that is spelled differently on the wire renamed. */
export function readServerMsg(msg: object): ServerMsgFields {
  const m = msg as { t?: unknown; key?: unknown; ht?: unknown; hash?: unknown; s?: unknown; remote?: unknown };
  return { t: m.t, key: m.key, ht: m.ht, hash: m.hash, s: m.s, phoneControllerKeyHash: m.remote };
}

/** A player asking the host to bind a PlayerControllerSlot: the phone controller id it names; undefined for any other message. */
export function bindRequestPhoneControllerId(msg: { t?: unknown }): { phoneControllerId: unknown } | undefined {
  return msg.t === "pair" ? { phoneControllerId: (msg as { remoteId?: unknown }).remoteId } : undefined;
}

/** A relayed message. `fromPhoneController` is the room's own knowledge of the sender, never the sender's claim. */
export const envPacket = (from: string, to: string, msg: unknown, fromPhoneController: boolean): string =>
  JSON.stringify({ type: "env", env: { from, to, msg, ...(fromPhoneController ? { remote: true } : {}) } });

/**
 * Who is in the room. `ids`: players in connection order, so ids[0] is host.
 * `remotes`: the phone controllers. `accounts`: player id → verified House
 * Tandem account id, for signed-in players.
 */
export const peersPacket = (playerIds: string[], phoneControllerIds: string[], accounts: Record<string, string>): string =>
  JSON.stringify({ type: "peers", ids: playerIds, remotes: phoneControllerIds, accounts });

// ---------- close codes ----------

/** This phone controller's key isn't registered here (any more). */
export const CLOSE_NOT_LINKED = { code: 4003, reason: "not linked" } as const;
/** No first message in time. */
export const CLOSE_NO_JOIN = { code: 4002, reason: "no join" } as const;
