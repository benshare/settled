# Multiple concurrent trade offers

Let the active player have **up to 5 open player-to-player trade offers at once**,
instead of the current at-most-one. Display the open offers as a horizontally
**swipeable carousel of banners** at the top of the board. The **Trade button no
longer toggles the open offer closed** — it only opens the composer; each offer
is cancelled individually via the **×** on its banner.

## Decisions (from kickoff Q&A)

1. **Scope & limit.** Keep the existing turn gate: only the turn-holder (the
   `main`-phase `currentTurn` seat) may propose, now up to **5** concurrent
   offers. `MAX_OPEN_TRADES = 5`. No off-turn proposing.
2. **Affordability cascade (automatic mode).** When an offer executes and the
   proposer's hand shrinks, the server **auto-cancels any of the proposer's
   remaining offers they can no longer afford**, in the same write. Recipients
   never see an offer that would fail at accept time. (Confirm mode: see below.)
3. **Banner UI.** Keep the current floating position at the top of the board
   area. **One banner** that names the proposer once (all open offers share the
   turn-holder as proposer) and scrolls a **horizontal strip of per-offer
   cells**, each cell carrying its own × (proposer) / Accept + Reject
   (recipient). For a non-proposer, **offers addressed to me sort first**, then
   the rest in creation order. The proposer sees their own offers in creation
   order. (Superseded the earlier paging-carousel-with-dots idea per user
   request — a single scrollable banner with all trades inline.)

## Background: how one trade works today

- A trade is a `TradeOffer` (`lib/catan/types.ts`): `{ id, from, to[], give,
receive, createdAt, rejectedBy?, acceptedBy? }`. `to: []` means "all other
  players".
- It is stored **on the `main` phase**, not a top-level field:
  `{ kind: 'main'; roll; trade: TradeOffer | null }`. Same shape appears in
  `ResumePhase` (a knight/road-building played from `main` snapshots the trade
  to restore it on return).
- Pure rules in `lib/catan/trade.ts` are all **single-offer** helpers
  (addressing, rejection tally, the swap primitive). They need almost no change.
- The edge function (`supabase/functions/game-service/index.ts`) **mirrors** the
  type, the helpers, and owns the five handlers: `propose_trade`, `accept_trade`,
  `cancel_trade`, `reject_trade`, `confirm_trade`. Each writes `phase.trade`.
- Trade is **server-authoritative**, NOT a local-queue action — the client reads
  `gameState.phase.trade` straight off the row and calls the edge per action.
- **Trade mode** (`config.tradeMode`): `'automatic'` swaps the instant an
  addressee accepts; `'confirm'` accumulates `acceptedBy` and the proposer
  executes via `confirm_trade`.
- UI: one `TradeBanner` rendered in `BoardArea.tsx` (shared by both layouts) from
  `liveOffer`; `TradePanel.tsx` composer; the Trade button lives in
  `BuildTradeBar.tsx`; `status.ts` `actingSeats` adds trade responders to the
  chip dot-set.

## Data model change

