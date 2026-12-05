// Pure helpers for the main-phase build actions (road, settlement, city).
// Costs, affordability, and validity of build targets for a given player.
// No I/O — usable from client UI (button gating + highlight pulses) or tests.
// The edge function re-implements the same logic against its duplicated
// adjacency constants.

import {
	boardFor,
	RESOURCES,
	edgeEndpoints,
	type Edge,
	type Vertex,
} from './board'
import {
	BRICKLAYER_COST,
	canBuildMoreSuperCities,
	canScoutAffordDevCard,
	FENCE_COST,
	FENCE_UPGRADE_COST,
	fenceCountFor,
	fenceOwner,
	isFenceReservedAgainst,
	isOwnFence,
	isValidSmithSwap,
	metropolitanCityCost,
	smithCostOf,
} from './bonus'
import type { BonusId } from './bonuses'
import { canMakeAnyBankTrade } from './ports'
import {
	curseOf,
	maxRoadsFor,
	maxCitiesFor,
	maxSettlementsFor,
	roadCountFor,
	nomadismRoadCountFor,
	winRoadsRequiredFor,
	cityCountFor,
	settlementCountFor,
	canPlaceUnderPower,
	settlementKeepsYouthOK,
} from './curses'
import {
	edgeStateOf,
	ownsRoadFor,
	ownsVertexFor,
	vertexStateOf,
	type GameState,
	type PlayerState,
	type ResourceHand,
} from './types'

export type BuildKind = 'road' | 'settlement' | 'city'
// Includes the "dev_card" pseudo-kind for affordability checks since
// bricklayer applies uniformly to roads / settlements / cities / dev cards.
export type PurchaseKind = BuildKind | 'dev_card'

export const BUILD_COSTS: Record<BuildKind, ResourceHand> = {
	road: { brick: 1, wood: 1, sheep: 0, wheat: 0, ore: 0 },
	settlement: { brick: 1, wood: 1, sheep: 1, wheat: 1, ore: 0 },
	city: { brick: 0, wood: 0, sheep: 0, wheat: 2, ore: 3 },
}

export function costSize(cost: ResourceHand): number {
	let n = 0
	for (const r of RESOURCES) n += cost[r]
	return n
}

export function canAfford(hand: ResourceHand, cost: ResourceHand): boolean {
	for (const r of RESOURCES) {
		if (hand[r] < cost[r]) return false
	}
	return true
}

export function deductHand(
	hand: ResourceHand,
	cost: ResourceHand
): ResourceHand {
	const out = { ...hand }
	for (const r of RESOURCES) out[r] = hand[r] - cost[r]
	return out
}

// The standard resource cost for a given purchase. `dev_card` pulls from
// dev.DEV_CARD_COST indirectly — we re-declare the shape here so the
// bricklayer helpers stay self-contained (no build ↔ dev circular dep).
const DEV_CARD_STANDARD_COST: ResourceHand = {
	brick: 0,
	wood: 0,
	sheep: 1,
	wheat: 1,
	ore: 1,
}

export function standardCostOf(kind: PurchaseKind): ResourceHand {
	if (kind === 'dev_card') return DEV_CARD_STANDARD_COST
	return BUILD_COSTS[kind]
}

// Is the bricklayer alt cost (4 brick) available to this player for this
// purchase? Only when bonus is bricklayer and the hand has ≥ 4 brick.
export function canUseBricklayer(
	bonus: BonusId | undefined,
	hand: ResourceHand
): boolean {
	return bonus === 'bricklayer' && hand.brick >= BRICKLAYER_COST.brick
}

