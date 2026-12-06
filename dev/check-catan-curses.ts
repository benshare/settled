// Runtime checks for lib/catan/curses.ts. Run with
// `npx tsx dev/check-catan-curses.ts`. Exits 0 on success; throws on the
// first failure. One `test*` function per curse.

import { HEXES, adjacentVertices } from '../lib/catan/board'
import {
	CURSE_POOL,
	CURSE_SIZE_VARIANTS,
	curseById,
	curseClarificationsFor,
	curseDescriptionFor,
	isCurseAvailableAt,
	type CurseId,
} from '../lib/catan/bonuses'
import {
	canBuildOffboardRoad,
	canBuildMoreCities,
	canBuildMoreRoads,
	canBuildMoreSettlements,
	isValidBuildCityVertex,
	isValidBuildRoadEdge,
} from '../lib/catan/build'
import {
	AGE_CARD_LIMIT,
	ageCardLimitFor,
	voluntaryDiscardBlocked,
	BUILD_COST_SIZES,
	POWER_HEX_LIMIT,
	POWER_MAX_HEXES,
	canPlaceUnderPower,
	canSpendUnderAge,
	countHexesAtMaxPower,
	curseOf,
	effectiveKnightsPlayed,
	effectiveLongestRoadLength,
	hexPowerForPlayer,
	maxCitiesFor,
	maxRoadsFor,
	maxSettlementsFor,
	settlementKeepsYouthOK,
	touchedResources,
	winRoadsRequiredFor,
} from '../lib/catan/curses'
import { applyLocalAction, isApplyError } from '../lib/catan/apply'
import { winVPThresholdFor } from '../lib/catan/bonus'
import { findWinner, recomputeLargestArmy } from '../lib/catan/dev'
import { initialGameState } from '../lib/catan/generate'
import {
	availableBankOptions,
	bankSurchargeFor,
	effectiveBankRatioFor,
	isValidBankTradeShape,
	ratioOf,
} from '../lib/catan/ports'
import { isForcedFullDiscard, requiredDiscards } from '../lib/catan/robber'
import {
	GAME_SIZES,
	type GameState,
	type Variant,
	type PlayerState,
	type ResourceHand,
} from '../lib/catan/types'

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(`assert: ${msg}`)
}
function equal(a: unknown, b: unknown, msg: string) {
	if (a !== b) throw new Error(`${msg}: ${a} !== ${b}`)
}

function emptyHand(): ResourceHand {
	return { brick: 0, wood: 0, sheep: 0, wheat: 0, ore: 0 }
}

function baseState(): GameState {
	return initialGameState('standard', 3, {
		bonuses: true,
		bonusSets: ['1'],
		bannedCombos: true,
		bonusCount: 2,
		curseCount: 1,
		devCards: true,
		numberLayout: 'random',
		honk: true,
		friendlyRobber: false,
		limitMonopoly: false,
		tradeMode: 'automatic',
		spectators: true,
		timeout: null,
		extraBuild: {
			enabled: false,
			buildPhases: 'every',
			moreThanSeven: false,
			portTrades: false,
		},
	})
}

// A fresh state with a given player count, for the size-dependent curses.
function playerState(count: number, variant: Variant = 'standard'): GameState {
	return initialGameState(variant, count, baseState().config)
}

function setCurse(state: GameState, idx: number, curse: CurseId): GameState {
	return {
		...state,
		players: state.players.map((p, i) => (i === idx ? { ...p, curse } : p)),
	}
}

// --- age --------------------------------------------------------------------

