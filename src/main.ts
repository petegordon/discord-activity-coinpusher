import { ACHIEVEMENT_BY_ID } from "./achievements/defs";
import "./style.css";
import { renderSVG } from "uqr";
import { CoinAudio } from "./audio";
import { createGame, type GameState } from "./game/dozer";
import { CoinController } from "./input/controller";
import { keyHash, newIdentity, playerIdFromKey } from "./net/identityKey";
import { PeerJsTransport } from "./net/peerjs";
import { peerOptions } from "./net/peerOptions";
import type { Player } from "./net/protocol";
import { RelayTransport } from "./net/relay";
import { Room, type Self } from "./net/room";
import type { Transport } from "./net/transport";
import { startDiscord, type DiscordSession } from "./platform/discord";
import { apiBase, debug, inDiscord, transportChoice } from "./platform/env";
import { inviteLink, standaloneRoom, storedName, storeName } from "./platform/identity";
import { beginSignIn, signOut, webSession, type HtSession } from "./platform/houseTandem";
import { createPlaytime } from "./platform/playtime";
import { phoneControllerLink } from "./phone-controller/link";
import { DozerScene } from "./render/scene";
import type { Frame } from "./sim/frame";
import { UI } from "./ui";
import { TvFocus } from "./hub/focus";
import { phoneCommand } from "./hub/messages";
import { backToGamesUrl, hubPhoneUrl, sendPhonesTo } from "./hub/play-handoff.js";
import { clearHubSession, saveHubSession, startHubSession } from "./hub/session";

/** Time in game stops counting after this long with no input and no coin of ours (housetandem-web #37). */
const PLAYTIME_IDLE_MS = 3 * 60_000;

/** Don't re-send a slot binding the host hasn't reflected yet more often than this. */
const REBIND_MS = 3_000;

/** The player's name on a TV opened by the games hub when none is saved: the name prompt can't be filled in from a phone. */
const HUB_TV_NAME = "TV";

/** How long the phone controller gets to hear "go" before the TV leaves for the hub. */
const GO_SETTLE_MS = 300;