// Resolve which cost a player pays for a purchase. Prefers standard cost
// when affordable; falls back to bricklayer. Returns null if neither
// works. `useBricklayer` forces the alt cost (for an explicit player
// override); the caller is responsible for gating on bonus.
export function effectiveCostFor(
	p: PlayerState,
	kind: PurchaseKind,
	useBricklayer: boolean = false
): ResourceHand | null {
	const standard = standardCostOf(kind)
	if (useBricklayer) {
		return canUseBricklayer(p.bonus, p.resources) ? BRICKLAYER_COST : null
	}
	if (canAfford(p.resources, standard)) return standard
	if (canUseBricklayer(p.bonus, p.resources)) return BRICKLAYER_COST
	return null
}

// Smith: brick and ore are fungible for buildings, dev cards, and ports.
// Can the player cover this purchase treating brick+ore as one pool?
export function canAffordWithSmith(
	p: PlayerState,
	kind: PurchaseKind
): boolean {
	if (p.bonus !== 'smith') return false
	const cost = standardCostOf(kind)
	for (const r of RESOURCES) {
		if (r === 'brick' || r === 'ore') continue
		if (p.resources[r] < cost[r]) return false
	}
	return p.resources.brick + p.resources.ore >= cost.brick + cost.ore
}

// The smith swap amount the client should submit for this purchase: the
// minimal number of brick/ore units to shift onto the other resource so the
// cost becomes affordable. Returns 0 when the standard cost already works (or
// the player isn't a smith). Assumes the purchase is affordable via smith.
export function smithSwapFor(p: PlayerState, kind: PurchaseKind): number {
	if (p.bonus !== 'smith') return 0
	const cost = standardCostOf(kind)
	const comp = cost.brick > 0 ? 'brick' : cost.ore > 0 ? 'ore' : null
	if (comp === null) return 0
	const needed = Math.max(0, cost[comp] - p.resources[comp])
	return Math.min(needed, cost[comp])
}

// Can the player afford the purchase by any legal payment route?
export function canAffordPurchase(p: PlayerState, kind: PurchaseKind): boolean {
	if (effectiveCostFor(p, kind) !== null) return true
	// A metropolitan city may swap wheat for ore; the cost picker chooses how.
	if (
		kind === 'city' &&
		p.bonus === 'metropolitan' &&
		(canAffordMetropolitanCost(p, 1) || canAffordMetropolitanCost(p, 2))
	)
		return true
	return canAffordWithSmith(p, kind)
}

// Concrete cost a smith pays for a purchase after shifting `smithSwap` units
// of the cost's brick/ore component onto the other resource. Non-smith
// players get the standard cost unchanged.
export function purchaseCostWithSmith(
	p: PlayerState,
	kind: PurchaseKind,
	smithSwap: number
): ResourceHand {
	return smithCostOf(p.bonus, standardCostOf(kind), smithSwap)
}

// The concrete cost a purchase is actually charged at, given the player's
// declared payment route. Unlike `effectiveCostFor` this does NOT fall back —
// `useBricklayer` and `smithSwap` are what the action asked for, and asking for
// a route the hand can't cover is a rejection, not a silent downgrade. Null
// means unaffordable by the requested route.
//
// This is the charging rule for every build; `applyLocalAction` and the edge
// handlers both go through it, so a cost substitution can't drift between them.
export function resolvePurchaseCost(
	p: PlayerState,
	standardCost: ResourceHand,
	useBricklayer: boolean,
	smithSwap: number = 0
): ResourceHand | null {
	if (useBricklayer) {
		if (p.bonus !== 'bricklayer') return null
		if (p.resources.brick < BRICKLAYER_COST.brick) return null
		return BRICKLAYER_COST
	}
	if (p.bonus === 'smith') {
		if (!isValidSmithSwap(standardCost, smithSwap)) return null
		const cost = smithCostOf(p.bonus, standardCost, smithSwap)
		if (!canAfford(p.resources, cost)) return null
		return cost
	}
	if (!canAfford(p.resources, standardCost)) return null
	return standardCost
}