function testAgeSpendGate() {
	const p: PlayerState = {
		resources: emptyHand(),
		curse: 'age',
		devCards: [],
		devCardsPlayed: {},
		playedDevThisTurn: false,
	}
	assert(
		canSpendUnderAge(p, BUILD_COST_SIZES.settlement, 'standard'),
		'fresh: 4-card build OK'
	)
	const afterCity: PlayerState = { ...p, cardsSpentThisTurn: 5 }
	assert(
		!canSpendUnderAge(afterCity, BUILD_COST_SIZES.road, 'standard'),
		'spent 5 + road (2) exceeds 6'
	)
	assert(
		canSpendUnderAge(afterCity, 1, 'standard'),
		'spent 5 + 1-card build still OK'
	)
	const noCurse: PlayerState = { ...p, curse: undefined }
	assert(
		canSpendUnderAge(noCurse, 100, 'standard'),
		'no curse → any amount OK'
	)
	equal(AGE_CARD_LIMIT, 6, 'age limit constant')
}

// 5 heads-up / 6 at 3-4 / 7 at a 5-6 player table.
function testAgeSpendGateBySize() {
	equal(ageCardLimitFor('small'), 5, 'small limit')
	equal(ageCardLimitFor('standard'), 6, 'standard limit')
	equal(ageCardLimitFor('expanded'), 7, 'expanded limit')
	const p: PlayerState = {
		resources: emptyHand(),
		curse: 'age',
		devCards: [],
		devCardsPlayed: {},
		playedDevThisTurn: false,
		cardsSpentThisTurn: 5,
	}
	// The same spend + build lands differently at each size.
	assert(
		!canSpendUnderAge(p, 1, 'small'),
		'small: 5 spent is already the cap'
	)
	assert(canSpendUnderAge(p, 1, 'standard'), 'standard: 1 more fits')
	assert(
		!canSpendUnderAge(p, BUILD_COST_SIZES.road, 'standard'),
		'standard: a road (2) does not'
	)
	assert(
		canSpendUnderAge(p, BUILD_COST_SIZES.road, 'expanded'),
		'expanded: a road (2) fits'
	)
	// The description restates the limit, so it has to move with it.
	for (const [size, word] of [
		['small', 'five'],
		['standard', 'six'],
		['expanded', 'seven'],
	] as const) {
		assert(
			curseDescriptionFor('age', size).includes(
				`maximum of ${word} cards`
			),
			`${size} description names the limit`
		)
	}
}

// --- compaction -------------------------------------------------------------

function testCompactionRoadCap() {
	const s = setCurse(baseState(), 0, 'compaction')
	equal(maxRoadsFor('compaction'), 7, 'compaction cap is 7')
	equal(maxRoadsFor(undefined), 15, 'baseline is 15')
	// Pre-place 7 roads for player 0 so canBuildMoreRoads returns false.
	const edges = { ...s.edges }
	const edgeIds = [
		'1A - 2B',
		'1B - 2C',
		'1C - 1D',
		'1D - 2E',
		'1E - 1F',
		'1F - 2G',
		'1G - 2H',
	]
	for (const eid of edgeIds) {
		edges[eid as keyof typeof edges] = {
			occupied: true,
			player: 0,
			placedTurn: 0,
		}
	}
	const capped: GameState = { ...s, edges }
	assert(!canBuildMoreRoads(capped, 0), 'cursed + 7 roads → no more')
	assert(
		!isValidBuildRoadEdge(capped, 0, '1A - 1B'),
		'road validity blocks when capped'
	)
	// Non-cursed player in same state still unblocked.
	const uncursed: GameState = {
		...capped,
		players: capped.players.map((p, i) =>
			i === 0 ? { ...p, curse: undefined } : p
		),
	}
	assert(canBuildMoreRoads(uncursed, 0), 'baseline cap 15 unaffected')
}

// --- decadence --------------------------------------------------------------

