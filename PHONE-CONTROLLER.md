# Phone as controller

Use a phone's browser as your controller for a machine running somewhere motion can't reach: a Discord Activity, a desktop browser, or a device without motion sensors.

This is the dice game's [Shaker Remote](https://github.com/petegordon/discord-activity-dice/blob/main/SHAKER-REMOTE.md) and roulette's Spinner Remote with the gestures swapped (those documents still use their older names). The design and security model are the same, and the dice document has the full reasoning.

## Words

The game uses the House Tandem vocabulary for players and controllers (the controller lab's `docs/CONTROLLERS-AND-PLAYERS.md`):

- A **Player** is a person at the table. In a Discord Activity the player exists first.
- A **Controller** is an input device. A phone is a controller of kind `phone`: a **phone controller**. The player's own screen (touch, mouse, keyboard) is a controller too.
- A **PlayerControllerSlot** binds one controller to one player. It exists from bind to unbind. Opening the 📱 sheet binds a slot for a new phone controller to you; **Disconnect** unbinds it.
- A controller is **Available** while its page is open and connected to the game, and **Unavailable** otherwise. An Unavailable phone controller keeps its slot: when it reconnects it plays for the same player.

To players we say **Phone as controller** for the feature and **phone controller** for the thing ("Phone controller connected").

## Why

Discord runs Activities in a cross-origin iframe that isn't delegated the `accelerometer` and `gyroscope` Permissions Policy features. So `devicemotion` never fires there, and a frame can't turn it back on. A phone's own browser tab is a top-level page, so motion works there.

## At the table

- **📱** (top right), **Phone as controller** in the lobby, or **📱 Play with your phone** under the pad opens a sheet. The sheet has:
  - a QR code, made locally with `uqr`
  - the full link and **Copy link**
  - in Discord on a phone, a request for a **second phone or tablet** (an *Open on this phone* button was removed 2026-11-11: one phone can't be the table and the controller); dragging on the pad stays as the fallback
- Once the phone connects, everyone sees a 📱 badge on your name and the sheet closes. The pad then says **PLAY WITH YOUR PHONE**.
- **New link** revokes the old one. **Disconnect** stops using the phone.

## On the phone (`/phone`)

The page keeps its old address, because QR codes and shared links point at it.

- Tap **Tap to connect**. This also asks for motion permission on iPhone, from inside the tap.
- **Hold the pad and roll your wrist** to aim your chute. A needle on the phone shows where it points, and your chute turns on the big screen.
- **Flick** to drop a coin.
- **Let go and jerk the phone up** to shake the shelf. There's also a **SHAKE** button.
- The phone shows your coins, the team score and the tilt meter. It plays the sounds for your coins coming back, prizes and TILT.
- It keeps the screen awake while connected.

## Identity, binding, and what a phone controller may do

- The table makes a random key, and the phone controller's id is derived from it (`src/net/identityKey.ts`). The key travels in the link's `#` fragment, which browsers never send to servers. The phone then moves it to `sessionStorage` and out of the address bar.
- The host binds a PlayerControllerSlot for the phone controller's id to the player, and unbinds it (`bindPlayerControllerSlot` / `unbindPlayerControllerSlot`). A phone controller is in one slot at a time.
- A phone controller can only do four things:
  - ask for the state
  - aim (cosmetic, shown as its player's)
  - drop
  - shake

  The last two count for its player. It can't join as a player or become host. Both transports mark a phone controller's connections, so the sender can't claim to be one.
- On the relay, a phone controller joins only with its key. The table registers the SHA-256 of the key with the room over its own socket (in its first message, and again on every new link or unbind). The phone controller sends the key in its first message, never in the socket's address. The room takes it only when a player there registered that key, and it then plays for that player only. A phone controller whose key isn't registered is closed (code 4003) without being sent anything; it keeps trying, slowly, so it picks the link up if it comes back. A phone controller outlasts a short drop of its player's connection (10 s). See `worker/src/phoneControllers.ts`.
- Anyone with the link can play your coins, so the sheet warns not to show the code on a stream.

## Names on the wire

The wire uses the same words as the code. Every deploy updates the table, the phone page and the Worker together, so a wire name can change when the vocabulary does; the names below replaced the older "remote" and "pair" ones in one step (controller lab #188). The messages are typed in `src/net/protocol.ts` and sent exactly as typed. `src/net/wire.ts` (browser) and `worker/src/wire.ts` (relay) pack and check them, and rename nothing.

| What | On the wire |
|---|---|
| the phone-controller role | `role=phone-controller` on the relay socket's address, `role: "phone-controller"` in PeerJS metadata and on the room's sockets |
| bind a PlayerControllerSlot | `{ t: "bind-phone-controller", phoneControllerId }` |
| unbind it | `{ t: "unbind-phone-controller" }` |
| the phone controller's hello | `{ t: "phone-controller-hello" }` |
| a player's slot, and whether its phone controller is Available | `phoneControllerId`, `phoneControllerAvailable` on the player in `state` |
| an envelope from a phone controller | `phoneController: true` |
| the phone link's key hash, registered with the room | `{ t: "join", phoneController }`, `{ t: "phone-controller-key", hash }`; kept as `phoneControllerKeyHash` on the player's socket |
| the phone controllers in the room | `phoneControllers` in the peers message |
| the phone-as-controller page | `/phone?room=…&t=…#k=…` (`phone.html`) |

Two things still say "remote":

- **The phone's kept key** is in `sessionStorage` under `dozer.remote.<room>`. Stored data outlives a deploy, so the key keeps its name.
- **The page's old address.** The Worker redirects `/remote` (with its query string) to `/phone`, so a QR code still on a screen, a link already shared or a phone tab left open gets to the page. The key is in the `#` fragment, which the browser carries across the redirect.

The room keeps nothing in Durable Object storage. What it knows is on its sockets (their attachments), and a deploy closes every socket, so nothing written under the old names is ever read again.

A page loaded before a deploy keeps its old script until it is reloaded. The relay and the PeerJS host refuse a connection whose role they don't know (the old `role=remote`), so an old phone page can never be taken for a player; reloading it fixes it.

`test/wirePin.test.ts` runs a fixed session through the real client and the real relay room and compares every address dialled, every message, the close codes and what the room keeps on each socket with the fixtures in `test/fixtures/`. Change the wire only on purpose: record the fixtures again and say what changed.

## Tests

`scripts/e2e-phone-controller.mjs` (relay and PeerJS) checks five things:
1. A phone controller that connects before anyone is at the table never becomes host.
2. Bob connects a phone from the lobby. The phone's synthetic motion does three things, all credited to Bob:
   - rolling 30° turns his chute, as seen on Alice's screen
   - a flick drops his coin
   - an upward jerk shakes the shelf
3. The host leaves. Bob takes over, the shelf carries over intact, and his phone keeps dropping.
4. **New link** makes the old phone link stop working.
5. The page's old address, `/remote`, is redirected to `/phone` and the phone connects from it.
