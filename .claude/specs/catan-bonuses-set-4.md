# Catan bonuses — set 4

Wires gameplay effects for six new bonuses tagged `set: '4'` in
`lib/catan/bonuses/bonuses.ts`. Fourth batch after sets 1–3 (all live).

Depends on: set 1 (`post_placement` phase + `pending` drain model,
bonus-aware helper conventions in `lib/catan/bonus.ts`), set 2 (`super_city`
VertexBuilding precedent, recursive `resume: Phase` sub-phase chaining,
`*PickOverlay` pattern, `placedTurn`, the deferred roll→`main` exit contract —
`applyShepherdPayout` / `wrapCurioPick`), set 3 (side-map pattern for pieces
kept out of the core board maps — `fenceTokens`, `ghosts`).

**`alchemist` is deliberately out of scope.** It introduces a new wild Gold
resource that ripples through every cost table, bank/port trade, discard,
steal, and the whole resource UI + edge mirror; it gets its own spec
(`catan-gold-resource.md`) and effort later.

## Terminology standard (applied everywhere in copy + docs)

- **build** = any _purchase_ (spending to acquire a road, settlement, city,
  super city, obelisk, fence, or dev card). A free placement (explorer's free
  roads, Road Building, a slot-jockey free build) is **not** a purchase.
- **structure** = a piece that goes on the board (settlement, city, super
  city, obelisk, road, fence). A dev card is a purchase but not a structure.

Card copy for the six below uses this vocabulary; where older cards are
ambiguous we leave them as-is (no retroactive rewrite this batch).

## Scope — the six set-4 bonuses

- `zealot` — **Start of game** (post_placement): declare **even** or **odd**.
  Hexes whose number token has that parity produce **double** for you; the
  other parity produces **nothing** for you. (Even = 2/4/6/8/10/12, odd =
  3/5/9/11. 7 never produces; the desert has no number.)
- `monk` — If you make **no purchase** during your turn, then until your next
  turn each resource you gain from **production** puts an extra copy to the
  side. At the start of your next turn — _after_ your own roll, which is the
  last gain the window captures — keep ⌈half⌉ of the set-aside copies (your
  choice) and discard the rest.
- `caravaner` — You build under the normal rules, **except** you may build a
  **copy** of another player's piece on a vertex or edge they already occupy
  (a settlement where their settlement is, a road where their road is),
  provided you satisfy every normal requirement except that occupancy. Your
  co-located pieces are fully yours (produce, score, extend your longest road,
  grant ports). Opponents' settlements still break your longest-road count.
  City upgrading is unrestricted.
