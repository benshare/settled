// Runtime checks for lib/catan/trade.ts. Run with
// `npx tsx dev/check-catan-trade.ts`. Exits 0 on success; throws on first
// failure.

import {
	MAX_OPEN_TRADES,
	acceptedByOf,
	addresseesOf,
	applyTradeToPlayers,
	canAfford,
	canAffordWithOpenOffers,
	emptyHand,
	handIsEmpty,
	isOfferAddressedTo,
	isOfferRejectedByAll,
	isValidTradeShape,
	newTradeId,
	offersForViewer,
	openTradesOf,
	rejectedByOf,
	unaffordableOfferIds,
} from '../lib/catan/trade'
import type { PlayerState, ResourceHand, TradeOffer } from '../lib/catan/types'

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(`assert: ${msg}`)
}
function equal(a: unknown, b: unknown, msg: string) {
	if (a !== b) throw new Error(`${msg}: ${a} !== ${b}`)
}

function hand(partial: Partial<ResourceHand>): ResourceHand {
	return { ...emptyHand(), ...partial }
}

function player(resources: Partial<ResourceHand>): PlayerState {
	return {
		resources: hand(resources),
		devCards: [],
		devCardsPlayed: {},
		playedDevThisTurn: false,
	}
}

function offer(partial: Partial<TradeOffer> = {}): TradeOffer {
	return {
		id: 'test',
		from: 0,
		to: [],
		give: hand({ wheat: 1 }),
		receive: hand({ ore: 1 }),
		createdAt: '2026-04-20T00:00:00Z',
		...partial,
	}
}

// --- Tests -----------------------------------------------------------------

function testHandIsEmpty() {
	assert(handIsEmpty(emptyHand()), 'empty hand')
	assert(!handIsEmpty(hand({ wood: 1 })), 'non-empty hand')
}

function testValidTradeShape() {
	// Both sides non-empty, no overlap: valid.
	assert(
		isValidTradeShape(hand({ wheat: 1 }), hand({ ore: 2 })),
		'1 wheat for 2 ore'
	)
	// Empty give: invalid.
	assert(
		!isValidTradeShape(emptyHand(), hand({ ore: 1 })),
		'empty give rejected'
	)
	// Empty receive: invalid.
	assert(
		!isValidTradeShape(hand({ wheat: 1 }), emptyHand()),
		'empty receive rejected'
	)
	// Same resource both sides: invalid.
	assert(
		!isValidTradeShape(hand({ wheat: 1 }), hand({ wheat: 1 })),
		'wheat-for-wheat rejected'
	)
	// Partial overlap: invalid.
	assert(
		!isValidTradeShape(
			hand({ wheat: 1, ore: 1 }),
			hand({ brick: 1, ore: 1 })
		),
		'overlapping ore rejected'
	)
	// Negative: invalid.
	assert(
		!isValidTradeShape(hand({ wheat: -1 }), hand({ ore: 1 })),
		'negative rejected'
	)
}

function testCanAfford() {
	assert(canAfford(hand({ wheat: 2 }), hand({ wheat: 1 })), '2>=1')
	assert(!canAfford(hand({ wheat: 0 }), hand({ wheat: 1 })), '0<1')
}

function testApplyTradeToPlayers() {
	const players: PlayerState[] = [
		player({ wheat: 3 }),
		player({ ore: 2 }),
		player({ brick: 5 }),
	]
	const next = applyTradeToPlayers(
		players,
		0,
		1,
		hand({ wheat: 1 }),
		hand({ ore: 1 })
	)
	equal(next[0].resources.wheat, 2, 'proposer wheat -1')
	equal(next[0].resources.ore, 1, 'proposer ore +1')
	equal(next[1].resources.wheat, 1, 'accepter wheat +1')
	equal(next[1].resources.ore, 1, 'accepter ore -1')
	equal(next[2].resources.brick, 5, 'bystander untouched')
}

function testIsOfferAddressedTo() {
	const all = offer({ from: 0, to: [] })
	assert(isOfferAddressedTo(all, 1), 'open-to-all: 1 can accept')
	assert(isOfferAddressedTo(all, 2), 'open-to-all: 2 can accept')
	assert(!isOfferAddressedTo(all, 0), 'proposer cannot accept own')

	const targeted = offer({ from: 0, to: [2] })
	assert(!isOfferAddressedTo(targeted, 1), 'not in list: rejected')
	assert(isOfferAddressedTo(targeted, 2), 'in list: accepted')
}

function testNewTradeId() {
	const ids = new Set<string>()
	for (let i = 0; i < 100; i++) ids.add(newTradeId())
	// Not strictly guaranteed unique, but collisions across 100 are vanishing.
	assert(ids.size > 90, 'ids are mostly unique')
}