Rename the single field to a list, everywhere the phase type is declared or
constructed (client `types.ts`, edge mirror, `apply.ts`, `_shared/phase.ts` is
unaffected — it doesn't read trade):

```ts
| { kind: 'main'; roll: DiceRoll; trades: TradeOffer[] }   // was: trade: TradeOffer | null
```

`ResumePhase`'s `main` arm changes the same way. `TradeOffer` itself is
unchanged.

### Legacy / rollout compatibility

Live in-flight games have rows with `phase.trade` (single, possibly `null`), and
during the OTA + edge rollout old and new code briefly coexist. Rules:

- **Read normalization (one helper).** `openTradesOf(phase)` in `trade.ts`:
  returns `phase.trades` when present, else folds a legacy single `trade` into
  `[trade]` (or `[]` when null/absent). Everything that reads open offers goes
  through it, client and edge. This is the client's analogue of the edge's
  existing `rawPhase.trade === undefined` normalization at load.
- **Write.** New code always writes `trades: TradeOffer[]` and drops the legacy
  `trade` key. The edge's `loadGame` normalization converts a legacy row to
  `trades` on read, so every handler sees the array form.
- **Old client, new row.** A pre-OTA client reads `phase.trade` (now absent) →
  sees no banner until it updates. Acceptable: offers are ephemeral and
  per-turn, and the OTA policy (runtimeVersion = appVersion) pushes the update on
  next launch. No DB migration needed — the phase is JSON on `game_states` and
  normalizes on read.

## Rules layer — `lib/catan/trade.ts`

Mostly additive; the single-offer helpers (`isOfferAddressedTo`, `addresseesOf`,
`rejectedByOf`, `acceptedByOf`, `isOfferRejectedByAll`, `applyTradeToPlayers`,
`newTradeId`) stay as-is and keep operating on one offer.

Add:

- `export const MAX_OPEN_TRADES = 5`
- `openTradesOf(phase): TradeOffer[]` — the read normalizer above. Signature
  takes the `main` phase (or a structurally-typed `{ trades?; trade? }`).
- `visibleOffersFor(offers, meIdx): TradeOffer[]` — maps the current
  `visibleOfferFor` (hides an offer this player already rejected) over the list.
  Keep `visibleOfferFor` for the per-offer predicate; `TradeBanner.tsx` exports
  it today, so re-home both in `trade.ts` or keep them where they are — pick the
  home that avoids a UI→UI import (prefer `trade.ts`).
- `sortOffersForViewer(offers, meIdx): TradeOffer[]` — stable sort: offers where
  `isOfferAddressedTo(o, meIdx)` first, then the rest; ties keep `createdAt`
  order. Proposer (meIdx === from for all) is unaffected (none addressed to
  them) → pure creation order.
- `unaffordableOfferIds(offers, proposerIdx, resources): string[]` — the offers
  in the list whose `give` the proposer can no longer `canAfford`. Used by the
  edge auto-cancel cascade. Pure, so it can be unit-tested and mirrored.

`newTradeId`'s comment ("at-most-one-open-trade-at-a-time") is now stale — update
it; uniqueness still holds across ≤5 easily.

## Edge function — handlers + mirror

Mirror the type change and the new pure helpers (`MAX_OPEN_TRADES`,
`openTradesOf`, `unaffordableOfferIds`). Then:

- **`loadGame` normalization** (currently near the `rawPhase.trade === undefined`
  block): convert a legacy `main` phase to `{ ...rawPhase, trades: openTradesOf }`
  and strip `trade`. Every handler below then reads `phase.trades`.
- **Every `main`-phase constructor** that today sets `trade: null` (fresh turn
  after a roll, the three sites ~5616/5677/5971, the resume builder ~9397/10600,
  `apply.ts` dev-play resume) sets **`trades: []`** instead.
- **`handleProposeTrade`**:
    - Replace `if (phase.trade !== null) return err(400, 'trade already open')`
      with a cap check: `if (phase.trades.length >= MAX_OPEN_TRADES) return err(400,
'too many open trades')`.
    - Affordability check becomes **cumulative**: the proposer must be able to
      afford the sum of all open gives **plus** this new give (so you can't stack
      offers you couldn't honor even before anyone accepts). I.e. check
      `canAfford(resources, sumHands([...openGives, give]))`. (Add a small
      `sumHands` local, or inline.) This is the propose-time guard; the accept-time
      re-check stays as the backstop.
    - Append: `trades: [...phase.trades, offer]`.
    - Keep the `trade_proposed` event + notification fan-out unchanged (already
      carries `offer_id`).
- **`handleAcceptTrade`** (and the confirm-mode branch):
    - Find the offer by `body.offer_id` within `phase.trades` (404 if absent).
    - Automatic mode: apply the swap, then build the next `trades` by **removing
      the accepted offer AND auto-cancelling now-unaffordable proposer offers**
      (`unaffordableOfferIds` against the post-swap proposer hand). Emit a
      `trade_canceled` event for each auto-cancelled offer (so ActionLog/animation
      and any recipient's banner resolve cleanly), or document that silent removal
      is fine — **decision: emit `trade_canceled` with the offer_id** for parity
      with manual cancel and so recipients get the fade-out via realtime. (No
      notification for an auto-cancel.)
    - Confirm mode: Accept only mutates that one offer's `acceptedBy` (replace it
      in the list); no cascade yet (nothing executed).
- **`handleConfirmTrade`** (confirm mode): on execute, same cascade as automatic
  accept — remove the confirmed offer and auto-cancel the proposer's
  newly-unaffordable remaining offers.
- **`handleCancelTrade`** / **`handleRejectTrade`**: operate on the one offer by
  id within the list. Cancel removes it from `trades`. Reject mutates that
  offer's `rejectedBy`/`acceptedBy` in place (replace in list); the
  "rejected-by-all → proposer auto-cancels" flow stays, but the auto-cancel now
  removes just that offer from the list (client still issues it — see below).

Edge invariant: `trades` only ever contains offers from `currentTurn`, and is
cleared to `[]` whenever the turn leaves `main` (every existing `trade: null`
site). Nothing else can add to it.

## Client wiring — `gameScreenContext.tsx`

- `serverOffers = phase.kind === 'main' ? openTradesOf(phase) : []`.
- `liveOffers = visibleOffersFor(serverOffers, meIdx)` then
  `sortOffersForViewer(..., meIdx)`.
- Keep per-id handlers: `onAcceptTrade(offerId)`, `onRejectTrade(offerId)`,
  `onCancelTrade(offerId)`, `onConfirmTrade(offerId, accepterIdx)` — each already
  calls the edge with an `offer_id`; just thread the id from the banner instead
  of reading `liveOffer.id`. `onProposeTrade` is unchanged (append happens
  server-side).
- **Rejected-by-all auto-cancel effect** (today a single `setTimeout` keyed off
  the one offer): generalize to fire per offer that is mine and
  `isOfferRejectedByAll`. Simplest: compute the set of my rejected-by-all offer
  ids and run one timer that cancels each (or a small map of timers). Keep the
  2s terminal-state display.
- **Compose-panel close effect**: today keyed on `liveOffer?.id`. Change to close
  the composer when the composer's own just-sent offer appears — simplest is to
  close `tradePanelOpen` whenever `serverOffers.length` increases (we just sent
  one) and leave it otherwise. Re-opening to propose a 2nd offer is an explicit
  Trade-button tap.
- **Trade button flags**:
    - `tradeButtonEnabled = canBuildThisTurn && serverOffers.length < MAX_OPEN_TRADES
&& !tradePanelOpen`. (No longer blocked by "a live trade exists".)
    - `tradeButtonActive = tradePanelOpen` only. The button **never cancels** now,
      so drop the `liveTradeIsMine`-cancels branch in `onTradePress` — it only
      toggles the composer open (opening still clears the other board layers).
    - When at the cap and the composer is closed, the button is disabled (its
      existing disabled styling communicates "no more offers"). No special copy
      required; optional tiny "5/5" affordance is out of scope.
- Context value: expose `liveOffers` (array) instead of `liveOffer`; update the
  two consumers (`BoardArea`, `hud/PlayerChips`).

## UI

### Single scrollable banner — `TradeBanner`

`TradeBanner.tsx` exports one `TradeBanner({ offers, … })` taking
`offers: TradeOffer[]` (already sorted for the viewer) with per-offer callbacks
`(offerId) => void`:

- Outer `Animated.View` (keeps `FadeInUp`/`FadeOutUp`) styled as the banner (bg,
  border, shadow, proposer-colored left border), naming the proposer once — all
  open offers share the turn-holder as proposer.
- Below it a `ScrollView horizontal` (free scroll, no paging) of per-offer
  `TradeCell`s with a hairline divider between them, so it still reads as one
  banner. Scroll is enabled only when there's more than one offer.
- `TradeCell` holds the swap (or the "Rejected by everyone" terminal), the
  confirm-mode accepter chips, the compact "Rejected by …" line, and its own
  controls: the proposer's **Cancel ×** or an addressee's **Accept / Reject**
  (Withdraw / Waiting in confirm mode).
- Mounted where `liveOffer && !isSpectator` was in `BoardArea.tsx`, now
  `liveOffers.length > 0 && !isSpectator`.

### `TradePanel.tsx` (composer)

No structural change — it already composes one give/receive/to and calls
`onSend`. It stays a single-proposal composer; proposing again is a second
Trade-button tap. Reset its local `give/receive/addressed` state on open (it's
remounted when `tradePanelOpen` flips, so already fresh). Optional nicety (out of
scope unless cheap): show "n/5 offers open" in the header.

### `status.ts` — `actingSeats`

Change the signature from `offer: TradeOffer | null` to `offers: TradeOffer[]`
and union the responder set across all offers (a seat is "acting" if it owes a
response on **any** open offer, or is the proposer with an acceptance pending on
any offer). Update both callers (`PlayerChips`, and the classic path if any).

## Events / ActionLog / stats

No change. Per-offer events (`trade_proposed`, `trade_accepted`,
`trade_canceled`, `trade_rejected`, `trade_accept_offered`) already carry
`offer_id` and render per event. Auto-cancelled offers emit `trade_canceled`
like a manual cancel, so `describeEvent` needs nothing new. `gameStats`
(Friendliest/Antisocial) counts `trade_accepted`, unaffected.

## Check script — `dev/check-catan-trade.ts`

Add coverage for the new pure helpers:

- `openTradesOf`: legacy single `trade` → `[trade]`; `null` → `[]`; present
  `trades` passes through.
- `sortOffersForViewer`: addressed-to-me first, creation order within groups,
  proposer sees creation order.
- `unaffordableOfferIds`: given a proposer hand and a list, returns exactly the
  offers whose give is no longer affordable (and nothing when all fit).
- `MAX_OPEN_TRADES === 5` sanity.

The edge mirror is validated at deploy (`npm run check:edge`); keep the mirrored
helpers identical.

## Patch notes

Player-visible, so append one entry to `lib/patchNotes/patch-notes.json` in the
implementing commit, e.g.:

```json
{
	"id": "<utc-date>.1",
	"notes": [
		"You can now have up to five trade offers open at once — swipe between them at the top of the board, and cancel each with its ×."
	]
}
```

Run `npx tsx dev/check-patch-notes.ts` before pushing.

## Out of scope / assumed defaults

- The cap stays 5; no per-game config for it.
- No propose-time prevention of _overlapping_ offers to different players beyond
  the cumulative-give affordability guard; overlaps that only conflict after a
  partial accept are resolved by the auto-cancel cascade.
- Composer proposes one offer per tap (no multi-add in a single composer pass).
- No change to bank trades, confirm-vs-automatic semantics (beyond the cascade),
  spectator gating, or notifications.

## Files to touch

- `lib/catan/types.ts` — phase + ResumePhase `trade → trades`.
- `lib/catan/trade.ts` — `MAX_OPEN_TRADES`, `openTradesOf`, `visibleOffersFor`,
  `sortOffersForViewer`, `unaffordableOfferIds`; move `visibleOfferFor` here.
- `lib/catan/apply.ts` — resume builder `trade → trades`.
- `lib/catan/TradeBanner.tsx` — `TradeBanner` takes `offers[]`; `TradeCell` per offer in a horizontal strip.
- `lib/game/gameScreenContext.tsx` — `serverOffers`/`liveOffers`, per-id
  handlers, button flags, rejected-by-all effect, compose-close effect.
- `lib/game/BoardArea.tsx` — mount the carousel from `liveOffers`.
- `lib/game/hud/PlayerChips.tsx` — pass `liveOffers`.
- `lib/game/hud/status.ts` — `actingSeats(offers[])`.
- `lib/catan/TradePanel.tsx` — (optional header count only).
- `supabase/functions/game-service/index.ts` — mirror type + helpers, normalize
  on load, all `main` constructors, the five handlers + cascade.
- `dev/check-catan-trade.ts` — new helper tests.
- `lib/patchNotes/patch-notes.json` — one entry.
- CLAUDE.md updates: `lib/catan/CLAUDE.md` (trade.ts line: no longer "at most one
  open offer"; the `tradeMode` note; the cascade), and the edge dispatch comment
  at the top of `index.ts` (~line 39).