function testDecadenceCityCap() {
	const s = setCurse(baseState(), 0, 'decadence')
	equal(maxCitiesFor('decadence'), 2, 'decadence cap is 2')
	const vertices = { ...s.vertices }
	vertices['1B' as keyof typeof vertices] = {
		occupied: true,
		player: 0,
		building: 'city',
		placedTurn: 0,
	}
	vertices['1D' as keyof typeof vertices] = {
		occupied: true,
		player: 0,
		building: 'city',
		placedTurn: 0,
	}
	vertices['1F' as keyof typeof vertices] = {
		occupied: true,
		player: 0,
		building: 'settlement',
		placedTurn: 0,
	}
	const capped: GameState = { ...s, vertices }
	assert(!canBuildMoreCities(capped, 0), 'two cities → blocked')
	assert(
		!isValidBuildCityVertex(capped, 0, '1F'),
		'city build of settlement blocked when at cap'
	)
}

// --- ambition ---------------------------------------------------------------

function testAmbitionVPThreshold() {
	equal(winVPThresholdFor(undefined, 'ambition'), 11, 'ambition threshold')
	equal(winVPThresholdFor(undefined, undefined), 10, 'baseline')
	// Build a state where player 0 (cursed) has exactly 10 VP — not enough.
	const s = setCurse(baseState(), 0, 'ambition')
	// 10 = 5 settlements (5) + Longest Road (+2) + Largest Army (+2) + 1 VP card
	// Easier: hand player 0 ten VP cards to bypass graph setup.
	const players = s.players.map((p, i) =>
		i === 0
			? {
					...p,
					devCards: Array.from({ length: 10 }).map(() => ({
						id: 'victory_point' as const,
						purchasedTurn: -1,
					})),
				}
			: p
	)
	const tied: GameState = { ...s, players }
	equal(findWinner(tied), null, '10 VP under ambition is not enough')
	// Give player 1 (no curse) 10 VP — they win.
	const winnerPlayers = tied.players.map((p, i) =>
		i === 1
			? {
					...p,
					devCards: Array.from({ length: 10 }).map(() => ({
						id: 'victory_point' as const,
						purchasedTurn: -1,
					})),
				}
			: p
	)
	equal(
		findWinner({ ...tied, players: winnerPlayers }),
		1,
		'uncursed 10 VP wins'
	)
}

// --- elitism ----------------------------------------------------------------

function testElitismSettlementCap() {
	equal(maxSettlementsFor('elitism', 0), 3, 'elitism: 3 before first city')
	equal(maxSettlementsFor('elitism', 1), 2, 'elitism: 2 after first city')
	equal(maxSettlementsFor(undefined, 3), 5, 'baseline')
	const s = setCurse(baseState(), 0, 'elitism')
	// 2 settlements + 1 city → max is 2, current is 2, blocked.
	const vertices = { ...s.vertices }
	vertices['1A' as keyof typeof vertices] = {
		occupied: true,
		player: 0,
		building: 'settlement',
		placedTurn: 0,
	}
	vertices['1C' as keyof typeof vertices] = {
		occupied: true,
		player: 0,
		building: 'settlement',
		placedTurn: 0,
	}
	vertices['1E' as keyof typeof vertices] = {
		occupied: true,
		player: 0,
		building: 'city',
		placedTurn: 0,
	}
	const capped: GameState = { ...s, vertices }
	assert(
		!canBuildMoreSettlements(capped, 0),
		'2 settlements + 1 city → cap 2 hit'
	)
}

// --- asceticism -------------------------------------------------------------

function testAsceticismEffectiveCounts() {
	const s = setCurse(baseState(), 0, 'asceticism')
	equal(
		effectiveLongestRoadLength(s, 0, 6),
		4,
		'raw 6 → effective 4 under asceticism'
	)
	equal(effectiveLongestRoadLength(s, 1, 6), 6, 'uncursed player unaffected')
	equal(effectiveLongestRoadLength(s, 0, 1), 0, 'clamps at 0')
	equal(effectiveKnightsPlayed('asceticism', 3), 2, 'knights −1')
	equal(effectiveKnightsPlayed(undefined, 3), 3, 'uncursed unchanged')
	// Largest Army: cursed player with 3 knights (effective 2) doesn't qualify.
	const withKnights: GameState = {
		...s,
		players: s.players.map((p, i) =>
			i === 0 ? { ...p, devCardsPlayed: { knight: 3 } } : p
		),
	}
	equal(
		recomputeLargestArmy(withKnights),
		null,
		'effective 2 knights under threshold'
	)
	// With 4 played: effective 3 → qualifies.
	const ok: GameState = {
		...s,
		players: s.players.map((p, i) =>
			i === 0 ? { ...p, devCardsPlayed: { knight: 4 } } : p
		),
	}
	equal(recomputeLargestArmy(ok), 0, 'effective 3 knights qualifies')
}