function testAddresseesOf() {
	equal(
		JSON.stringify(addresseesOf(offer({ from: 0, to: [] }), 4)),
		JSON.stringify([1, 2, 3]),
		'empty to expands to all-but-proposer'
	)
	equal(
		JSON.stringify(addresseesOf(offer({ from: 1, to: [2, 3] }), 4)),
		JSON.stringify([2, 3]),
		'explicit to is preserved'
	)
}

function testRejectedHelpers() {
	equal(
		JSON.stringify(rejectedByOf(offer({ from: 0 }))),
		JSON.stringify([]),
		'missing rejectedBy defaults to empty'
	)
	equal(
		JSON.stringify(rejectedByOf(offer({ from: 0, rejectedBy: [1, 2] }))),
		JSON.stringify([1, 2]),
		'present rejectedBy passes through'
	)

	const all = offer({ from: 0, to: [], rejectedBy: [1, 2, 3] })
	assert(isOfferRejectedByAll(all, 4), 'all-but-proposer rejected => true')
	const some = offer({ from: 0, to: [], rejectedBy: [1, 2] })
	assert(!isOfferRejectedByAll(some, 4), 'partial reject => false')
	const targeted = offer({ from: 0, to: [2, 3], rejectedBy: [2] })
	assert(!isOfferRejectedByAll(targeted, 4), 'partial-targeted => false')
	const targetedAll = offer({ from: 0, to: [2, 3], rejectedBy: [2, 3] })
	assert(
		isOfferRejectedByAll(targetedAll, 4),
		'all-targeted rejected => true'
	)
}

// --- Confirm-mode helpers (config.tradeMode === 'confirm') -----------------

function testAcceptedHelpers() {
	equal(
		JSON.stringify(acceptedByOf(offer({ from: 0 }))),
		JSON.stringify([]),
		'missing acceptedBy defaults to empty'
	)
	equal(
		JSON.stringify(acceptedByOf(offer({ from: 0, acceptedBy: [1, 3] }))),
		JSON.stringify([1, 3]),
		'present acceptedBy passes through'
	)
}

// In confirm mode the proposer picks ANY accepter to confirm — the swap is the
// same applyTradeToPlayers primitive, just keyed to the chosen index.
function testConfirmChoosesAnyAccepter() {
	const players: PlayerState[] = [
		player({ wheat: 3 }),
		player({ brick: 5 }),
		player({ ore: 2 }),
	]
	// Proposer (0) confirms with player 2, not the lower-indexed 1.
	const next = applyTradeToPlayers(
		players,
		0,
		2,
		hand({ wheat: 1 }),
		hand({ ore: 1 })
	)
	equal(next[0].resources.wheat, 2, 'proposer wheat -1')
	equal(next[0].resources.ore, 1, 'proposer ore +1')
	equal(next[2].resources.ore, 1, 'accepter 2 ore -1')
	equal(next[2].resources.wheat, 1, 'accepter 2 wheat +1')
	equal(next[1].resources.brick, 5, 'other accepter untouched')
}

// A live acceptance keeps the offer open: it is never "rejected by all" unless
// every addressee is actually in rejectedBy. This is what stops the auto-cancel
// from firing while someone is waiting to be confirmed.
function testAcceptanceKeepsOfferAlive() {
	// Addressees 1 & 2; 1 accepted, 2 rejected → not all rejected.
	const oneAccepted = offer({
		from: 0,
		to: [1, 2],
		acceptedBy: [1],
		rejectedBy: [2],
	})
	assert(
		!isOfferRejectedByAll(oneAccepted, 3),
		'one acceptance + one reject => still open'
	)
	// Both rejected, none accepted → dead.
	const bothRejected = offer({
		from: 0,
		to: [1, 2],
		acceptedBy: [],
		rejectedBy: [1, 2],
	})
	assert(
		isOfferRejectedByAll(bothRejected, 3),
		'every addressee rejected => rejected by all'
	)
}

// --- Multiple concurrent offers --------------------------------------------

function testOpenTradesOf() {
	// New shape passes through.
	const a = offer({ id: 'a' })
	const b = offer({ id: 'b' })
	equal(
		JSON.stringify(openTradesOf({ trades: [a, b] }).map((o) => o.id)),
		JSON.stringify(['a', 'b']),
		'trades[] passes through'
	)
	// Legacy single offer folds into a one-element list.
	equal(
		JSON.stringify(openTradesOf({ trade: a }).map((o) => o.id)),
		JSON.stringify(['a']),
		'legacy single trade → [trade]'
	)
	// Legacy null / absent → empty.
	equal(openTradesOf({ trade: null }).length, 0, 'legacy null → []')
	equal(openTradesOf({}).length, 0, 'absent → []')
	// Empty new-shape list stays empty (not treated as legacy).
	equal(openTradesOf({ trades: [] }).length, 0, 'empty trades[] → []')
}