// Charge a cost to one seat. The age curse's per-turn spend counter rides along
// here rather than at the call sites, so no build path can forget it — the
// field stays absent for everyone else.
export function applyCost(
	players: PlayerState[],
	meIdx: number,
	cost: ResourceHand
): PlayerState[] {
	const size = costSize(cost)
	return players.map((p, i) => {
		if (i !== meIdx) return p
		const next: PlayerState = {
			...p,
			resources: deductHand(p.resources, cost),
		}
		if (p.curse === 'age') {
			next.cardsSpentThisTurn = (p.cardsSpentThisTurn ?? 0) + size
		}
		// The monk's no-purchase window hinges on whether a purchase happened
		// this turn. Every paid build routes through here, so the flag can't be
		// forgotten; a free build (explorer, Road Building) skips applyCost and
		// correctly leaves it unset. Stays absent for non-monks.
		if (p.bonus === 'monk') next.builtThisTurn = true
		return next
	})
}

// Should the client request the bricklayer alt cost when submitting a
// build? True iff the standard cost is unaffordable but the alt is.
// Default = prefer-standard. UI that wants to force the alt can pass
// `true` directly to the store action.
export function shouldUseBricklayer(
	p: PlayerState,
	kind: PurchaseKind
): boolean {
	if (canAfford(p.resources, standardCostOf(kind))) return false
	return canUseBricklayer(p.bonus, p.resources)
}

// --- Roads ------------------------------------------------------------------

// An edge E connects to the player through endpoint V iff:
//   - V holds one of the player's own buildings (settlement/city); or
//   - V is empty AND one of V's other adjacent edges is one of the player's
//     own roads. An opponent building on V blocks the chain through V
//     (standard "no road through opponent settlement" rule).
// `fencesChain` extends that to the player's own fences, which is the one
// difference between road and fence placement: a fence network grows itself,
// but never carries a road (or a settlement's adjacency requirement).
// A caravaner may build a COPY of another player's piece on an edge/vertex they
// already occupy. Only that exact co-location is unlocked — distance,
// connectivity, supply and cost all still apply normally. The side-maps are
// only ever populated for the caravaner, so every ownership read elsewhere
// (`ownsRoadFor` / `ownsVertexFor` / `producersAt`) folds them in safely.
export function caravanerCanCoLocateRoad(
	state: GameState,
	playerIdx: number,
	edge: Edge
): boolean {
	if (state.players[playerIdx]?.bonus !== 'caravaner') return false
	const es = edgeStateOf(state, edge)
	if (!es.occupied || es.player === playerIdx) return false
	// Can't co-locate twice on the same edge.
	return state.caravanEdges?.[edge] === undefined
}

export function caravanerCanCoLocateSettlement(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (state.players[playerIdx]?.bonus !== 'caravaner') return false
	const vs = vertexStateOf(state, vertex)
	if (!vs.occupied || vs.player === playerIdx) return false
	return state.caravanVertices?.[vertex] === undefined
}

function connectsVia(
	state: GameState,
	playerIdx: number,
	edge: Edge,
	vertex: Vertex,
	fencesChain: boolean
): boolean {
	const vs = vertexStateOf(state, vertex)
	// An occupied vertex only chains for the player who owns a piece there — the
	// base occupant, or a caravaner co-located on top of it.
	if (vs.occupied) return ownsVertexFor(state, playerIdx, vertex)
	for (const e of boardFor(state.variant).adjacentEdges[vertex]) {
		if (e === edge) continue
		const es = edgeStateOf(state, e)
		if (ownsRoadFor(state, playerIdx, e)) return true
		if (es.occupied) continue
		if (fencesChain && isOwnFence(state, e, playerIdx)) return true
	}
	return false
}