// --- nomadism ---------------------------------------------------------------

function testNomadismRoadRequirement() {
	equal(
		winRoadsRequiredFor('nomadism', undefined),
		10,
		'nomadism needs 10 roads'
	)
	equal(
		winRoadsRequiredFor('nomadism', 'explorer'),
		13,
		"nomadism doesn't count the explorer's 3 free roads"
	)
	equal(
		winRoadsRequiredFor(undefined, 'explorer'),
		0,
		'baseline no requirement'
	)
	const s = setCurse(baseState(), 0, 'nomadism')
	// 10 VP (via VP cards) but 0 roads → not enough.
	const players = s.players.map((p, i) =>
		i === 0
			? {
					...p,
					devCards: Array.from({ length: 10 }).map(() => ({
						id: 'victory_point' as const,
						purchasedTurn: -1,
					})),
				}
			: p
	)
	equal(findWinner({ ...s, players }), null, 'no roads → no win')
	// Add 10 roads → wins.
	const edges = { ...s.edges }
	const edgeIds = [
		'1A - 2B',
		'1B - 2C',
		'1C - 1D',
		'1D - 2E',
		'1E - 1F',
		'1F - 2G',
		'1G - 2H',
		'2A - 3A',
		'2B - 3B',
		'2C - 3C',
	]
	for (const eid of edgeIds.slice(0, 9)) {
		edges[eid as keyof typeof edges] = {
			occupied: true,
			player: 0,
			placedTurn: 0,
		}
	}
	equal(
		findWinner({ ...s, players, edges }),
		null,
		'10 VP + 9 roads → no win'
	)
	const withOffboard = players.map((p, i) =>
		i === 0 ? { ...p, offboardRoads: 1 } : p
	)
	equal(
		findWinner({ ...s, players: withOffboard, edges }),
		0,
		'10 VP + 9 board roads + 1 off-board road → wins'
	)
}

// A seat with no legal road spot (here: nothing on the board to connect to)
// can still buy an off-board road toward the count, until the count is met.
function testNomadismOffboardRoad() {
	const hand: ResourceHand = { brick: 1, wood: 1, sheep: 0, wheat: 0, ore: 0 }
	const s0 = setCurse(baseState(), 0, 'nomadism')
	const main: GameState = {
		...s0,
		players: s0.players.map((p, i) =>
			i === 0 ? { ...p, resources: hand } : p
		),
		phase: { kind: 'main', roll: { d1: 3, d2: 4 } as never, trades: [] },
		currentTurn: 0,
	}
	assert(canBuildOffboardRoad(main, 0), 'offered with no spot left')
	const res = applyLocalAction(
		main,
		0,
		{ action: 'build_offboard_road' },
		't'
	)
	assert(!isApplyError(res), 'off-board road applies')
	equal(res.state.players[0].offboardRoads, 1, 'counted')
	equal(res.state.players[0].resources.brick, 0, 'brick paid')
	equal(res.state.players[0].resources.wood, 0, 'wood paid')
	assert(!canBuildOffboardRoad(res.state, 0), 'not without the resources')
	assert(
		!canBuildOffboardRoad(setCurse(main, 0, 'ambition'), 0),
		'nomadism only'
	)
	const met = {
		...main,
		players: main.players.map((p, i) =>
			i === 0 ? { ...p, offboardRoads: 10 } : p
		),
	}
	assert(!canBuildOffboardRoad(met, 0), 'not once the count is met')
}

