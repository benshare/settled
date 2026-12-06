// Pure rules for the base-set curses. No I/O — callable from client UI and
// tests. The edge function re-implements the same logic against its
// duplicated constants. Data (title / description / icon) lives in
// `bonuses/curses.ts`; this file is the behaviour side.
//
// Each curse is inspected through small predicates so the existing validity
// helpers (isValidBuildRoadEdge, isValidBuildSettlementVertex, …,
// requiredDiscards, recomputeLongestRoad, recomputeLargestArmy, findWinner)
// stay small and the per-curse rules stay readable.

import {
	boardFor,
	RESOURCES,
	type Hex,
	type Resource,
	type Vertex,
} from './board'
import type { BonusId, CurseId, IoniconName } from './bonuses'
import { curseById, curseVariantFor } from './bonuses'
import type { BuildKind } from './build'
import { handSize } from './robber'
import type { GameSize, GameState, Phase, PlayerState } from './types'
import { gameSizeFor, producersAt, vertexStateOf } from './types'

export function curseOf(
	state: GameState,
	playerIdx: number
): CurseId | undefined {
	return state.players[playerIdx]?.curse
}

export function hasCurse(
	state: GameState,
	playerIdx: number,
	id: CurseId
): boolean {
	return curseOf(state, playerIdx) === id
}

// --- Building caps ----------------------------------------------------------
//
// Supply-based defaults mirror the classic Catan limits (15 roads, 5
// settlements, 4 cities per player). Curse-affected values override.

export function maxRoadsFor(curse: CurseId | undefined): number {
	return curse === 'compaction' ? 7 : 15
}

export function maxCitiesFor(curse: CurseId | undefined): number {
	return curse === 'decadence' ? 2 : 4
}

// Elitism: 3 settlements on the board while the player has 0 cities, 2 once
// they've built their first city. Live check — if a city ever disappears the
// cap relaxes automatically (future-proof against hypothetical demotions).
export function maxSettlementsFor(
	curse: CurseId | undefined,
	currentCities: number
): number {
	if (curse === 'elitism') return currentCities >= 1 ? 2 : 3
	return 5
}

// VP threshold lives in `bonus.ts` — both ambition and thrill_seeker feed
// into the same helper.

export function winRoadsRequiredFor(
	curse: CurseId | undefined,
	bonus: BonusId | undefined
): number {
	if (curse !== 'nomadism') return 0
	// The explorer's three free roads don't count toward nomadism. They always
	// all get placed (the timeout sweep places any left owed), so raising the
	// bar by three is the same as leaving them out of the count.
	return bonus === 'explorer' ? 13 : 10
}

// Roads counted toward nomadism: those on the board plus the off-board roads
// bought once the board had no legal spot left (`canBuildOffboardRoad`).
export function nomadismRoadCountFor(
	state: GameState,
	playerIdx: number
): number {
	return (
		roadCountFor(state, playerIdx) +
		(state.players[playerIdx]?.offboardRoads ?? 0)
	)
}

// --- Piece counts (live) ----------------------------------------------------

export function roadCountFor(state: GameState, playerIdx: number): number {
	let n = 0
	for (const e of Object.values(state.edges)) {
		if (e?.occupied && e.player === playerIdx) n++
	}
	// A caravaner's co-located roads draw from the same supply.
	for (const r of Object.values(state.caravanEdges ?? {})) {
		if (r?.player === playerIdx) n++
	}
	return n
}

export function settlementCountFor(
	state: GameState,
	playerIdx: number
): number {
	let n = 0
	for (const v of Object.values(state.vertices)) {
		if (
			v?.occupied &&
			v.player === playerIdx &&
			v.building === 'settlement'
		) {
			n++
		}
	}
	for (const v of Object.values(state.caravanVertices ?? {})) {
		if (v?.player === playerIdx && v.building === 'settlement') n++
	}
	return n
}

export function cityCountFor(state: GameState, playerIdx: number): number {
	let n = 0
	for (const v of Object.values(state.vertices)) {
		if (v?.occupied && v.player === playerIdx && v.building === 'city') n++
	}
	for (const v of Object.values(state.caravanVertices ?? {})) {
		if (v?.player === playerIdx && v.building === 'city') n++
	}
	return n
}

// --- Asceticism (effective counts) ------------------------------------------

export function effectiveLongestRoadLength(
	state: GameState,
	playerIdx: number,
	rawLength: number
): number {
	if (curseOf(state, playerIdx) === 'asceticism')
		return Math.max(0, rawLength - 2)
	return rawLength
}

export function effectiveKnightsPlayed(
	curse: CurseId | undefined,
	rawCount: number
): number {
	if (curse === 'asceticism') return Math.max(0, rawCount - 1)
	return rawCount
}

// --- Age --------------------------------------------------------------------

// The 3-4 player baseline; other table sizes override it in `sizes.ts`.
export const AGE_CARD_LIMIT = 6

