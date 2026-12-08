import type { NavAction } from "../net/protocol";
import { cycleIndex, keyAction, nextTile, padActions, stepIndex, type FocusedField } from "./nav";

/**
 * Moves a focus ring over whatever menu is on the TV, from the phone
 * controller's Menu sheet (act), the keyboard and a gamepad. Which elements
 * count is up to `scopes`; the arrow logic is nav.ts.
 */
export type TvFocusOptions = {
  /** Where focus may go right now: the open menu (and the top bar when it isn't modal). */
  scopes: () => HTMLElement[];
  /** A menu is open over the shelf (so its keys are ours, not the game's). */
  menuOpen: () => boolean;
  /** The game reads arrows, Space and S right now (src/input/controller.ts). */
  gameUsesKeys: () => boolean;
  /** Back: close the open sheet, if any. */
  back: () => void;
};

const CONTROLS = "button, a[href], input:not([type=hidden]), select";
const RING = "tv-focus";

const isText = (el: Element | null): el is HTMLInputElement | HTMLTextAreaElement =>
  !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !/^(button|submit|reset|checkbox|radio|range|color|file)$/i.test((el as HTMLInputElement).type)));

function usable(el: HTMLElement): boolean {
  if ((el as HTMLButtonElement).disabled || el.closest("[hidden]") || !el.getClientRects().length) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none";
}

export class TvFocus {
  private held = new Set<NavAction>();
  private polling = false;

  constructor(private readonly o: TvFocusOptions) {
    // Capture, so a key we take never reaches the game's own handler (aim).
    window.addEventListener("keydown", (e) => this.key(e), { capture: true });
    document.addEventListener("focusout", (e) => (e.target as HTMLElement | null)?.classList?.remove(RING));
    window.addEventListener("gamepadconnected", () => this.poll());
    if (navigator.getGamepads?.().some((p) => p)) this.poll();
  }

  /** The elements focus may move between, in page order. */
  candidates(): HTMLElement[] {
    const out: HTMLElement[] = [];
    for (const scope of this.o.scopes()) for (const el of scope.querySelectorAll<HTMLElement>(CONTROLS)) if (usable(el) && !out.includes(el)) out.push(el);
    return out;
  }

  private focused(list: HTMLElement[]): HTMLElement | null {
    const a = document.activeElement as HTMLElement | null;
    return a && list.includes(a) ? a : null;
  }

  private focus(el: HTMLElement) {
    document.querySelectorAll(`.${RING}`).forEach((x) => x.classList.remove(RING));
    el.focus({ preventScroll: true });
    el.classList.add(RING);
  }

  /** Play started: let go of a control we focused, so Space can't press it while dropping coins. */
  release() {
    const a = document.activeElement as HTMLElement | null;
    if (a?.classList.contains(RING)) a.blur();
  }

  /** The first thing to focus in a menu: its main button, else its first control. */
  private first(list: HTMLElement[]): HTMLElement | undefined {
    return list.find((el) => el.classList.contains("primary")) ?? list[0];
  }

  private setSelect(sel: HTMLSelectElement, index: number) {
    if (index === sel.selectedIndex) return;
    sel.selectedIndex = index;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }

  /** One press, from the phone controller, the keyboard or a gamepad. */
  act(a: NavAction): void {
    const list = this.candidates();
    const cur = this.focused(list);
    if (a === "back") {
      // Leaving a text field: move on from it rather than closing anything.
      if (cur && isText(cur)) return this.act("down");
      this.o.back();
      return;
    }
    if (!cur) {
      const f = this.first(list);
      if (f) this.focus(f);
      return;
    }
    if (cur instanceof HTMLSelectElement) {
      if (a === "ok") return this.setSelect(cur, cycleIndex(cur.selectedIndex, cur.options.length));
      if (a === "left" || a === "right") return this.setSelect(cur, stepIndex(cur.selectedIndex, cur.options.length, a === "left" ? -1 : 1));
    }
    if (a === "ok") {
      if (isText(cur)) cur.form?.requestSubmit();
      else cur.click();
      return;
    }
    const rects = list.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    });
    this.focus(list[nextTile(rects, list.indexOf(cur), a)]);
  }

  private fieldKind(): FocusedField {
    const a = document.activeElement;
    if (!a || a === document.body) return null;
    if (isText(a)) return "text";
    if (a.tagName === "SELECT") return "select";
    return a.matches(CONTROLS) ? "control" : null;
  }

  private key(e: KeyboardEvent) {
    if (e.repeat && e.key === "Enter") return;
    const a = keyAction(e, { menuOpen: this.o.menuOpen(), gameUsesKeys: this.o.gameUsesKeys(), focused: this.fieldKind() });
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    this.act(a);
  }

  /** Gamepad D-pad / stick / A / B. The game itself doesn't read gamepads. */
  private poll() {
    if (this.polling) return;
    this.polling = true;
    const tick = () => {
      const pads = navigator.getGamepads?.() ?? [];
      const pad = pads.find((p) => p && p.mapping === "standard") ?? pads.find((p) => p);
      if (!pad) {
        this.polling = false;
        this.held.clear();
        return;
      }
      const { pressed, held } = padActions(pad, this.held);
      this.held = held;
      for (const a of pressed) this.act(a);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}