async function boot() {
  const audio = new CoinAudio();
  const transportKind = transportChoice();
  let roomId = "";
  let room: Room | null = null;
  let controller: CoinController | null = null;
  let discord: DiscordSession | null = null;
  /** Our phone controller's identity (the one our phone link is for), once the 📱 sheet has been opened. */
  let phoneController: { id: string; key: string; hash: string; sentAt: number } | null = null;
  /** Opened by the House Tandem games hub (src/hub/README.md): taken before the room code is chosen, kept across reloads. */
  const hub = inDiscord ? null : startHubSession();

  const ui = new UI(
    {
      start: (coins) => room?.start(coins),
      rematch: () => room?.rematch(),
      shake: () => shake(),
      enableMotion: async () => {
        const ok = await controller?.requestMotionPermission();
        ui.showEnableMotion(false);
        ui.hint(ok ? "Motion on: hold, roll and flick!" : "Motion isn't available here. Drag and release instead.");
        refresh();
      },
      toggleMute: () => {
        audio.setMuted(!audio.muted);
        audio.unlock();
        return audio.muted;
      },
      copyInvite: () => navigator.clipboard.writeText(inviteLink(roomId, transportKind)),
      openPhoneSheet: () => void openPhoneSheet(false),
      newPhoneLink: () => void openPhoneSheet(true),
      disconnectPhone: () => {
        room?.unbindPlayerControllerSlot();
        phoneController = null;
        rememberPhone();
        ui.hidePhoneSheet();
      },
      backToGames: () => backToGames(),
      signIn: () => {
        beginSignIn().catch((e: Error) => ui.hint(e.message));
      },
      signOut: () => {
        signOut();
        location.reload();
      },
    },
    audio.muted,
  );
  document.addEventListener("pointerdown", () => audio.unlock(), { capture: true });
  document.addEventListener("keydown", () => audio.unlock(), { capture: true });

  // Keep the cabinet in the space above the pad.
  const footer = document.querySelector<HTMLElement>(".bottom")!;
  new ResizeObserver(() => document.documentElement.style.setProperty("--footer-h", `${footer.offsetHeight}px`)).observe(footer);
  const scene = new DozerScene(document.getElementById("stage")!);

  // ---- identity & room ----
  let self: Self;
  let ht: HtSession | null = null;
  if (inDiscord) {
    try {
      discord = await startDiscord();
      ({ self, roomId } = discord);
    } catch (err) {
      ui.fatal(`Couldn't connect to Discord: ${(err as Error).message}`);
      return;
    }
  } else {
    roomId = standaloneRoom();
    // Signed in with House Tandem (relay rooms only): play as that account.
    ht = transportKind === "relay" ? await webSession() : null;
    let name = ht ? ht.user.name : storedName();
    if (!name && hub) name = HUB_TV_NAME;
    if (!name) {
      name = await ui.askName("");
      storeName(name);
      // iOS "Shake to Undo" keeps offering to undo the name typing even after the field is gone,
      // and pops up on every flick and shake. A reload (same room, name now saved) starts a page
      // with no typing history. Skipped if storage doesn't work, so it can't loop.
      if (storedName() === name) {
        location.reload();
        return;
      }
    }
    self = { ...(await newIdentity()), name, avatarUrl: ht?.user.avatar, hub: !!hub };
    if (transportKind === "relay") ui.showAccount(ht ? { signedIn: true, name: ht.user.name, avatar: ht.user.avatar } : { signedIn: false });
  }
  ui.removeNamePrompt(); // no-op if already gone
  ui.showGamesButton(!!hub);
  ui.setRoom(roomId, !inDiscord);
  // Discord lists the Terms and Privacy links on the app's own page; plain links can't leave the Activity frame.
  document.getElementById("legal-links")!.hidden = inDiscord;

  ui.status({ kind: "connecting" });
  const transport: Transport =
    transportKind === "relay"
      ? new RelayTransport(roomId, self.id, self.key, apiBase, { ticket: self.ticket, refreshTicket: discord?.refreshTicket, ht: ht?.token })
      : new PeerJsTransport(roomId, self.id, self.key, await peerOptions());
  room = new Room(transport, self);
  const r = room;

  // Time in game for a signed-in House Tandem account, reported over the relay
  // socket; the relay credits the account it verified, never one we name.
  const signedIn = transportKind === "relay" && (!!ht || !!discord?.signedIn);
  const playtime =
    signedIn && transport instanceof RelayTransport
      ? createPlaytime({ game: "coins", send: (s) => transport.toServer({ t: "playtime", s }), idleMs: PLAYTIME_IDLE_MS })
      : null;

  let players: Player[] = [];
  let game: GameState = createGame();
  let locked = false;

  const me = () => players.find((p) => p.id === self.id);
  const playing = () => game.phase === "playing";
  const myCoins = () => game.coins[self.id] ?? 0;
  /** Our phone controller is bound to us and Available (connected to the table) right now. */
  const phoneControllerAvailable = () => !!phoneController && me()?.phoneControllerId === phoneController.id && !!me()?.phoneControllerAvailable;
  let phoneControllerWasAvailable = false;

  function phoneSheetWhy() {
    // On Discord mobile the same phone can't be the table and the controller (leaving Discord drops the table), so ask for a second device.
    if (inDiscord && discord?.mobile) {
      return "Discord doesn't let Activities read motion sensors. Scan this with a second phone or tablet to aim, flick and shake with it, or drag on the pad here.";
    }
    if (controller?.motion === "blocked" && inDiscord) {
      return "Discord doesn't let Activities read motion sensors. Scan this with your phone's camera to aim, flick and shake with it.";
    }
    if (controller?.motionOff) return "Scan this with your phone's camera to aim, flick and shake with it.";
    return "Scan this with another phone to play with it, handy with this device on a stand.";
  }

  function paintPhoneSheet() {
    if (!phoneController || !ui.phoneSheetOpen) return;
    const link = phoneControllerLink(roomId, transportKind, phoneController.key);
    ui.showPhoneSheet({
      link,
      qrSvg: renderSVG(link, { ecc: "M", border: 1 }),
      why: phoneSheetWhy(),
      bound: me()?.phoneControllerId === phoneController.id,
      available: phoneControllerAvailable(),
    });
  }

  /**
   * Show the 📱 sheet. With no phone controller yet (or `fresh` asking for a new link), first make
   * one and bind its PlayerControllerSlot to us: the phone that opens the link plays for us.
   */
  async function openPhoneSheet(fresh: boolean) {
    if (!room) return;
    if (fresh || !phoneController) {
      const { id, key } = await newIdentity();
      const hash = await keyHash(key);
      phoneController = { id, key, hash, sentAt: Date.now() };
      room.bindPlayerControllerSlot(id, hash);
      rememberPhone();
    }
    ui.openPhoneSheet();
    paintPhoneSheet();
  }

  /** A hub TV keeps its phone link's key for this tab, so a reload binds the same phone controller again. */
  function rememberPhone() {
    if (!hub) return;
    if (phoneController) hub.phoneKey = phoneController.key;
    else delete hub.phoneKey;
    saveHubSession(hub);
  }

  /**
   * Opened by the hub, once connected: bind a phone controller to us exactly as the 📱 sheet does
   * (same key, same key-hash registration), then send the hub's first phone to its link. Only one
   * phone: a player has one phone controller. The hub's other phones stay on the hub's phone page.
   */
  let hubPhoneStarted = false;
  async function connectHubPhone() {
    if (!hub || hubPhoneStarted) return;
    hubPhoneStarted = true;
    if (!phoneController) {
      const kept = hub.phoneKey;
      const { id, key } = kept ? { id: await playerIdFromKey(kept), key: kept } : await newIdentity();
      const hash = await keyHash(key);
      phoneController = { id, key, hash, sentAt: Date.now() };
      r.bindPlayerControllerSlot(id, hash);
      rememberPhone();
    }
    if (hub.sent) return;
    const link = phoneControllerLink(roomId, transportKind, phoneController.key);
    const sent = await sendPhonesTo(hub.room, (order) => (order === 0 ? link : null));
    hub.sent = true;
    saveHubSession(hub);
    if (sent.length) ui.hint("📱 Sent your phone its controller. Tap to connect on the phone.");
  }

  /** "← Games": send our phone controller back to the hub's phone page, then this screen to the hub. */
  let leaving = false;
  function backToGames() {
    if (!hub || leaving) return;
    leaving = true;
    room?.hubSend({ t: "go", url: hubPhoneUrl(hub.room, hub.hub) });
    clearHubSession();
    setTimeout(() => {
      room?.leave();
      location.href = backToGamesUrl(hub.room, hub.hub);
    }, GO_SETTLE_MS);
  }

  /** The host may have lost our slot (e.g. we were dropped and rejoined); quietly bind it again. */
  function keepSlotBound() {
    const mine = me();
    if (!phoneController || !mine || mine.phoneControllerId === phoneController.id || Date.now() - phoneController.sentAt < REBIND_MS) return;
    phoneController.sentAt = Date.now();
    r.bindPlayerControllerSlot(phoneController.id, phoneController.hash);
  }

  function shake() {
    if (!playing() || locked) return;
    audio.unlock();
    r.shake();
  }

  function refresh() {
    ui.render({ players, game, selfId: self.id, hostId: r.hostId, isHost: r.isHost });
    const phone = phoneControllerAvailable();
    controller?.setEnabled(playing() && !locked && !phone);
    ui.showLobbyPhone(!!controller?.motionOff && !phone);
    const color = me()?.color;
    if (!playing()) ui.setZone("hidden");
    else if (locked) ui.setZone("locked", { color });
    else if (phone) ui.setZone("phone", { color, phoneControllerAvailable: true });
    else if (myCoins() === 0) ui.setZone("empty", { color });
    else ui.setZone("play", { color, motion: controller?.motion === "active" });
    // No motion here (Discord, desktops): offer the phone. The pad still works by dragging.
    document.getElementById("use-phone")!.hidden = !(playing() && !!controller?.motionOff && !phone);
    ui.showEnableMotion(playing() && !phone && controller?.motion === "needs-permission");
    if (gameUsesKeys()) focus.release();
  }

  /** The game reads arrows, Space and S (src/input/controller.ts): playing with no phone controller. */
  function gameUsesKeys() {
    return playing() && !phoneControllerAvailable();
  }

  // Menus on a TV: move a focus ring from the phone controller's Menu, the keyboard or a gamepad.
  const MENUS = ["phone-sheet", "name-prompt", "game-over", "lobby"];
  const openMenu = () => MENUS.map((id) => document.getElementById(id)).find((el) => el && !el.hidden) ?? null;
  const focus = new TvFocus({
    scopes: () => {
      const menu = openMenu();
      // The 📱 sheet is a dialog: focus stays in it. Otherwise the menu, the top bar and the buttons under the pad.
      if (menu?.id === "phone-sheet") return [menu];
      return [...(menu ? [menu] : []), document.querySelector<HTMLElement>(".topbar")!, footer];
    },
    menuOpen: () => !!openMenu(),
    gameUsesKeys,
    back: () => {
      if (ui.phoneSheetOpen) ui.hidePhoneSheet();
    },
  });

  controller = new CoinController(ui.zone, {
    onAim: (aim) => {
      scene.setAim(self.id, aim);
      r.aim(aim);
    },
    onDrop: (d) => {
      if (!playing() || locked) return;
      if (myCoins() === 0) {
        ui.hint("Out of coins! Shake the shelf to win some back.");
        return;
      }
      audio.drop();
      scene.setAim(self.id, d.aim);
      r.drop(d.aim, d.power, d.spin);
    },
    onShake: () => shake(),
    onHint: (text) => ui.hint(text),
    onHoldChange: (holding) => ui.setHolding(holding),
    onMotionState: () => refresh(),
  });

  function onEvents(f: Frame) {
    const mine = game.order.indexOf(self.id);
    let wonHere = 0;
    for (const e of f.events) {
      // Our own coins and shakes count as play, also when they come from our phone controller.
      if ((e.k === "drop" && e.by === self.id) || (e.k === "shake" && e.by.includes(self.id))) playtime?.noteActivity();
      switch (e.k) {
        case "drop":
          if (e.by !== self.id) audio.clink(0.3);
          break;
        case "won":
          scene.burst("coin", e.x);
          audio.won(1);
          if (e.lane === mine) wonHere++;
          break;
        case "lost":
          scene.burst("lost", e.x);
          audio.lost();
          break;
        case "prize":
          scene.burst("prize", e.x);
          audio.prize(e.points);
          ui.callout(`+${e.points}`, "Prize in the tray!", "prize", 2200);
          if ("vibrate" in navigator) navigator.vibrate([60, 40, 120]);
          break;
        case "prize-lost":
          audio.lost();
          ui.hint("A prize fell over the side…");
          break;
        case "shake": {
          scene.shake(e.strength);
          audio.shake(e.strength);
          const names = e.by.map((id) => players.find((p) => p.id === id)?.name ?? "Someone");
          if (e.by.length >= 2) ui.callout("TOGETHER!", `${names.join(" + ")} shook the shelf`, "shake", 1400);
          else if (game.order.length > 1) ui.hint(`${e.by[0] === self.id ? "You" : names[0]} nudged the shelf. Shake together for a big one!`);
          break;
        }
        case "tilt":
          audio.tilt();
          ui.callout("TILT!", "Too much shaking. The shelf is locked.", "tilt", 2500);
          if ("vibrate" in navigator) navigator.vibrate([200, 100, 200]);
          break;
        case "unlock":
          audio.unlocked();
          ui.hint("Shelf unlocked!");
          break;
        case "tower":
          ui.hint("🎁 A new prize tower!");
          break;
      }
    }
    if (wonHere) ui.hint(`+${wonHere} coin${wonHere > 1 ? "s" : ""} back to you`);
  }

  r.on("state", (p, g) => {
    players = p;
    game = g;
    scene.setPlayers(g.order.map((id) => players.find((x) => x.id === id)).filter((x): x is Player => !!x));
    keepSlotBound();
    const available = phoneControllerAvailable();
    if (available !== phoneControllerWasAvailable) {
      ui.hint(available ? "📱 Phone controller connected. Play with it!" : "📱 Phone controller disconnected");
      if (available && ui.phoneSheetOpen) setTimeout(() => ui.hidePhoneSheet(), 1200);
    }
    phoneControllerWasAvailable = available;
    paintPhoneSheet();
    refresh();
  });

  r.on("frame", (f, delta) => {
    scene.frame(f, delta);
    ui.setTilt(f.tilt, f.locked > 0);
    const nowLocked = f.locked > 0;
    if (nowLocked !== locked) {
      locked = nowLocked;
      refresh();
    }
    if (f.events.length) onEvents(f);
  });

  r.on("aim", (player, aim) => {
    if (player !== self.id || phoneControllerAvailable()) scene.setAim(player, aim);
  });

  r.on("achievement", (playerId, ids) => {
    for (const id of ids) {
      const def = ACHIEVEMENT_BY_ID.get(id);
      if (def) ui.achievement(def.icon, def.name, playerId === self.id ? null : (players.find((p) => p.id === playerId)?.name ?? "Someone"));
    }
  });
  r.on("role", () => refresh());
  r.on("hub", (env) => {
    const c = phoneCommand(env, phoneController?.id);
    if (c?.kind === "nav") focus.act(c.a);
    else if (c?.kind === "games") backToGames();
  });
  r.on("status", (s) => {
    if (s.kind === "connected") void connectHubPhone();
  });
  r.on("status", (s) => ui.showPhoneControllerButton(s.kind === "connected"));
  r.on("status", (s) => ui.status(s, transportKind === "peerjs" && s.kind === "failed" ? inviteLink(roomId, "relay") : undefined));

  if (debug) Object.assign(window, { dozer: { room: r, scene, self, controller } });
  (window as { __dozerLoaded?: () => void }).__dozerLoaded?.(); // see public/boot-guard.js
  // Before the leave below, so the last seconds go out on the still-open socket.
  playtime?.start();
  addEventListener("pagehide", () => r.leave());

  try {
    await r.join();
  } catch {
    // The status banner already explains what went wrong.
  }
}

void boot();
