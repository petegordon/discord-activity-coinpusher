import type { NavAction } from "../net/protocol";

/**
 * Moving a focus ring over the TV's menus. Pure, so it is tested in node.
 * nextTile and padActions are the games hub's (tandemonium-controller-lab
 * play/site/nav.js), typed.
 */

export type Rect = { x: number; y: number; w: number; h: number };
export type Dir = "up" | "down" | "left" | "right";

/**
 * The element to move to from `from` in direction `dir`, or `from` if there is none.
 * Picks the nearest one whose centre lies in that direction, weighting sideways
 * distance so a move stays in its row or column when it can.
 */
export function nextTile(rects: Rect[], from: number, dir: Dir): number {
  const c = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
  const a = c(rects[from]);
  let best = from;
  let bestScore = Infinity;
  rects.forEach((r, i) => {
    if (i === from) return;
    const b = c(r);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    let along: number;
    let across: number;
    if (dir === "left") [along, across] = [-dx, dy];
    else if (dir === "right") [along, across] = [dx, dy];
    else if (dir === "up") [along, across] = [-dy, dx];
    else if (dir === "down") [along, across] = [dy, dx];
    else return;
    if (along <= 1) return;
    const score = along + Math.abs(across) * 3;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}

type PadLike = { buttons: readonly { pressed: boolean }[]; axes: readonly number[] };

/**
 * Standard-mapping gamepad → newly pressed actions, given last frame's held set.
 * D-pad 12-15, left stick past 0.6, A (0) = ok, B (1) = back.
 */
export function padActions(pad: PadLike, held: Set<NavAction>): { pressed: NavAction[]; held: Set<NavAction> } {
  const now = new Set<NavAction>();
  const b = (i: number) => !!pad.buttons[i]?.pressed;
  const ax = pad.axes[0] || 0;
  const ay = pad.axes[1] || 0;
  if (b(12) || ay < -0.6) now.add("up");
  if (b(13) || ay > 0.6) now.add("down");
  if (b(14) || ax < -0.6) now.add("left");
  if (b(15) || ax > 0.6) now.add("right");
  if (b(0)) now.add("ok");
  if (b(1)) now.add("back");
  return { pressed: [...now].filter((x) => !held.has(x)), held: now };
}

/** What has the keyboard focus: a text field, a select, another control we can move between, or nothing of ours. */
export type FocusedField = "text" | "select" | "control" | null;

export type KeyContext = {
  /** A menu (lobby, game over, the 📱 sheet, the name prompt) is open over the shelf. */
  menuOpen: boolean;
  /** The game reads arrows, Space and S right now (src/input/controller.ts): play, with no phone controller. */
  gameUsesKeys: boolean;
  focused: FocusedField;
};

const KEYS: Record<string, NavAction> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", Enter: "ok", Escape: "back" };

/**
 * A TV keyboard (or a TV remote, which sends arrows and Enter) → the action to
 * take, or null to leave the key alone. Never Space or S, and never a key the
 * game is using in play unless a menu is open over it. In a text field only
 * up, down and Escape (to leave it): Enter submits as usual. In a select,
 * left/right change its value and Enter opens it as usual. On a button or
 * link, Enter clicks it the browser's own way.
 */
export function keyAction(e: { key: string; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }, ctx: KeyContext): NavAction | null {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  const a = KEYS[e.key];
  if (!a) return null;
  if (!ctx.menuOpen && ctx.gameUsesKeys) return null;
  if (ctx.focused === "text") return a === "up" || a === "down" || a === "back" ? a : null;
  if ((ctx.focused === "select" || ctx.focused === "control") && a === "ok") return null;
  return a;
}

/** A select's index after left (−1) / right (+1): stops at the ends. */
export const stepIndex = (index: number, length: number, step: -1 | 1): number => Math.max(0, Math.min(length - 1, index + step));

/** A select's index after OK from the phone (which can't open the list): the next one, round to the first. */
export const cycleIndex = (index: number, length: number): number => (length ? (index + 1) % length : 0);