// --- avarice ----------------------------------------------------------------

function testAvariceFullHandDiscard() {
	const s = setCurse(baseState(), 0, 'avarice')
	const players = s.players.map((p, i) =>
		i === 0
			? {
					...p,
					resources: {
						brick: 4,
						wood: 4,
						sheep: 2,
						wheat: 0,
						ore: 0,
					},
				}
			: {
					...p,
					resources: {
						brick: 5,
						wood: 5,
						sheep: 0,
						wheat: 0,
						ore: 0,
					},
				}
	)
	const req = requiredDiscards(players)
	equal(req[0], 10, 'avarice discards entire 10-card hand')
	equal(req[1], 5, 'baseline discards floor(10/2)=5')

	// Nothing to choose, so the server takes it rather than prompting.
	assert(
		isForcedFullDiscard(players[0].resources, req[0]!),
		'avarice full-hand discard is forced'
	)
	assert(
		!isForcedFullDiscard(players[1].resources, req[1]!),
		'a half discard is a real choice'
	)

	// A shepherd under avarice owes total − sheep, so the sheep make it a
	// choice again (they can be discarded, they just don't count).
	const shepherd = players.map((p, i) =>
		i === 0 ? { ...p, bonus: 'shepherd' as const } : p
	)
	const shepReq = requiredDiscards(shepherd)
	equal(shepReq[0], 8, 'avarice shepherd owes total − sheep')
	assert(
		!isForcedFullDiscard(shepherd[0].resources, shepReq[0]!),
		'avarice shepherd still chooses'
	)
}

// --- power ------------------------------------------------------------------

function testPowerCaps() {
	equal(POWER_HEX_LIMIT, 3, 'power cap per hex')
	equal(POWER_MAX_HEXES, 2, 'at-max hex count')
	const s = setCurse(baseState(), 0, 'power')
	equal(hexPowerForPlayer(s, 0, HEXES[0]), 0, 'empty hex 0 power')
	// Place a city + settlement on non-adjacent corners of hex '1A' = 3 power.
	// adjacentVertices['1A'] goes clockwise; pick indices 0 and 2 so they're
	// not neighbors (Catan distance rule allowed).
	const adj = adjacentVertices['1A']
	const vertices = { ...s.vertices }
	vertices[adj[0] as keyof typeof vertices] = {
		occupied: true,
		player: 0,
		building: 'city',
		placedTurn: 0,
	}
	vertices[adj[2] as keyof typeof vertices] = {
		occupied: true,
		player: 0,
		building: 'settlement',
		placedTurn: 0,
	}
	const loaded: GameState = { ...s, vertices }
	equal(hexPowerForPlayer(loaded, 0, '1A'), 3, 'city(2) + settlement(1) = 3')
	equal(countHexesAtMaxPower(loaded, 0), 1, 'exactly one hex at 3 power')
	// A new settlement adjacent to '1A' would push it over 3.
	assert(
		!canPlaceUnderPower(loaded, 0, adj[4]),
		'placing on a 3rd corner of 1A exceeds 3 pips'
	)
	// A haunt ghost in the settlement's place counts 0, leaving room.
	const hauntedVertices = { ...vertices }
	delete hauntedVertices[adj[2] as keyof typeof hauntedVertices]
	const haunted: GameState = {
		...s,
		vertices: hauntedVertices,
		players: s.players.map((p, i) =>
			i === 0 ? { ...p, ghosts: [adj[2]] } : p
		),
	}
	equal(hexPowerForPlayer(haunted, 0, '1A'), 2, 'city(2) + ghost(0) = 2')
	assert(
		canPlaceUnderPower(haunted, 0, adj[4]),
		'a ghost does not fill the cap'
	)
}

// --- youth ------------------------------------------------------------------