export function ageCardLimitFor(size: GameSize): number {
	return curseVariantFor('age', size)?.cardLimit ?? AGE_CARD_LIMIT
}

// Is the player allowed to pay `costSize` more cards this turn under the
// `age` curse? Non-cursed: always. Cursed: existing spend + new cost ≤ the
// limit for this table size.
export function canSpendUnderAge(
	p: PlayerState,
	costSize: number,
	size: GameSize
): boolean {
	if (p.curse !== 'age') return true
	const spent = p.cardsSpentThisTurn ?? 0
	return spent + costSize <= ageCardLimitFor(size)
}

// The voluntary-discard escape valve, shared by the avarice and age curses:
// the cursed player may thin their hand at any time, on anyone's turn, so a 7
// doesn't take everything (avarice loses its whole hand; age hoards cards it
// can't spend fast enough).
export const VOLUNTARY_MIN_DISCARD = 2

// Curses that may voluntarily discard. Two curses never apply to one player, so
// a single gate serves both.
export function canVoluntaryDiscard(curse: CurseId | undefined): boolean {
	return curse === 'avarice' || curse === 'age'
}

// Exhaustive so a new phase is a deliberate decision. `discard` would stale
// the owed count; `steal` would let the victim dump the card being taken.
const VOLUNTARY_DISCARD_PHASES: Record<Phase['kind'], boolean> = {
	select_bonus: false,
	initial_placement: false,
	post_placement: true,
	roll: true,
	main: true,
	discard: false,
	move_robber: true,
	steal: false,
	road_building: true,
	scout_pick: true,
	curio_pick: true,
	forger_pick: true,
	magician_pick: true,
	monk_pick: true,
	slot_build: true,
	special_build: true,
	game_over: false,
}

export function isVoluntaryDiscardPhase(kind: Phase['kind']): boolean {
	return VOLUNTARY_DISCARD_PHASES[kind]
}

// Why the player can't open a voluntary discard right now, or null. Turn is
// deliberately not consulted.
export function voluntaryDiscardBlocked(
	state: GameState,
	playerIdx: number
): string | null {
	const p = state.players[playerIdx]
	if (!canVoluntaryDiscard(p?.curse))
		return 'only an avarice or age curse may discard'
	if (!isVoluntaryDiscardPhase(state.phase.kind))
		return 'cannot discard right now'
	if (handSize(p.resources) < VOLUNTARY_MIN_DISCARD)
		return `need at least ${VOLUNTARY_MIN_DISCARD} cards`
	return null
}

// Cost size for each build kind, used by age enforcement in handlers and
// curseBuildReason. Values are baked into Catan rules.
export const BUILD_COST_SIZES: Record<BuildKind | 'dev_card', number> = {
	road: 2,
	settlement: 4,
	city: 5,
	dev_card: 3,
}

// --- Power ------------------------------------------------------------------

export const POWER_HEX_LIMIT = 3
export const POWER_MAX_HEXES = 2

// Sum of pips contributed to a single hex by a player's own buildings on that
// hex's vertices. Settlement = 1, city = 2, super_city = 3. Robber presence
// is ignored; this is a building-distribution metric, not a production metric
// Haunt ghosts count 0 — they produce, but aren't a building for this cap.
export function hexPowerForPlayer(
	state: GameState,
	playerIdx: number,
	hex: Hex
): number {
	const vertices = boardFor(state.variant).adjacentVertices[hex]
	let power = 0
	for (const v of vertices) {
		for (const pr of producersAt(state, v)) {
			if (pr.player === playerIdx) power += pr.base
		}
	}
	// A haunt ghost counts 0 power, not the +1 `producersAt` gives it.
	for (const g of state.players[playerIdx]?.ghosts ?? []) {
		if ((vertices as readonly string[]).includes(g)) power -= 1
	}
	return power
}

export function countHexesAtMaxPower(
	state: GameState,
	playerIdx: number
): number {
	let n = 0
	for (const h of boardFor(state.variant).hexes) {
		if (hexPowerForPlayer(state, playerIdx, h) === POWER_HEX_LIMIT) n++
	}
	return n
}

// Would placing a new building that adds +1 pip to each adjacent hex keep
// the cursed player inside the Power caps? Both a fresh settlement (0 → 1)
// and a city upgrade (1 → 2) contribute +1 per adjacent hex, so the same
// check applies to either.
export function canPlaceUnderPower(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (curseOf(state, playerIdx) !== 'power') return true
	const hexes = boardFor(state.variant).adjacentHexes[vertex]
	let hexesAtMax = countHexesAtMaxPower(state, playerIdx)
	for (const h of hexes) {
		const before = hexPowerForPlayer(state, playerIdx, h)
		const after = before + 1
		if (after > POWER_HEX_LIMIT) return false
		if (after === POWER_HEX_LIMIT && before < POWER_HEX_LIMIT) {
			hexesAtMax += 1
			if (hexesAtMax > POWER_MAX_HEXES) return false
		}
	}
	return true
}

