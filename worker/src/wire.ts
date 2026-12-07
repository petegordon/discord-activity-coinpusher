/**
 * THE WIRE (Worker side): what the relay reads from a socket's address, what
 * it keeps on each socket, and the packets it sends. The messages themselves
 * are typed in src/net/protocol.ts, and the Worker reads them under the same
 * names the browser sends: nothing here renames anything. The browser's side
 * is src/net/wire.ts. test/wirePin.test.ts pins what is sent and kept.
 *
 *   a phone controller's socket         …/api/relay/<room>?id=…&role=phone-controller
 *   a bind request                      { t: "bind-phone-controller", phoneControllerId }
 *   a player's first message            { t: "join", ht?, phoneController? }  (phoneController: its phone link's key hash)
 *   a phone controller's first message  { t: "join", key }
 *   a new or cleared phone link         { t: "phone-controller-key", hash? }
 *   an envelope from a phone controller { type: "env", env: { …, phoneController: true } }
 *   who is in the room                  { type: "peers", ids, phoneControllers, accounts }
 */
import type { Role } from "../../src/net/protocol";
import { FORMER_PHONE_CONTROLLER_PATH, PHONE_CONTROLLER_PATH, readRole, RELAY_ROLE_PARAM } from "../../src/net/wire";

// ---------- the socket's address ----------

/** The role a socket's address asks for: a player when it gives none; null when it gives one this version doesn't know. */
export const roleInAddress = (url: URL): Role | null => readRole(url.searchParams.get(RELAY_ROLE_PARAM));

/**
 * The phone-as-controller page used to be at /remote. A QR code still on a
 * screen, a link already shared or a phone tab left open asks for it once
 * more, so send it on to the page's new address with its query string. The key
 * is in the fragment, which the browser keeps across a redirect.
 */
export function movedPhoneControllerPage(url: URL): string | null {
  const path = url.pathname.replace(/\/$/, "").replace(/\.html$/, "");
  if (path !== FORMER_PHONE_CONTROLLER_PATH) return null;
  return new URL(PHONE_CONTROLLER_PATH + url.search, url.origin).toString();
}

// ---------- what the room keeps on each socket ----------

/**
 * Serialized onto the socket, so it survives hibernation. A deploy closes
 * every socket, so no attachment written by an earlier version is ever read.
 */
export type Attachment = {
  id: string;
  joinedAt: number;
  lastAim?: number;
  role?: Role;
  userId?: string;
  /** Which of the account's logins signed in, when the account service says. */
  loginId?: number;
  /** When this socket last reported time in game (worker/src/playtime.ts). */
  lastPlaytime?: number;
  /** Player: the room has read its first message (see ServerMsg "join" in src/net/protocol.ts). */
  joined?: boolean;
  /** Player: not a Discord room, so its first message may carry a House Tandem session. */
  web?: boolean;
  /** Player: the SHA-256 of the key in its current phone link (worker/src/phoneControllers.ts). */
  phoneControllerKeyHash?: string;
  /** Phone controller: still to send its key; not part of the room yet. */
  pending?: boolean;
  /** Phone controller: the hash of the key it presented, and the player who registered it. */
  keyHash?: string;
  owner?: string;
  /** Phone controller: since when its player has had no connection. */
  orphanedAt?: number;
};

/** Attachments with no role count as players. */
export const isPhoneController = (att: { role?: string }): boolean => att.role === "phone-controller";

/** The player's attachment with its phone link registration replaced (`hash`) or cleared (null). */
export function withPhoneControllerKeyHash(att: Attachment, hash: string | null): Attachment {
  const { phoneControllerKeyHash: _old, ...rest } = att;
  return { ...rest, ...(hash ? { phoneControllerKeyHash: hash } : {}) };
}

// ---------- packets ----------

/** A relayed message. `fromPhoneController` is the room's own knowledge of the sender, never the sender's claim. */
export const envPacket = (from: string, to: string, msg: unknown, fromPhoneController: boolean): string =>
  JSON.stringify({ type: "env", env: { from, to, msg, ...(fromPhoneController ? { phoneController: true } : {}) } });

/**
 * Who is in the room. `ids`: players in connection order, so ids[0] is host.
 * `phoneControllers`: the phone controllers. `accounts`: player id → verified
 * House Tandem account id, for signed-in players.
 */
export const peersPacket = (playerIds: string[], phoneControllerIds: string[], accounts: Record<string, string>): string =>
  JSON.stringify({ type: "peers", ids: playerIds, phoneControllers: phoneControllerIds, accounts });

// ---------- close codes ----------

/** This phone controller's key isn't registered here (any more). */
export const CLOSE_NOT_LINKED = { code: 4003, reason: "not linked" } as const;
/** No first message in time. */
export const CLOSE_NO_JOIN = { code: 4002, reason: "no join" } as const;