function testYouthTouchedSet() {
	const s = setCurse(baseState(), 0, 'youth')
	equal(touchedResources(s, 0).size, 0, 'empty board, no touched resources')
	// Place a settlement adjacent to a producing hex.
	const firstProducing = HEXES.find((h) => s.hexes[h].resource !== null)!
	const firstVertex = adjacentVertices[firstProducing][0]
	const vertices = { ...s.vertices }
	vertices[firstVertex as keyof typeof vertices] = {
		occupied: true,
		player: 0,
		building: 'settlement',
		placedTurn: 0,
	}
	const loaded: GameState = { ...s, vertices }
	assert(
		touchedResources(loaded, 0).size >= 1,
		'at least one resource touched after settlement'
	)
	// settlementKeepsYouthOK short-circuits for non-cursed players.
	const uncursed: GameState = {
		...loaded,
		players: loaded.players.map((p, i) =>
			i === 0 ? { ...p, curse: undefined } : p
		),
	}
	assert(
		settlementKeepsYouthOK(uncursed, 0, firstVertex),
		'uncursed player never youth-blocked'
	)
}

// --- provinciality ----------------------------------------------------------

function testProvincialityBankOption() {
	const s = setCurse(playerState(5, 'expanded'), 0, 'provinciality')
	const opts = availableBankOptions(s, 0)
	equal(opts.length, 1, 'provinciality gives one option')
	equal(opts[0], '5:1', 'that option is 5:1')
	equal(ratioOf('5:1'), 5, '5:1 ratio')
	equal(bankSurchargeFor(s, 0), 0, 'no surcharge at 5-6 players')
}

// Up to 4 players the curse is a +1 surcharge with ports still usable; at a
// 5-6 player table ports close and the bank goes to 5:1.
function testProvincialityBySize() {
	const give = (h: Partial<ResourceHand>): ResourceHand => ({
		...emptyHand(),
		...h,
	})

	// --- small: ports stay, every ratio costs one more
	const small = setCurse(playerState(2), 0, 'provinciality')
	equal(bankSurchargeFor(small, 0), 1, 'small: +1 surcharge')
	const smallOpts = availableBankOptions(small, 0)
	assert(smallOpts.includes('4:1'), 'small: the option list is not collapsed')
	assert(!smallOpts.includes('5:1'), 'small: 5:1 is not how it is expressed')
	equal(
		effectiveBankRatioFor('4:1', give({ wheat: 5 }), null, 1),
		5,
		'small: bank 4:1 charges 5'
	)
	equal(
		effectiveBankRatioFor('2:1-wheat', give({ wheat: 3 }), null, 1),
		3,
		'small: a 2:1 port charges 3'
	)
	assert(
		isValidBankTradeShape(
			give({ wheat: 5 }),
			give({ brick: 1 }),
			'4:1',
			null,
			false,
			1
		),
		'small: 5 wheat buys 1'
	)
	assert(
		!isValidBankTradeShape(
			give({ wheat: 4 }),
			give({ brick: 1 }),
			'4:1',
			null,
			false,
			1
		),
		'small: 4 wheat no longer does'
	)
	// Surcharge then specialist discount cancel out, back to the base rate.
	equal(
		effectiveBankRatioFor('4:1', give({ wheat: 4 }), 'wheat', 1),
		4,
		'small: surcharged specialist pays the base rate'
	)

	// --- standard: the same surcharge as heads-up
	const mid = setCurse(playerState(4), 0, 'provinciality')
	equal(bankSurchargeFor(mid, 0), 1, 'standard: +1 surcharge')
	assert(
		availableBankOptions(mid, 0).includes('4:1'),
		'standard: the option list is not collapsed'
	)

	// --- expanded: ports closed, flat 5:1
	const big = setCurse(playerState(5, 'expanded'), 0, 'provinciality')
	const bigOpts = availableBankOptions(big, 0)
	equal(bigOpts.length, 1, 'expanded: one option')
	equal(bigOpts[0], '5:1', 'expanded: that option is 5:1')
	equal(bankSurchargeFor(big, 0), 0, 'expanded: nothing to surcharge')

	// --- uncursed players are untouched at every size
	for (const st of [small, mid, big]) {
		assert(
			availableBankOptions(st, 1).includes('4:1'),
			'uncursed player keeps the bank'
		)
		equal(bankSurchargeFor(st, 1), 0, 'uncursed player pays no surcharge')
	}
}