- `mad_scientist` — If you start your turn — checked **before you roll** (in
  `handleRoll`, so the roll's own production never counts) — holding **three or
  more of each** of the five resources, you win immediately. No discard
  exemption (holding that hand through the table's 7s is the challenge).
- `slot_jockey` — Each time a **7 is rolled** (anyone's roll), your counter
  goes up by 1. When it reaches **3**, the moment the 7 has fully resolved you
  **build one item of your choice for free** (road, settlement, city, or a dev
  card) and the counter resets to 0.
- `high_priest` — While you control **no city**, you may discard **any ten
  cards** to turn one of your settlements into an **Obelisk**: it collects like
  a city and is worth **five points**. You may build cities afterward. **One
  obelisk only**, ever.

## Locked decisions (from clarification)

1. **Terminology** — build = any purchase; structure = board piece (above).
2. **"Start of game" = post_placement** for every card that uses the phrase
   (here: `zealot`), matching specialist/explorer/haunt.
3. **Zealot parity** is on the hex **number token**; the even/odd pip
   asymmetry (even hexes total 18 pips, odd 12) is intentional, not rebalanced.
4. **Monk trigger = no purchase this turn**; only **production** is copied
   (not trades, steals, or dev-card gains); the capture window runs from the
   monk's turn end **through their next roll**, then the keep-⌈half⌉ pick
   resolves before `main`.
5. **Mad scientist** — checked at the mad scientist's **own** turn start,
   **before** the roll (in `handleRoll`, so the roll's production never counts);
   **no** 7-discard exemption; three-or-more of each (a count ≥3, not exactly 3).
6. **Slot jockey** — **any** 7 at the table increments; free item includes a
   **dev card**; the free build fires **as soon as the 7 resolves**, even when
   the 7 fell on another player's turn; counter resets at 3.
7. **High priest** — cost is **any ten cards** (any mix, player's choice);
   **cities allowed after** obelisking; **exactly one** obelisk per game.
8. **Set** — all six are `set: '4'` (new set, selectable in create-game).

## Open questions (confirm before / during build)

- **Monk — "production" boundary.** Default: only dice-roll hex distribution
  to the monk (incl. any roll-time modifier that lands on their roll). Excludes
  bank/port trades, steals, and dev-card Year-of-Plenty/Monopoly gains. OK?
- **Monk — "purchase" set.** Default: the build/buy actions above suppress the
  window; a pure bank/port **trade** does **not** count as a purchase, so a
  turn spent only trading still opens the window. OK?
- **Slot jockey — out-of-turn free build.** As specified the free build can
  land during an opponent's turn (a structure placed, or a dev card drawn,
  mid-opponent-turn). Confirm that's intended, including that a free
  **structure** must still go on a currently-legal spot at that moment.
- **Caravaner — data model + treatment.** Plan below stores co-located pieces
  in side-maps (`caravanVertices` / `caravanEdges`) like `ghosts` / `fenceTokens`,
  so the base single-occupancy board maps are untouched. Co-located pieces
  **score VP** and **draw from your normal piece supply** (they are real pieces
  you paid for). Confirm both. Also confirm the relaxation is **exact
  co-location only** (you may build _on_ an opponent's piece, but the normal
  distance rule still applies to everything else, including proximity to
  opponents you are _not_ co-locating with).
- **Banned combos.** Proposed: ban `avarice` + `mad_scientist` (avarice's
  forced full discard on a 7 makes holding 15 cards effectively impossible —
  dead weight). Everything else left unbanned for now; flag any you want added.
- **Size variants.** Default: none (no per-player-count tuning this batch).

## Architecture

- Behaviour helpers extend `lib/catan/bonus.ts` under a new `=== Set 4 ===`
  section. Static data (title/description/icon/set) in `bonuses/bonuses.ts`.
- New building kind `'obelisk'` joins `VERTEX_BUILDINGS` in `board.ts` — like
  `super_city` (set 2) it ripples through distribution rate, VP, counts,
  longest road, power pips, palette, and rendering, but as a **5-VP, city-rate**
  building.
- New side-maps on `GameState` for caravaner co-location (kept out of the core
  `vertices` / `edges` maps so single-occupancy and every "who is here" read
  stay correct for non-caravaners):
    - `caravanVertices?: Partial<Record<Vertex, { player: number; building:
VertexBuilding; placedTurn: number }>>`
    - `caravanEdges?: Partial<Record<Edge, { player: number; placedTurn:
number }>>`
- New per-player state on `PlayerState`:
    - `zealotParity?: 'even' | 'odd'`
    - `monkCollecting?: boolean` + `monkCopies?: ResourceHand` (the set-aside)
    - `slotCounter?: number`
    - `builtThisTurn?: boolean` (set by any build/buy action; cleared at
      end_turn — drives the monk trigger; reuse `cardsSpentThisTurn` if its
      semantics already match "made a purchase", see Open questions)
- New phases (`lib/catan/types.ts` `Phase`):
    - `post_placement.pending` gains `zealot?: number[]`.
    - `{ kind: 'monk_pick'; resume: ResumePhase; owner: number; pool:
ResourceHand; keep: number }`
    - `{ kind: 'slot_build'; resume: ResumePhase; owner: number }`
- New actions (edge function + local-queue where noted):
    - `declare_zealot { game_id, parity }` (zealot; post_placement; server).
    - `monk_keep { game_id, keep }` (monk; `monk_pick`; server).
    - `slot_build_choice { game_id, item, ... }` (slot jockey; `slot_build`;
      server — dev-card draw reveals info, structure placement opens windows).
    - `build_obelisk { game_id, vertex, discard }` (high priest; main;
      **undoable** local-queue action — solo, information-free).
- Existing handlers extended:
    - Roll resolution (`applyRollOutcome` non-7 path + all three 7-chain exits)
      — the roll→`main` exit contract gains three new obligations alongside the
      existing shepherd payout + curio pick:
        1. if the active roller is a **monk** with an open window, close it and
           open `monk_pick` (their own roll is the window's last capture);
        2. if the active roller is a **mad scientist**, run the win check;
        3. if **any** player is a slot jockey whose counter just hit 3 on a 7,
           wrap `slot_build` before returning (7-chain exits only).
    - Production (`distributeResources` / `distributeResourcesByHex`) — zealot
      parity multiplier; `'obelisk'` = city-rate (2); caravaner co-located
      pieces added to their owner's gains.
    - `handleEndTurn` — clear `builtThisTurn`; open the monk window
      (`monkCollecting = true`, `monkCopies = {}`) for the ending player iff
      they made no purchase this turn.
    - Build/buy handlers — set `builtThisTurn`; caravaner relaxation in road +
      settlement validity and co-location write path.
    - Post-initial-placement transition — populate `pending.zealot`.

## Shared helpers (additions to `lib/catan/bonus.ts`, `=== Set 4 ===`)

### zealot

- `zealotParityOf(p): 'even' | 'odd' | null`.
- `zealotMultiplierFor(parity, hexNumber): 0 | 1 | 2` — non-zealot → 1;
  matching parity → 2; opposite parity → 0. Applied in both distribute
  helpers (so the forger copies the zealot's _effective_ per-hex gain — a
  zealot's off-parity hex yields 0 to copy). City/underdog multipliers stack
  on top of the ×2; ×0 short-circuits to nothing.

### monk

- `monkWindowOpen(p): boolean` — `p.bonus === 'monk' && !!p.monkCollecting`.
- `monkCapture(p, gained: ResourceHand): ResourceHand` — the per-gain copy to
  add to `monkCopies` while the window is open (production gains only; callers
  pass the production slice).
- `monkKeepCount(pool): number` — `ceil(total(pool) / 2)`.
- `isValidMonkKeep(pool, keep): boolean` — `keep ⊆ pool` and
  `total(keep) === monkKeepCount(pool)`.
- `openMonkWindowOnEndTurn(p): boolean` — `p.bonus === 'monk' &&
!p.builtThisTurn` (gate for opening the window as the monk's turn ends).

### caravaner

- `caravanBuildingAt(state, vertex): { player; building } | null` and
  `caravanRoadAt(state, edge): { player } | null` — read the side-maps.
- `caravanerCanCoLocateSettlement(state, playerIdx, vertex): boolean` — bonus
  caravaner; the vertex is occupied by **another** player's building; the
  caravaner has normal road access to it; the caravaner has no piece (base or
  caravan) there already; respects the distance rule against the caravaner's
  **own** pieces only (the opponent building being copied is exempt).
- `caravanerCanCoLocateRoad(state, playerIdx, edge): boolean` — bonus
  caravaner; the edge is occupied by **another** player's road; normal
  connectivity to the caravaner's network; the caravaner has no road (base or
  caravan) there already.
- `caravanVertexVP` / supply counting: caravan pieces count toward the owner's
  VP and piece supply exactly like base pieces (fold into `totalVP`,
  `settlementCountFor`, `cityCountFor`, `canBuildMoreRoads`).

> Caravaner is the heaviest of the six: the side-map pieces must be visible to
> **production, longest road, VP, piece-supply counts, port access, steal, and
> the caravaner's own placement-network reachability**, and invisible to every
> other player's placement/occupancy checks. Each of those reads gains a
> "and the caravan side-maps, for this owner" clause. Rendering draws a
> co-located piece offset so both occupants are visible.

### mad_scientist

- `MAD_SCIENTIST_EACH = 3`.
- `madScientistWins(p): boolean` — `p.bonus === 'mad_scientist' &&
RESOURCES.every(r => p.resources[r] >= MAD_SCIENTIST_EACH)`. Evaluated for the
  acting seat in `handleRoll` BEFORE the roll; the win ends the game and the
  roll never happens.

### slot_jockey

- `SLOT_JACKPOT = 3`.
- `slotCounterOf(p): number`.
- `bumpSlotCounter(p): { counter: number; triggered: boolean }` — +1, and
  `triggered` when it reaches `SLOT_JACKPOT` (caller resets to 0 and opens
  `slot_build`). Applied to **every** slot-jockey player on a 7.
- Free-build validity reuses the existing build-validity helpers
  (`validBuildRoadEdges`, `validBuildSettlementVertices`,
  `validBuildCityVertices`) with **cost waived**; a free dev card draws from
  the deck. No new placement rules.

### high_priest

- `OBELISK_VP = 5`, `OBELISK_PRODUCTION = 2` (city-rate),
  `OBELISK_DISCARD = 10`.
- `controlsNoCity(state, playerIdx): boolean` — no `'city'` (super_city is a
  different bonus, never co-held) owned by the player.
- `obeliskCount(state, playerIdx): number`.
- `canBuildObelisk(state, playerIdx): boolean` — bonus high_priest;
  `controlsNoCity`; `obeliskCount === 0`; owns ≥1 plain settlement; hand total
  ≥ `OBELISK_DISCARD`.
- `isValidObeliskDiscard(hand, discard): boolean` — `discard ⊆ hand`,
  `total(discard) === OBELISK_DISCARD`.

## Per-bonus implementation notes

### zealot

- Post-placement: seed `pending.zealot = [idx…]` for zealot players. Drains in
  parallel with any other post_placement pending (off-turn permitted), like
  specialist's declaration.
- `declare_zealot { game_id, parity }` — phase post_placement, `meIdx ∈
pending.zealot`, parity ∈ {even, odd}. Effect: `zealotParity = parity`, drop
  from pending.
- Production: both distribute helpers multiply the zealot's per-hex yield by
  `zealotMultiplierFor(parity, hexNumber)` (0 or 2) before city/underdog
  factors. Robber-blocked hexes already contribute nothing.
- UI: an inline `ZealotDeclareBanner` over the board (parallel to
  `SpecialistDeclareBanner`) with Even / Odd — board stays visible so the
  player can weigh their hexes. Event `zealot_declared` (parity; or keep it
  private like specialist and log only "declared").

### monk

- `handleEndTurn` for the ending player: clear `builtThisTurn`; if
  `openMonkWindowOnEndTurn`, set `monkCollecting = true`, `monkCopies = {}`.
- While `monkWindowOpen`, every production grant to the monk (their hex gains
  on **any** roll) also adds the same amounts to `monkCopies`. Hook this in the
  single production-application path so opponents' rolls and the monk's own
  next roll both feed it.
- When the monk's **own** roll resolves to `main` with a window open: close the
  window (the own-roll gains were the window's last capture) and, if
  `total(monkCopies) > 0`, open `{ kind: 'monk_pick', owner, pool: monkCopies,
keep: monkKeepCount(monkCopies), resume: main }`; clear `monkCollecting` /
  `monkCopies`. If nothing accrued, just close the window.
- `monk_keep { game_id, keep }` — phase `monk_pick`, `owner === meIdx`,
  `isValidMonkKeep(pool, keep)`. Effect: add `keep` to the hand, discard the
  rest, advance to `resume`. Event `monk_kept` (kept, discarded).
- UI: `MonkPickOverlay` (minimizable — the choice is about your hand, not the
  board, so a plain `Modal` is fine) showing the set-aside pool, a keep-⌈half⌉
  selector, and the discard preview.

### caravaner

- No new phase; a **relaxation + side-map write** on the ordinary build path.
- `build_road { game_id, edge }`: if `edge` is unoccupied → normal road. Else if
  `caravanerCanCoLocateRoad` → write `caravanEdges[edge] = { player: meIdx,
placedTurn: round }`, charge the normal road cost, recompute longest road
  (the caravaner's trail now includes this edge). Else reject.
- `build_settlement { game_id, vertex }`: if the vertex is unoccupied → normal.
  Else if `caravanerCanCoLocateSettlement` → write `caravanVertices[vertex] = {
player: meIdx, building: 'settlement', placedTurn: round }`, charge normal
  cost. Else reject.
- `build_city { game_id, vertex }`: upgrading is unrestricted — a caravaner may
  upgrade **their own** co-located settlement (in `caravanVertices`) to a city
  in place; a base-map settlement upgrades as normal. "Unrestricted" = the
  co-location does not block the upgrade.
- **Reads that must consult the caravan side-maps for the owning caravaner:**
  production (both distribute helpers), `longestRoadFor` (caravan edges are the
  caravaner's roads; opponents' buildings at shared vertices still break the
  trail), `totalVP`, `settlementCountFor` / `cityCountFor` / `canBuildMoreRoads`
  (supply), `playerPortKinds` (a co-located settlement on a port vertex grants
  the port), `stealCandidates` (a co-located piece by the robber makes the
  caravaner a steal target), and the caravaner's own
  `validBuildSettlementVertices` / `validBuildRoadEdges` network reachability.
- **Reads that must stay base-map-only** (so co-location is invisible to
  others): every other player's occupancy / distance / road-chaining check.
  A caravaner's copy never blocks, enables, or breaks anyone else's build.
- Local-queue: `build_road` / `build_settlement` / `build_city` already queue;
  the `apply.ts` reducers must fold caravan writes identically on client and
  edge (same double-fold contract as every other build).
- Rendering: `BoardView` draws a co-located caravan piece offset from the base
  occupant (small positional nudge + the caravaner's color), so both read
  clearly. `EdgePiece` / `VertexPiece` gain a co-located variant.
- Events: fold into the normal build events with a `coLocated: true` marker so
  `ActionLog` can read "built alongside <player>".

### mad_scientist

- In `handleRoll`, for the acting seat, BEFORE rolling: if
  `madScientistWins(player)`, set phase `game_over`, `winner = seatIdx`,
  `status` complete; log `game_complete` (reuse the normal win path /
  `findWinner` bypass, like the forfeit survivor). Checked **before** the roll,
  so the roll's own production never counts and the roll never happens — you
  must already hold the set at turn start.
- Nothing is stored on `PlayerState`; purely derived from `resources`.
- No discard exemption — `shepherdEffectiveHandSize` / `requiredDiscards` are
  unchanged; the mad scientist discards on a 7 like anyone else.
- UI: no overlay. The VP/win surfaces (status banner, `GameOverOverlay`) read
  the `game_over` phase as usual; `GameOverOverlay` names the win reason
  "Three of everything" (a new highlight string).

### slot_jockey

- On a 7 (inside the 7-chain resolution, once per roll): for every slot-jockey
  player, `bumpSlotCounter`; record which ones hit `SLOT_JACKPOT` and reset
  their counters to 0.
- At the 7-chain exit (after discards + robber + steal), wrap `slot_build` for
  each triggered slot jockey before returning to the resume phase — nesting
  `slot_build(resume = slot_build(… = originalResume))` when more than one
  triggered (rare). Fires regardless of whose turn the 7 fell on.
- `slot_build_choice` — phase `slot_build`, `owner === meIdx`. Payload is one
  of: `{ item: 'road', edge }`, `{ item: 'settlement', vertex }`, `{ item:
'city', vertex }`, `{ item: 'dev_card' }`. Validate placement with the normal
  helpers (cost waived) or draw a dev card; respect piece supply + deck size.
  Advance to `resume`. There is no skip — reaching 3 grants the build; if no
  legal structure is placeable and the deck is empty the phase auto-resolves
  (edge case; log it).
- `slotCounter` is public (shown on the slot jockey's card). Events:
  `slot_counter` (value, on each 7) and `slot_build` (item).
- UI: a small counter pip (0–3) on `PlayerStrip` / the slot jockey's bonus
  card. `SlotBuildOverlay` (minimizable — it names board spots) for the owner
  during `slot_build`; everyone else gets a top status line (the standard
  "only the actor gets a modal" rule).

### high_priest

- New `VERTEX_BUILDINGS` entry `'obelisk'`. Mirrors `super_city`'s plumbing:
    - Distribution: `OBELISK_PRODUCTION` (2) in both distribute helpers.
    - `totalVP`: obelisk = `OBELISK_VP` (5).
    - Counts: excluded from `settlementCountFor`; a dedicated `obeliskCount`;
      `cityCountFor` unaffected (obelisk is not a city, which is what keeps the
      "no city" gate and "cities allowed after" both true).
    - Distance / longest-road / steal / port access: treated as a building
      exactly like a city (occupies the vertex, blocks, is a steal target,
      grants its port).
    - City upgrade: `isValidBuildCityVertex` requires `building ===
'settlement'`, so an obelisk is not upgradeable — correct (it is terminal).
- `build_obelisk { game_id, vertex, discard }` — phase main, current turn,
  `canBuildObelisk`, the vertex is the player's own **settlement**,
  `isValidObeliskDiscard(hand, discard)`. Effect: subtract `discard` (10 cards),
  set the vertex's `building = 'obelisk'`, `placedTurn = round`. Undoable
  local-queue action (solo, information-free); `apply.ts` reducer mirrored.
  `cardsSpentThisTurn` (age curse) += 10; `builtThisTurn = true` (monk N/A —
  one bonus per player, but keep the flag write uniform).
- UI: a `BuildTradeBar` "Obelisk" button (bonus-gated; enabled when
  `canBuildObelisk`), opening a flow that picks the target settlement (board
  pulse on the player's settlements) and a 10-card discard composer (reuse
  `DiscardComposer`). A new `VertexPiece` `'obelisk'` variant (tall marker, 5-VP
  weight visually). `PlayerStrip` VP already reads `totalVP`.

## Cross-cutting type changes

- `lib/catan/types.ts`:
    - `PlayerState`: `zealotParity?`, `monkCollecting?`, `monkCopies?`,
      `slotCounter?`, `builtThisTurn?`.
    - `GameState`: `caravanVertices?`, `caravanEdges?`.
    - `Phase`: `post_placement.pending.zealot?: number[]`; new `monk_pick` and
      `slot_build` phases.
- `lib/catan/board.ts`: `VERTEX_BUILDINGS` adds `'obelisk'`.
- `lib/catan/roll.ts`: zealot parity multiplier + `'obelisk'`=2 + caravaner
  co-located gains in both distribute helpers; `gainsFromHex` (forger slice)
  sees zealot/obelisk/caravan too.
- `lib/catan/build.ts`: caravaner relaxation in road + settlement validity and
  supply counts; `builtThisTurn` set on build/buy; free-build cost-waive path
  for `slot_build`.
- `lib/catan/placement.ts`: caravaner co-location validity; base-map-only
  distance for non-caravaners (unchanged).
- `lib/catan/longestRoad.ts`: caravan edges count for their owner; opponent
  buildings at shared vertices still break the trail.
- `lib/catan/dev.ts`: `totalVP` — obelisk = 5; caravan pieces scored.
- `lib/catan/ports.ts`: `playerPortKinds` consults caravan vertices.
- `lib/catan/robber.ts`: `stealCandidates` consults caravan vertices.
- `lib/catan/curses.ts`: `settlementCountFor` excludes obelisk; power-pip
  counting includes obelisk (it produces) + caravan pieces.
- `lib/catan/palette.ts`: legend/color for obelisk + the caravan co-located
  marker.

## Edge function

Mirror every helper, field, phase, and handler. New handlers:
`handleDeclareZealot`, `handleMonkKeep`, `handleSlotBuildChoice`,
`handleBuildObelisk`. Updated: the roll resolution path (monk window +
monk_pick, mad-scientist win check, slot-jockey bump + slot_build), the
distribute helpers (zealot/obelisk/caravan), `handleEndTurn` (monk window +
`builtThisTurn` clear), the build handlers (caravaner + `builtThisTurn`), and
the post-initial-placement transition (`pending.zealot`).

## Events

- `zealot_declared` — parity (or private, log "declared").
- `monk_kept` — kept, discarded.
- caravaner builds — normal build events with `coLocated: true`.
- `game_complete` — mad scientist via the existing win path.
- `slot_counter` (value) + `slot_build` (item).
- `build_obelisk` — vertex, discarded (10).

## UI inventory

- `ZealotDeclareBanner` — inline over the board, Even / Odd.
- `MonkPickOverlay` — keep-⌈half⌉ selector (plain Modal).
- `SlotBuildOverlay` — free-item picker (minimizable); counter pip on
  `PlayerStrip`.
- `BoardView` / `VertexPiece` / `EdgePiece` — caravan co-located variant
  (offset) + `'obelisk'` VertexPiece variant.
- `BuildTradeBar` — "Obelisk" button + target/discard flow (high priest).
- `GameOverOverlay` — "Three of everything" win-reason string (mad scientist).
- `create-game.tsx` — unlock the Set 4 checkbox (extend the set toggles + the
  `BonusSet` union to include `'4'`; remove/raise any `setId` lock).
- `CardDescription` — automatic (reads the new pool entries).

## Check script

`dev/check-catan-bonuses.ts` — one section per set-4 bonus: zealot parity
multiplier table (even/odd × each number, ×0/×2), monk window capture +
keep-⌈half⌉ validity, caravaner co-location validity + longest-road/production
inclusion + opponent-break, mad-scientist win predicate (incl. the "after
roll" boundary and no-exemption discard), slot-jockey bump/reset/jackpot and
free-build validity, high-priest obelisk gate (no city, one only, ≥1
settlement, 10-card discard) + VP=5 + city-rate production.

## Implementation order

1. Types (PlayerState + GameState side-maps, `'obelisk'` building, `monk_pick`
   / `slot_build` phases, `pending.zealot`, `BonusSet` `'4'`).
2. `mad_scientist` (win predicate + roll→main hook — smallest).
3. `zealot` (post_placement declare + distribute multiplier).
4. `high_priest` / obelisk (super_city-pattern building throughout +
   `build_obelisk`).
5. `slot_jockey` (7-chain bump/reset + `slot_build` sub-phase + free build).
6. `monk` (end-turn window open + capture hook + `monk_pick`).
7. `caravaner` (side-map model + relaxation + the per-subsystem inclusion
   clauses — heaviest).
8. Edge-function mirror pass.
9. `create-game.tsx` Set 4 unlock.
10. `dev/check-catan-bonuses.ts` extensions, then `npm run check` /
    `npm run edge` / `npm run format`.
11. Patch-notes entries (one per player-visible card) + `bonuses.ts` pool
    additions with icons.

## Deferred

- `alchemist` + the **Gold** wild resource → `catan-gold-resource.md` (separate
  effort). Not built here.
