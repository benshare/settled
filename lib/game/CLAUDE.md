# The game screen

The zones behind one route (`app/game/[id].tsx`), split by **screen zone**
rather than by feature. The rules and the components themselves live in
`lib/catan/`; this directory is only the assembly. Everything here lives outside
`app/` because Expo Router warns about any file under `app/` with no default
export.

```
app/game/[id].tsx
           GameDetailScreen()   providers
                                <Nav gameId={id} />        fixed, outside Game
                                <Game />                   no props
           Game()               SlidingArea → TopArea
                                water frame → SlidingArea → BoardArea
                                SlidingArea → BottomArea
                                overlays, animations, ChatPanel
```

- `app/game/[id].tsx` — the shell. Mounts the three providers (`GameProvider` →
  `ChatProvider` → `GameScreenProvider`), owns the **fixed frames** (bar
  backgrounds, board water + edge shadows), wraps each zone in a `ZoneSlide`, and
  renders what belongs to no single zone: loading/not-found, `GameOverOverlay`,
  the event animations, `ChatPanel` (at the root so it can span every zone), and
  the `Toast` layer (raised from the nav's `GameMenu` but rendered here because it
  floats over every zone).
- `Nav.tsx` / `GameMenu.tsx` — the fixed top row (back chevron, `GameTitle`
  switcher, overflow menu). It fades out under an open chat panel, which now runs
  the full height of the screen — the HUD's top bar does the same.
  Outside every sliding area **and outside `<Game>`**
  because it's the one thing on screen that's about _which_ game you're on. The
  `⋯` menu holds forfeit / end-game (each submittable and withdrawable), Copy
  game ID, Game settings (read-only `GameSettingsModal`, shared with the
  HUD menu) and, for a spectator, Pin / Unpin to the Games tab (`usePinToggle`,
  also in the HUD menu); it carries an accent dot whenever a declaration is
  standing.
- `gameScreenContext.tsx` — `GameScreenProvider` / `useGameScreen()`: all local
  UI state, every phase-derived flag, and one handler per store action. New
  screen state or actions go here.
- `TopArea.tsx` — the top zone: `PlayerStrip`, status lines, the build/trade bar
  and the phase bars that replace it. Owns `spectatorStatus()` and
  `PlacementHeader`.
- `BoardArea.tsx` — `BoardView` and the panels/buttons floating over it, plus the
  inline `ConfirmBar` (now only the three non-undoable confirms). Shared by both layouts, so it is also where every
  affordance that has to exist in both lives — including the `post_placement`
  ones (the specialist/explorer/haunt banners) and the curio claim banner. The setup I / II badges show
  through placement only, unless the viewer's `showPlacementNumbers` play pref
  keeps them all game.
- `BottomArea.tsx` — the placement confirm, `MainLoopBar`, `TradePanel`, and the
  viewer's own hand. `TradePanel` and `DiscardPanel` each **replace** the hand
  rather than being a bar of their own, because both are composed by tapping the
  hand itself — the composer has to be where the hand is. The avarice/age
  curse's voluntary discard (`VoluntaryDiscardPanel`) does the same, opened from
  a Discard button under the hand that is offered on anyone's turn, and so does
  the scout's dev-card payment (`ScoutBuyPanel`, opened by the build bar's dev
  card buy). `DiscardPanel` reads
  the live hand, not `displayHand`, so a reveal animation can't hide a card from
  the picker.