// The edges worth testing for validity: those touching a vertex the player
// owns, or that one of their own pieces already reaches. Keeps both `valid*`
// walks off the ~72 edges most players never touch.
function candidateEdges(
	state: GameState,
	playerIdx: number,
	fencesChain: boolean
): Edge[] {
	const out: Edge[] = []
	const seen = new Set<Edge>()
	const board = boardFor(state.variant)
	for (const v of board.vertices) {
		const vs = vertexStateOf(state, v)
		const ownsVertex = ownsVertexFor(state, playerIdx, v)
		const hasAdjOwnPiece = board.adjacentEdges[v].some((e) => {
			if (ownsRoadFor(state, playerIdx, e)) return true
			return fencesChain && isOwnFence(state, e, playerIdx)
		})
		if (!ownsVertex && !hasAdjOwnPiece) continue
		// An opponent's building blocks chaining through it — unless the player
		// is a caravaner co-located on it (then `ownsVertex` is true).
		if (vs.occupied && !ownsVertex) continue
		for (const e of board.adjacentEdges[v]) {
			if (seen.has(e)) continue
			seen.add(e)
			out.push(e)
		}
	}
	return out
}

export function isValidBuildRoadEdge(
	state: GameState,
	playerIdx: number,
	edge: Edge
): boolean {
	if (edgeStateOf(state, edge).occupied) {
		// The only way onto an occupied edge is a caravaner laying their road
		// alongside another player's. Supply + connectivity still apply.
		if (!caravanerCanCoLocateRoad(state, playerIdx, edge)) return false
		if (!canBuildMoreRoads(state, playerIdx)) return false
		const [a, b] = edgeEndpoints(edge)
		return (
			connectsVia(state, playerIdx, edge, a, false) ||
			connectsVia(state, playerIdx, edge, b, false)
		)
	}
	// A fence (fencer bonus) reserves the edge for its owner — no other
	// player may ever build there.
	if (isFenceReservedAgainst(state, edge, playerIdx)) return false
	// Overbuilding your own fence is supply-neutral (one fence out, one road
	// in), so it stays legal at the cap.
	if (
		!isOwnFence(state, edge, playerIdx) &&
		!canBuildMoreRoads(state, playerIdx)
	)
		return false
	const [a, b] = edgeEndpoints(edge)
	return (
		connectsVia(state, playerIdx, edge, a, false) ||
		connectsVia(state, playerIdx, edge, b, false)
	)
}

// Supply + curse cap check. Roads and fences come out of the same 15-piece
// supply (the `compaction` curse lowers it to 7, though that curse and the
// fencer bonus are a banned combo, so a fence never meets it).
export function canBuildMoreRoads(
	state: GameState,
	playerIdx: number
): boolean {
	return (
		roadCountFor(state, playerIdx) + fenceCountFor(state, playerIdx) <
		maxRoadsFor(curseOf(state, playerIdx))
	)
}

export function canBuildMoreSettlements(
	state: GameState,
	playerIdx: number
): boolean {
	const curse = curseOf(state, playerIdx)
	const cap = maxSettlementsFor(curse, cityCountFor(state, playerIdx))
	return settlementCountFor(state, playerIdx) < cap
}

export function canBuildMoreCities(
	state: GameState,
	playerIdx: number
): boolean {
	return (
		cityCountFor(state, playerIdx) < maxCitiesFor(curseOf(state, playerIdx))
	)
}

export function validBuildRoadEdges(
	state: GameState,
	playerIdx: number
): Edge[] {
	return candidateEdges(state, playerIdx, false).filter((e) =>
		isValidBuildRoadEdge(state, playerIdx, e)
	)
}

// Legal road targets the player can actually PAY for. Same as
// `validBuildRoadEdges` once the standard cost is affordable; a fencer short of
// the pair is narrowed to their own fences, where a lone brick covers the
// upgrade.
export function payableBuildRoadEdges(
	state: GameState,
	playerIdx: number
): Edge[] {
	const p = state.players[playerIdx]
	if (!p) return []
	if (canAffordPurchase(p, 'road'))
		return validBuildRoadEdges(state, playerIdx)
	if (p.bonus === 'fencer' && canAfford(p.resources, FENCE_UPGRADE_COST))
		return validBuildRoadEdges(state, playerIdx).filter((e) =>
			isOwnFence(state, e, playerIdx)
		)
	return []
}

