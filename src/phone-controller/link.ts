import { KEY_RE } from "../net/identityKey";
import type { TransportKind } from "../net/transport";
import { LINK_PARAM, PHONE_CONTROLLER_PATH } from "../net/wire";
import { inDiscord } from "../platform/env";

/**
 * Where phones open the phone-as-controller page. Inside Discord,
 * location.origin is the Activity proxy (*.discordsays.com), which a phone
 * browser can't use.
 */
export function publicOrigin(): string {
  const configured = import.meta.env.VITE_PUBLIC_ORIGIN as string | undefined;
  if (inDiscord) return configured || "https://coins.housetandem.com";
  return location.origin;
}

/**
 * The link a phone opens (or scans) to become a player's phone controller.
 * The phone controller's key goes in the fragment, which browsers never send
 * to a server, so it stays out of request logs and link previews. The path and
 * parameter names are the wire's (src/net/wire.ts): old links must keep working.
 */
export function phoneControllerLink(room: string, transport: TransportKind, key: string, origin = publicOrigin()): string {
  const url = new URL(PHONE_CONTROLLER_PATH, origin);
  url.searchParams.set(LINK_PARAM.room, room);
  url.searchParams.set(LINK_PARAM.transport, transport);
  url.hash = `${LINK_PARAM.key}=${key}`;
  return url.toString();
}

export type PhoneControllerLinkParams = { room: string; transport: TransportKind; key: string | null };

export function parsePhoneControllerLink(href: string): PhoneControllerLinkParams | null {
  const url = new URL(href);
  const room = (url.searchParams.get(LINK_PARAM.room) ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, 40);
  if (!room) return null;
  const transport: TransportKind = url.searchParams.get(LINK_PARAM.transport) === "peerjs" ? "peerjs" : "relay";
  const key = new URLSearchParams(url.hash.slice(1)).get(LINK_PARAM.key);
  return { room, transport, key: key && KEY_RE.test(key) ? key : null };
}