- `GamblerRollDecision.tsx` — the gambler's keep-or-reroll, with the cards the
  pending roll would pay (`distributeResources`, the server's own rule). Both
  layouts put it in their status surface, not the bottom controls: the HUD
  banner, and the classic top zone in place of the (idle) build/trade bar.
- `gameScreenShared.tsx` — the few things both menu zones render (`DieFaceView`,
  `HonkButton`, `UndoButton`, bar styles), so neither imports the other. Also
  the hooks both layouts share: `usePinToggle`, and `useMarkResultSeen`, which
  each layout calls where it mounts `GameOverOverlay` — showing the result is
  what clears the Games list's `Complete` tag
  (`.claude/specs/unseen-results-and-pins.md`).
- `app/game/request/[id].tsx` — the pending-invite view. Unrelated to the above.

## Rules

- **Zones read `useGameScreen()`; they don't take props.** The screen has ~15
  pieces of local state and ~40 handlers, and affordances move between bars often
  enough that prop chains would be the whole diff. The context value is
  deliberately **not memoized** — every field derives from the same
  `game`/`gameState` pair, so a stable identity would only survive renders that
  don't happen anyway.
- **A board tool owns everything it raised.** Arming, switching, or putting one
  away goes through `selectBoardTool()`, which drops the confirm bar and the
  metropolitan cost picker with it — both name a spot on a layer that is about
  to disappear, and both would otherwise still commit. (The metropolitan picker
  is the one build-time modal left: it isn't a confirm, it's a genuine choice
  about how to pay, and the answer rides on the queued action.) Opening the trade
  composer (which hides those layers) and a phase/turn flip under us do the
  same. Never call `setBuildTool` directly.
- **What slides is content, never a frame.** A zone renders only the travelling
  content; its background lives on the `ZoneSlide` container in the shell.
  Translating the frames too drags the backgrounds off and the screen reads as
  scrolling sideways.
- **The tab strip navigates with `router.setParams`, not `router.replace`.**
  `REPLACE` gives the route a fresh key, remounting this whole screen — providers,
  zones and all — on every tab tap; nothing here can animate a switch it doesn't
  survive. So `<Game>` takes no props and reads everything from context (a switch
  doesn't re-render the slider owner), and `Nav` is hoisted above it as the
  exception. See `lib/catan/GameTitle.tsx`.
- **`ZoneSlide` gives every switchable game a pane but content only to the active
  one.** A single `GameProvider` swaps its state under one tree, so there's no
  second game's data to render; the empty panes exist only to give `SlidingArea`
  something to cross with, and the direction falls out of the tab delta. The
  content pane carries a **fixed key** (`"zone"`) so moving it between tab
  positions moves the zone rather than unmounting and remounting it.
- **No zone clips**: `SlidingArea` defaults to `overflow: hidden`; zones override
  to `visible` so the build bar's tooltips and cancel badges can render outside
  their bar, letting the screen's edges do the clipping.
- **An overlay lives with what opens it, not with what it covers.** All screen
  overlays are `Modal`-based (which portals out of the tree), so where they sit in
  the JSX is a legibility choice, not a layout one.
- **An affordance only a phase can clear belongs in `BoardArea`, never in
  `TopArea` / `BottomArea`.** Those two zones exist only in the classic layout;
  the HUD renders `BoardArea` and its own chrome. A required action mounted in a
  classic-only zone is unreachable for everyone on the default layout, and
  because the status surfaces derive from the phase independently the player is
  told they owe a move with no way to make it — a softlock with no timeout out
  of it. `post_placement` shipped that way. Status _lines_ may be per-layout;
  the thing you tap may not.
- **An event-driven animation's cursor is tagged with its game.** The steal,
  nomad and fortune-teller animations fire on events past a remembered position in
  `games.events`. The provider survives a tab switch, so a bare count would carry
  into the next game and replay its whole log; each cursor is an `EventCursor`
  (`{ gameId, count }`) compared against **`game.id`** (not the `gameId` prop,
  which lags one render on a switch). A `games` row arriving without its `events`
  column would also read as a rewound log — that's kept out of the context
  entirely via `isPartialGameRow` (see `lib/stores/CLAUDE.md`).
  The honk goose is the exception: its cursor is persisted per game on the
  device (`useHonkAlert.ts`), because it must also fire for honks that landed
  while the viewer was away. See `.claude/specs/honk.md`.
- **A reveal animation holds the viewer's hand, it does not delay the state.** The
  steal/nomad/fortune-teller animations fire _after_ the resource reaches the hand
  (the steal one recovers which resource by diffing the hand). Each registers the
  pre-animation hand in `heldHands`, and `displayHand` renders that until the
  animation dismisses. **The bottom bar's fanned `ResourceHand` is the only
  surface that takes `displayHand`** — everything else (affordability, build
  enablement, trade) reads the live `myHand`, so a hold can never disable a build
  the player can actually make. Delaying the write server-side isn't the
  alternative: `game_states` is authoritative and the steal animation needs the
  applied state to exist.
- **A placement turn is drafted locally, so `phase.step` is not the stage.**
  `placementDraft` accumulates the pieces and only the confirm sends anything
  (`place_start`); `placementStage` on the context is what every placement
  affordance reads, since the server's `step` stays `'settlement'` for the whole
  turn. The placement arrow (`canUndoPlacement`, pops a drafted piece) is **not**
  the undo arrow (`canUndo`) — placement isn't an undoable action. Seat `N-1`'s
  draft carries one more choice: `nominatedVertex` (which of its two settlements
  counts as the second), tapped on the board at the `'ready'` stage and sent as
  pair order. It is **unseeded on purpose** and `needsNomination` blocks Confirm
  until it is answered — a pre-seeded default made the choice invisible and it
  got skipped in real games.
- **`gameState` on the context is the projection, not the server row.** The raw
  row is `serverState`; `gameState` is it with the local action queue folded on
  top, and the name is shadowed deliberately so every zone and every consumer
  picks up the projection without knowing the queue exists. A single surface left
  reading the row would show a hand that can still afford a road the board says
  is spent. `serverState` is reachable only where the truth is needed — building
  the flush payload and rebasing. VP is recomputed here for the same reason:
  `useGame()`'s arrays come off the row.
- **The queue and the placement draft come from `useLocalDraftStore`, not
  provider state** — per game, persisted on the device. They attach only while
  `game.id` and the `gameId` prop agree: across a tab switch one lags the other
  by a render, and `serverState` is then one game's board joined to the other's
  row. The placement draft is read through its anchor (`placementKey`), so a
  draft from another turn simply reads as empty — no reset effect.
- **`canUndo` is just `queue.length > 0`.** Undo pops the queue and the
  projection re-folds; nothing is sent, so there is no spinner and no failure
  mode, and it reaches back as far as the turn goes. The old phase test is gone
  — it existed because the server snapshot was a property of the _game_, so it
  had to ask whether this seat still held the floor; a queue is a property of
  this client. The placement arrow (`canUndoPlacement`) is still separate.
- **Undoing the end of a turn shares the undo arrow but is a different
  mechanism.** `canUndoEndTurn` / `onUndoEndTurn` are a server round-trip that
  reclaims the turn, gated on a snapshot the server puts on
  `serverState.endTurnUndo` (read the raw row, not the projection — it isn't
  queue state). It surfaces as the **same `UndoButton` arrow** as every other
  undo, not a control of its own: the arrow fires `onUndoEndTurn` when
  `canUndoEndTurn` and `onUndo` otherwise (the two never coincide — the ending
  seat has no queue). So it rides the banner's honk/undo slot (HUD
  `StatusBanner`) and the `MainLoopBar` / `SpecialBuildBar` arrow (classic),
  shown to the seat that just ended their turn until the next player acts; the
  phase button just sits disabled meanwhile, like it would for anyone waiting.
  The moves flushed with the end turn come back as `draft.restore`, joining the
  queue only once the row shows the turn reclaimed.
  See `.claude/specs/end-turn-undo.md`.
- **An undoable action never leaves the device when it is taken.** Tapping a
  build spot appends to the queue; every action that _isn't_ undoable is a
  barrier that flushes it first (`flushBeforeBarrier`, opening each such
  handler). A flushed batch moves to `inFlight` — no longer undoable, since it
  may have landed — until the row carries its id. It also raises `submitting`, so the barrier's button spins while
  the queue sends — callers don't raise it themselves. `honk` and `send_message` are deliberately not barriers — the same
  two the server treats as move-neutral. Only three confirm bars survive (move
  robber, steal, move forger token), because those three can't be taken back.
  See `.claude/specs/local-action-queue.md`.
- **Dev plays other than Monopoly are queued, not sent** (`onPlayDevCard`).
  So a knight's `move_robber` and Road Building's free-road phase can be
  projection-only, and the classic layout's robber and road-building bars carry
  the undo arrow too. Undo also drops a drafted robber hex. A playable Road
  Building tile skips its info sheet and goes straight to placement. See
  `.claude/specs/reversible-dev-cards.md`.
- **The robber and its steal confirm once.** A hex with 2+ steal candidates is
  only drafted (`robberDraftHex`: the piece is drawn there and the victims
  pulse beside the other hexes); the victim tap raises the single confirm and
  `move_robber` carries the `victim`, so both land in one write. With 0–1
  candidates the hex tap confirms as before. The bare steal confirm remains
  only for a `steal` phase the server still produces (an older client, or a
  pre-deploy server ignoring `victim`). See `.claude/specs/catan-robber.md`.
- **`play_prefs.keepRoadSelected`** (Account → Gameplay, default off) leaves
  the road tool armed after a queued road, but only if the post-road
  projection still passes the road button's own gates (floor held, a payable
  edge, no curse hint) — otherwise it drops as usual.