// Curse of Nomadism: once the board has no legal spot for one of your roads,
// you may still pay for a road that counts toward the requirement without
// being placed. Offered only while it could still matter (the requirement is
// unmet). Floor and age limits are the caller's / reducer's concern, as for a
// placed road.
export function canBuildOffboardRoad(
	state: GameState,
	playerIdx: number
): boolean {
	const p = state.players[playerIdx]
	if (!p || p.curse !== 'nomadism') return false
	if (
		nomadismRoadCountFor(state, playerIdx) >=
		winRoadsRequiredFor(p.curse, p.bonus)
	)
		return false
	if (!canAffordPurchase(p, 'road')) return false
	return validBuildRoadEdges(state, playerIdx).length === 0
}

// --- Fences (fencer bonus only) ---------------------------------------------

export function isValidBuildFenceEdge(
	state: GameState,
	playerIdx: number,
	edge: Edge
): boolean {
	if (state.players[playerIdx]?.bonus !== 'fencer') return false
	if (edgeStateOf(state, edge).occupied) return false
	// Any fence takes the edge, the player's own included.
	if (fenceOwner(state, edge) !== null) return false
	if (!canBuildMoreRoads(state, playerIdx)) return false
	const [a, b] = edgeEndpoints(edge)
	return (
		connectsVia(state, playerIdx, edge, a, true) ||
		connectsVia(state, playerIdx, edge, b, true)
	)
}

export function validBuildFenceEdges(
	state: GameState,
	playerIdx: number
): Edge[] {
	if (state.players[playerIdx]?.bonus !== 'fencer') return []
	return candidateEdges(state, playerIdx, true).filter((e) =>
		isValidBuildFenceEdge(state, playerIdx, e)
	)
}

// Bonus + hand + a legal edge. Gates the build-bar button and the
// special-build auto-skip.
export function canBuildFence(state: GameState, playerIdx: number): boolean {
	const p = state.players[playerIdx]
	if (!p || p.bonus !== 'fencer') return false
	if (!canAfford(p.resources, FENCE_COST)) return false
	return validBuildFenceEdges(state, playerIdx).length > 0
}

// --- Settlements ------------------------------------------------------------

export function isValidBuildSettlementVertex(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (!canBuildMoreSettlements(state, playerIdx)) return false
	if (vertexStateOf(state, vertex).occupied) {
		// The only way onto an occupied vertex is a caravaner co-locating on
		// another player's building. The distance rule below still applies to
		// everything around it (that vertex's neighbours are empty by the
		// opponent's own placement), as do power / youth / connectivity.
		if (!caravanerCanCoLocateSettlement(state, playerIdx, vertex))
			return false
	}
	const board = boardFor(state.variant)
	for (const n of board.neighborVertices[vertex]) {
		if (vertexStateOf(state, n).occupied) return false
	}
	if (!canPlaceUnderPower(state, playerIdx, vertex)) return false
	if (!settlementKeepsYouthOK(state, playerIdx, vertex)) return false
	return board.adjacentEdges[vertex].some((e) =>
		ownsRoadFor(state, playerIdx, e)
	)
}

export function validBuildSettlementVertices(
	state: GameState,
	playerIdx: number
): Vertex[] {
	return boardFor(state.variant).vertices.filter((v) =>
		isValidBuildSettlementVertex(state, playerIdx, v)
	)
}

// --- Cities -----------------------------------------------------------------

export function isValidBuildCityVertex(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (!canBuildMoreCities(state, playerIdx)) return false
	const vs = vertexStateOf(state, vertex)
	const ownsBaseSettlement =
		vs.occupied && vs.player === playerIdx && vs.building === 'settlement'
	// A caravaner may upgrade their own co-located settlement in place
	// ("city upgrading is unrestricted").
	const cv = state.caravanVertices?.[vertex]
	const ownsCaravanSettlement =
		cv?.player === playerIdx && cv.building === 'settlement'
	if (!ownsBaseSettlement && !ownsCaravanSettlement) return false
	// Upgrading a settlement to a city adds +1 pip to each adjacent hex, so
	// the same power check used for fresh settlements applies.
	return canPlaceUnderPower(state, playerIdx, vertex)
}

