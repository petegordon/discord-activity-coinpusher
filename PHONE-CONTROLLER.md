# Phone as controller

Use a phone's browser as your controller for a machine running somewhere motion can't reach: a Discord Activity, a desktop browser, or a device without motion sensors.

This is the dice game's [Shaker Remote](https://github.com/petegordon/discord-activity-dice/blob/main/SHAKER-REMOTE.md) and roulette's Spinner Remote with the gestures swapped (those documents still use their older names). The design and security model are the same, and the dice document has the full reasoning.

## Words

The game uses the House Tandem vocabulary for players and controllers (the controller lab's `docs/CONTROLLERS-AND-PLAYERS.md`):

- A **Player** is a person at the table. In a Discord Activity the player exists first.
- A **Controller** is an input device. A phone is a controller of kind `phone`: a **phone controller**. The player's own screen (touch, mouse, keyboard) is a controller too.
- A **PlayerControllerSlot** binds one controller to one player. It exists from bind to unbind. Opening the 📱 sheet binds a slot for a new phone controller to you; **Disconnect phone** unbinds it.
- A controller is **Available** while its page is open and connected to the game, and **Unavailable** otherwise. An Unavailable phone controller keeps its slot: when it reconnects it plays for the same player.

To players we say **Phone as controller** for the feature and **phone controller** for the thing ("Phone controller connected").

## Why

Discord runs Activities in a cross-origin iframe that isn't delegated the `accelerometer` and `gyroscope` Permissions Policy features. So `devicemotion` never fires there, and a frame can't turn it back on. A phone's own browser tab is a top-level page, so motion works there.

## At the table

- **📱** (top right), **Phone as controller** in the lobby, or the button under the pad opens a sheet. The sheet has:
  - a QR code, made locally with `uqr`
  - the full link and **Copy link**
  - in Discord on a phone, a request for a **second phone or tablet** (an *Open on this phone* button was removed 2026-11-11: one phone can't be the table and the controller); dragging on the pad stays as the fallback
- Once the phone connects, everyone sees a 📱 badge on your name and the sheet closes. The pad then says **PHONE CONTROLLER CONNECTED**.
- **New link** revokes the old one. **Disconnect phone** stops using the phone.

## On the phone (`/remote`)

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

## The wire keeps its old names

The messages, addresses and stored names were written before this vocabulary, and they can't change: tabs opened before a deploy stay open, and links people have already shared must keep working. So the old names live on in exactly two commented files, and nowhere else in the code:

- `src/net/wire.ts` (browser): translates between the code's names and the wire's.
- `worker/src/wire.ts` (relay): the wire's names and what the room keeps on each socket.

| In the code | On the wire or in storage |
|---|---|
| role `phone-controller` | `role=remote` on the relay socket's address, `role: "remote"` in PeerJS metadata and on the room's sockets |
| bind a PlayerControllerSlot | `{ t: "pair", remoteId }` |
| unbind it | `{ t: "unpair" }` |
| the phone controller's hello | `{ t: "remote-hello" }` |
| `player.phoneControllerId`, `player.phoneControllerAvailable` | `remoteId`, `remoteOnline` |
| an envelope from a phone controller | `remote: true` |
| the phone link's key hash, registered with the room | `{ t: "join", remote }`, `{ t: "remote-key", hash }`, `remoteHash` on the player's socket |
| the phone controllers in the room | `remotes` in the peers message |
| the phone-as-controller page | `/remote?room=…&t=…#k=…` (`remote.html`) |
| the phone's kept key | `sessionStorage` `dozer.remote.<room>` |

`test/wirePin.test.ts` runs a fixed session through the real client and the real relay room and compares every address dialled, every message, the close codes and what the room stores with fixtures captured before the rename (`test/fixtures/`).

## Tests

`scripts/e2e-phone-controller.mjs` (relay and PeerJS) checks four things:
1. A phone controller that connects before anyone is at the table never becomes host.
2. Bob connects a phone from the lobby. The phone's synthetic motion does three things, all credited to Bob:
   - rolling 30° turns his chute, as seen on Alice's screen
   - a flick drops his coin
   - an upward jerk shakes the shelf
3. The host leaves. Bob takes over, the shelf carries over intact, and his phone keeps dropping.
4. **New link** makes the old phone link stop working.
