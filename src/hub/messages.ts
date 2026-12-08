import type { Envelope, NavAction } from "../net/protocol";
import { isAllowedPhoneUrl } from "./play-handoff.js";

/**
 * The games hub messages on the game's own wire (protocol.ts), checked by the
 * side they are for. They are broadcasts, so everyone at the table gets them;
 * each one is acted on only when it comes from the right sender. The relay (or
 * the PeerJS host) stamps `from` and `phoneController`, so a sender can't
 * claim to be someone else's phone controller or player.
 */

export const NAV_ACTIONS: readonly NavAction[] = ["up", "down", "left", "right", "ok", "back"];

export const isNavAction = (a: unknown): a is NavAction => typeof a === "string" && (NAV_ACTIONS as readonly string[]).includes(a);

/** Longest page address a phone controller follows. */
const MAX_URL = 2048;

export type PhoneCommand = { kind: "nav"; a: NavAction } | { kind: "games" };

/**
 * A player's screen: what its own phone controller (`phoneControllerId`, the one
 * bound to this player) asks for, or null when the message isn't from it.
 */
export function phoneCommand(env: Envelope, phoneControllerId: string | null | undefined): PhoneCommand | null {
  if (!phoneControllerId || env.phoneController !== true || env.from !== phoneControllerId) return null;
  const msg = env.msg as { t: string; a?: unknown };
  if (msg.t === "nav") return isNavAction(msg.a) ? { kind: "nav", a: msg.a } : null;
  if (msg.t === "games") return { kind: "games" };
  return null;
}

/**
 * A phone controller: the page its player (`playerId`, whose slot holds this
 * phone) sends it to, or null. Only an address `isAllowedPhoneUrl` accepts
 * (the hub, a House Tandem site, or this page's own origin).
 */
export function goUrl(env: Envelope, playerId: string | null | undefined, ownOrigin: string): string | null {
  if (!playerId || env.phoneController === true || env.from !== playerId) return null;
  const msg = env.msg as { t: string; url?: unknown };
  if (msg.t !== "go" || typeof msg.url !== "string" || msg.url.length > MAX_URL) return null;
  return isAllowedPhoneUrl(msg.url, ownOrigin) ? msg.url : null;
}
