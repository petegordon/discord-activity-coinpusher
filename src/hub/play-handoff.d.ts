// Types for play-handoff.js, the games hub's hand-off helper. The .js file is a
// byte-for-byte copy of tandemonium-controller-lab play/site/handoff.js (see
// src/hub/README.md); only this file is ours.

export type HubRoom = { code: string; hostKey: string; shared: string };

export const HANDOFF_VERSION: number;
export const PLAY_HUB: string;
export const PAD_RELAY: string;

export function isHubRoom(r: unknown): r is HubRoom;
export function handoffFragment(room: HubRoom): string;
export function parseHandoff(hash: string | null | undefined): HubRoom | null;
export function withHandoff(url: string, room: HubRoom): string;
export function takeHandoff(
  loc?: { hash: string; pathname: string; search: string },
  hist?: { state: unknown; replaceState(data: unknown, unused: string, url?: string | null): void },
): HubRoom | null;
export function backToGamesUrl(room: HubRoom, hub?: string): string;
export function hubPhoneUrl(room: HubRoom, hub?: string): string;
export function isHubHost(hostname: string): boolean;
export function hubFromReferrer(referrer: string): string;
export function isAllowedPhoneUrl(url: string, ownOrigin?: string): boolean;
export function sendPhonesTo(
  room: HubRoom,
  phoneUrl: (order: number, n: number) => string | null | Promise<string | null>,
  opts?: { relay?: string; settleMs?: number; timeoutMs?: number; WebSocketImpl?: typeof WebSocket },
): Promise<number[]>;