export function validBuildCityVertices(
	state: GameState,
	playerIdx: number
): Vertex[] {
	return boardFor(state.variant).vertices.filter((v) =>
		isValidBuildCityVertex(state, playerIdx, v)
	)
}

// --- Super cities (metropolitan bonus only) --------------------------------

export function isValidBuildSuperCityVertex(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (!canBuildMoreSuperCities(state, playerIdx)) return false
	const vs = vertexStateOf(state, vertex)
	if (!vs.occupied || vs.player !== playerIdx || vs.building !== 'city') {
		return false
	}
	// Upgrading a city to super_city adds +1 pip per adjacent hex (city = 2,
	// super_city = 3) — same delta as settlement → city, so the existing
	// power-curse helper applies unchanged.
	return canPlaceUnderPower(state, playerIdx, vertex)
}

export function validBuildSuperCityVertices(
	state: GameState,
	playerIdx: number
): Vertex[] {
	return boardFor(state.variant).vertices.filter((v) =>
		isValidBuildSuperCityVertex(state, playerIdx, v)
	)
}

// Effective wheat / ore cost for a city or super_city after applying the
// metropolitan wheat → ore swap. `swapDelta` is the number of wheat the
// player wants to replace with ore (clamped to 0..2 by the helper). Other
// resources are unchanged. Used by both `build_city` and `build_super_city`.
export function metropolitanCostOf(
	p: PlayerState,
	swapDelta: number
): ResourceHand {
	return metropolitanCityCost(p.bonus, swapDelta)
}

export function canAffordMetropolitanCost(
	p: PlayerState,
	swapDelta: number
): boolean {
	return canAfford(p.resources, metropolitanCostOf(p, swapDelta))
}

// --- Special build phase ---------------------------------------------------

// Total resource cards in a player's hand (the discard-threshold count).
export function handSize(p: PlayerState): number {
	let n = 0
	for (const r of RESOURCES) n += p.resources[r]
	return n
}

// Can player `idx` take ANY action in a special build phase right now — build a
// road/settlement/city or buy a dev card? Used to auto-skip a queued player with
// nothing to do and to gate slot actions. Honors the `moreThanSeven` house rule:
// while it's set, a player at or below 7 cards may not act at all.
// Bank/port trades count only under `extraBuild.portTrades` (off by default:
// trading down mid-slot can drop a player under the `moreThanSeven` threshold
// and strip the build they entered the slot for).
export function canTakeSpecialBuildAction(
	state: GameState,
	idx: number
): boolean {
	const p = state.players[idx]
	if (!p) return false
	if (state.config.extraBuild.moreThanSeven && handSize(p) <= 7) return false
	if (state.config.extraBuild.portTrades && canMakeAnyBankTrade(state, idx))
		return true
	if (payableBuildRoadEdges(state, idx).length > 0) return true
	if (canBuildOffboardRoad(state, idx)) return true
	if (canBuildFence(state, idx)) return true
	if (
		canAffordPurchase(p, 'settlement') &&
		validBuildSettlementVertices(state, idx).length > 0
	)
		return true
	if (
		canAffordPurchase(p, 'city') &&
		validBuildCityVertices(state, idx).length > 0
	)
		return true
	// A scout can pay the dev-card cost with a swapped resource, so gate on
	// any affordable swap route rather than the standard cost alone.
	if (state.config.devCards && state.devDeck.length > 0) {
		if (
			p.bonus === 'scout'
				? canScoutAffordDevCard(p.resources)
				: canAffordPurchase(p, 'dev_card')
		)
			return true
	}
	return false
}