// --- curseOf helper ---------------------------------------------------------

function testCurseOfSparse() {
	const s = baseState()
	equal(curseOf(s, 0), undefined, 'no curse on base player')
	equal(
		curseOf(setCurse(s, 0, 'avarice'), 0),
		'avarice',
		'assigned curse returned'
	)
}

// --- game size --------------------------------------------------------------
//
// The curse variant table ships empty. These assert the mechanism around it:
// valid keys, description fallback, and availability defaulting to dealable.
// Per-curse tuning gets its own assertions as each curse is retuned.

function testCurseSizeVariantTable() {
	for (const [id, bySize] of Object.entries(CURSE_SIZE_VARIANTS)) {
		assert(curseById(id), `variant for unknown curse ${id}`)
		for (const [size, variant] of Object.entries(bySize ?? {})) {
			assert(
				(GAME_SIZES as readonly string[]).includes(size),
				`${id}: unknown size ${size}`
			)
			assert(
				Object.keys(variant).length > 0,
				`${id}/${size}: empty variant`
			)
		}
	}
}

function testCurseSizeDescriptions() {
	for (const c of CURSE_POOL) {
		for (const size of GAME_SIZES) {
			const declared = CURSE_SIZE_VARIANTS[c.id]?.[size]?.description
			equal(
				curseDescriptionFor(c.id, size),
				declared ?? c.description,
				`${c.id}/${size} description`
			)
			// Same reference either way, so `equal`'s identity check suffices.
			equal(
				curseClarificationsFor(c.id, size),
				CURSE_SIZE_VARIANTS[c.id]?.[size]?.clarifications ??
					c.clarifications,
				`${c.id}/${size} clarifications`
			)
			equal(
				isCurseAvailableAt(c.id, size),
				CURSE_SIZE_VARIANTS[c.id]?.[size]?.available !== false,
				`${c.id}/${size} availability`
			)
		}
	}
}

// The voluntary discard is shared by avarice and age with identical rules, so
// the same battery runs for each curse.
function testVoluntaryDiscard() {
	for (const curse of ['avarice', 'age'] as const) {
		runVoluntaryDiscardFor(curse)
	}

	// A curse without the affordance is rejected, whatever the phase.
	const hand: ResourceHand = { brick: 3, wood: 0, sheep: 0, wheat: 0, ore: 0 }
	const other: GameState = {
		...setCurse(baseState(), 1, 'compaction'),
		players: setCurse(baseState(), 1, 'compaction').players.map((p, i) =>
			i === 1 ? { ...p, resources: hand } : p
		),
		phase: { kind: 'main', roll: { d1: 3, d2: 4 } as never, trades: [] },
		currentTurn: 0,
	}
	assert(
		isApplyError(
			applyLocalAction(
				other,
				1,
				{
					action: 'voluntary_discard',
					discard: { ...emptyHand(), brick: 2 },
				},
				't'
			)
		),
		'a non-voluntary curse may not discard'
	)
}