// --- Youth ------------------------------------------------------------------

// Distinct producing resources touched by the player's settlements or cities.
// Desert hexes are excluded (null resource).
export function touchedResources(
	state: GameState,
	playerIdx: number
): Set<Resource> {
	const out = new Set<Resource>()
	const board = boardFor(state.variant)
	const corners = Object.entries(state.vertices)
		.filter(([, vs]) => vs?.occupied && vs.player === playerIdx)
		.map(([vid]) => vid as Vertex)
		.concat(state.players[playerIdx]?.ghosts ?? [])
	for (const vid of corners) {
		for (const h of board.adjacentHexes[vid]) {
			const hd = state.hexes[h]
			if (hd.resource !== null) out.add(hd.resource)
		}
	}
	return out
}

// Would a settlement at `vertex` push the cursed player's touched-resource
// set to all 5? Non-cursed: always allowed.
export function settlementKeepsYouthOK(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (curseOf(state, playerIdx) !== 'youth') return true
	const touched = touchedResources(state, playerIdx)
	if (touched.size === RESOURCES.length) return false
	const next = new Set(touched)
	for (const h of boardFor(state.variant).adjacentHexes[vertex]) {
		const hd = state.hexes[h]
		if (hd.resource !== null) next.add(hd.resource)
	}
	return next.size < RESOURCES.length
}

// --- UI hints ---------------------------------------------------------------

export type CurseHint = {
	id: CurseId
	title: string
	icon: IoniconName
	reason: string
}

// Why the player's curse blocks the given build kind right now, or null if
// it doesn't. Used by the build-bar + placement UIs to surface a "disabled
// because of your curse" signal (icon badge + tooltip). `'dev_card'` is
// treated as a card-spending build (age caps it).
export function curseBuildReason(
	state: GameState,
	playerIdx: number,
	kind: BuildKind | 'dev_card',
	// Whether any legal target for `kind` remains on the board. Per-location
	// curses (power, youth) only produce a hint when nothing is left — a hint
	// disables the build button, so a board-wide guess would kill builds that
	// are still legal somewhere.
	hasLegalTarget = true
): CurseHint | null {
	const curse = curseOf(state, playerIdx)
	if (!curse) return null
	const data = curseById(curse)
	if (!data) return null
	const base = { id: curse, title: data.title, icon: data.icon }

	if (curse === 'compaction' && kind === 'road') {
		if (roadCountFor(state, playerIdx) >= maxRoadsFor(curse)) {
			return {
				...base,
				reason: `${data.title}: you already have ${maxRoadsFor(curse)} roads.`,
			}
		}
	}
	if (curse === 'decadence' && kind === 'city') {
		if (cityCountFor(state, playerIdx) >= maxCitiesFor(curse)) {
			return {
				...base,
				reason: `${data.title}: you already have ${maxCitiesFor(curse)} cities.`,
			}
		}
	}
	if (curse === 'elitism' && kind === 'settlement') {
		const cities = cityCountFor(state, playerIdx)
		const cap = maxSettlementsFor(curse, cities)
		if (settlementCountFor(state, playerIdx) >= cap) {
			return {
				...base,
				reason: `${data.title}: you already have ${cap} settlements on the board.`,
			}
		}
	}
	if (curse === 'age') {
		const p = state.players[playerIdx]
		const size = gameSizeFor(state.players.length)
		const limit = ageCardLimitFor(size)
		if (p && !canSpendUnderAge(p, BUILD_COST_SIZES[kind], size)) {
			const spent = p.cardsSpentThisTurn ?? 0
			const remaining = Math.max(0, limit - spent)
			return {
				...base,
				reason: `${data.title}: only ${remaining} of your ${limit} cards left to spend this turn.`,
			}
		}
	}
	// Power + youth apply per-location: the curse rules out some vertices but
	// rarely all of them. They only explain a blocked build when the caller
	// has confirmed no legal target remains; otherwise the player can still
	// build elsewhere and the location-specific blocks surface via the
	// disabled highlight dots on the board.
	if (
		curse === 'power' &&
		(kind === 'settlement' || kind === 'city') &&
		!hasLegalTarget &&
		countHexesAtMaxPower(state, playerIdx) >= POWER_MAX_HEXES
	) {
		return {
			...base,
			reason: `${data.title}: you already have ${POWER_MAX_HEXES} hexes at ${POWER_HEX_LIMIT} power.`,
		}
	}
	if (
		curse === 'youth' &&
		kind === 'settlement' &&
		!hasLegalTarget &&
		touchedResources(state, playerIdx).size >= 4
	) {
		return {
			...base,
			reason: `${data.title}: building on any new resource type would complete all five.`,
		}
	}
	return null
}
