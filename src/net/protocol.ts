import type { GameState } from "../game/dozer";
import type { Frame } from "../sim/frame";

/**
 * The messages, as the code names them. Some are spelled differently on the
 * wire, which can't change: src/net/wire.ts is the one place that translates
 * (the transports call it), and the Worker reads the wire's own spelling
 * (worker/src/wire.ts).
 */

export type Player = {
  id: string;
  name: string;
  avatarUrl?: string;
  color: string;
  joinedAt: number;
  /**
   * The player's PlayerControllerSlot for a phone: the id of the phone
   * controller bound to this player (see PHONE-CONTROLLER.md). Present from
   * bind to unbind.
   */
  phoneControllerId?: string;
  /** Whether that phone controller is Available: its page is open and connected to the game right now. */
  phoneControllerAvailable?: boolean;
  /**
   * The player's House Tandem account, when signed in. Verified by the relay
   * (from the Discord ticket or the web session) and passed to the host in the
   * peers message; never taken from what the player sends.
   */
  accountId?: string;
};

export type Msg =
  /** peer → host, on (re)connect */
  | { t: "hello"; player: { name: string; avatarUrl?: string } }
  /** host → all, whenever players or the count change */
  | { t: "state"; players: Player[]; game: GameState; hostId: string }
  /** host → all, ~15 Hz: the shelf's physics (src/sim/frame.ts) */
  | { t: "frame"; f: Frame }
  /** player (or their phone controller) → all, ~15 Hz while aiming: where their chute points (radians). Cosmetic. */
  | { t: "aim"; aim: number }
  /** player (or phone controller) → host: launch a coin. power 0..1, spin −1..1. */
  | { t: "drop"; aim: number; power: number; spin: number }
  /** player (or phone controller) → host: a shelf shake */
  | { t: "shake" }
  /** player → host: bind a PlayerControllerSlot for this phone controller to me, replacing any other */
  | { t: "bind-player-controller-slot"; phoneControllerId: string }
  /** player → host: unbind my phone controller's PlayerControllerSlot */
  | { t: "unbind-player-controller-slot" }
  /** phone controller → host, on (re)connect: please send the current state */
  | { t: "phone-controller-hello" }
  /** relay → all (from "server", never a player): `playerId` just earned these achievements on their House Tandem account */
  | { t: "achievement"; playerId: string; ids: string[] };

export type Target = "host" | "all";

/**
 * Client → the relay room itself, never relayed to anyone.
 * join: the first message on every relay socket. A phone controller sends the
 *   key from its link (so it is never in the socket's address); a player sends
 *   its House Tandem session, if it has one, and the hash of the key in its
 *   current phone link, if any.
 * phone-controller-key: a player made a new phone link (`hash`: SHA-256 of its
 *   key, hex) or unbound its phone controller (no hash). Only a phone
 *   controller presenting that key may join and play for them
 *   (worker/src/phoneControllers.ts).
 * playtime: `s` more seconds of active play since this socket last reported
 *   (time in game, housetandem-web #37). The relay credits the socket's VERIFIED
 *   House Tandem account; guests and phone controllers are ignored (worker/src/playtime.ts).
 */
export type ServerMsg =
  | { t: "join"; key?: string; ht?: string; phoneControllerKeyHash?: string }
  | { t: "phone-controller-key"; hash?: string }
  | { t: "playtime"; s: number };

/**
 * `fromPhoneController` is set by the relay or the PeerJS host when the sender
 * connected as a phone controller. It is never taken from the sender.
 */
export type Envelope = { from: string; to: Target; msg: Msg; fromPhoneController?: boolean };

/** The only message type a non-host may broadcast; transports drop the rest. (Spelled the same on the wire.) */
export const CLIENT_BROADCASTS: ReadonlySet<string> = new Set(["aim"]);

/** Cosmetic broadcasts that transports rate-limit per sender. (Spelled the same on the wire.) */
export const THROTTLED = "aim";

/** The relay speaks as this id; player ids are 16 hex chars, so no player can be it. */
export const SERVER_ID = "server";

/** What a connection is: a player's game, or a phone used as that player's controller. */
export type Role = "player" | "phone-controller";