function testOffersForViewer() {
	// from 0; o1 → player 2 only, o2 → all, o3 → player 1 only. Created in that
	// order.
	const o1 = offer({ id: 'o1', from: 0, to: [2] })
	const o2 = offer({ id: 'o2', from: 0, to: [] })
	const o3 = offer({ id: 'o3', from: 0, to: [1] })
	const offers = [o1, o2, o3]

	// Player 1 is addressed by o2 (all) and o3; o1 is not for them. Addressed
	// ones first, in creation order (o2 before o3), then the rest (o1).
	equal(
		JSON.stringify(offersForViewer(offers, 1).map((o) => o.id)),
		JSON.stringify(['o2', 'o3', 'o1']),
		'addressee sees their offers first, creation order within groups'
	)

	// Proposer (0) is addressed by none of their own → pure creation order.
	equal(
		JSON.stringify(offersForViewer(offers, 0).map((o) => o.id)),
		JSON.stringify(['o1', 'o2', 'o3']),
		'proposer sees creation order'
	)

	// An offer this viewer already rejected is hidden.
	const rejectedByMe = offer({ id: 'o4', from: 0, to: [1], rejectedBy: [1] })
	equal(
		offersForViewer([rejectedByMe], 1).length,
		0,
		'rejected offer is hidden from the rejecter'
	)
}

function testUnaffordableOfferIds() {
	// Proposer 0 has 2 wheat open across two offers (1 each) plus a wood offer.
	const o1 = offer({ id: 'o1', from: 0, give: hand({ wheat: 1 }) })
	const o2 = offer({ id: 'o2', from: 0, give: hand({ wheat: 1 }) })
	const o3 = offer({ id: 'o3', from: 0, give: hand({ wood: 1 }) })
	const offers = [o1, o2, o3]

	// Hand of 1 wheat + 1 wood: one of the wheat offers is now unaffordable (a
	// single offer's give is checked in isolation — each wheat offer needs 1,
	// which the hand still has, so neither is individually unaffordable).
	equal(
		JSON.stringify(unaffordableOfferIds(offers, 0, hand({ wood: 1 }))),
		JSON.stringify(['o1', 'o2']),
		'both wheat offers unaffordable with no wheat left'
	)
	equal(
		unaffordableOfferIds(offers, 0, hand({ wheat: 5, wood: 5 })).length,
		0,
		'nothing unaffordable with a full hand'
	)
	// Only the given proposer's offers are considered.
	const other = offer({ id: 'x', from: 1, give: hand({ ore: 9 }) })
	equal(
		unaffordableOfferIds([other], 0, emptyHand()).length,
		0,
		'another seat’s offers are ignored'
	)
}

function testCanAffordWithOpenOffers() {
	// Hand of 3 wheat; two open gives of 1 wheat each; a third of 1 wheat fits.
	assert(
		canAffordWithOpenOffers(
			hand({ wheat: 3 }),
			[hand({ wheat: 1 }), hand({ wheat: 1 })],
			hand({ wheat: 1 })
		),
		'3 wheat covers 1+1+1'
	)
	// A fourth 1-wheat give would exceed the hand.
	assert(
		!canAffordWithOpenOffers(
			hand({ wheat: 3 }),
			[hand({ wheat: 1 }), hand({ wheat: 1 }), hand({ wheat: 1 })],
			hand({ wheat: 1 })
		),
		'3 wheat cannot cover 1+1+1+1'
	)
}

function testMaxOpenTrades() {
	equal(MAX_OPEN_TRADES, 5, 'cap is 5')
}

// --- Run ------------------------------------------------------------------

const tests: [string, () => void][] = [
	['handIsEmpty', testHandIsEmpty],
	['isValidTradeShape', testValidTradeShape],
	['canAfford', testCanAfford],
	['applyTradeToPlayers', testApplyTradeToPlayers],
	['isOfferAddressedTo', testIsOfferAddressedTo],
	['newTradeId', testNewTradeId],
	['addresseesOf', testAddresseesOf],
	['rejectedByOf / isOfferRejectedByAll', testRejectedHelpers],
	['acceptedByOf', testAcceptedHelpers],
	['confirm chooses any accepter', testConfirmChoosesAnyAccepter],
	['acceptance keeps offer alive', testAcceptanceKeepsOfferAlive],
	['openTradesOf', testOpenTradesOf],
	['offersForViewer', testOffersForViewer],
	['unaffordableOfferIds', testUnaffordableOfferIds],
	['canAffordWithOpenOffers', testCanAffordWithOpenOffers],
	['MAX_OPEN_TRADES', testMaxOpenTrades],
]

for (const [name, fn] of tests) {
	fn()
	console.log(`  ok  ${name}`)
}
console.log(`OK: ${tests.length} trade tests passed.`)
