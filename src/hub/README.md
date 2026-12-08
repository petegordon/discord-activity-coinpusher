# Games hub hand-off

The House Tandem games hub (play.housetandem.com) can open Carnival Dozer on a TV and hand
its phones over.

- `play-handoff.js` is a **byte-for-byte copy** of
  `tandemonium-controller-lab/play/site/handoff.js` (lab commit 7450494). Don't edit it here:
  change the lab's copy and copy it again. `test/hub.test.ts` checks it still says what it
  should. `play-handoff.d.ts` gives it types.
- `session.ts` decides at startup whether this tab came from the hub, and keeps that (with the
  hub phone's phone-controller key) in `sessionStorage` so a reload keeps it.
- `messages.ts` checks the hub messages on the game's own wire: `nav` and `games` from the
  bound phone controller, `go` from its player's TV.
- `nav.ts` and `focus.ts` move a focus ring over the TV's menus from the phone's Menu sheet,
  the keyboard (arrows, Enter, Escape) and a gamepad (D-pad, A, B).

End to end: `node scripts/e2e-hub.mjs [baseUrl]` against `npm run preview` (wrangler dev). It plays
the hub's pad relay and pages with stand-ins in the browser, so it never dials the live hub.
