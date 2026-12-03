// Pure helpers for player-to-player trade offers. No I/O — usable from UI
// (button gating + panel validation) or tests. The edge function re-implements
// the same rules inline.

import { RESOURCES } from './board'
import type { PlayerState, ResourceHand, TradeOffer } from './types'

// The active player may hold up to this many open offers at once. Only the
// turn-holder can propose, so this bounds the whole `main` phase's trade list.
export const MAX_OPEN_TRADES = 5

export function emptyHand(): ResourceHand {
	return { brick: 0, wood: 0, sheep: 0, wheat: 0, ore: 0 }
}

export function addHands(a: ResourceHand, b: ResourceHand): ResourceHand {
	const out = emptyHand()
	for (const r of RESOURCES) out[r] = a[r] + b[r]
	return out
}

export function handIsEmpty(h: ResourceHand): boolean {
	for (const r of RESOURCES) if (h[r] !== 0) return false
	return true
}

export function canAfford(hand: ResourceHand, cost: ResourceHand): boolean {
	for (const r of RESOURCES) if (hand[r] < cost[r]) return false
	return true
}

// A well-formed trade has something on both sides and doesn't overlap
// (trading wheat-for-wheat is not meaningful). Also rejects negative amounts.
export function isValidTradeShape(
	give: ResourceHand,
	receive: ResourceHand
): boolean {
	let giveTotal = 0
	let receiveTotal = 0
	for (const r of RESOURCES) {
		if (give[r] < 0 || receive[r] < 0) return false
		if (give[r] > 0 && receive[r] > 0) return false
		giveTotal += give[r]
		receiveTotal += receive[r]
	}
	return giveTotal > 0 && receiveTotal > 0
}

// Produces the next players[] with a swap applied between proposer and
// accepter. Callers are expected to have verified affordability on both sides.
export function applyTradeToPlayers(
	players: PlayerState[],
	fromIdx: number,
	toIdx: number,
	give: ResourceHand,
	receive: ResourceHand
): PlayerState[] {
	return players.map((p, i) => {
		if (i !== fromIdx && i !== toIdx) return p
		const deltaIn = i === fromIdx ? receive : give
		const deltaOut = i === fromIdx ? give : receive
		const next: ResourceHand = { ...p.resources }
		for (const r of RESOURCES) {
			next[r] = next[r] + deltaIn[r] - deltaOut[r]
		}
		return { ...p, resources: next }
	})
}

// True if the offer's addressee list permits `me` to accept. Empty list = all.
export function isOfferAddressedTo(offer: TradeOffer, meIdx: number): boolean {
	if (meIdx === offer.from) return false
	if (offer.to.length === 0) return true
	return offer.to.includes(meIdx)
}

// Resolve the offer's addressee set to an explicit list of player indexes.
// Empty `to` is expanded to "every player except the proposer".
export function addresseesOf(offer: TradeOffer, playerCount: number): number[] {
	if (offer.to.length > 0) return [...offer.to]
	const out: number[] = []
	for (let i = 0; i < playerCount; i += 1) {
		if (i !== offer.from) out.push(i)
	}
	return out
}

export function rejectedByOf(offer: TradeOffer): number[] {
	return offer.rejectedBy ?? []
}

// Addressed players who have accepted and await the proposer's confirmation
// (confirm mode). Empty in automatic mode.
export function acceptedByOf(offer: TradeOffer): number[] {
	return offer.acceptedBy ?? []
}

// True iff every addressee has rejected.
export function isOfferRejectedByAll(
	offer: TradeOffer,
	playerCount: number
): boolean {
	const addressees = addresseesOf(offer, playerCount)
	if (addressees.length === 0) return false
	const rejected = new Set(rejectedByOf(offer))
	return addressees.every((idx) => rejected.has(idx))
}

// 8-char base36 id. Collisions across the ≤MAX_OPEN_TRADES open at once (and a
// turn's history) are vanishing.
export function newTradeId(): string {
	return Math.random().toString(36).slice(2, 10)
}

// The open offers on a `main` phase, tolerant of the legacy single-offer shape.
// Rows written before multi-trade carry `trade: TradeOffer | null`; new rows
// carry `trades: TradeOffer[]`. Every reader (client + edge) funnels through
// here so a mid-rollout row with either shape reads correctly.
export function openTradesOf(phase: {
	trades?: TradeOffer[] | null
	trade?: TradeOffer | null
}): TradeOffer[] {
	if (Array.isArray(phase.trades)) return phase.trades
	return phase.trade ? [phase.trade] : []
}

// Returns true if the local player should still see this offer. A player who
// already rejected it has dismissed it locally (server state stays intact so
// the proposer keeps tallying), so it's hidden from them.
export function isOfferVisibleTo(offer: TradeOffer, meIdx: number): boolean {
	return !rejectedByOf(offer).includes(meIdx)
}

// The offers one viewer should see, with the ones they can respond to first.
// Non-proposers get offers addressed to them ahead of the rest; within each
// group, creation order is preserved (stable sort). The proposer is addressed
// by none of their own offers, so they see pure creation order.
export function offersForViewer(
	offers: TradeOffer[],
	meIdx: number
): TradeOffer[] {
	const visible = offers.filter((o) => isOfferVisibleTo(o, meIdx))
	return visible
		.map((offer, i) => ({ offer, i }))
		.sort((a, b) => {
			const aMine = isOfferAddressedTo(a.offer, meIdx) ? 0 : 1
			const bMine = isOfferAddressedTo(b.offer, meIdx) ? 0 : 1
			return aMine - bMine || a.i - b.i
		})
		.map((e) => e.offer)
}

// Ids of the proposer's open offers whose `give` their current hand can no
// longer cover — the auto-cancel cascade after an offer executes and shrinks
// their hand. Only offers proposed by `proposerIdx` are considered.
export function unaffordableOfferIds(
	offers: TradeOffer[],
	proposerIdx: number,
	resources: ResourceHand
): string[] {
	return offers
		.filter((o) => o.from === proposerIdx && !canAfford(resources, o.give))
		.map((o) => o.id)
}

// True if the proposer's hand can back every open give plus one more — the
// propose-time guard against stacking offers that together exceed the hand.
export function canAffordWithOpenOffers(
	resources: ResourceHand,
	openGives: ResourceHand[],
	nextGive: ResourceHand
): boolean {
	let total = nextGive
	for (const g of openGives) total = addHands(total, g)
	return canAfford(resources, total)
}
