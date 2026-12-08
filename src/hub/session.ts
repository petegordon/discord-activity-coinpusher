import { KEY_RE } from "../net/identityKey";
import { hubFromReferrer, isHubRoom, takeHandoff, type HubRoom } from "./play-handoff.js";

/**
 * This tab came from the games hub: the hub's room (to send its phones back),
 * the hub's address, and the key of the phone link the hub's first phone was
 * sent to. Kept in sessionStorage, so a reload (or the name prompt's iOS reload)
 * keeps it; the next tab doesn't get it.
 */
export type HubSession = {
  room: HubRoom;
  /** The hub that opened this game (play.housetandem.com, or its staging). */
  hub: string;
  /** The key of the phone link for this TV's player, once made. */
  phoneKey?: string;
  /** The hub's phones have been sent their pages (sendPhonesTo); never twice. */
  sent?: boolean;
};

export const HUB_STORE = "dozer.hub";

/** `hub` is one of the hub's own addresses (hubFromReferrer only returns those, or the live hub). */
const isHubAddress = (hub: unknown): hub is string => typeof hub === "string" && hubFromReferrer(hub) === hub;

/** A stored session, checked; null for anything else. */
export function readHubSession(stored: string | null): HubSession | null {
  if (!stored) return null;
  let v: Partial<HubSession> | null;
  try {
    v = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || !isHubRoom(v.room) || !isHubAddress(v.hub)) return null;
  const room = { code: v.room.code, hostKey: v.room.hostKey, shared: v.room.shared };
  return {
    room,
    hub: v.hub,
    ...(typeof v.phoneKey === "string" && KEY_RE.test(v.phoneKey) ? { phoneKey: v.phoneKey } : {}),
    ...(v.sent === true ? { sent: true } : {}),
  };
}

/**
 * The startup decision. A room handed over just now (in the address) starts a
 * fresh session, replacing any kept one: the hub came here again. Otherwise the
 * kept session, if any. `referrer` names the hub that opened us.
 */
export function hubStartup(handed: HubRoom | null, stored: string | null, referrer: string): HubSession | null {
  if (handed) return { room: handed, hub: hubFromReferrer(referrer) };
  return readHubSession(stored);
}

function storage(): Storage | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

/** Take a hand-off from the address (removing it from there), or the one this tab kept. */
export function startHubSession(): HubSession | null {
  const s = storage();
  let stored: string | null = null;
  try {
    stored = s?.getItem(HUB_STORE) ?? null;
  } catch {
    // storage blocked
  }
  const session = hubStartup(takeHandoff(), stored, document.referrer);
  if (session) saveHubSession(session);
  return session;
}

export function saveHubSession(session: HubSession) {
  try {
    storage()?.setItem(HUB_STORE, JSON.stringify(session));
  } catch {
    // private mode: a reload won't know it came from the hub
  }
}

export function clearHubSession() {
  try {
    storage()?.removeItem(HUB_STORE);
  } catch {
    // nothing kept
  }
}