function runVoluntaryDiscardFor(curse: 'avarice' | 'age') {
	const hand: ResourceHand = { brick: 3, wood: 2, sheep: 0, wheat: 1, ore: 0 }
	const withHand = (st: GameState, idx: number): GameState => ({
		...st,
		players: st.players.map((p, i) =>
			i === idx ? { ...p, resources: hand } : p
		),
	})
	// Seat 1 cursed while seat 0 holds the turn: there is no turn gate.
	const main: GameState = {
		...withHand(setCurse(baseState(), 1, curse), 1),
		phase: {
			kind: 'main',
			roll: { d1: 3, d2: 4 } as never,
			trades: [],
		},
		currentTurn: 0,
	}
	const two = { ...emptyHand(), brick: 2 }
	const res = applyLocalAction(
		main,
		1,
		{ action: 'voluntary_discard', discard: two },
		't'
	)
	assert(!isApplyError(res), `off-turn ${curse} discard applies`)
	equal(res.state.players[1].resources.brick, 1, `${curse}: brick deducted`)
	equal(res.state.phase, main.phase, `${curse}: phase untouched`)
	equal(res.state.currentTurn, 0, `${curse}: turn untouched`)
	// Discarding is not spending: age's per-turn spend cap is untouched.
	equal(
		res.state.players[1].cardsSpentThisTurn ?? 0,
		0,
		`${curse}: spend count untouched`
	)
	equal(
		(res.events[0] as { kind: string; count: number }).kind,
		'voluntary_discarded',
		`${curse}: event kind`
	)
	equal(
		(res.events[0] as { kind: string; count: number }).count,
		2,
		`${curse}: event carries count`
	)

	const one = { ...emptyHand(), brick: 1 }
	assert(
		isApplyError(
			applyLocalAction(
				main,
				1,
				{ action: 'voluntary_discard', discard: one },
				't'
			)
		),
		`${curse}: one card is under the minimum`
	)
	assert(
		isApplyError(
			applyLocalAction(
				main,
				1,
				{
					action: 'voluntary_discard',
					discard: { ...emptyHand(), sheep: 2 },
				},
				't'
			)
		),
		`${curse}: can't discard cards you don't hold`
	)
	assert(
		isApplyError(
			applyLocalAction(
				withHand(main, 0),
				0,
				{ action: 'voluntary_discard', discard: two },
				't'
			)
		),
		`${curse}: uncursed seat may not`
	)
	assert(
		!isApplyError(
			applyLocalAction(
				main,
				1,
				{ action: 'voluntary_discard', discard: hand },
				't'
			)
		),
		`${curse}: whole hand is allowed`
	)

	for (const kind of ['discard', 'steal'] as const) {
		const blockedPhase = {
			...main,
			phase: { kind, resume: { kind: 'roll' } } as never,
		}
		assert(
			voluntaryDiscardBlocked(blockedPhase, 1) !== null,
			`${curse}: blocked during ${kind}`
		)
	}
	assert(
		voluntaryDiscardBlocked({ ...main, phase: { kind: 'roll' } }, 1) ===
			null,
		`${curse}: allowed during roll`
	)
}

// --- runner -----------------------------------------------------------------

const tests: [string, () => void][] = [
	['age spend gate', testAgeSpendGate],
	['age spend gate by size', testAgeSpendGateBySize],
	['compaction road cap', testCompactionRoadCap],
	['decadence city cap', testDecadenceCityCap],
	['ambition vp threshold', testAmbitionVPThreshold],
	['elitism settlement cap', testElitismSettlementCap],
	['asceticism effective counts', testAsceticismEffectiveCounts],
	['nomadism road requirement', testNomadismRoadRequirement],
	['nomadism off-board road', testNomadismOffboardRoad],
	['avarice full hand discard', testAvariceFullHandDiscard],
	['voluntary discard (avarice + age)', testVoluntaryDiscard],
	['power pip caps', testPowerCaps],
	['youth touched set', testYouthTouchedSet],
	['provinciality 5:1', testProvincialityBankOption],
	['provinciality by size', testProvincialityBySize],
	['curseOf sparse', testCurseOfSparse],
	['size: variant table shape', testCurseSizeVariantTable],
	['size: descriptions + availability', testCurseSizeDescriptions],
]
for (const [name, fn] of tests) {
	fn()
	console.log(`  ok  ${name}`)
}
console.log(`OK: ${tests.length} curse tests passed.`)
