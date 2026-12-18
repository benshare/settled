// game-service: single edge function for every write to the games subsystem.
// Dispatches on body.action. Authenticates the caller via their JWT, then
// mutates via the service-role admin client (bypassing RLS).
//
// Actions:
//   - respond: update a game_request's invited[] entry; on full acceptance,
//     insert both the games row (status='placement', shuffled player_order)
//     and the game_states row (generated standard board, blank placements,
//     zeroed hands, initial-placement phase), and delete the request.
//   - place_start: place a whole initial-placement turn at once — one
//     settlement+road pair, or two for the seat that places both settlements
//     back-to-back. Each pair is validated against the previous one applied.
//     Grants starting resources on the second settlement, which for that
//     back-to-back seat means the pair it submitted last: the client orders
//     the pairs by which settlement the player nominated as their second.
//     Advances the snake-order turn; on the final road, transitions the game
//     to status='active' / phase='roll' (or 'post_placement').
//   - roll: during phase='roll', rolls 2d6. On a non-7, distributes resources
//     to every settlement/city adjacent to a matching hex (except the hex the
//     robber sits on), transitions to phase='main'. On a 7, transitions to
//     phase='discard' (if any hand >7) or directly to phase='move_robber'.
//   - end_turn: during phase='main', clears lastRoll, transitions phase to
//     'roll', and advances current_turn to the next player (wrap-around).
//   - build_road / build_settlement / build_city: during phase='main' and on
//     the caller's turn, validates the spot + resources, deducts cost, and
//     writes the piece. No victory check in this pass.
//   - discard: during phase='discard' and for any player that still owes a
//     discard, validates the submitted selection sums to the required count
//     and every resource is available, then deducts. When the last pending
//     discard is submitted, transitions to phase='move_robber'.
//   - move_robber: during phase='move_robber' and on the caller's turn,
//     validates the target hex (must be different from current), writes
//     state.robber, computes steal candidates. One candidate is stolen from
//     automatically; with 2+, an optional `victim` steals in the same write
//     (the client's one-confirm path), else it transitions to phase='steal'.
//   - steal: during phase='steal' and on the caller's turn, picks a random
//     resource from the chosen victim (must be in phase.candidates), moves
//     one card, transitions to phase='main'.
//   - propose_trade / accept_trade / cancel_trade: up to MAX_OPEN_TRADES open
//     offers at once, all proposed by the current main-phase player. Accept
//     executes one (and auto-cancels any the proposer can no longer afford);
//     cancel drops one; end_turn clears them all.
//
// The board/resource/number constants below are duplicated from lib/catan
// because the Supabase functions directory lives outside the TS project and
// imports up-tree aren't reliable under the Deno bundler. Raw data lives in
// adjacentVertices (+ EDGES); the other adjacency maps are derived by the
// same IIFE pattern used in lib/catan/board.ts.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts'
import {
	createClient,
	SupabaseClient,
} from 'https://esm.sh/@supabase/supabase-js@2'
import { sendNotifications, type NotifyTarget } from '../_notify/index.ts'
import { withGameLock } from '../_shared/gameLock.ts'
import { pendingSeats } from '../_shared/phase.ts'

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void }

type InvitedEntry = {
	user: string
	status: 'pending' | 'accepted' | 'rejected'
}

type ProposeGameBody = {
	action: 'propose_game'
	invited_user_ids: unknown
	config: unknown
}
type RespondBody = { action: 'respond'; request_id: string; accept: boolean }
type CancelRequestBody = { action: 'cancel_request'; request_id: string }
type PickBonusBody = {
	action: 'pick_bonus'
	game_id: string
	bonus: string
	// Omitted when the hand holds a single curse (nothing to choose), and by
	// clients that predate curse selection.
	curse?: string
}
// A whole placement turn in one submission: one settlement+road pair, or two
// for the seat that places both of its settlements back-to-back. The pieces
// are chosen locally and sent together — there is no per-piece action.
type PlaceStartBody = {
	action: 'place_start'
	game_id: string
	placements: unknown
}
// `total` is the admin-testing roll override — honoured only for a seat whose
// player row carries `dev: true`. Absent on every normal roll.
type RollBody = { action: 'roll'; game_id: string; total?: unknown }
// `which` picks between the gambler's two pending rolls at a 5-6 player
// table (0 = the first pair, 1 = the alternate). Ignored otherwise.
type ConfirmRollBody = {
	action: 'confirm_roll'
	game_id: string
	which?: 0 | 1
}
type RerollDiceBody = { action: 'reroll_dice'; game_id: string }
type EndTurnBody = {
	action: 'end_turn'
	game_id: string
	// Set by clients that re-queue a reclaimed batch on undo; older ones would
	// lose those moves, so only they opt in to folding it into the snapshot.
	with_batch?: unknown
}
type UndoEndTurnBody = { action: 'undo_end_turn'; game_id: string }
type HonkBody = { action: 'honk'; game_id: string }
type SendMessageBody = {
	action: 'send_message'
	game_id: string
	body: string
	// The message this one replies to; must be in the same game.
	reply_to?: string | null
}
// Add (`on`) or remove one emoji reaction of the caller's on a message.
type ReactMessageBody = {
	action: 'react_message'
	game_id: string
	message_id: string
	emoji: string
	on: boolean
}
type EndSpecialBuildBody = { action: 'end_special_build'; game_id: string }
// One setter per flag rather than four verbs: submitting and withdrawing share
// every guard and differ only in which way the array moves, and an idempotent
// setter can't get out of step with a client that fires twice.
type SetForfeitBody = { action: 'set_forfeit'; game_id: string; on: boolean }
type SetEndVoteBody = { action: 'set_end_vote'; game_id: string; on: boolean }
// "I'm back": the caller leaves `games.timed_out`. See handleClearTimeout.
type ClearTimeoutBody = { action: 'clear_timeout'; game_id: string }
type BuildRoadBody = {
	action: 'build_road'
	game_id: string
	edge: string
	use_bricklayer?: boolean
	// Smith: units of the cost's brick/ore component paid in the other.
	smith_swap?: number
}
type BuildSettlementBody = {
	action: 'build_settlement'
	game_id: string
	vertex: string
	use_bricklayer?: boolean
	smith_swap?: number
}
type BuildCityBody = {
	action: 'build_city'
	game_id: string
	vertex: string
	use_bricklayer?: boolean
	// Metropolitan: replace N wheat in the cost with N ore (one-directional;
	// 0..2). Mutually exclusive with use_bricklayer (both bonuses can't be
	// held simultaneously).
	swap_wheat_to_ore?: number
	smith_swap?: number
}
type DiscardBody = {
	action: 'discard'
	game_id: string
	discard: ResourceHand
}
// `victim` lets the client choose the steal up front, so hex + victim land as
// one atomic write. Optional: without it (timeout sweep, older clients) a 2+
// candidate move still enters the `steal` phase.
type MoveRobberBody = {
	action: 'move_robber'
	game_id: string
	hex: string
	victim?: number
}
type StealBody = { action: 'steal'; game_id: string; victim: number }
type ProposeTradeBody = {
	action: 'propose_trade'
	game_id: string
	give: ResourceHand
	receive: ResourceHand
	to: number[]
}
type AcceptTradeBody = {
	action: 'accept_trade'
	game_id: string
	offer_id: string
}
type CancelTradeBody = {
	action: 'cancel_trade'
	game_id: string
	offer_id: string
}
type RejectTradeBody = {
	action: 'reject_trade'
	game_id: string
	offer_id: string
}
type ConfirmTradeBody = {
	action: 'confirm_trade'
	game_id: string
	offer_id: string
	// Index of the accepter the proposer chooses to trade with.
	with: number
}
type BankTradeBody = {
	action: 'bank_trade'
	game_id: string
	give: unknown
	receive: unknown
	// Legacy only. Current clients fold the merchant's 1:1 extras straight
	// into give/receive; a client on an older bundle still sends them apart,
	// and `handleBankTrade` merges them back before validating.
	merchant?: {
		resource: unknown
		count: unknown
		take: unknown
	} | null
}
type BuyDevCardBody = {
	action: 'buy_dev_card'
	game_id: string
	use_bricklayer?: boolean
	scout_swap?: { from: unknown; to: unknown } | null
	smith_swap?: number
}
type PlayDevCardBody = {
	action: 'play_dev_card'
	game_id: string
	id: unknown
	payload?: unknown
}
type SetSpecialistResourceBody = {
	action: 'set_specialist_resource'
	game_id: string
	resource: unknown
}
type BuyCarpenterVPBody = {
	action: 'buy_carpenter_vp'
	game_id: string
}
type TapKnightBody = {
	action: 'tap_knight'
	game_id: string
	r1: unknown
	r2: unknown
}
type BuildSuperCityBody = {
	action: 'build_super_city'
	game_id: string
	vertex: string
	swap_wheat_to_ore?: number
}
type LiquidateBody = {
	action: 'liquidate'
	game_id: string
	target: unknown
}
type PlaceExplorerRoadBody = {
	action: 'place_explorer_road'
	game_id: string
	edge: string
}
type RitualRollBody = {
	action: 'ritual_roll'
	game_id: string
	discard: unknown
	total: unknown
}
type ShepherdSwapBody = {
	action: 'shepherd_swap'
	game_id: string
	take: unknown
}
type ClaimCurioBody = {
	action: 'claim_curio'
	game_id: string
	take: unknown
}
type MoveForgerTokenBody = {
	action: 'move_forger_token'
	game_id: string
	hex: string
}
type PickForgerTargetBody = {
	action: 'pick_forger_target'
	game_id: string
	target: unknown
}
type ConfirmScoutCardBody = {
	action: 'confirm_scout_card'
	game_id: string
	index: unknown
}
type BuildFenceBody = {
	action: 'build_fence'
	game_id: string
	edge: string
}
type SetHauntSpotsBody = {
	action: 'set_haunt_spots'
	game_id: string
	spots: unknown
}
type InvestBody = {
	action: 'invest'
	game_id: string
	resource: unknown
}
type CastMagicBody = {
	action: 'cast_magic'
	game_id: string
	target: unknown
	discard: unknown
}
type SkipMagicBody = {
	action: 'skip_magic'
	game_id: string
}
type DeclareZealotBody = {
	action: 'declare_zealot'
	game_id: string
	parity: unknown
}
type MonkKeepBody = {
	action: 'monk_keep'
	game_id: string
	keep: unknown
}
type SlotBuildChoiceBody = {
	action: 'slot_build_choice'
	game_id: string
	item: unknown
	edge?: string
	vertex?: string
}
type VoluntaryDiscardBody = {
	// Legacy `avarice_discard` is still accepted off the wire (older clients,
	// queued drafts) and routed to the same handler.
	action: 'voluntary_discard' | 'avarice_discard'
	game_id: string
	discard: unknown
}
// A client's whole local queue. `actions` is unvalidated — every entry goes
// through `parseLocalAction` before it reaches a reducer.
type BatchBody = {
	action: 'batch'
	game_id: string
	actions: unknown
	// Optional so a client predating it keeps working; without one a resent
	// batch is applied again.
	batch_id?: unknown
}
// The one action with no user behind it and no game_id: the cron sweep. See
// handleRunTimeouts.
type RunTimeoutsBody = { action: 'run_timeouts' }
// No fields: the subject is always the caller. See handleDeleteAccount.
type DeleteAccountBody = { action: 'delete_account' }
type Body =
	| HonkBody
	| SendMessageBody
	| ReactMessageBody
	| ProposeGameBody
	| RespondBody
	| CancelRequestBody
	| PickBonusBody
	| PlaceStartBody
	| RollBody
	| ConfirmRollBody
	| RerollDiceBody
	| EndTurnBody
	| UndoEndTurnBody
	| EndSpecialBuildBody
	| BuildRoadBody
	| BuildSettlementBody
	| BuildCityBody
	| DiscardBody
	| MoveRobberBody
	| StealBody
	| ProposeTradeBody
	| AcceptTradeBody
	| CancelTradeBody
	| RejectTradeBody
	| ConfirmTradeBody
	| BankTradeBody
	| BuyDevCardBody
	| PlayDevCardBody
	| SetSpecialistResourceBody
	| BuyCarpenterVPBody
	| TapKnightBody
	| BuildSuperCityBody
	| LiquidateBody
	| PlaceExplorerRoadBody
	| RitualRollBody
	| ShepherdSwapBody
	| ClaimCurioBody
	| MoveForgerTokenBody
	| PickForgerTargetBody
	| ConfirmScoutCardBody
	| BuildFenceBody
	| SetHauntSpotsBody
	| InvestBody
	| CastMagicBody
	| SkipMagicBody
	| DeclareZealotBody
	| MonkKeepBody
	| SlotBuildChoiceBody
	| VoluntaryDiscardBody
	| BatchBody
	| RunTimeoutsBody
	| SetForfeitBody
	| ClearTimeoutBody
	| SetEndVoteBody
	| DeleteAccountBody

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!

const CORS_HEADERS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Headers':
		'authorization, x-client-info, apikey, content-type',
	'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...CORS_HEADERS },
	})
}

function err(status: number, message: string) {
	return json({ ok: false, error: message }, status)
}

function adminClient(): SupabaseClient {
	return createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
		auth: { persistSession: false },
	})
}

async function callerUserId(req: Request): Promise<string | null> {
	const authHeader = req.headers.get('Authorization')
	if (!authHeader) return null
	const token = authHeader.replace(/^Bearer\s+/i, '').trim()
	if (!token) return null
	const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
		headers: {
			Authorization: `Bearer ${token}`,
			apikey: ANON_KEY,
		},
	})
	if (!res.ok) return null
	const user = (await res.json()) as { id?: string }
	return user.id ?? null
}

function shuffle<T>(xs: readonly T[]): T[] {
	const a = [...xs]
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1))
		;[a[i], a[j]] = [a[j], a[i]]
	}
	return a
}

// --- Catan constants (duplicated from lib/catan) ---------------------------

const HEXES = [
	'1A',
	'1B',
	'1C',
	'2A',
	'2B',
	'2C',
	'2D',
	'3A',
	'3B',
	'3C',
	'3D',
	'3E',
	'4A',
	'4B',
	'4C',
	'4D',
	'5A',
	'5B',
	'5C',
] as const
type Hex = string

const VERTICES = [
	'1A',
	'1B',
	'1C',
	'1D',
	'1E',
	'1F',
	'1G',
	'2A',
	'2B',
	'2C',
	'2D',
	'2E',
	'2F',
	'2G',
	'2H',
	'2I',
	'3A',
	'3B',
	'3C',
	'3D',
	'3E',
	'3F',
	'3G',
	'3H',
	'3I',
	'3J',
	'3K',
	'4A',
	'4B',
	'4C',
	'4D',
	'4E',
	'4F',
	'4G',
	'4H',
	'4I',
	'4J',
	'4K',
	'5A',
	'5B',
	'5C',
	'5D',
	'5E',
	'5F',
	'5G',
	'5H',
	'5I',
	'6A',
	'6B',
	'6C',
	'6D',
	'6E',
	'6F',
	'6G',
] as const
type Vertex = string

const EDGES = [
	'1A - 1B',
	'1A - 2B',
	'1B - 1C',
	'1C - 1D',
	'1C - 2D',
	'1D - 1E',
	'1E - 1F',
	'1E - 2F',
	'1F - 1G',
	'1G - 2H',
	'2A - 2B',
	'2A - 3B',
	'2B - 2C',
	'2C - 2D',
	'2C - 3D',
	'2D - 2E',
	'2E - 2F',
	'2E - 3F',
	'2F - 2G',
	'2G - 2H',
	'2G - 3H',
	'2H - 2I',
	'2I - 3J',
	'3A - 3B',
	'3A - 4A',
	'3B - 3C',
	'3C - 3D',
	'3C - 4C',
	'3D - 3E',
	'3E - 3F',
	'3E - 4E',
	'3F - 3G',
	'3G - 3H',
	'3G - 4G',
	'3H - 3I',
	'3I - 3J',
	'3I - 4I',
	'3J - 3K',
	'3K - 4K',
	'4A - 4B',
	'4B - 4C',
	'4B - 5A',
	'4C - 4D',
	'4D - 4E',
	'4D - 5C',
	'4E - 4F',
	'4F - 4G',
	'4F - 5E',
	'4G - 4H',
	'4H - 4I',
	'4H - 5G',
	'4I - 4J',
	'4J - 4K',
	'4J - 5I',
	'5A - 5B',
	'5B - 5C',
	'5B - 6A',
	'5C - 5D',
	'5D - 5E',
	'5D - 6C',
	'5E - 5F',
	'5F - 5G',
	'5F - 6E',
	'5G - 5H',
	'5H - 5I',
	'5H - 6G',
	'6A - 6B',
	'6B - 6C',
	'6C - 6D',
	'6D - 6E',
	'6E - 6F',
	'6F - 6G',
] as const
type Edge = string

type Resource = 'brick' | 'wood' | 'sheep' | 'wheat' | 'ore'

const RESOURCES: readonly Resource[] = [
	'brick',
	'wood',
	'sheep',
	'wheat',
	'ore',
]

const STANDARD_RESOURCE_COUNTS: Record<Resource, number> = {
	brick: 3,
	wood: 4,
	sheep: 4,
	wheat: 4,
	ore: 3,
}

const STANDARD_NUMBERS = [
	2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 9, 9, 10, 10, 11, 11, 12,
] as const

// Fixed token order for the 'spiral' number layout — mirror of lib/catan/board.
// Authentic Catan A-R order.
const STANDARD_SPIRAL_SEQUENCE = [
	5, 2, 6, 3, 8, 10, 9, 12, 11, 4, 8, 10, 9, 5, 6, 3, 11, 4,
] as const

type HexData = { resource: null } | { resource: Resource; number: number }

// Each hex's 6 corner vertices in clockwise order. Hand-authored; everything
// else below derives from this + EDGES. Source of truth is lib/catan/board.ts.
const adjacentVertices: Record<Hex, readonly Vertex[]> = {
	'1A': ['1B', '1C', '2D', '2C', '2B', '1A'],
	'1B': ['1D', '1E', '2F', '2E', '2D', '1C'],
	'1C': ['1F', '1G', '2H', '2G', '2F', '1E'],
	'2A': ['2B', '2C', '3D', '3C', '3B', '2A'],
	'2B': ['2D', '2E', '3F', '3E', '3D', '2C'],
	'2C': ['2F', '2G', '3H', '3G', '3F', '2E'],
	'2D': ['2H', '2I', '3J', '3I', '3H', '2G'],
	'3A': ['3B', '3C', '4C', '4B', '4A', '3A'],
	'3B': ['3D', '3E', '4E', '4D', '4C', '3C'],
	'3C': ['3F', '3G', '4G', '4F', '4E', '3E'],
	'3D': ['3H', '3I', '4I', '4H', '4G', '3G'],
	'3E': ['3J', '3K', '4K', '4J', '4I', '3I'],
	'4A': ['4C', '4D', '5C', '5B', '5A', '4B'],
	'4B': ['4E', '4F', '5E', '5D', '5C', '4D'],
	'4C': ['4G', '4H', '5G', '5F', '5E', '4F'],
	'4D': ['4I', '4J', '5I', '5H', '5G', '4H'],
	'5A': ['5C', '5D', '6C', '6B', '6A', '5B'],
	'5B': ['5E', '5F', '6E', '6D', '6C', '5D'],
	'5C': ['5G', '5H', '6G', '6F', '6E', '5F'],
}

function edgeEndpoints(e: Edge): [Vertex, Vertex] {
	const [a, b] = e.split(' - ') as [Vertex, Vertex]
	return [a, b]
}

function deriveAdjacentHexes(
	hexes: readonly Hex[],
	vertices: readonly Vertex[],
	adjVerts: Record<Hex, readonly Vertex[]>
): Record<Vertex, readonly Hex[]> {
	const out: Record<Vertex, Hex[]> = Object.fromEntries(
		vertices.map((v) => [v, [] as Hex[]])
	)
	for (const h of hexes) for (const v of adjVerts[h]) out[v].push(h)
	return out
}

function deriveNeighborVertices(
	vertices: readonly Vertex[],
	edges: readonly Edge[]
): Record<Vertex, readonly Vertex[]> {
	const out: Record<Vertex, Vertex[]> = Object.fromEntries(
		vertices.map((v) => [v, [] as Vertex[]])
	)
	for (const e of edges) {
		const [a, b] = edgeEndpoints(e)
		out[a].push(b)
		out[b].push(a)
	}
	return out
}

function deriveAdjacentEdges(
	vertices: readonly Vertex[],
	edges: readonly Edge[]
): Record<Vertex, readonly Edge[]> {
	const out: Record<Vertex, Edge[]> = Object.fromEntries(
		vertices.map((v) => [v, [] as Edge[]])
	)
	for (const e of edges) {
		const [a, b] = edgeEndpoints(e)
		out[a].push(e)
		out[b].push(e)
	}
	return out
}

// --- Game state shapes (duplicated from lib/catan/types) -------------------

type VertexBuilding = 'settlement' | 'city' | 'super_city' | 'obelisk'

type VertexState =
	| { occupied: false }
	| {
			occupied: true
			player: number
			building: VertexBuilding
			placedTurn: number
	  }

type EdgeState =
	{ occupied: false } | { occupied: true; player: number; placedTurn: number }

type ResourceHand = Record<Resource, number>

type DevCardId =
	'knight' | 'victory_point' | 'road_building' | 'year_of_plenty' | 'monopoly'

type DevCardEntry = { id: DevCardId; purchasedTurn: number }

type PlayerState = {
	resources: ResourceHand
	bonus?: BonusId
	curse?: CurseId
	devCards: DevCardEntry[]
	devCardsPlayed: Partial<Record<DevCardId, number>>
	playedDevThisTurn: boolean
	// Cards paid into traditional builds this turn (road/settlement/city/dev
	// card buy). Used by the `age` curse. Reset on end_turn for the outgoing
	// active player. Sparse — only written for cursed players.
	cardsSpentThisTurn?: number
	// The last queued batch this seat committed (see lib/catan/types.ts).
	lastBatchId?: string
	// Curse of Nomadism: roads bought with no legal spot left (see
	// lib/catan/types.ts).
	offboardRoads?: number
	// Bonus-specific sparse fields (see lib/catan/types.ts).
	specialistResource?: Resource
	rerolledThisTurn?: boolean
	boughtCarpenterVPThisTurn?: boolean
	carpenterVP?: number
	tappedKnights?: number
	// Set 2.
	ritualWasUsedThisTurn?: boolean
	shepherdUsedThisTurn?: boolean
	shepherdPending?: [Resource, Resource]
	// curio_collector: curio cards owed, accumulated across turns (3 × cards
	// gained per 2/12), picked on the collector's own next roll resolution.
	// NOT cleared on end_turn — designed to cross turns.
	curioOwed?: number
	forgerToken?: Hex
	forgerMovedThisTurn?: boolean
	// forger: copied cards owed, deferred to the forger's own next roll→main
	// exit (applyForgerPayout) so they land at the start of their turn. Crosses
	// turns; legacy hands with no field read as empty.
	forgerOwed?: ResourceHand
	// Set 3.
	// Round in which the magician last cast; only consulted where the bonus
	// has a cooldown, which no size declares today.
	lastMagicRound?: number
	investments?: Partial<Record<Resource, number>>
	hauntSpots?: Vertex[]
	// TEMPORARY (revert once every game started before 2026-12-05 has ended):
	// set by hand on the haunt seat of games in flight when haunt switched to
	// "another player's build only", so those games keep the old any-builder
	// rule. Read only by resolveHauntGhosts.
	hauntLegacyAnyBuilder?: true
	// Spawned haunt ghosts — off `vertices` so they can share a corner and
	// never block anything. Read through producersAt.
	ghosts?: Vertex[]
	// Set 4 zealot: declared even/odd parity (post_placement).
	zealotParity?: 'even' | 'odd'
	// Set 4 monk: no-purchase window open + the set-aside production copies.
	monkCollecting?: boolean
	monkCopies?: ResourceHand
	// Set 4 slot_jockey: 7-counter (resets to 0 on jackpot at 3).
	slotCounter?: number
	// Set 4 monk: any purchase this turn (clears on end_turn).
	builtThisTurn?: boolean
	// Admin testing flag, set by hand in the row. Lets this seat name its own
	// dice total on `roll` (see handleRoll).
	dev?: boolean
}

type DieFace = 1 | 2 | 3 | 4 | 5 | 6
type DiceRoll = { a: DieFace; b: DieFace }

type TradeOffer = {
	id: string
	from: number
	to: number[]
	give: ResourceHand
	receive: ResourceHand
	createdAt: string
	rejectedBy?: number[]
	// Confirm mode: addressees who accepted and await the proposer's
	// confirmation. Empty/absent in automatic mode.
	acceptedBy?: number[]
}

type PortKind = '3:1' | Resource
type Port = { edge: Edge; kind: PortKind }

// Canonical 9 port slots (matches lib/catan/board.ts PORT_SLOTS).
const PORT_SLOTS: readonly Edge[] = [
	'1B - 1C',
	'1E - 1F',
	'2I - 3J',
	'4J - 4K',
	'5H - 6G',
	'6C - 6D',
	'5B - 6A',
	'4A - 4B',
	'2A - 2B',
]

const STANDARD_PORT_KINDS: readonly PortKind[] = [
	'3:1',
	'3:1',
	'3:1',
	'3:1',
	'brick',
	'wood',
	'sheep',
	'wheat',
	'ore',
]

// --- Expanded (5-6 player) board — mirror of lib/catan/boardExpanded.ts ------
// Generated by dev/gen-expanded-board.ts. 30 hexes, rows 3-4-5-6-5-4-3.

// deno-fmt-ignore
const EXPANDED_HEXES: readonly Hex[] = [
	'1A',
	'1B',
	'1C',
	'2A',
	'2B',
	'2C',
	'2D',
	'3A',
	'3B',
	'3C',
	'3D',
	'3E',
	'4A',
	'4B',
	'4C',
	'4D',
	'4E',
	'4F',
	'5A',
	'5B',
	'5C',
	'5D',
	'5E',
	'6A',
	'6B',
	'6C',
	'6D',
	'7A',
	'7B',
	'7C',
]

// deno-fmt-ignore
const EXPANDED_VERTICES: readonly Vertex[] = [
	'1A',
	'1B',
	'1C',
	'1D',
	'1E',
	'1F',
	'1G',
	'2A',
	'2B',
	'2C',
	'2D',
	'2E',
	'2F',
	'2G',
	'2H',
	'2I',
	'3A',
	'3B',
	'3C',
	'3D',
	'3E',
	'3F',
	'3G',
	'3H',
	'3I',
	'3J',
	'3K',
	'4A',
	'4B',
	'4C',
	'4D',
	'4E',
	'4F',
	'4G',
	'4H',
	'4I',
	'4J',
	'4K',
	'4L',
	'4M',
	'5A',
	'5B',
	'5C',
	'5D',
	'5E',
	'5F',
	'5G',
	'5H',
	'5I',
	'5J',
	'5K',
	'5L',
	'5M',
	'6A',
	'6B',
	'6C',
	'6D',
	'6E',
	'6F',
	'6G',
	'6H',
	'6I',
	'6J',
	'6K',
	'7A',
	'7B',
	'7C',
	'7D',
	'7E',
	'7F',
	'7G',
	'7H',
	'7I',
	'8A',
	'8B',
	'8C',
	'8D',
	'8E',
	'8F',
	'8G',
]

// deno-fmt-ignore
const EXPANDED_EDGES: readonly Edge[] = [
	'1A - 1B',
	'1A - 2B',
	'1B - 1C',
	'1C - 1D',
	'1C - 2D',
	'1D - 1E',
	'1E - 1F',
	'1E - 2F',
	'1F - 1G',
	'1G - 2H',
	'2A - 2B',
	'2A - 3B',
	'2B - 2C',
	'2C - 2D',
	'2C - 3D',
	'2D - 2E',
	'2E - 2F',
	'2E - 3F',
	'2F - 2G',
	'2G - 2H',
	'2G - 3H',
	'2H - 2I',
	'2I - 3J',
	'3A - 3B',
	'3A - 4B',
	'3B - 3C',
	'3C - 3D',
	'3C - 4D',
	'3D - 3E',
	'3E - 3F',
	'3E - 4F',
	'3F - 3G',
	'3G - 3H',
	'3G - 4H',
	'3H - 3I',
	'3I - 3J',
	'3I - 4J',
	'3J - 3K',
	'3K - 4L',
	'4A - 4B',
	'4A - 5A',
	'4B - 4C',
	'4C - 4D',
	'4C - 5C',
	'4D - 4E',
	'4E - 4F',
	'4E - 5E',
	'4F - 4G',
	'4G - 4H',
	'4G - 5G',
	'4H - 4I',
	'4I - 4J',
	'4I - 5I',
	'4J - 4K',
	'4K - 4L',
	'4K - 5K',
	'4L - 4M',
	'4M - 5M',
	'5A - 5B',
	'5B - 5C',
	'5B - 6A',
	'5C - 5D',
	'5D - 5E',
	'5D - 6C',
	'5E - 5F',
	'5F - 5G',
	'5F - 6E',
	'5G - 5H',
	'5H - 5I',
	'5H - 6G',
	'5I - 5J',
	'5J - 5K',
	'5J - 6I',
	'5K - 5L',
	'5L - 5M',
	'5L - 6K',
	'6A - 6B',
	'6B - 6C',
	'6B - 7A',
	'6C - 6D',
	'6D - 6E',
	'6D - 7C',
	'6E - 6F',
	'6F - 6G',
	'6F - 7E',
	'6G - 6H',
	'6H - 6I',
	'6H - 7G',
	'6I - 6J',
	'6J - 6K',
	'6J - 7I',
	'7A - 7B',
	'7B - 7C',
	'7B - 8A',
	'7C - 7D',
	'7D - 7E',
	'7D - 8C',
	'7E - 7F',
	'7F - 7G',
	'7F - 8E',
	'7G - 7H',
	'7H - 7I',
	'7H - 8G',
	'8A - 8B',
	'8B - 8C',
	'8C - 8D',
	'8D - 8E',
	'8E - 8F',
	'8F - 8G',
]

const EXPANDED_adjacentVertices: Record<Hex, readonly Vertex[]> = {
	'1A': ['1B', '1C', '2D', '2C', '2B', '1A'],
	'1B': ['1D', '1E', '2F', '2E', '2D', '1C'],
	'1C': ['1F', '1G', '2H', '2G', '2F', '1E'],
	'2A': ['2B', '2C', '3D', '3C', '3B', '2A'],
	'2B': ['2D', '2E', '3F', '3E', '3D', '2C'],
	'2C': ['2F', '2G', '3H', '3G', '3F', '2E'],
	'2D': ['2H', '2I', '3J', '3I', '3H', '2G'],
	'3A': ['3B', '3C', '4D', '4C', '4B', '3A'],
	'3B': ['3D', '3E', '4F', '4E', '4D', '3C'],
	'3C': ['3F', '3G', '4H', '4G', '4F', '3E'],
	'3D': ['3H', '3I', '4J', '4I', '4H', '3G'],
	'3E': ['3J', '3K', '4L', '4K', '4J', '3I'],
	'4A': ['4B', '4C', '5C', '5B', '5A', '4A'],
	'4B': ['4D', '4E', '5E', '5D', '5C', '4C'],
	'4C': ['4F', '4G', '5G', '5F', '5E', '4E'],
	'4D': ['4H', '4I', '5I', '5H', '5G', '4G'],
	'4E': ['4J', '4K', '5K', '5J', '5I', '4I'],
	'4F': ['4L', '4M', '5M', '5L', '5K', '4K'],
	'5A': ['5C', '5D', '6C', '6B', '6A', '5B'],
	'5B': ['5E', '5F', '6E', '6D', '6C', '5D'],
	'5C': ['5G', '5H', '6G', '6F', '6E', '5F'],
	'5D': ['5I', '5J', '6I', '6H', '6G', '5H'],
	'5E': ['5K', '5L', '6K', '6J', '6I', '5J'],
	'6A': ['6C', '6D', '7C', '7B', '7A', '6B'],
	'6B': ['6E', '6F', '7E', '7D', '7C', '6D'],
	'6C': ['6G', '6H', '7G', '7F', '7E', '6F'],
	'6D': ['6I', '6J', '7I', '7H', '7G', '6H'],
	'7A': ['7C', '7D', '8C', '8B', '8A', '7B'],
	'7B': ['7E', '7F', '8E', '8D', '8C', '7D'],
	'7C': ['7G', '7H', '8G', '8F', '8E', '7F'],
}

// deno-fmt-ignore
const EXPANDED_PORT_SLOTS: readonly Edge[] = [
	'1A - 1B',
	'2A - 3B',
	'4A - 5A',
	'6A - 6B',
	'8A - 8B',
	'8D - 8E',
	'7H - 7I',
	'5L - 6K',
	'3K - 4L',
	'2H - 2I',
	'1D - 1E',
]

const EXPANDED_RESOURCE_COUNTS: Record<Resource, number> = {
	brick: 5,
	wood: 6,
	sheep: 6,
	wheat: 6,
	ore: 5,
}

// deno-fmt-ignore
const EXPANDED_NUMBERS = [
	2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 8, 8, 8, 9, 9, 9, 10, 10, 10, 11,
	11, 11, 12, 12,
] as const

// Spiral token order for the custom 30-hex board — mirror of lib/catan/board.
// Tuned so reds never land adjacent (see lib/catan/board comment).
// deno-fmt-ignore
const EXPANDED_SPIRAL_SEQUENCE = [
	6, 11, 8, 9, 6, 5, 3, 6, 11, 2, 10, 5, 12, 4, 10, 9, 11, 5, 3, 4, 2, 3, 9,
	8, 12, 8, 4, 10,
] as const

const EXPANDED_PORT_KINDS: readonly PortKind[] = [
	'3:1',
	'3:1',
	'3:1',
	'3:1',
	'3:1',
	'brick',
	'wood',
	'sheep',
	'sheep',
	'wheat',
	'ore',
]

// --- Board bundles (per variant) — mirror of lib/catan/board.ts BOARDS -------
// Server-side needs only the graph + generation data (no layout/coastal).

type Variant = 'standard' | 'expanded'

type Board = {
	hexes: readonly Hex[]
	vertices: readonly Vertex[]
	edges: readonly Edge[]
	adjacentVertices: Record<Hex, readonly Vertex[]>
	adjacentHexes: Record<Vertex, readonly Hex[]>
	neighborVertices: Record<Vertex, readonly Vertex[]>
	adjacentEdges: Record<Vertex, readonly Edge[]>
	portSlots: readonly Edge[]
	resourceCounts: Record<Resource, number>
	numbers: readonly number[]
	spiralNumberSequence: readonly number[]
	portKinds: readonly PortKind[]
}

function buildBoard(parts: {
	hexes: readonly Hex[]
	vertices: readonly Vertex[]
	edges: readonly Edge[]
	adjacentVertices: Record<Hex, readonly Vertex[]>
	portSlots: readonly Edge[]
	resourceCounts: Record<Resource, number>
	numbers: readonly number[]
	spiralNumberSequence: readonly number[]
	portKinds: readonly PortKind[]
}): Board {
	return {
		...parts,
		adjacentHexes: deriveAdjacentHexes(
			parts.hexes,
			parts.vertices,
			parts.adjacentVertices
		),
		neighborVertices: deriveNeighborVertices(parts.vertices, parts.edges),
		adjacentEdges: deriveAdjacentEdges(parts.vertices, parts.edges),
	}
}

const BOARDS: Record<Variant, Board> = {
	standard: buildBoard({
		hexes: HEXES,
		vertices: VERTICES,
		edges: EDGES,
		adjacentVertices,
		portSlots: PORT_SLOTS,
		resourceCounts: STANDARD_RESOURCE_COUNTS,
		numbers: STANDARD_NUMBERS,
		spiralNumberSequence: STANDARD_SPIRAL_SEQUENCE,
		portKinds: STANDARD_PORT_KINDS,
	}),
	expanded: buildBoard({
		hexes: EXPANDED_HEXES,
		vertices: EXPANDED_VERTICES,
		edges: EXPANDED_EDGES,
		adjacentVertices: EXPANDED_adjacentVertices,
		portSlots: EXPANDED_PORT_SLOTS,
		resourceCounts: EXPANDED_RESOURCE_COUNTS,
		numbers: EXPANDED_NUMBERS,
		spiralNumberSequence: EXPANDED_SPIRAL_SEQUENCE,
		portKinds: EXPANDED_PORT_KINDS,
	}),
}

function boardFor(variant: Variant): Board {
	return BOARDS[variant]
}

// 5-6 player games use the expanded board; 2-4 use standard.
function variantForPlayerCount(playerCount: number): Variant {
	return playerCount >= 5 ? 'expanded' : 'standard'
}

// How big the table is, for bonus / curse tuning. Mirror of lib/catan/types.ts
// — deliberately separate from `Variant`, since a card may vary at 2 players
// where the board does not.
type GameSize = 'small' | 'standard' | 'expanded'

function gameSizeFor(playerCount: number): GameSize {
	if (playerCount <= 2) return 'small'
	return playerCount >= 5 ? 'expanded' : 'standard'
}

// --- Player colors (must match lib/catan/colors.ts) ------------------------
// Resolved once, in handleRespond, onto `games.colors`. Nothing else on the
// server reads colors, so this is the whole mirror.

const COLOR_IDS = [
	'red',
	'blue',
	'orange',
	'white',
	'green',
	'brown',
	'purple',
] as const

type ColorId = (typeof COLOR_IDS)[number]

// Only assigned to a seat that ranked it, while any other color is free.
const LAST_RESORT_COLORS: readonly ColorId[] = ['purple']

function isColorId(value: unknown): value is ColorId {
	return (COLOR_IDS as readonly unknown[]).includes(value)
}

// `profiles.color_prefs` is unvalidated JSON. Deliberately does NOT pad: an
// empty result means "no preference", which resolves to a random color rather
// than to the default order.
function parseColorPrefs(raw: unknown): ColorId[] {
	if (!Array.isArray(raw)) return []
	const out: ColorId[] = []
	for (const entry of raw) {
		if (isColorId(entry) && !out.includes(entry)) out.push(entry)
	}
	return out
}

// One distinct color per seat, same length and order as `prefs`. Walk the
// rankings a depth at a time, hand each free color to its sole claimant (or a
// random one of several), and let a seat whose choice is already gone fall
// through to the next depth. Whoever is still empty-handed draws at random,
// `LAST_RESORT_COLORS` only once the rest are gone.
function resolveColorPreferences(
	prefs: readonly (readonly ColorId[])[]
): ColorId[] {
	const assigned: (ColorId | null)[] = prefs.map(() => null)
	const taken = new Set<ColorId>()

	for (let depth = 0; depth < COLOR_IDS.length; depth++) {
		// A seat names at most one color per depth, so none can win twice.
		const claims = new Map<ColorId, number[]>()
		for (let seat = 0; seat < prefs.length; seat++) {
			if (assigned[seat] !== null) continue
			const want = prefs[seat][depth]
			if (want === undefined || taken.has(want)) continue
			const seats = claims.get(want)
			if (seats) seats.push(seat)
			else claims.set(want, [seat])
		}

		for (const [color, seats] of claims) {
			const winner =
				seats.length === 1
					? seats[0]
					: seats[Math.floor(Math.random() * seats.length)]
			assigned[winner] = color
			taken.add(color)
		}
	}

	// Popped from the end, so the last-resort colors sit at the front.
	const free = COLOR_IDS.filter((c) => !taken.has(c))
	const spare = [
		...free.filter((c) => LAST_RESORT_COLORS.includes(c)),
		...shuffle(free.filter((c) => !LAST_RESORT_COLORS.includes(c))),
	]
	for (let seat = 0; seat < assigned.length; seat++) {
		if (assigned[seat] === null)
			assigned[seat] = spare.pop() ?? COLOR_IDS[0]
	}

	return assigned as ColorId[]
}

// Every seat's color for a starting game, read from the players' profiles in
// `playerOrder` order. A failed read is not fatal — every seat falls back to
// "no preference", which is a random permutation, rather than blocking the
// game from starting.
async function resolveColorsForPlayers(
	admin: SupabaseClient,
	playerOrder: string[]
): Promise<ColorId[]> {
	const { data, error } = await admin
		.from('profiles')
		.select('id, color_prefs')
		.in('id', playerOrder)

	const byId = new Map<string, ColorId[]>()
	if (!error && data) {
		for (const row of data as { id: string; color_prefs: unknown }[]) {
			byId.set(row.id, parseColorPrefs(row.color_prefs))
		}
	}

	return resolveColorPreferences(playerOrder.map((id) => byId.get(id) ?? []))
}

// --- Bonuses (must match lib/catan/bonuses) --------------------------------

type BonusId =
	| 'specialist'
	| 'merchant'
	| 'gambler'
	| 'veteran'
	| 'scout'
	| 'plutocrat'
	| 'accountant'
	| 'hoarder'
	| 'explorer'
	| 'ritualist'
	| 'fencer'
	| 'underdog'
	| 'nomad'
	| 'populist'
	| 'fortune_teller'
	| 'shepherd'
	| 'smith'
	| 'carpenter'
	| 'metropolitan'
	| 'investor'
	| 'curio_collector'
	| 'thrill_seeker'
	| 'bricklayer'
	| 'aristocrat'
	| 'magician'
	| 'forger'
	| 'haunt'
	| 'zealot'
	| 'monk'
	| 'caravaner'
	| 'mad_scientist'
	| 'slot_jockey'
	| 'high_priest'
type CurseId =
	| 'age'
	| 'decadence'
	| 'ambition'
	| 'elitism'
	| 'asceticism'
	| 'nomadism'
	| 'avarice'
	| 'power'
	| 'compaction'
	| 'provinciality'
	| 'youth'

const BONUS_IDS: readonly BonusId[] = [
	'specialist',
	'merchant',
	'gambler',
	'veteran',
	'scout',
	'plutocrat',
	'accountant',
	'hoarder',
	'explorer',
	'ritualist',
	'fencer',
	'underdog',
	'nomad',
	'populist',
	'fortune_teller',
	'shepherd',
	'smith',
	'carpenter',
	'metropolitan',
	'investor',
	'curio_collector',
	'thrill_seeker',
	'bricklayer',
	'aristocrat',
	'magician',
	'forger',
	'haunt',
	'zealot',
	'monk',
	'caravaner',
	'mad_scientist',
	'slot_jockey',
	'high_priest',
]
const CURSE_IDS: readonly CurseId[] = [
	'age',
	'decadence',
	'ambition',
	'elitism',
	'asceticism',
	'nomadism',
	'avarice',
	'power',
	'compaction',
	'provinciality',
	'youth',
]

// Mirror of lib/catan/types.ts SelectBonusHand. `curse` is the legacy
// single-curse field, still present on hands dealt before curse counts
// existed — read through handCurses / handChosenCurse, never directly.
type SelectBonusHand = {
	offered: BonusId[]
	curses: CurseId[]
	chosen: BonusId | null
	chosenCurse: CurseId | null
	curse?: CurseId
}

function handCurses(hand: SelectBonusHand): CurseId[] {
	if (hand.curses?.length) return hand.curses
	return hand.curse ? [hand.curse] : []
}

// The curse this hand ends up carrying, or null while it's still an open
// choice. A one-card deal needs no pick, so it resolves immediately.
function handChosenCurse(hand: SelectBonusHand): CurseId | null {
	if (hand.chosenCurse) return hand.chosenCurse
	const curses = handCurses(hand)
	return curses.length === 1 ? curses[0] : null
}

// Which set each bonus belongs to. Must stay in sync with
// lib/catan/bonuses/bonuses.ts. Used to filter the draw pool by
// config.bonusSets when dealing.
const BONUS_SET_OF: Record<BonusId, '1' | '2' | '3' | '4'> = {
	specialist: '1',
	merchant: '3',
	gambler: '1',
	veteran: '1',
	scout: '2',
	plutocrat: '3',
	accountant: '2',
	hoarder: '1',
	explorer: '2',
	ritualist: '2',
	fencer: '3',
	underdog: '1',
	nomad: '1',
	populist: '2',
	fortune_teller: '2',
	shepherd: '2',
	smith: '3',
	carpenter: '1',
	metropolitan: '2',
	investor: '3',
	curio_collector: '2',
	thrill_seeker: '1',
	bricklayer: '1',
	aristocrat: '1',
	magician: '3',
	forger: '2',
	haunt: '3',
	zealot: '4',
	monk: '4',
	caravaner: '4',
	mad_scientist: '4',
	slot_jockey: '4',
	high_priest: '4',
}

// Bonus / curse pairings that shouldn't be dealt together. Mirror of
// lib/catan/bonuses/combos.ts. Enforced when `config.bannedCombos` is on.
const BANNED_BONUSES_BY_CURSE: Record<CurseId, readonly BonusId[]> = {
	age: ['accountant', 'investor'],
	decadence: ['metropolitan'],
	ambition: ['thrill_seeker'],
	elitism: ['metropolitan', 'haunt'],
	asceticism: [],
	nomadism: [],
	avarice: ['hoarder'],
	power: ['metropolitan', 'plutocrat'],
	compaction: ['explorer', 'fencer'],
	provinciality: ['specialist', 'merchant'],
	youth: [],
}

function isBannedCombo(curse: CurseId, bonus: BonusId): boolean {
	return BANNED_BONUSES_BY_CURSE[curse]?.includes(bonus) ?? false
}

// Per-player-count card variants. Mirror of lib/catan/bonuses/sizes.ts, minus
// the descriptions — the server holds no card copy. A card marked
// `available: false` at a size is not dealt at that size; params are carried
// over only for cards whose rules are enforced here.
const BONUS_SIZE_VARIANTS: Partial<
	Record<
		BonusId,
		Partial<
			Record<
				GameSize,
				{
					available?: boolean
					mode?: 'reroll' | 'choose_two'
					cardCost?: number
					gainMultiplier?: number
					activateVP?: number
					discardPlus?: number
					cooldown?: boolean
				}
			>
		>
	>
> = {
	gambler: {
		expanded: { mode: 'choose_two' },
	},
	ritualist: {
		small: { cardCost: 3 },
		expanded: { cardCost: 2 },
	},
	fortune_teller: {
		expanded: { gainMultiplier: 2 },
	},
	investor: {
		small: { available: false },
		expanded: { activateVP: 0 },
	},
}

const CURSE_SIZE_VARIANTS: Partial<
	Record<
		CurseId,
		Partial<
			Record<
				GameSize,
				{
					available?: boolean
					cardLimit?: number
					bankAccess?: 'surcharge' | 'flat_5' | 'none'
				}
			>
		>
	>
> = {
	age: {
		small: { cardLimit: 5 },
		expanded: { cardLimit: 7 },
	},
	provinciality: {
		expanded: { bankAccess: 'flat_5' },
	},
}

// How the gambler's bonus behaves at this table size. Mirror of
// lib/catan/bonus.ts gamblerModeFor.
function gamblerModeFor(size: GameSize): 'reroll' | 'choose_two' {
	return BONUS_SIZE_VARIANTS.gambler?.[size]?.mode ?? 'reroll'
}

function isBonusAvailableAt(id: BonusId, size: GameSize): boolean {
	return BONUS_SIZE_VARIANTS[id]?.[size]?.available !== false
}

function isCurseAvailableAt(id: CurseId, size: GameSize): boolean {
	return CURSE_SIZE_VARIANTS[id]?.[size]?.available !== false
}

// Mirror of lib/catan/generate.ts dealBonusHands: deal every player's hand at
// once — `bonusCount` bonuses + `curseCount` curses each — drawing WITHOUT
// replacement across the whole table so a card repeats only once the pool is
// exhausted. Curses go out first so each player's bonuses can be drawn from
// what's compatible with EVERY curse they hold (when `bannedCombos` is on),
// which makes whichever pair they keep legal by construction.
//
// Cards withheld at this table size (BONUS_SIZE_VARIANTS / CURSE_SIZE_VARIANTS,
// `available: false`) are dropped before the set filter. Both filters widen
// their net rather than failing to deal — see `pickPool`.
function dealBonusHands(
	playerCount: number,
	bonusSets: readonly string[],
	bannedCombos = true,
	bonusCount = DEFAULT_BONUS_COUNT,
	curseCount = DEFAULT_CURSE_COUNT
): Record<number, SelectBonusHand> {
	const bonusN = clampCardCount(bonusCount, DEFAULT_BONUS_COUNT)
	const curseN = clampCardCount(curseCount, DEFAULT_CURSE_COUNT)
	const size = gameSizeFor(playerCount)
	const available = BONUS_IDS.filter((id) => isBonusAvailableAt(id, size))
	const bonusPool = pickPool(
		bonusN,
		available.filter((id) => bonusSets.includes(BONUS_SET_OF[id])),
		available,
		BONUS_IDS
	)
	const cursePool = pickPool(
		curseN,
		CURSE_IDS.filter((id) => isCurseAvailableAt(id, size)),
		CURSE_IDS
	)
	const drawBonus = dealer(bonusPool)
	const drawCurse = dealer(cursePool)
	const hands: Record<number, SelectBonusHand> = {}
	for (let i = 0; i < playerCount; i++) {
		const curses: CurseId[] = []
		for (let n = 0; n < curseN; n++) {
			curses.push(drawCurse((c) => !curses.includes(c)))
		}
		const offered: BonusId[] = []
		for (let n = 0; n < bonusN; n++) {
			offered.push(
				drawBonus(
					(b) =>
						!offered.includes(b) &&
						(!bannedCombos ||
							curses.every((c) => !isBannedCombo(c, b)))
				)
			)
		}
		hands[i] = { offered, curses, chosen: null, chosenCurse: null }
	}
	return hands
}

// First candidate pool with enough cards to fill one hand, in order of
// preference. Every fallback ends at an unfiltered pool, so a filter can narrow
// the deal but never break it.
function pickPool<T>(
	need: number,
	...candidates: (readonly T[])[]
): readonly T[] {
	return (
		candidates.find((c) => c.length >= need) ??
		candidates[candidates.length - 1]
	)
}

// Deals from a shuffled pass over `pool`, reshuffling only once the pass is
// exhausted. `accept` filters to the cards the caller can take, keeping a
// hand's cards distinct — and its bonuses compatible with its curses — even
// when the pool is smaller than the table needs (set 3 alone is 7 cards;
// a 4-player table wants 8). When nothing in the pool is acceptable the filter
// is ignored rather than failing to deal.
function dealer<T>(pool: readonly T[]): (accept?: (x: T) => boolean) => T {
	if (pool.length < 1) throw new Error('pool too small to deal')
	let bag: T[] = []
	return (accept?: (x: T) => boolean) => {
		if (bag.length === 0) bag = shuffle(pool)
		let idx = accept ? bag.findIndex(accept) : 0
		if (idx < 0 && accept) {
			bag = shuffle(pool)
			idx = bag.findIndex(accept)
		}
		if (idx < 0) idx = 0
		return bag.splice(idx, 1)[0]
	}
}

// --- Config ----------------------------------------------------------------

type NumberLayout = 'spiral' | 'random'
type TradeMode = 'automatic' | 'confirm'

type BuildPhaseFrequency = 'every' | 'across'

// Special build phase config (5-6 player games only). Mirror of the client
// `ExtraBuildConfig` in lib/catan/types.ts. `enabled` = top-level on/off;
// `buildPhases` = cadence; `moreThanSeven` = only players holding >7 cards may
// build during the phase; `portTrades` = the acting builder may bank/port
// trade (optional: absent on configs written before it existed = off).
type ExtraBuildConfig = {
	enabled: boolean
	buildPhases: BuildPhaseFrequency
	moreThanSeven: boolean
	portTrades?: boolean
}

// Bonus / curse cards dealt per player. Mirror of lib/catan/types.ts.
const DEFAULT_BONUS_COUNT = 2
const DEFAULT_CURSE_COUNT = 1
const MIN_CARD_COUNT = 1
const MAX_CARD_COUNT = 3

// `config` is stored as raw JSON and never validated on write, so every read of
// a card count goes through this.
function clampCardCount(raw: unknown, fallback: number): number {
	if (typeof raw !== 'number' || !Number.isInteger(raw)) return fallback
	return Math.max(MIN_CARD_COUNT, Math.min(MAX_CARD_COUNT, raw))
}

// Whether a game needs the simultaneous select_bonus phase at all. With one
// card of each kind nobody has a decision to make, so the cards are assigned at
// creation and the game opens on initial placement instead.
function needsBonusSelection(config: GameConfig): boolean {
	if (!config.bonuses) return false
	return (
		clampCardCount(config.bonusCount, DEFAULT_BONUS_COUNT) > 1 ||
		clampCardCount(config.curseCount, DEFAULT_CURSE_COUNT) > 1
	)
}

type GameConfig = {
	bonuses: boolean
	bonusSets: string[]
	// Absent on rows created before the option shipped — read defensively
	// (`!== false`), defaulting to on.
	bannedCombos?: boolean
	// How many bonus / curse cards each player chooses between (1..3). Absent
	// on rows created before the option shipped — read through clampCardCount,
	// which falls back to the 2 / 1 deal those games were played with.
	bonusCount?: number
	curseCount?: number
	devCards: boolean
	numberLayout: NumberLayout
	honk: boolean
	// When true, a 7 during the first full go-around (round < playerCount)
	// skips the whole robber chain — no discards, no move, no steal. Nomad
	// desert production still applies. Mirrors GameConfig in lib/catan/types.ts.
	friendlyRobber: boolean
	// When true, a Monopoly play takes at most `monopolyCap(playerCount)` of
	// the named resource from any single opponent; the aggregate is uncapped.
	// Absent on rows created before the option shipped — read defensively.
	limitMonopoly?: boolean
	// Absent on legacy rows — read defensively (`=== 'confirm'`), defaulting to
	// 'automatic' (today's immediate-swap behaviour).
	tradeMode?: TradeMode
	// Whether friends of any player may watch. Absent on legacy rows — read
	// defensively (`=== true`). The spectator RLS policies read this same field
	// off `games.config`, so this is the authority for access control.
	spectators?: boolean
	extraBuild: ExtraBuildConfig
	// How long the game may sit idle before whoever is holding it up is
	// skipped. Absent on every row created before timeouts shipped — read
	// through `timeoutOptionOf`, which defaults those to no clock at all.
	timeout?: TimeoutOption | null
}

// Per-opponent ceiling on a Monopoly haul when `config.limitMonopoly` is on.
// Mirror of monopolyCap in lib/catan/types.ts.
function monopolyCap(playerCount: number): number {
	return playerCount > 4 ? 2 : 3
}

// Mirror of effectiveMonopolyCap in lib/catan/types.ts. null = uncapped, which
// also covers a 2-player table whatever the toggle says.
function effectiveMonopolyCap(
	limitMonopoly: boolean,
	playerCount: number
): number | null {
	if (!limitMonopoly) return null
	if (playerCount <= 2) return null
	return monopolyCap(playerCount)
}

type ResumePhase =
	{ kind: 'roll' } | { kind: 'main'; roll: DiceRoll; trades: TradeOffer[] }

type ForgerPickEntry = {
	idx: number
	hex: Hex
	gainsByCandidate: Record<number, ResourceHand>
}

type Phase =
	| { kind: 'select_bonus'; hands: Record<number, SelectBonusHand> }
	// `settlement` is a whole turn — the settlement and its road are submitted
	// together, and all four pieces at once for the seat that places both
	// settlements back-to-back.
	| { kind: 'initial_placement'; round: 1 | 2; step: 'settlement' }
	| {
			kind: 'post_placement'
			pending: {
				specialist: number[]
				explorer?: Partial<Record<number, number>>
				haunt?: number[]
				zealot?: number[]
			}
	  }
	// `altDice` is the gambler's second option at a 5-6 player table: both
	// rolls are thrown up front and `confirm_roll` names which one counts.
	| { kind: 'roll'; pending?: { dice: DiceRoll; altDice?: DiceRoll } }
	| {
			kind: 'discard'
			resume: ResumePhase
			pending: Partial<Record<number, number>>
			// True iff the chain was triggered by a 7-roll (vs a knight).
			// Used to decide whether to snap forger tokens after move_robber
			// completes and to trigger fortune_teller bonus rolls on resume.
			from7?: boolean
	  }
	| { kind: 'move_robber'; resume: ResumePhase; from7?: boolean }
	| {
			kind: 'steal'
			resume: ResumePhase
			hex: Hex
			candidates: number[]
			from7?: boolean
	  }
	| { kind: 'road_building'; resume: ResumePhase; remaining: 1 | 2 }
	| { kind: 'main'; roll: DiceRoll; trades: TradeOffer[] }
	// `resume` also accepts a `special_build` snapshot, since a scout may buy
	// in their special-build slot and must land back on the queue it came from.
	| {
			kind: 'scout_pick'
			resume: ResumePhase | { kind: 'special_build'; queue: number[] }
			owner: number
			cards: DevCardId[]
	  }
	// curio_pick (the collector's deferred pick, opened on their OWN roll
	// resolution) and forger_pick can chain: a forger reaction on the same roll
	// nests outside as forger_pick(resume=curio_pick(resume=main)). Their resume
	// therefore accepts any Phase (recursive) — not just ResumePhase —
	// since the next thing might itself be another sub-phase. `owner` is the
	// acting collector; `count` = 3 × resources gained from the owed 2/12 rolls.
	| { kind: 'curio_pick'; resume: Phase; owner: number; count: number }
	| { kind: 'forger_pick'; resume: Phase; queue: ForgerPickEntry[] }
	// Set 3: magician post-roll window (own roll only). Fires before any
	// curio/forger reactions.
	| {
			kind: 'magician_pick'
			resume: Phase
			roller: number
			roll: DiceRoll
			// The roller's own production from `roll`, held out of their hand
			// until they answer and paid out by both exits — they cannot spend
			// what the roll paid on the phantom number. Absent on a legacy
			// phase; empty whenever the roll was a 7.
			pendingGain?: ResourceHand
	  }
	// Set 4 monk: deferred keep-pick, opened when the monk's own roll resolves to
	// `main` with set-aside copies. Keeps ⌈half⌉ of `pool` via `monk_keep`.
	| {
			kind: 'monk_pick'
			resume: Phase
			owner: number
			pool: ResourceHand
			keep: number
	  }
	// Set 4 slot_jockey: free build opened the moment a 7 resolves when the
	// jockey's counter reached 3. `owner` builds one item free, then `resume`.
	| { kind: 'slot_build'; resume: Phase; owner: number }
	// Special build phase (5-6 player games). queue[0] acts; end_special_build
	// pops the head; empty → roll for the already-advanced current_turn.
	| { kind: 'special_build'; queue: number[] }
	| { kind: 'game_over' }

type GameState = {
	variant: Variant
	hexes: Record<Hex, HexData>
	vertices: Partial<Record<Vertex, VertexState>>
	edges: Partial<Record<Edge, EdgeState>>
	players: PlayerState[]
	phase: Phase
	// Seat holding the turn, null when nobody does (the whole simultaneous
	// select_bonus phase). Mirror of lib/catan/types.ts.
	currentTurn: number | null
	robber: Hex
	ports?: Port[]
	// Set 3 fencer: edge → owning fencer player index (reserved road spots).
	fenceTokens?: Partial<Record<Edge, number>>
	// Set 4 caravaner: pieces co-located on another player's — kept off the base
	// maps so only the caravaner's own reads see them. Mirror of lib/catan/types.
	caravanVertices?: Partial<
		Record<
			Vertex,
			{ player: number; building: VertexBuilding; placedTurn: number }
		>
	>
	caravanEdges?: Partial<Record<Edge, { player: number; placedTurn: number }>>
	config: GameConfig
	devDeck: DevCardId[]
	largestArmy: number | null
	longestRoad: number | null
	round: number
}

// Snapshot of what the most recent `end_turn` changed, stored on
// `game_states.end_turn_undo` so the ending seat can take it back until the next
// player acts. `handleEndTurn` writes only four columns (phase, players[by],
// round, current_turn) plus one appended `turn_ended`, and within players only
// the ending seat — so this is all the reversal needs. Opponents' full
// `PlayerState` (resources included) is already in the broadcast row and hidden
// only in the UI, so carrying `prevPlayer` here leaks nothing new. Mirror of
// lib/catan/types.ts. See `.claude/specs/end-turn-undo.md`.
type EndTurnUndo = {
	// Seat that ended the turn; current_turn restores to this on undo.
	by: number
	// players[by] before end_turn reset its per-turn flags.
	prevPlayer: PlayerState
	// The { kind:'main', roll, trade } phase the turn was ended from.
	prevPhase: Phase
	// round before the end_turn ++ .
	prevRound: number
	// games.events length before `turn_ended` was appended — so `turn_ended` sits
	// at exactly this index, and undo removes that one element (keeping any
	// move-neutral event that landed in the window after it).
	eventsLen: number
	// The turn's final batch, flushed just ahead of this end_turn — undone with
	// it and handed back to the client's queue. Absent for older clients.
	batch?: TurnBatchUndo
}

// What a main-phase `batch` changed, kept on `game_states.turn_batch_undo` until
// the same seat ends the turn (folded into `EndTurnUndo.batch`) or anything else
// moves (cleared in `serve`). Consecutive batches merge: earliest values win.
// Undoable actions only ever touch the acting seat's `PlayerState`, so just that
// entry is kept — an opponent's voluntary discard meanwhile survives the undo.
type TurnBatchUndo = {
	by: number
	round: number
	prevPlayer: PlayerState
	// Pre-batch values of the other `game_states` columns the batch changed.
	prevColumns: Record<string, unknown>
	// games.events length before the first batch's events.
	eventsLen: number
	actions: LocalAction[]
}

function vertexStateOf(state: GameState, v: Vertex): VertexState {
	return state.vertices[v] ?? { occupied: false }
}

// Mirrors lib/catan/types.producersAt: the real building plus any haunt
// ghosts on a corner.
function buildingBase(building: VertexBuilding): number {
	return building === 'super_city'
		? 3
		: building === 'city' || building === 'obelisk'
			? 2
			: 1
}

function producersAt(
	state: Pick<GameState, 'vertices' | 'players' | 'caravanVertices'>,
	vertex: Vertex
): { player: number; base: number }[] {
	const out: { player: number; base: number }[] = []
	const vs = state.vertices[vertex]
	if (vs?.occupied) {
		out.push({ player: vs.player, base: buildingBase(vs.building) })
	}
	const cv = state.caravanVertices?.[vertex]
	if (cv) out.push({ player: cv.player, base: buildingBase(cv.building) })
	state.players.forEach((p, i) => {
		for (const g of p.ghosts ?? []) {
			if (g === vertex) out.push({ player: i, base: 1 })
		}
	})
	return out
}

function ownsRoadFor(
	state: Pick<GameState, 'edges' | 'caravanEdges'>,
	playerIdx: number,
	edge: Edge
): boolean {
	const es = state.edges[edge]
	if (es?.occupied && es.player === playerIdx) return true
	return state.caravanEdges?.[edge]?.player === playerIdx
}

function ownsVertexFor(
	state: Pick<GameState, 'vertices' | 'caravanVertices'>,
	playerIdx: number,
	vertex: Vertex
): boolean {
	const vs = state.vertices[vertex]
	if (vs?.occupied && vs.player === playerIdx) return true
	return state.caravanVertices?.[vertex]?.player === playerIdx
}

function edgeStateOf(state: GameState, e: Edge): EdgeState {
	return state.edges[e] ?? { occupied: false }
}

// --- Bonuses (must match lib/catan/bonus) ----------------------------------

function bonusOf(state: GameState, playerIdx: number): BonusId | undefined {
	return state.players[playerIdx]?.bonus
}

const BRICKLAYER_COST: ResourceHand = {
	brick: 4,
	wood: 0,
	sheep: 0,
	wheat: 0,
	ore: 0,
}

// Nomad: every 7-roll picks a random resource via a d5. The desert behaves
// like a regular hex for nomad players — they collect that resource per
// adjacent building (settlement = 1, city = 2, super_city = 3). No buildings
// on desert means no production (and no event). Boards with more than one
// desert (5-6 players) roll the d5 separately per desert, so a nomad
// building on both can collect two different resources.
//
// "Like a regular hex" includes the robber: a desert the robber was already
// sitting on when the 7 was rolled pays nothing. Every call site runs before
// the robber is moved, so a robber sent to the desert *by* this 7 arrives too
// late to block it.
const NOMAD_RESOURCES: readonly Resource[] = [
	'brick',
	'wood',
	'sheep',
	'wheat',
	'ore',
]

function nomadDie(): Resource {
	return NOMAD_RESOURCES[Math.floor(Math.random() * 5)]
}

function nomadProductionAt(
	state: GameState,
	playerIdx: number,
	hex: Hex
): number {
	let n = 0
	for (const v of boardFor(state.variant).adjacentVertices[hex]) {
		for (const pr of producersAt(state, v)) {
			if (pr.player === playerIdx) n += pr.base
		}
	}
	return n
}

function applyNomadProduce(state: GameState): {
	players: PlayerState[]
	events: unknown[]
} {
	const events: unknown[] = []
	const desertHexes = boardFor(state.variant).hexes.filter(
		(h) => state.hexes[h].resource === null && h !== state.robber
	)
	const nextPlayers = state.players.map((p, i) => {
		if (p.bonus !== 'nomad') return p
		const resources = { ...p.resources }
		let gained = false
		for (const h of desertHexes) {
			const count = nomadProductionAt(state, i, h)
			if (count <= 0) continue
			const resource = nomadDie()
			resources[resource] += count
			gained = true
			events.push({
				kind: 'nomad_produce',
				player: i,
				resource,
				count,
				at: new Date().toISOString(),
			})
		}
		return gained ? { ...p, resources } : p
	})
	return { players: nextPlayers, events }
}

// Resolve the cost for a build/dev-card purchase. If `useBricklayer` is
// true and the player has the bricklayer bonus and enough brick, pay 4
// Brick; otherwise pay `standardCost`. Returns null if neither option is
// affordable given the hand.
function resolvePurchaseCost(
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

// --- Curses (must match lib/catan/curses) ----------------------------------

const AGE_CARD_LIMIT = 6
const POWER_HEX_LIMIT = 3
const POWER_MAX_HEXES = 2

function curseOf(state: GameState, playerIdx: number): CurseId | undefined {
	return state.players[playerIdx]?.curse
}

function maxRoadsFor(curse: CurseId | undefined): number {
	return curse === 'compaction' ? 7 : 15
}

function maxCitiesFor(curse: CurseId | undefined): number {
	return curse === 'decadence' ? 2 : 4
}

function maxSettlementsFor(
	curse: CurseId | undefined,
	currentCities: number
): number {
	if (curse === 'elitism') return currentCities >= 1 ? 2 : 3
	return 5
}

function winVPThresholdFor(
	bonus: BonusId | undefined,
	curse: CurseId | undefined
): number {
	if (curse === 'ambition') return 11
	if (bonus === 'thrill_seeker') return 9
	return 10
}

function winRoadsRequiredFor(
	curse: CurseId | undefined,
	bonus: BonusId | undefined
): number {
	if (curse !== 'nomadism') return 0
	// The explorer's three free roads don't count toward nomadism. They always
	// all get placed (the timeout sweep places any left owed), so raising the
	// bar by three is the same as leaving them out of the count.
	return bonus === 'explorer' ? 13 : 10
}

// Mirror of curses.nomadismRoadCountFor: board roads plus off-board ones.
function nomadismRoadCountFor(state: GameState, playerIdx: number): number {
	return (
		roadCountFor(state, playerIdx) +
		(state.players[playerIdx]?.offboardRoads ?? 0)
	)
}

function roadCountFor(state: GameState, playerIdx: number): number {
	let n = 0
	for (const e of Object.values(state.edges)) {
		if (e?.occupied && e.player === playerIdx) n++
	}
	for (const r of Object.values(state.caravanEdges ?? {})) {
		if (r?.player === playerIdx) n++
	}
	return n
}

function settlementCountFor(state: GameState, playerIdx: number): number {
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

function cityCountFor(state: GameState, playerIdx: number): number {
	let n = 0
	for (const v of Object.values(state.vertices)) {
		if (v?.occupied && v.player === playerIdx && v.building === 'city') n++
	}
	for (const v of Object.values(state.caravanVertices ?? {})) {
		if (v?.player === playerIdx && v.building === 'city') n++
	}
	return n
}

// Settlements that have been upgraded to a city (or super_city) no longer
// occupy a "settlement slot". The settlement supply cap (5) is unchanged.

function effectiveLongestRoadLength(
	state: GameState,
	playerIdx: number,
	rawLength: number
): number {
	if (curseOf(state, playerIdx) === 'asceticism')
		return Math.max(0, rawLength - 2)
	return rawLength
}

function effectiveKnightsPlayed(
	curse: CurseId | undefined,
	rawCount: number
): number {
	if (curse === 'asceticism') return Math.max(0, rawCount - 1)
	return rawCount
}

function ageCardLimitFor(size: GameSize): number {
	return CURSE_SIZE_VARIANTS.age?.[size]?.cardLimit ?? AGE_CARD_LIMIT
}

// The voluntary-discard escape valve, shared by the avarice and age curses:
// the cursed player may thin their hand at any time, on anyone's turn, so a 7
// doesn't take everything. Two curses never apply to one player, so a single
// gate serves both.
const VOLUNTARY_MIN_DISCARD = 2

function canVoluntaryDiscard(curse: CurseId | undefined): boolean {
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

// Why the player can't open a voluntary discard right now, or null. Turn is
// deliberately not consulted.
function voluntaryDiscardBlocked(
	state: GameState,
	playerIdx: number
): string | null {
	const p = state.players[playerIdx]
	if (!canVoluntaryDiscard(p?.curse))
		return 'only an avarice or age curse may discard'
	if (!VOLUNTARY_DISCARD_PHASES[state.phase.kind])
		return 'cannot discard right now'
	if (handSize(p.resources) < VOLUNTARY_MIN_DISCARD)
		return `need at least ${VOLUNTARY_MIN_DISCARD} cards`
	return null
}

function canSpendUnderAge(
	p: PlayerState,
	costSize: number,
	size: GameSize
): boolean {
	if (p.curse !== 'age') return true
	const spent = p.cardsSpentThisTurn ?? 0
	return spent + costSize <= ageCardLimitFor(size)
}

function costSize(cost: ResourceHand): number {
	let n = 0
	for (const r of RESOURCES) n += cost[r]
	return n
}

function hexPowerForPlayer(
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

function countHexesAtMaxPower(state: GameState, playerIdx: number): number {
	let n = 0
	for (const h of boardFor(state.variant).hexes) {
		if (hexPowerForPlayer(state, playerIdx, h) === POWER_HEX_LIMIT) n++
	}
	return n
}

function canPlaceUnderPower(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (curseOf(state, playerIdx) !== 'power') return true
	let hexesAtMax = countHexesAtMaxPower(state, playerIdx)
	for (const h of boardFor(state.variant).adjacentHexes[vertex]) {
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

function touchedResources(state: GameState, playerIdx: number): Set<Resource> {
	const out = new Set<Resource>()
	const corners = Object.entries(state.vertices)
		.filter(([, vs]) => vs?.occupied && vs.player === playerIdx)
		.map(([vid]) => vid as Vertex)
		.concat(state.players[playerIdx]?.ghosts ?? [])
	for (const vid of corners) {
		for (const h of boardFor(state.variant).adjacentHexes[vid]) {
			const hd = state.hexes[h]
			if (hd.resource !== null) out.add(hd.resource)
		}
	}
	return out
}

function settlementKeepsYouthOK(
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

// Roads and fences share the 15-piece supply. Mirror of build.canBuildMoreRoads.
function canBuildMoreRoads(state: GameState, playerIdx: number): boolean {
	return (
		roadCountFor(state, playerIdx) + fenceCountFor(state, playerIdx) <
		maxRoadsFor(curseOf(state, playerIdx))
	)
}

function canBuildMoreSettlements(state: GameState, playerIdx: number): boolean {
	const curse = curseOf(state, playerIdx)
	const cap = maxSettlementsFor(curse, cityCountFor(state, playerIdx))
	return settlementCountFor(state, playerIdx) < cap
}

function canBuildMoreCities(state: GameState, playerIdx: number): boolean {
	return (
		cityCountFor(state, playerIdx) < maxCitiesFor(curseOf(state, playerIdx))
	)
}

// --- Placement rules (must match lib/catan/placement) ----------------------

function isValidSettlementVertex(
	state: GameState,
	v: Vertex,
	playerIdx?: number
): boolean {
	if (vertexStateOf(state, v).occupied) return false
	for (const n of boardFor(state.variant).neighborVertices[v]) {
		if (vertexStateOf(state, n).occupied) return false
	}
	if (playerIdx !== undefined) {
		if (!canPlaceUnderPower(state, playerIdx, v)) return false
		if (!settlementKeepsYouthOK(state, playerIdx, v)) return false
	}
	return true
}

// Snake order makes the last seat of round 1 the first of round 2, so only
// that seat places both settlements back-to-back — which is what lets it
// choose which of the two counts as its second, by the order it submits them.
function isDoublePlacementSeat(
	playerIdx: number,
	playerCount: number
): boolean {
	return playerIdx === playerCount - 1
}

// How many settlement+road pairs one `place_start` submission carries: two for
// that same back-to-back seat on its round-1 turn, one for everyone else.
function placementPairsExpected(
	round: 1 | 2,
	playerIdx: number,
	playerCount: number
): 1 | 2 {
	return round === 1 && isDoublePlacementSeat(playerIdx, playerCount) ? 2 : 1
}

function targetSettlement(state: GameState, playerIdx: number): Vertex | null {
	let found: Vertex | null = null
	for (const v of boardFor(state.variant).vertices) {
		const vs = vertexStateOf(state, v)
		if (!vs.occupied || vs.player !== playerIdx) continue
		const hasOwnRoad = boardFor(state.variant).adjacentEdges[v].some(
			(e) => {
				const es = edgeStateOf(state, e)
				return es.occupied && es.player === playerIdx
			}
		)
		if (hasOwnRoad) continue
		if (found) return found
		found = v
	}
	return found
}

function isValidRoadEdge(
	state: GameState,
	playerIdx: number,
	edge: Edge
): boolean {
	const target = targetSettlement(state, playerIdx)
	if (!target) return false
	if (!boardFor(state.variant).adjacentEdges[target].includes(edge))
		return false
	return !edgeStateOf(state, edge).occupied
}

function startingResourcesForVertex(
	state: GameState,
	vertex: Vertex
): ResourceHand {
	const hand: ResourceHand = {
		brick: 0,
		wood: 0,
		sheep: 0,
		wheat: 0,
		ore: 0,
	}
	for (const h of boardFor(state.variant).adjacentHexes[vertex]) {
		const hd = state.hexes[h]
		if (hd.resource === null) continue
		hand[hd.resource] += 1
	}
	return hand
}

function nextPlacementTurn(
	round: 1 | 2,
	currentTurn: number,
	playerCount: number
): { round: 1 | 2; currentTurn: number } | null {
	if (round === 1) {
		if (currentTurn < playerCount - 1) {
			return { round: 1, currentTurn: currentTurn + 1 }
		}
		return { round: 2, currentTurn: playerCount - 1 }
	}
	if (currentTurn > 0) {
		return { round: 2, currentTurn: currentTurn - 1 }
	}
	return null
}

// --- Roll / main-phase rules (must match lib/catan/roll) ------------------

function rollDice(): DiceRoll {
	const d = () => (1 + Math.floor(Math.random() * 6)) as DieFace
	return { a: d(), b: d() }
}

const UNDERDOG_NUMBERS = new Set<number>([2, 3, 11, 12])

function underdogMultiplierFor(
	bonus: BonusId | undefined,
	hexNumber: number
): 1 | 2 {
	if (bonus === 'underdog' && UNDERDOG_NUMBERS.has(hexNumber)) return 2
	return 1
}

// Zealot: hexes of the declared parity produce double, the other parity
// nothing. Non-zealot (or undeclared) → 1.
function zealotMultiplierFor(
	p: PlayerState | undefined,
	hexNumber: number
): 0 | 1 | 2 {
	if (p?.bonus !== 'zealot' || !p.zealotParity) return 1
	const hexEven = hexNumber % 2 === 0
	return (p.zealotParity === 'even') === hexEven ? 2 : 0
}

// Mirror of lib/catan/roll.distributeResources, including its plutocrat bump.
// Only the magician's phantom production reads it now — the real roll path
// sums `distributeResourcesByHex` instead, and applies plutocrat itself once
// the per-hex gains are summed. Any new caller must pick one or the other:
// summing the per-hex breakdown without the bump is how plutocrat silently
// stopped applying.

function distributeResources(
	state: GameState,
	total: number
): Record<number, ResourceHand> {
	const result: Record<number, ResourceHand> = {}
	if (total === 7) return result
	for (const hex of boardFor(state.variant).hexes) {
		if (hex === state.robber) continue
		const hd = state.hexes[hex]
		if (hd.resource === null) continue
		if (hd.number !== total) continue
		for (const { player, base } of boardFor(state.variant).adjacentVertices[
			hex
		].flatMap((v) => producersAt(state, v))) {
			const mult = underdogMultiplierFor(
				state.players[player]?.bonus,
				hd.number
			)
			const zmult = zealotMultiplierFor(state.players[player], hd.number)
			const gain = base * mult * zmult
			const hand =
				result[player] ??
				(result[player] = {
					brick: 0,
					wood: 0,
					sheep: 0,
					wheat: 0,
					ore: 0,
				})
			hand[hd.resource] += gain
		}
	}
	for (const idxStr of Object.keys(result)) {
		const idx = Number(idxStr)
		if (state.players[idx]?.bonus === 'plutocrat') {
			result[idx] = plutocratGain(result[idx])
		}
	}
	return result
}

// What each player would gain from a SINGLE hex on `total`, IGNORING the
// robber. The forger copies through a blocked hex, so its candidate lookup
// can't go through distributeResourcesByHex — that one skips the robber's hex,
// which is exactly the case the forger bypasses. Plutocrat is deliberately
// absent: it bumps the summed per-roll gain, not a per-hex slice.
function gainsFromHex(
	state: GameState,
	hex: Hex,
	total: number
): Record<number, ResourceHand> {
	const perPlayer: Record<number, ResourceHand> = {}
	if (total === 7) return perPlayer
	const hd = state.hexes[hex]
	if (!hd || hd.resource === null) return perPlayer
	if (hd.number !== total) return perPlayer
	for (const { player, base } of boardFor(state.variant).adjacentVertices[
		hex
	].flatMap((v) => producersAt(state, v))) {
		const mult = underdogMultiplierFor(
			state.players[player]?.bonus,
			hd.number
		)
		const zmult = zealotMultiplierFor(state.players[player], hd.number)
		const hand =
			perPlayer[player] ??
			(perPlayer[player] = {
				brick: 0,
				wood: 0,
				sheep: 0,
				wheat: 0,
				ore: 0,
			})
		hand[hd.resource] += base * mult * zmult
	}
	return perPlayer
}

// Per-hex per-player gain for a roll — gainsFromHex over every hex, minus the
// one the robber sits on.
function distributeResourcesByHex(
	state: GameState,
	total: number
): Partial<Record<Hex, Record<number, ResourceHand>>> {
	const out: Partial<Record<Hex, Record<number, ResourceHand>>> = {}
	if (total === 7) return out
	for (const hex of boardFor(state.variant).hexes) {
		if (hex === state.robber) continue
		const perPlayer = gainsFromHex(state, hex, total)
		if (Object.keys(perPlayer).length > 0) out[hex] = perPlayer
	}
	return out
}

function isDoubles(d: DiceRoll): boolean {
	return d.a === d.b
}

function emptyHand(): ResourceHand {
	return { brick: 0, wood: 0, sheep: 0, wheat: 0, ore: 0 }
}

function addHandInto(target: ResourceHand, src: ResourceHand): ResourceHand {
	for (const r of RESOURCES) target[r] += src[r]
	return target
}

function handTotal(h: ResourceHand): number {
	let n = 0
	for (const r of RESOURCES) n += h[r]
	return n
}

function nextMainTurn(currentTurn: number, playerCount: number): number {
	return (currentTurn + 1) % playerCount
}

// --- Special build phase (must match lib/catan/roll + build + ports) --------

function acrossSeat(idx: number, n: number): number {
	return (idx + Math.floor(n / 2)) % n
}

// Special-build order after `enderIdx`, front (acts first) to back. Empty when
// the SBP doesn't apply. Auto-skip of players who can't act is applied by the
// caller (drainSpecialBuildQueue), not here.
function specialBuildQueue(
	eb: ExtraBuildConfig,
	enderIdx: number,
	n: number
): number[] {
	if (n <= 4 || !eb.enabled) return []
	if (eb.buildPhases === 'across') return [acrossSeat(enderIdx, n)]
	return Array.from({ length: n - 1 }, (_, k) => (enderIdx + 1 + k) % n)
}

function canAffordAnyCost(p: PlayerState, standardCost: ResourceHand): boolean {
	return (
		resolvePurchaseCost(p, standardCost, false) !== null ||
		resolvePurchaseCost(p, standardCost, true) !== null
	)
}

// Can player `idx` take ANY special-build action right now (build/buy, or a
// bank/port trade under `portTrades`)? Honors the `moreThanSeven` house rule.
// Mirror of build.canTakeSpecialBuildAction.
function canTakeSpecialBuildActionSrv(state: GameState, idx: number): boolean {
	const p = state.players[idx]
	if (!p) return false
	if (state.config.extraBuild?.moreThanSeven && handSize(p.resources) <= 7)
		return false
	if (state.config.extraBuild?.portTrades && canMakeAnyBankTrade(state, idx))
		return true
	if (payableBuildRoadEdges(state, idx).length > 0) return true
	if (canBuildOffboardRoad(state, idx)) return true
	if (canBuildFence(state, idx)) return true
	if (
		canAffordAnyCost(p, BUILD_COSTS.settlement) &&
		boardFor(state.variant).vertices.some((v) =>
			isValidBuildSettlementVertex(state, idx, v)
		)
	)
		return true
	if (
		(canAffordAnyCost(p, BUILD_COSTS.city) ||
			(p.bonus === 'metropolitan' &&
				[1, 2].some((d) =>
					canAfford(p.resources, metropolitanCityCost(p.bonus, d))
				))) &&
		boardFor(state.variant).vertices.some((v) =>
			isValidBuildCityVertex(state, idx, v)
		)
	)
		return true
	// A scout can pay the dev-card cost with a swapped resource, so gate on
	// any affordable swap route rather than the standard cost alone.
	if (state.config.devCards && state.devDeck.length > 0) {
		if (
			p.bonus === 'scout'
				? canScoutAffordDevCard(p.resources)
				: canAffordAnyCost(p, DEV_CARD_COST)
		)
			return true
	}
	return false
}

// Drop leading queue members who cannot act, so the queue only ever stops on a
// player with a real option.
function drainSpecialBuildQueue(state: GameState, queue: number[]): number[] {
	let q = queue
	while (q.length > 0 && !canTakeSpecialBuildActionSrv(state, q[0])) {
		q = q.slice(1)
	}
	return q
}

// Gate for build/buy/bank handlers: is `meIdx` the acting special-build player
// and (under moreThanSeven) still over the discard threshold?
function isSpecialBuildActor(state: GameState, meIdx: number): boolean {
	if (state.phase.kind !== 'special_build') return false
	if (state.phase.queue[0] !== meIdx) return false
	if (
		state.config.extraBuild?.moreThanSeven &&
		handSize(state.players[meIdx].resources) <= 7
	)
		return false
	return true
}

// --- Build rules (must match lib/catan/build) ------------------------------

type BuildKind = 'road' | 'settlement' | 'city'

const BUILD_COSTS: Record<BuildKind, ResourceHand> = {
	road: { brick: 1, wood: 1, sheep: 0, wheat: 0, ore: 0 },
	settlement: { brick: 1, wood: 1, sheep: 1, wheat: 1, ore: 0 },
	city: { brick: 0, wood: 0, sheep: 0, wheat: 2, ore: 3 },
}

function canAfford(hand: ResourceHand, cost: ResourceHand): boolean {
	for (const r of RESOURCES) if (hand[r] < cost[r]) return false
	return true
}

function deductHand(hand: ResourceHand, cost: ResourceHand): ResourceHand {
	const out = { ...hand }
	for (const r of RESOURCES) out[r] = hand[r] - cost[r]
	return out
}

// A caravaner may build a COPY of another player's piece on an edge/vertex they
// already occupy. Only that exact co-location is unlocked. Mirror of build.ts.
function caravanerCanCoLocateRoad(
	state: GameState,
	playerIdx: number,
	edge: Edge
): boolean {
	if (state.players[playerIdx]?.bonus !== 'caravaner') return false
	const es = edgeStateOf(state, edge)
	if (!es.occupied || es.player === playerIdx) return false
	return state.caravanEdges?.[edge] === undefined
}

function caravanerCanCoLocateSettlement(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (state.players[playerIdx]?.bonus !== 'caravaner') return false
	const vs = vertexStateOf(state, vertex)
	if (!vs.occupied || vs.player === playerIdx) return false
	return state.caravanVertices?.[vertex] === undefined
}

// `fencesChain` lets the player's own fences extend the network, which is the
// one difference between fence and road placement. Mirror of build.connectsVia.
function connectsVia(
	state: GameState,
	playerIdx: number,
	edge: Edge,
	vertex: Vertex,
	fencesChain: boolean
): boolean {
	const vs = vertexStateOf(state, vertex)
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

function isValidBuildRoadEdge(
	state: GameState,
	playerIdx: number,
	edge: Edge
): boolean {
	if (edgeStateOf(state, edge).occupied) {
		// The only way onto an occupied edge is a caravaner laying their road
		// alongside another player's.
		if (!caravanerCanCoLocateRoad(state, playerIdx, edge)) return false
		if (!canBuildMoreRoads(state, playerIdx)) return false
		const [a, b] = edgeEndpoints(edge)
		return (
			connectsVia(state, playerIdx, edge, a, false) ||
			connectsVia(state, playerIdx, edge, b, false)
		)
	}
	// A fence (fencer bonus) reserves the edge for its owner.
	if (isFenceReservedAgainst(state, edge, playerIdx)) return false
	// Overbuilding your own fence is supply-neutral, so it survives the cap.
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

function isValidBuildFenceEdge(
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

function isValidBuildSettlementVertex(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (!canBuildMoreSettlements(state, playerIdx)) return false
	if (vertexStateOf(state, vertex).occupied) {
		if (!caravanerCanCoLocateSettlement(state, playerIdx, vertex))
			return false
	}
	for (const n of boardFor(state.variant).neighborVertices[vertex]) {
		if (vertexStateOf(state, n).occupied) return false
	}
	if (!canPlaceUnderPower(state, playerIdx, vertex)) return false
	if (!settlementKeepsYouthOK(state, playerIdx, vertex)) return false
	return boardFor(state.variant).adjacentEdges[vertex].some((e) =>
		ownsRoadFor(state, playerIdx, e)
	)
}

function isValidBuildCityVertex(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): boolean {
	if (!canBuildMoreCities(state, playerIdx)) return false
	const vs = vertexStateOf(state, vertex)
	const ownsBaseSettlement =
		vs.occupied && vs.player === playerIdx && vs.building === 'settlement'
	const cv = state.caravanVertices?.[vertex]
	const ownsCaravanSettlement =
		cv?.player === playerIdx && cv.building === 'settlement'
	if (!ownsBaseSettlement && !ownsCaravanSettlement) return false
	return canPlaceUnderPower(state, playerIdx, vertex)
}

// --- Robber rules (must match lib/catan/robber) ----------------------------

function handSize(hand: ResourceHand): number {
	let n = 0
	for (const r of RESOURCES) n += hand[r]
	return n
}

function requiredDiscards(players: PlayerState[]): Record<number, number> {
	const out: Record<number, number> = {}
	players.forEach((p, i) => {
		if (p.bonus === 'hoarder') return
		const total = handSize(p.resources)
		const effective =
			p.bonus === 'shepherd' ? total - p.resources.sheep : total
		if (effective > 7) {
			out[i] =
				p.curse === 'avarice' ? effective : Math.floor(effective / 2)
		}
	})
	return out
}

// A hoarder over the limit silently skips the discard, which from the table
// looks like the 7 never happened to them. Log it so the log explains itself.
function hoarderKeptEvents(players: PlayerState[]): unknown[] {
	const out: unknown[] = []
	players.forEach((p, i) => {
		if (p.bonus !== 'hoarder') return
		const total = handSize(p.resources)
		if (total <= 7) return
		out.push({
			kind: 'hoarder_kept',
			player: i,
			count: total,
			at: new Date().toISOString(),
		})
	})
	return out
}

// A discard that takes the whole hand isn't a choice — there is exactly one
// valid selection. Only `avarice` ever produces one: every other required
// count is floor(effective / 2), which is strictly below the hand size, and a
// shepherd under avarice still chooses (sheep are exempt from the count but
// not from the hand). Resolve those here so the player never gets a discard
// prompt with no decision in it — and so a table where the avarice player was
// the only one over the limit skips the discard phase entirely.
function isForcedFullDiscard(hand: ResourceHand, required: number): boolean {
	return required > 0 && required === handSize(hand)
}

function applyForcedDiscards(
	players: PlayerState[],
	pending: Record<number, number>
): {
	players: PlayerState[]
	pending: Record<number, number>
	events: unknown[]
} {
	const nextPending: Record<number, number> = { ...pending }
	const events: unknown[] = []
	const nextPlayers = players.map((p, i) => {
		const required = nextPending[i]
		if (required === undefined) return p
		if (!isForcedFullDiscard(p.resources, required)) return p
		delete nextPending[i]
		events.push({
			kind: 'discarded',
			player: i,
			count: required,
			at: new Date().toISOString(),
		})
		return { ...p, resources: emptyHand() }
	})
	return { players: nextPlayers, pending: nextPending, events }
}

function isValidDiscardSelection(
	hand: ResourceHand,
	selection: ResourceHand,
	required: number
): boolean {
	if (handSize(selection) !== required) return false
	for (const r of RESOURCES) {
		if (selection[r] < 0) return false
		if (selection[r] > hand[r]) return false
	}
	return true
}

function stealCandidates(state: GameState, hex: Hex, meIdx: number): number[] {
	const set = new Set<number>()
	for (const v of boardFor(state.variant).adjacentVertices[hex]) {
		for (const { player } of producersAt(state, v)) {
			if (player === meIdx) continue
			if (handSize(state.players[player].resources) <= 0) continue
			set.add(player)
		}
	}
	return Array.from(set)
}

// --- Dev-card rules (must match lib/catan/dev + devCards) ------------------

const DEV_CARD_IDS: readonly DevCardId[] = [
	'knight',
	'victory_point',
	'road_building',
	'year_of_plenty',
	'monopoly',
]

const DEV_DECK_COMPOSITION: Record<DevCardId, number> = {
	knight: 14,
	victory_point: 5,
	road_building: 2,
	year_of_plenty: 2,
	monopoly: 2,
}

const DEV_CARD_COST: ResourceHand = {
	brick: 0,
	wood: 0,
	sheep: 1,
	wheat: 1,
	ore: 1,
}

function buildInitialDevDeck(): DevCardId[] {
	const deck: DevCardId[] = []
	for (const id of DEV_CARD_IDS) {
		for (let i = 0; i < DEV_DECK_COMPOSITION[id]; i++) deck.push(id)
	}
	for (let i = deck.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1))
		;[deck[i], deck[j]] = [deck[j], deck[i]]
	}
	return deck
}

function knightsPlayed(p: PlayerState): number {
	return p.devCardsPlayed.knight ?? 0
}

function recomputeLargestArmy(state: GameState): number | null {
	let bestIdx: number | null = null
	let best = 2
	state.players.forEach((p, i) => {
		const k = effectiveKnightsPlayed(p.curse, knightsPlayed(p))
		if (k > best) {
			best = k
			bestIdx = i
		} else if (k === best && state.largestArmy === i) {
			bestIdx = i
		}
	})
	return bestIdx !== null ? bestIdx : state.largestArmy
}

function candidateEdges(
	state: GameState,
	meIdx: number,
	fencesChain: boolean
): Edge[] {
	const out: Edge[] = []
	const seen = new Set<Edge>()
	for (const v of boardFor(state.variant).vertices) {
		const vs = vertexStateOf(state, v)
		const ownsVertex = ownsVertexFor(state, meIdx, v)
		const hasAdjOwnPiece = boardFor(state.variant).adjacentEdges[v].some(
			(e) => {
				if (ownsRoadFor(state, meIdx, e)) return true
				return fencesChain && isOwnFence(state, e, meIdx)
			}
		)
		if (!ownsVertex && !hasAdjOwnPiece) continue
		if (vs.occupied && !ownsVertex) continue
		for (const e of boardFor(state.variant).adjacentEdges[v]) {
			if (seen.has(e)) continue
			seen.add(e)
			out.push(e)
		}
	}
	return out
}

function validBuildRoadEdges(state: GameState, meIdx: number): Edge[] {
	return candidateEdges(state, meIdx, false).filter((e) =>
		isValidBuildRoadEdge(state, meIdx, e)
	)
}

function validBuildFenceEdges(state: GameState, meIdx: number): Edge[] {
	if (state.players[meIdx]?.bonus !== 'fencer') return []
	return candidateEdges(state, meIdx, true).filter((e) =>
		isValidBuildFenceEdge(state, meIdx, e)
	)
}

function canBuildFence(state: GameState, meIdx: number): boolean {
	const p = state.players[meIdx]
	if (!p || p.bonus !== 'fencer') return false
	if (!canAfford(p.resources, FENCE_COST)) return false
	return validBuildFenceEdges(state, meIdx).length > 0
}

function hasLegalRoadPlacement(state: GameState, meIdx: number): boolean {
	return validBuildRoadEdges(state, meIdx).length > 0
}

// Legal road targets `meIdx` can actually pay for. A fencer short of the
// standard pair is narrowed to their own fences, where a lone brick covers the
// upgrade. Mirror of build.payableBuildRoadEdges.
function payableBuildRoadEdges(state: GameState, meIdx: number): Edge[] {
	const p = state.players[meIdx]
	if (!p) return []
	if (canAffordAnyCost(p, BUILD_COSTS.road))
		return validBuildRoadEdges(state, meIdx)
	if (p.bonus === 'fencer' && canAfford(p.resources, FENCE_UPGRADE_COST))
		return validBuildRoadEdges(state, meIdx).filter((e) =>
			isOwnFence(state, e, meIdx)
		)
	return []
}

// Mirror of build.canBuildOffboardRoad.
function canBuildOffboardRoad(state: GameState, playerIdx: number): boolean {
	const p = state.players[playerIdx]
	if (!p || p.curse !== 'nomadism') return false
	if (
		nomadismRoadCountFor(state, playerIdx) >=
		winRoadsRequiredFor(p.curse, p.bonus)
	)
		return false
	if (!canAffordAnyCost(p, BUILD_COSTS.road)) return false
	return validBuildRoadEdges(state, playerIdx).length === 0
}

// --- Longest Road (must match lib/catan/longestRoad) -----------------------

const LONGEST_ROAD_THRESHOLD = 5

function longestRoadFor(state: GameState, playerIdx: number): number {
	const ownEdges: Edge[] = []
	for (const edge of boardFor(state.variant).edges) {
		if (ownsRoadFor(state, playerIdx, edge)) ownEdges.push(edge)
	}
	if (ownEdges.length === 0) return 0

	let best = 0
	const used = new Set<Edge>()
	for (const start of ownEdges) {
		const [a, b] = edgeEndpoints(start)
		used.add(start)
		const lenA = longestRoadWalk(state, playerIdx, a, used)
		const lenB = longestRoadWalk(state, playerIdx, b, used)
		used.delete(start)
		const local = Math.max(lenA, lenB)
		if (local > best) best = local
		if (best === ownEdges.length) return best
	}
	return best
}

function longestRoadWalk(
	state: GameState,
	playerIdx: number,
	head: Vertex,
	used: Set<Edge>
): number {
	const vs = vertexStateOf(state, head)
	if (
		vs.occupied &&
		vs.player !== playerIdx &&
		state.players[playerIdx]?.bonus !== 'caravaner'
	)
		return used.size
	let best = used.size
	for (const e of boardFor(state.variant).adjacentEdges[head]) {
		if (used.has(e)) continue
		if (!ownsRoadFor(state, playerIdx, e)) continue
		const [a, b] = edgeEndpoints(e)
		const next = a === head ? b : a
		used.add(e)
		const len = longestRoadWalk(state, playerIdx, next, used)
		used.delete(e)
		if (len > best) best = len
	}
	return best
}

function recomputeLongestRoad(state: GameState): number | null {
	const lengths = state.players.map((_, i) =>
		effectiveLongestRoadLength(state, i, longestRoadFor(state, i))
	)
	let bestIdx: number | null = null
	let bestLen = LONGEST_ROAD_THRESHOLD - 1
	lengths.forEach((len, i) => {
		if (len > bestLen) {
			bestLen = len
			bestIdx = i
		}
	})
	if (bestIdx === null) return null
	const tiedAtLead = lengths
		.map((len, i) => ({ len, i }))
		.filter((e) => e.len === bestLen)
	if (tiedAtLead.length > 1) {
		if (
			state.longestRoad !== null &&
			tiedAtLead.some((e) => e.i === state.longestRoad)
		) {
			return state.longestRoad
		}
		return null
	}
	return bestIdx
}

// --- Victory (must match lib/catan/dev.totalVP) ----------------------------
//
// Threshold is 10 by default, 11 under the `ambition` curse, 9 under the
// `thrill_seeker` bonus — see winVPThresholdFor. findWinner does the
// comparison.

function totalVP(state: GameState, playerIdx: number): number {
	const p = state.players[playerIdx]
	let vp = 0
	for (const v of Object.values(state.vertices)) {
		if (v?.occupied && v.player === playerIdx) {
			vp +=
				v.building === 'super_city'
					? 3
					: v.building === 'obelisk'
						? 5
						: v.building === 'city'
							? 2
							: 1
		}
	}
	for (const v of Object.values(state.caravanVertices ?? {})) {
		if (v?.player === playerIdx) vp += v.building === 'city' ? 2 : 1
	}
	if (state.largestArmy === playerIdx) vp += 2
	if (state.longestRoad === playerIdx) vp += 2
	vp += p.carpenterVP ?? 0
	vp += populistBonusVPFor(state, playerIdx)
	for (const e of p.devCards) {
		if (e.id === 'victory_point') vp += 1
	}
	return vp
}

// Populist: each settlement (NOT cities/super_cities) whose total adjacent
// producing-hex pips sum to < 5 is worth +1 VP.
function pipCountFor(hexNumber: number): number {
	switch (hexNumber) {
		case 2:
		case 12:
			return 1
		case 3:
		case 11:
			return 2
		case 4:
		case 10:
			return 3
		case 5:
		case 9:
			return 4
		case 6:
		case 8:
			return 5
	}
	return 0
}

function pipsAtVertex(state: GameState, vertex: Vertex): number {
	let pips = 0
	for (const h of boardFor(state.variant).adjacentHexes[vertex]) {
		const hd = state.hexes[h]
		if (hd.resource === null) continue
		pips += pipCountFor(hd.number)
	}
	return pips
}

function populistBonusVPFor(state: GameState, playerIdx: number): number {
	if (state.players[playerIdx]?.bonus !== 'populist') return 0
	let n = 0
	for (const [vid, vs] of Object.entries(state.vertices)) {
		if (!vs?.occupied) continue
		if (vs.player !== playerIdx) continue
		if (vs.building !== 'settlement') continue
		if (pipsAtVertex(state, vid as Vertex) < 5) n += 1
	}
	return n
}

function superCityCount(state: GameState, playerIdx: number): number {
	let n = 0
	for (const v of Object.values(state.vertices)) {
		if (
			v?.occupied &&
			v.player === playerIdx &&
			v.building === 'super_city'
		)
			n += 1
	}
	return n
}

const METROPOLITAN_SUPER_CITY_CAP = 1

function canBuildMoreSuperCities(state: GameState, playerIdx: number): boolean {
	if (state.players[playerIdx]?.bonus !== 'metropolitan') return false
	return superCityCount(state, playerIdx) < METROPOLITAN_SUPER_CITY_CAP
}

const WHEAT_IN_CITY_COST = 2

function metropolitanWheatSwapDelta(
	bonus: BonusId | undefined,
	requested: number
): number {
	if (bonus !== 'metropolitan') return 0
	if (!Number.isInteger(requested)) return 0
	if (requested < 0) return 0
	if (requested > WHEAT_IN_CITY_COST) return WHEAT_IN_CITY_COST
	return requested
}

function metropolitanCityCost(
	bonus: BonusId | undefined,
	delta: number
): ResourceHand {
	const d = metropolitanWheatSwapDelta(bonus, delta)
	return {
		brick: 0,
		wood: 0,
		sheep: 0,
		wheat: WHEAT_IN_CITY_COST - d,
		ore: 3 + d,
	}
}

// Inlined into `requiredDiscards`; kept here as the parallel mirror of
// the lib/catan/bonus helper so client and server stay symmetric.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function shepherdEffectiveHandSize(p: PlayerState): number {
	let n = 0
	for (const r of RESOURCES) {
		if (p.bonus === 'shepherd' && r === 'sheep') continue
		n += p.resources[r]
	}
	return n
}

// Hand over the pair declared by `shepherd_swap` and clear it. Called at every
// point a roll resolves to `main` — all three exits of the 7-chain included —
// so the declared cards are never in hand while a discard or a steal can reach
// them. Mirror of lib/catan/bonus.ts.
function applyShepherdPayout(
	state: GameState,
	idx: number
): { players: PlayerState[]; events: unknown[] } {
	const pending = state.players[idx]?.shepherdPending
	if (!pending) return { players: state.players, events: [] }
	const gain = emptyHand()
	gain[pending[0]] += 1
	gain[pending[1]] += 1
	const players = state.players.map((p, i) => {
		if (i !== idx) return p
		const next = { ...p.resources }
		for (const r of RESOURCES) next[r] += gain[r]
		const paid: PlayerState = { ...p, resources: next }
		delete paid.shepherdPending
		return paid
	})
	return {
		players,
		events: [
			{
				kind: 'shepherd_payout',
				player: idx,
				gain,
				at: new Date().toISOString(),
			},
		],
	}
}

// Flat where the table size says so; otherwise 2 before the player's first
// city, 3 after. Mirror of lib/catan/bonus.ts.
function ritualCardCost(state: GameState, playerIdx: number): number {
	const flat =
		BONUS_SIZE_VARIANTS.ritualist?.[gameSizeFor(state.players.length)]
			?.cardCost
	if (flat !== undefined) return flat
	let cities = 0
	for (const v of Object.values(state.vertices)) {
		if (!v?.occupied || v.player !== playerIdx) continue
		if (v.building === 'city' || v.building === 'super_city') cities += 1
	}
	return cities >= 1 ? 3 : 2
}

function isValidRitualTotal(total: unknown): total is number {
	if (typeof total !== 'number') return false
	if (!Number.isInteger(total)) return false
	if (total < 2 || total > 12) return false
	return total !== 7
}

function dicePairForTotal(total: number): DiceRoll {
	for (let a = 1; a <= 6; a++) {
		const b = total - a
		if (b >= 1 && b <= 6) {
			return { a: a as DieFace, b: b as DieFace }
		}
	}
	throw new Error(`no dice pair sums to ${total}`)
}

// Mirror of lib/catan/bonus.ts fortuneTellerGainMultiplier.
function fortuneTellerGainMultiplier(size: GameSize): number {
	return BONUS_SIZE_VARIANTS.fortune_teller?.[size]?.gainMultiplier ?? 1
}

function fortuneTellerTriggersOn(
	bonus: BonusId | undefined,
	dice: DiceRoll
): boolean {
	if (bonus !== 'fortune_teller') return false
	if (dice.a === dice.b) return true
	if (dice.a + dice.b === 7) return true
	return false
}

function curioCollectorTriggers(
	bonus: BonusId | undefined,
	total: number,
	gainedCount: number
): boolean {
	if (bonus !== 'curio_collector') return false
	if (total !== 2 && total !== 12) return false
	return gainedCount >= 1
}

const CURIO_CARDS_PER_RESOURCE = 3

function curioPickSize(cardsGained: number): number {
	return CURIO_CARDS_PER_RESOURCE * cardsGained
}

// Open the collector's deferred pick when their roll resolves to `main`. Called
// at every such exit (the non-7 path and all three 7-chain exits), mirroring
// `applyShepherdPayout`'s contract. `thisRollContribution` is what this very
// roll added to the active seat's `curioOwed` (0 on a 7 or a non-collector);
// everything owed BEFORE it becomes the pick's `count`, and `curioOwed` is left
// holding only this roll's contribution (deferred to the collector's next
// turn). No-op (phase unchanged) when nothing was owed before this roll.
function wrapCurioPick(
	phase: Phase,
	players: PlayerState[],
	activeIdx: number,
	thisRollContribution: number
): { phase: Phase; players: PlayerState[] } {
	const owedBefore =
		(players[activeIdx]?.curioOwed ?? 0) - thisRollContribution
	const carried = Math.max(0, thisRollContribution)
	const nextPlayers = players.map((p, i) => {
		if (i !== activeIdx) return p
		if ((p.curioOwed ?? 0) === carried) return p
		const next: PlayerState = { ...p }
		if (carried > 0) next.curioOwed = carried
		else delete next.curioOwed
		return next
	})
	if (owedBefore <= 0) return { phase, players: nextPlayers }
	return {
		phase: {
			kind: 'curio_pick',
			resume: phase,
			owner: activeIdx,
			count: owedBefore,
		},
		players: nextPlayers,
	}
}

function hexesAdjacentTo(hex: Hex, variant: Variant): Hex[] {
	const board = boardFor(variant)
	const seen = new Set<Hex>()
	for (const v of board.adjacentVertices[hex]) {
		for (const h of board.adjacentHexes[v]) {
			if (h === hex) continue
			seen.add(h)
		}
	}
	return Array.from(seen)
}

// Where a forger's token sits. Seeded to the robber's starting hex (the
// desert) at bonus lock-in, so the fallback only fires for a forger dealt
// before the seeding existed — there the token materialises on the robber's
// current hex the first time anything reads it.
function forgerTokenHex(p: PlayerState, robberHex: Hex): Hex {
	return p.forgerToken ?? robberHex
}

// The move is compulsory: a forger cannot roll until the token has left the
// hex it's standing on.
function mustMoveForgerToken(p: PlayerState): boolean {
	return p.bonus === 'forger' && !p.forgerMovedThisTurn
}

// Hand over the forger's accumulated copied cards and clear the owed bucket.
// Called at every point the forger's OWN roll resolves to `main`, so the cards
// land at the start of the forger's turn (after the roll) and no 7 in between
// can take them; when their own roll triggered the copy, `forgerOwed` already
// holds it here, so it lands at once. No-op when nothing is owed.
function applyForgerPayout(
	state: GameState,
	idx: number
): { players: PlayerState[]; paid: boolean } {
	const owed = state.players[idx]?.forgerOwed
	if (!owed) return { players: state.players, paid: false }
	let total = 0
	for (const r of RESOURCES) total += owed[r]
	if (total <= 0) return { players: state.players, paid: false }
	const players = state.players.map((p, i) => {
		if (i !== idx) return p
		const next = { ...p.resources }
		for (const r of RESOURCES) next[r] += owed[r]
		const paid: PlayerState = { ...p, resources: next }
		delete paid.forgerOwed
		return paid
	})
	return { players, paid: true }
}

// Mirror of lib/catan/bonus.ts: wheat and sheep are interchangeable, ore is not.
const SCOUT_SWAP_RESOURCES: readonly Resource[] = ['sheep', 'wheat']

function isValidScoutSwap(swap: { from: Resource; to: Resource }): boolean {
	if (!SCOUT_SWAP_RESOURCES.includes(swap.from)) return false
	if (!SCOUT_SWAP_RESOURCES.includes(swap.to)) return false
	if (swap.from === swap.to) return false
	return true
}

function scoutDevCardCost(swap?: {
	from: Resource
	to: Resource
}): ResourceHand {
	const out: ResourceHand = {
		brick: 0,
		wood: 0,
		sheep: 1,
		wheat: 1,
		ore: 1,
	}
	if (swap && isValidScoutSwap(swap)) {
		out[swap.from] -= 1
		out[swap.to] += 1
	}
	return out
}

// True if a scout can buy a dev card by any swap route (or the standard cost).
function canScoutAffordDevCard(hand: ResourceHand): boolean {
	if (canAfford(hand, scoutDevCardCost())) return true
	for (const from of SCOUT_SWAP_RESOURCES) {
		for (const to of SCOUT_SWAP_RESOURCES) {
			if (from === to) continue
			if (canAfford(hand, scoutDevCardCost({ from, to }))) return true
		}
	}
	return false
}

const SCOUT_PEEK_SIZE = 2

const ROAD_REFUND: ResourceHand = {
	brick: 1,
	wood: 1,
	sheep: 0,
	wheat: 0,
	ore: 0,
}
const SETTLEMENT_REFUND: ResourceHand = {
	brick: 1,
	wood: 1,
	sheep: 1,
	wheat: 1,
	ore: 0,
}
const CITY_REFUND: ResourceHand = {
	brick: 0,
	wood: 0,
	sheep: 0,
	wheat: 2,
	ore: 3,
}
const SUPER_CITY_REFUND: ResourceHand = CITY_REFUND

function roadLiquidationBlocked(
	state: GameState,
	playerIdx: number,
	edge: Edge
): boolean {
	const board = boardFor(state.variant)
	const [a, b] = edge.split(' - ') as [Vertex, Vertex]
	const endpointHeld = (v: Vertex): boolean => {
		const vs = state.vertices[v]
		if (vs?.occupied && vs.player === playerIdx) return true
		return board.adjacentEdges[v].some((e) => {
			if (e === edge) return false
			const es = state.edges[e]
			return !!es?.occupied && es.player === playerIdx
		})
	}
	return endpointHeld(a) && endpointHeld(b)
}

// --- Set 3 bonus helpers (must match lib/catan/bonus) ----------------------

// Plutocrat: bump every resource gained ≥ 2 of by 50% (floor).
function plutocratGain(hand: ResourceHand): ResourceHand {
	const out = { ...hand }
	for (const r of RESOURCES) {
		if (out[r] >= 2) out[r] += Math.floor(out[r] / 2)
	}
	return out
}

// Merchant: 1:1 side-conversion attached to a bank trade.
type MerchantAddon = { resource: Resource; count: number; take: ResourceHand }

function singleGiveResource(give: ResourceHand): Resource | null {
	let found: Resource | null = null
	for (const r of RESOURCES) {
		if (give[r] > 0) {
			if (found) return null
			found = r
		}
	}
	return found
}

function isValidMerchantAddon(
	give: ResourceHand,
	addon: MerchantAddon
): boolean {
	if (!Number.isInteger(addon.count) || addon.count < 1) return false
	const giveRes = singleGiveResource(give)
	if (giveRes === null || addon.resource !== giveRes) return false
	let takeTotal = 0
	for (const r of RESOURCES) {
		if (addon.take[r] < 0) return false
		takeTotal += addon.take[r]
	}
	return takeTotal === addon.count
}

// Fencer.
const FENCE_COST: ResourceHand = {
	brick: 0,
	wood: 1,
	sheep: 0,
	wheat: 0,
	ore: 0,
}
const FENCE_UPGRADE_COST: ResourceHand = {
	brick: 1,
	wood: 0,
	sheep: 0,
	wheat: 0,
	ore: 0,
}

function fenceOwner(state: GameState, edge: Edge): number | null {
	const owner = state.fenceTokens?.[edge]
	return owner === undefined ? null : owner
}

function isFenceReservedAgainst(
	state: GameState,
	edge: Edge,
	playerIdx: number
): boolean {
	const owner = fenceOwner(state, edge)
	return owner !== null && owner !== playerIdx
}

function isOwnFence(state: GameState, edge: Edge, playerIdx: number): boolean {
	return fenceOwner(state, edge) === playerIdx
}

function fenceCountFor(state: GameState, playerIdx: number): number {
	let n = 0
	for (const owner of Object.values(state.fenceTokens ?? {})) {
		if (owner === playerIdx) n++
	}
	return n
}

// Smith: brick ↔ ore fungible for builds, dev cards, ports.
function smithComponent(cost: ResourceHand): 'brick' | 'ore' | null {
	if (cost.brick > 0) return 'brick'
	if (cost.ore > 0) return 'ore'
	return null
}

function isValidSmithSwap(standardCost: ResourceHand, swap: number): boolean {
	if (!Number.isInteger(swap) || swap < 0) return false
	const comp = smithComponent(standardCost)
	if (comp === null) return swap === 0
	return swap <= standardCost[comp]
}

function smithCostOf(
	bonus: BonusId | undefined,
	standardCost: ResourceHand,
	swap: number
): ResourceHand {
	if (bonus !== 'smith') return standardCost
	const comp = smithComponent(standardCost)
	if (comp === null) return standardCost
	const k = Math.max(0, Math.min(swap ?? 0, standardCost[comp]))
	const other: 'brick' | 'ore' = comp === 'brick' ? 'ore' : 'brick'
	const out = { ...standardCost }
	out[comp] = standardCost[comp] - k
	out[other] = standardCost[other] + k
	return out
}

function smithPortResourceOk(
	locked: Resource | null,
	giveResource: Resource,
	isSmith: boolean
): boolean {
	if (locked === null || giveResource === locked) return true
	if (!isSmith) return false
	if (locked === 'brick' && giveResource === 'ore') return true
	if (locked === 'ore' && giveResource === 'brick') return true
	return false
}

// Investor.
const INVESTOR_ACTIVATE_VP = 3
const INVEST_TRIO = 3
const INVESTOR_MAX_TOKENS = 6

function investorTokenCount(p: PlayerState): number {
	const inv = p.investments
	if (!inv) return 0
	let n = 0
	for (const r of RESOURCES) n += inv[r] ?? 0
	return n
}

// Mirror of lib/catan/bonus.ts investorActivateVPFor.
function investorActivateVPFor(size: GameSize): number {
	return (
		BONUS_SIZE_VARIANTS.investor?.[size]?.activateVP ?? INVESTOR_ACTIVATE_VP
	)
}

function canInvest(
	p: PlayerState,
	resource: Resource,
	vp: number,
	size: GameSize
): boolean {
	if (p.bonus !== 'investor') return false
	if (vp < investorActivateVPFor(size)) return false
	if (investorTokenCount(p) >= INVESTOR_MAX_TOKENS) return false
	return p.resources[resource] >= INVEST_TRIO
}

function investorPayout(p: PlayerState): ResourceHand {
	const out: ResourceHand = { brick: 0, wood: 0, sheep: 0, wheat: 0, ore: 0 }
	const inv = p.investments
	if (!inv) return out
	for (const r of RESOURCES) out[r] = inv[r] ?? 0
	return out
}

// Pay one card per investment token to `idx`. Applied once their roll has
// resolved — on a 7 that means after every owed discard is in — so the payout
// can never push the investor over the discard threshold (mirrors the nomad
// deferral in applyNomadProduce / handleDiscard).
function applyInvestorPayout(
	state: GameState,
	idx: number
): { players: PlayerState[]; events: unknown[] } {
	const p = state.players[idx]
	if (
		p?.bonus !== 'investor' ||
		investorTokenCount(p) === 0 ||
		totalVP(state, idx) <
			investorActivateVPFor(gameSizeFor(state.players.length))
	) {
		return { players: state.players, events: [] }
	}
	const payout = investorPayout(p)
	const players = state.players.map((pp, i) => {
		if (i !== idx) return pp
		const next = { ...pp.resources }
		for (const r of RESOURCES) next[r] += payout[r]
		return { ...pp, resources: next }
	})
	return {
		players,
		events: [
			{
				kind: 'investor_payout',
				player: idx,
				gain: payout,
				at: new Date().toISOString(),
			},
		],
	}
}

// Magician.
function isValidMagicTarget(actualTotal: number, target: number): boolean {
	if (!Number.isInteger(target)) return false
	if (target < 2 || target > 12) return false
	return target !== actualTotal
}

// Mirror of lib/catan/bonus.ts magicianCanCast. No size declares a cooldown
// today, so this reduces to "are they the magician"; the check stays so
// re-adding one is a BONUS_SIZE_VARIANTS edit alone. A player's turns are
// exactly `players.length` rounds apart.
function magicianCanCast(state: GameState, playerIdx: number): boolean {
	const p = state.players[playerIdx]
	if (p?.bonus !== 'magician') return false
	const size = gameSizeFor(state.players.length)
	if (!BONUS_SIZE_VARIANTS.magician?.[size]?.cooldown) return true
	if (p.lastMagicRound === undefined) return true
	return state.round > p.lastMagicRound + state.players.length
}

function magicDiscardCount(
	actualTotal: number,
	target: number,
	size: GameSize
): number {
	const plus = BONUS_SIZE_VARIANTS.magician?.[size]?.discardPlus ?? 1
	return Math.abs(target - actualTotal) + plus
}

// Haunt. Mirrors lib/catan/bonus.resolveHauntGhosts: a spot spawns its ghost
// once the spot itself or any neighbor holds another player's building.
const HAUNT_SPOT_COUNT = 2

function resolveHauntGhosts(state: GameState): {
	state: GameState
	spawned: { player: number; vertex: Vertex }[]
} {
	const board = boardFor(state.variant)
	const spawned: { player: number; vertex: Vertex }[] = []
	const players = state.players.map((p, idx) => {
		if (p.bonus !== 'haunt' || !p.hauntSpots?.length) return p
		// Only another player's building triggers a spot (any builder's in
		// legacy games — see `hauntLegacyAnyBuilder`).
		const occupied = (v: Vertex) => {
			const vs = state.vertices[v]
			return (
				!!vs?.occupied && (vs.player !== idx || !!p.hauntLegacyAnyBuilder)
			)
		}
		const remaining: Vertex[] = []
		const ghosts = [...(p.ghosts ?? [])]
		for (const spot of p.hauntSpots) {
			if (occupied(spot) || board.neighborVertices[spot].some(occupied)) {
				ghosts.push(spot)
				spawned.push({ player: idx, vertex: spot })
			} else {
				remaining.push(spot)
			}
		}
		if (remaining.length === p.hauntSpots.length) return p
		return { ...p, hauntSpots: remaining, ghosts }
	})
	if (spawned.length === 0) return { state, spawned }
	return { state: { ...state, players }, spawned }
}

// --- Set 4 bonus helpers (must match lib/catan/bonus) ----------------------

// monk
function monkWindowOpen(p: PlayerState | undefined): boolean {
	return p?.bonus === 'monk' && !!p.monkCollecting
}

function openMonkWindowOnEndTurn(p: PlayerState | undefined): boolean {
	return p?.bonus === 'monk' && !p.builtThisTurn
}

function monkKeepCount(pool: ResourceHand): number {
	return Math.ceil(handTotal(pool) / 2)
}

function isValidMonkKeep(pool: ResourceHand, keep: ResourceHand): boolean {
	for (const r of RESOURCES) {
		if (!Number.isInteger(keep[r]) || keep[r] < 0) return false
		if (keep[r] > pool[r]) return false
	}
	return handTotal(keep) === monkKeepCount(pool)
}

// Mirrors lib/catan/bonus.forcedMonkKeep.
function forcedMonkKeep(pool: ResourceHand): ResourceHand | null {
	const kinds = RESOURCES.filter((r) => pool[r] > 0)
	const count = monkKeepCount(pool)
	if (count === handTotal(pool)) return { ...pool }
	if (kinds.length !== 1) return null
	return { ...emptyHand(), [kinds[0]]: count }
}

// mad_scientist
const MAD_SCIENTIST_EACH = 3

function madScientistWins(p: PlayerState | undefined): boolean {
	if (p?.bonus !== 'mad_scientist') return false
	return RESOURCES.every((r) => p.resources[r] >= MAD_SCIENTIST_EACH)
}

// slot_jockey
const SLOT_JACKPOT = 3

function slotCounterOf(p: PlayerState | undefined): number {
	return p?.slotCounter ?? 0
}

function bumpedSlot(current: number): { counter: number; triggered: boolean } {
	const next = current + 1
	if (next >= SLOT_JACKPOT) return { counter: 0, triggered: true }
	return { counter: next, triggered: false }
}

// high_priest
const OBELISK_VP = 5
const OBELISK_PRODUCTION = 2
const OBELISK_DISCARD = 10

function controlsNoCity(state: GameState, playerIdx: number): boolean {
	for (const v of Object.values(state.vertices)) {
		if (v?.occupied && v.player === playerIdx && v.building === 'city') {
			return false
		}
	}
	return true
}

function obeliskCount(state: GameState, playerIdx: number): number {
	let n = 0
	for (const v of Object.values(state.vertices)) {
		if (v?.occupied && v.player === playerIdx && v.building === 'obelisk') {
			n += 1
		}
	}
	return n
}

function ownsPlainSettlement(state: GameState, playerIdx: number): boolean {
	for (const v of Object.values(state.vertices)) {
		if (
			v?.occupied &&
			v.player === playerIdx &&
			v.building === 'settlement'
		) {
			return true
		}
	}
	return false
}

function canBuildObelisk(state: GameState, playerIdx: number): boolean {
	const p = state.players[playerIdx]
	if (p?.bonus !== 'high_priest') return false
	if (!controlsNoCity(state, playerIdx)) return false
	if (obeliskCount(state, playerIdx) > 0) return false
	if (!ownsPlainSettlement(state, playerIdx)) return false
	return handTotal(p.resources) >= OBELISK_DISCARD
}

function isValidObeliskDiscard(
	hand: ResourceHand,
	discard: ResourceHand
): boolean {
	for (const r of RESOURCES) {
		if (!Number.isInteger(discard[r]) || discard[r] < 0) return false
		if (discard[r] > hand[r]) return false
	}
	return handTotal(discard) === OBELISK_DISCARD
}

// --- Set 4 roll-chain helpers ----------------------------------------------

// Monk: close the roller's capture window and, if any copies accrued, open the
// keep-pick over them. Applied at every roll→main exit for the roller — their
// own roll is the window's last capture, so it closes here whether they rolled
// a number or a 7. A pick with only one possible keep is applied here instead
// (its `monk_kept` pushed onto `events`), so the monk never sees a no-choice
// prompt.
function closeMonkWindowWrap(
	phase: Phase,
	players: PlayerState[],
	rollerIdx: number,
	events: unknown[]
): { phase: Phase; players: PlayerState[] } {
	if (!monkWindowOpen(players[rollerIdx])) return { phase, players }
	const pool = players[rollerIdx].monkCopies ?? emptyHand()
	const forced = handTotal(pool) > 0 ? forcedMonkKeep(pool) : null
	const nextPlayers = players.map((p, i) => {
		if (i !== rollerIdx) return p
		const n = { ...p }
		delete n.monkCollecting
		delete n.monkCopies
		if (forced) {
			const r = { ...n.resources }
			for (const x of RESOURCES) r[x] += forced[x]
			n.resources = r
		}
		return n
	})
	if (handTotal(pool) <= 0) return { phase, players: nextPlayers }
	if (forced) {
		events.push({
			kind: 'monk_kept',
			player: rollerIdx,
			keep: forced,
			at: new Date().toISOString(),
		})
		return { phase, players: nextPlayers }
	}
	return {
		phase: {
			kind: 'monk_pick',
			resume: phase,
			owner: rollerIdx,
			pool,
			keep: monkKeepCount(pool),
		},
		players: nextPlayers,
	}
}

// Slot jockey: bump every jockey's 7-counter. No reset here — the counter is
// persisted through the robber chain and the reset happens when the free build
// is granted at the exit (`wrapSlotBuild`).
function bumpSlotCountersForSeven(players: PlayerState[]): PlayerState[] {
	return players.map((p) =>
		p.bonus === 'slot_jockey'
			? { ...p, slotCounter: slotCounterOf(p) + 1 }
			: p
	)
}

// Slot jockey: at a 7-chain exit, open a free build for every jockey whose
// counter reached the jackpot (reset to 0), nesting when several triggered.
function wrapSlotBuild(
	phase: Phase,
	players: PlayerState[]
): { phase: Phase; players: PlayerState[] } {
	let outPhase = phase
	let outPlayers = players
	players.forEach((p, i) => {
		if (p.bonus === 'slot_jockey' && slotCounterOf(p) >= SLOT_JACKPOT) {
			outPlayers = outPlayers.map((q, j) =>
				j === i ? { ...q, slotCounter: 0 } : q
			)
			outPhase = { kind: 'slot_build', resume: outPhase, owner: i }
		}
	})
	return { phase: outPhase, players: outPlayers }
}

function vpCardCountsByPlayer(state: GameState): Record<number, number> {
	const out: Record<number, number> = {}
	state.players.forEach((p, i) => {
		let n = 0
		for (const e of p.devCards) if (e.id === 'victory_point') n++
		if (n > 0) out[i] = n
	})
	return out
}

// Returns the first player (by index) who meets their victory conditions,
// or null. "Meets" = totalVP ≥ bonus/curse-specific VP threshold (10
// default, 11 under ambition, 9 under thrill_seeker) AND, if cursed with
// nomadism, ≥ 10 roads (off-board ones included). All VP (including hidden VP cards)
// counts.
function findWinner(state: GameState): number | null {
	for (let i = 0; i < state.players.length; i++) {
		const bonus = bonusOf(state, i)
		const curse = curseOf(state, i)
		if (totalVP(state, i) < winVPThresholdFor(bonus, curse)) continue
		const roadsNeeded = winRoadsRequiredFor(curse, bonus)
		if (roadsNeeded > 0 && nomadismRoadCountFor(state, i) < roadsNeeded)
			continue
		return i
	}
	return null
}

// Runs the end-of-action bookkeeping shared by every handler that could
// shift Longest Road or push a player to victory:
//   1. Recompute Longest Road (opt-in — only handlers that touched the road
//      graph pass `recomputeRoads: true`). Pushes `longest_road_changed` event
//      + `longest_road` column update on change.
//   2. Scan for a winner (totalVP >= 10). If found, flip phase to `game_over`,
//      mark the games row as complete, and push `game_complete` event.
//
// Mutates `stateUpdate` + `events` in place. Returns the winner index (or
// null) so the caller can populate games.status / games.winner.
function applyEndOfActionChecks(
	nextState: GameState,
	stateUpdate: Record<string, unknown>,
	events: unknown[],
	opts: { recomputeRoads: boolean }
): number | null {
	const at = new Date().toISOString()
	let cur = nextState

	if (opts.recomputeRoads) {
		const newHolder = recomputeLongestRoad(cur)
		if (newHolder !== cur.longestRoad) {
			cur = { ...cur, longestRoad: newHolder }
			stateUpdate.longest_road = newHolder
			events.push({ kind: 'longest_road_changed', player: newHolder, at })
		}
	}

	const winner = findWinner(cur)
	if (winner !== null) {
		const gameOverPhase: Phase = { kind: 'game_over' }
		stateUpdate.phase = gameOverPhase
		events.push({
			kind: 'game_complete',
			winner,
			at,
			vpCards: vpCardCountsByPlayer(cur),
		})
	}
	return winner
}

// Commits `stateUpdate` to game_states and `events` (plus optional
// winner/status) to games. Matches the two-step write pattern used across
// handlers; factored out so end-of-action flows stay readable.
async function commitActionWrite(
	admin: SupabaseClient,
	game: GameRow,
	stateUpdate: Record<string, unknown>,
	events: unknown[],
	winner: number | null,
	// The post-action state, passed only so a completing game can be summarized
	// into game_results. Omitted by callers that can't finish a game.
	nextState?: GameState,
	opts?: {
		// Extra columns merged into the games update — `forfeits` / `end_votes`.
		gameFields?: Record<string, unknown>
		// Ends the game with no winner and no game_results rows. A canceled
		// game contributes nothing to anyone's stats, which is enforced by
		// never writing the summary in the first place.
		canceled?: boolean
		// Stamps game_results.forfeit. Only meaningful alongside a winner.
		byForfeit?: boolean
	}
): Promise<Response | null> {
	// A declaration that doesn't end the game touches only the games row, and
	// PostgREST rejects an empty PATCH body — so an empty update is a no-op,
	// not a write.
	if (Object.keys(stateUpdate).length > 0) {
		const { error: stateErr } = await admin
			.from('game_states')
			.update(stateUpdate)
			.eq('game_id', game.id)
		if (stateErr) return err(500, 'could not update state')
	}

	const gameUpdate: Record<string, unknown> = {
		events: [...(game.events ?? []), ...events],
		...opts?.gameFields,
	}
	if (opts?.canceled) {
		gameUpdate.status = 'canceled'
		gameUpdate.completed_at = new Date().toISOString()
	} else if (winner !== null) {
		gameUpdate.status = 'complete'
		gameUpdate.winner = winner
		gameUpdate.completed_at = new Date().toISOString()
	}
	const { error: gameErr } = await admin
		.from('games')
		.update(gameUpdate)
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	if (winner !== null && nextState && !opts?.canceled) {
		// `applyEndOfActionChecks` may have moved Longest Road after the caller
		// built `nextState`, and that's worth 2 VP — read the change back off
		// the state update rather than scoring a stale holder.
		const finalState: GameState =
			'longest_road' in stateUpdate
				? {
						...nextState,
						longestRoad: stateUpdate.longest_road as number | null,
					}
				: nextState
		await writeGameResults(
			admin,
			game,
			finalState,
			winner,
			events,
			opts?.byForfeit ?? false
		)
	}
	return null
}

// Per-player summary of a finished game, backing the Stats tab (final scores
// are otherwise unrecoverable — game_states stays live-shaped, not archival).
//
// Best-effort: the game is already over and the caller is owed its 200, so a
// failure here only logs. `dev/backfill-game-results.ts` can rebuild any row.
async function writeGameResults(
	admin: SupabaseClient,
	game: GameRow,
	state: GameState,
	winner: number,
	newEvents: unknown[],
	// The game ended because everyone else forfeited, not by play. Such a game
	// counts toward games played and win rate only — see lib/stats.ts.
	forfeit: boolean
): Promise<void> {
	const points = state.players.map((_, i) => totalVP(state, i))
	const offered = offeredCardsByPlayer([...(game.events ?? []), ...newEvents])
	const completedAt = new Date().toISOString()
	const rows = game.player_order.map((userId, i) => ({
		game_id: game.id,
		user_id: userId,
		player_index: i,
		points: points[i],
		// Ties share the better rank. The winner crossed the threshold, so
		// nobody is above them and this always yields 1 for them.
		placement: 1 + points.filter((p) => p > points[i]).length,
		won: i === winner,
		turns: state.round,
		player_count: game.player_order.length,
		bonus: bonusOf(state, i) ?? null,
		curse: curseOf(state, i) ?? null,
		offered_bonuses: offered[i]?.bonuses ?? null,
		offered_curses: offered[i]?.curses ?? null,
		completed_at: completedAt,
		forfeit,
	}))
	const { error } = await admin
		.from('game_results')
		.upsert(rows, { onConflict: 'game_id,user_id' })
	if (error) console.error('[game_results] write failed', error.message)
}

// What each seat was dealt, off their `bonus_chosen` event. `curses` is absent
// on games played before curses could be chosen.
function offeredCardsByPlayer(
	events: unknown[]
): Record<number, { bonuses: string[]; curses: string[] | undefined }> {
	const out: Record<
		number,
		{ bonuses: string[]; curses: string[] | undefined }
	> = {}
	for (const e of events) {
		const ev = e as {
			kind?: string
			player?: number
			offered?: string[]
			offeredCurses?: string[]
		}
		if (ev?.kind !== 'bonus_chosen') continue
		if (typeof ev.player !== 'number' || !Array.isArray(ev.offered))
			continue
		out[ev.player] = {
			bonuses: ev.offered,
			curses: Array.isArray(ev.offeredCurses)
				? ev.offeredCurses
				: undefined,
		}
	}
	return out
}

// --- Trade rules (must match lib/catan/trade) ------------------------------

// The active player may hold up to this many open offers at once.
const MAX_OPEN_TRADES = 5

function addHands(a: ResourceHand, b: ResourceHand): ResourceHand {
	const out: ResourceHand = { brick: 0, wood: 0, sheep: 0, wheat: 0, ore: 0 }
	for (const r of RESOURCES) out[r] = a[r] + b[r]
	return out
}

// The open offers on a `main` phase, tolerant of the legacy single-offer shape
// (`trade: TradeOffer | null`) on rows written before multi-trade.
function openTradesOf(phase: {
	trades?: TradeOffer[] | null
	trade?: TradeOffer | null
}): TradeOffer[] {
	if (Array.isArray(phase.trades)) return phase.trades
	return phase.trade ? [phase.trade] : []
}

// Ids of the proposer's open offers whose `give` their current hand can no
// longer cover — the auto-cancel cascade after an offer executes.
function unaffordableOfferIds(
	offers: TradeOffer[],
	proposerIdx: number,
	resources: ResourceHand
): string[] {
	return offers
		.filter((o) => o.from === proposerIdx && !canAfford(resources, o.give))
		.map((o) => o.id)
}

// After an offer executes and the proposer's hand (post-swap) shrinks, drop the
// executed offer and auto-cancel any remaining offers the proposer can no longer
// afford. Returns the surviving offers and a `trade_canceled` event per drop
// (same shape as a manual cancel, so ActionLog + recipients' banners resolve
// identically). No push is sent for an auto-cancel.
function resolveTradesAfterSwap(
	trades: TradeOffer[],
	executedId: string,
	proposerIdx: number,
	proposerResources: ResourceHand,
	at: string
): { nextTrades: TradeOffer[]; cancelEvents: Record<string, unknown>[] } {
	const remaining = trades.filter((o) => o.id !== executedId)
	const cancelled = new Set(
		unaffordableOfferIds(remaining, proposerIdx, proposerResources)
	)
	const nextTrades = remaining.filter((o) => !cancelled.has(o.id))
	const cancelEvents = [...cancelled].map((offer_id) => ({
		kind: 'trade_canceled',
		offer_id,
		from: proposerIdx,
		at,
	}))
	return { nextTrades, cancelEvents }
}

function isValidTradeShape(give: ResourceHand, receive: ResourceHand): boolean {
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

function normalizeHand(input: unknown): ResourceHand | null {
	if (!input || typeof input !== 'object') return null
	const src = input as Record<string, unknown>
	const out: ResourceHand = {
		brick: 0,
		wood: 0,
		sheep: 0,
		wheat: 0,
		ore: 0,
	}
	for (const r of RESOURCES) {
		const v = src[r]
		if (v === undefined) continue
		if (
			typeof v !== 'number' ||
			!Number.isFinite(v) ||
			!Number.isInteger(v) ||
			v < 0
		) {
			return null
		}
		out[r] = v
	}
	return out
}

function applyTradeToPlayers(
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

function isOfferAddressedTo(offer: TradeOffer, meIdx: number): boolean {
	if (meIdx === offer.from) return false
	if (offer.to.length === 0) return true
	return offer.to.includes(meIdx)
}

// An empty `to` means "everyone but the proposer" — resolve it to real indexes.
function addresseesOf(offer: TradeOffer, playerCount: number): number[] {
	if (offer.to.length > 0) return [...offer.to]
	const out: number[] = []
	for (let i = 0; i < playerCount; i += 1) {
		if (i !== offer.from) out.push(i)
	}
	return out
}

function rejectedByOf(offer: TradeOffer): number[] {
	return offer.rejectedBy ?? []
}

function acceptedByOf(offer: TradeOffer): number[] {
	return offer.acceptedBy ?? []
}

function isOfferRejectedByAll(offer: TradeOffer, playerCount: number): boolean {
	const addressees = addresseesOf(offer, playerCount)
	if (addressees.length === 0) return false
	const rejected = new Set(rejectedByOf(offer))
	return addressees.every((idx) => rejected.has(idx))
}

function newTradeId(): string {
	return Math.random().toString(36).slice(2, 10)
}

// --- Port / bank-trade rules (must match lib/catan/ports) ------------------

function playerPortKinds(state: GameState, playerIdx: number): Set<PortKind> {
	const out = new Set<PortKind>()
	const ports = state.ports ?? []
	for (const p of ports) {
		const [a, b] = edgeEndpoints(p.edge)
		for (const v of [a, b]) {
			if (producersAt(state, v).some((pr) => pr.player === playerIdx)) {
				out.add(p.kind)
				break
			}
		}
	}
	return out
}

// What the bank offers this player after the `provinciality` curse, which
// varies by table size. Mirror of lib/catan/ports.ts.
function bankAccessFor(
	state: GameState,
	playerIdx: number
): 'open' | 'surcharge' | 'flat_5' | 'none' {
	if (curseOf(state, playerIdx) !== 'provinciality') return 'open'
	const size = gameSizeFor(state.players.length)
	return CURSE_SIZE_VARIANTS.provinciality?.[size]?.bankAccess ?? 'surcharge'
}

// --- Combination bank trades ------------------------------------------------
//
// A bank trade is not priced at one chosen ratio: the give is cut into groups,
// each group a whole number of cards of one resource at one of the rates that
// resource is available at, and the number of groups is the number of cards
// received. So a 2:1 wheat port and the 4:1 bank combine — 2 wheat + 4 wood
// buys 2 cards. Mirror of lib/catan/ports.ts.

type BankRate = { resource: Resource; ratio: number; groups: number }

// The rates each given resource may be paid at. An empty map means the bank is
// closed to this player (or they're giving nothing).
// Mirror of ports.canMakeAnyBankTrade.
function canMakeAnyBankTrade(state: GameState, playerIdx: number): boolean {
	const hand = state.players[playerIdx]?.resources
	if (!hand) return false
	return RESOURCES.some((r) => {
		if (hand[r] === 0) return false
		const ratios = bankRatesFor(state, playerIdx, {
			...emptyHand(),
			[r]: hand[r],
		})[r]
		return !!ratios && ratios.some((x) => x <= hand[r])
	})
}

function bankRatesFor(
	state: GameState,
	playerIdx: number,
	give: ResourceHand
): Partial<Record<Resource, number[]>> {
	const access = bankAccessFor(state, playerIdx)
	if (access === 'none') return {}

	const givers = RESOURCES.filter((r) => give[r] > 0)
	if (givers.length === 0) return {}

	const out: Partial<Record<Resource, number[]>> = {}
	if (access === 'flat_5') {
		for (const r of givers) out[r] = [5]
		return out
	}

	const surcharge = access === 'surcharge' ? 1 : 0
	const kinds = playerPortKinds(state, playerIdx)
	const p = state.players[playerIdx]
	const isSmith = p?.bonus === 'smith'
	// The merchant trades with the bank at 3:1 everywhere, as if they owned a
	// generic port — on top of whatever ports they actually hold.
	const hasGeneric = kinds.has('3:1') || p?.bonus === 'merchant'
	// Unchanged from the single-ratio rule: the specialist discount applies
	// only when the whole give is one stack of their declared resource.
	const specialty =
		givers.length === 1 && p?.specialistResource === givers[0]
			? givers[0]
			: null

	for (const r of givers) {
		const ratios: number[] = [4 + surcharge]
		if (hasGeneric) ratios.push(3 + surcharge)
		// A smith may satisfy a brick lock with ore and vice versa, so their
		// counterpart port counts as this resource's specific port too.
		const hasSpecific = RESOURCES.some(
			(locked) =>
				kinds.has(locked) && smithPortResourceOk(locked, r, isSmith)
		)
		if (hasSpecific) ratios.push(2 + surcharge)
		if (r === specialty) {
			for (let i = 0; i < ratios.length; i += 1) {
				ratios[i] = Math.max(1, ratios[i] - 1)
			}
		}
		// Cheapest first: the witness walk prefers the head, so the reported
		// rates are the most favourable ones the proposal could have used.
		out[r] = [...new Set(ratios)].sort((a, b) => a - b)
	}
	return out
}

// Which group counts can consume exactly `count` cards, paying only the given
// ratios. A DP rather than a range check because a rate set has holes: {2, 4}
// can't make an odd pile at all, and {3, 4} can't make 5.
function reachableGroupCounts(count: number, ratios: number[]): Set<number>[] {
	const table: Set<number>[] = Array.from(
		{ length: count + 1 },
		() => new Set<number>()
	)
	table[0].add(0)
	for (let c = 1; c <= count; c += 1) {
		for (const ratio of ratios) {
			if (ratio > c) continue
			for (const g of table[c - ratio]) table[c].add(g + 1)
		}
	}
	return table
}

// Rebuild one resource's groups for a known group count, taking the cheapest
// usable rate at each step so the reported partition is deterministic.
function witnessGroups(
	count: number,
	groups: number,
	ratios: number[],
	table: Set<number>[]
): number[] {
	const parts: number[] = []
	let c = count
	let g = groups
	while (c > 0) {
		const ratio = ratios.find((r) => r <= c && table[c - r].has(g - 1))
		if (ratio === undefined) return []
		parts.push(ratio)
		c -= ratio
		g -= 1
	}
	return parts
}

// The merchant pays 1:1 for extra cards of the resource they're already
// trading, but only alongside a real group — otherwise the rate would be a
// free card for a card. Single-resource gives only, the same shape the old
// `merchant` add-on required.
function merchantAppliesTo(
	state: GameState,
	playerIdx: number,
	give: ResourceHand
): Resource | null {
	if (state.players[playerIdx]?.bonus !== 'merchant') return null
	const givers = RESOURCES.filter((r) => give[r] > 0)
	return givers.length === 1 ? givers[0] : null
}

// How the give is cut into piles that are grouped independently. Each resource
// is its own pile, except that a smith's brick and ore are fungible — so they
// pool, letting 1 brick + 1 ore fill a 2:1 brick group. Both resources carry
// the same rates for a smith (`bankRatesFor`), so the pool reads either's.
function givePiles(
	state: GameState,
	playerIdx: number,
	give: ResourceHand
): Resource[][] {
	const givers = RESOURCES.filter((r) => give[r] > 0)
	if (
		state.players[playerIdx]?.bonus !== 'smith' ||
		give.brick === 0 ||
		give.ore === 0
	)
		return givers.map((r) => [r])
	return [
		['brick', 'ore'],
		...givers.filter((r) => r !== 'brick' && r !== 'ore').map((r) => [r]),
	]
}

// Split a pooled pile's groups back into per-resource rate records. A mixed
// group is attributed to the resource its first card came from — the log's
// "Gave" row stays exact; only the per-rate breakdown rounds.
function attributePooledGroups(
	parts: number[],
	resources: Resource[],
	give: ResourceHand
): BankRate[] {
	const left = resources.map((r) => give[r])
	const counts = new Map<string, BankRate>()
	let i = 0
	for (const ratio of parts) {
		while (left[i] === 0) i += 1
		const key = `${resources[i]}:${ratio}`
		const rec = counts.get(key) ?? {
			resource: resources[i],
			ratio,
			groups: 0,
		}
		rec.groups += 1
		counts.set(key, rec)
		let need = ratio
		while (need > 0) {
			while (left[i] === 0) i += 1
			const take = Math.min(need, left[i])
			left[i] -= take
			need -= take
		}
	}
	return [...counts.values()]
}

// The partition backing this give/receive, or null if the bank won't take it.
// A non-null return is both the validity answer and the record of what was
// charged. Affordability is checked separately by the caller.
function bankPartitionFor(
	state: GameState,
	playerIdx: number,
	give: ResourceHand,
	receive: ResourceHand
): BankRate[] | null {
	let giveTotal = 0
	let receiveTotal = 0
	for (const r of RESOURCES) {
		if (give[r] < 0 || receive[r] < 0) return null
		if (!Number.isInteger(give[r]) || !Number.isInteger(receive[r]))
			return null
		if (give[r] > 0 && receive[r] > 0) return null
		giveTotal += give[r]
		receiveTotal += receive[r]
	}
	if (giveTotal === 0 || receiveTotal === 0) return null

	const rates = bankRatesFor(state, playerIdx, give)
	const merchantResource = merchantAppliesTo(state, playerIdx, give)

	// Per resource: the reachable group counts, and the DP table the witness
	// walk needs. The merchant's 1:1 cards ride on top of a full-price
	// partition, so they're layered over the table rather than folded into it.
	type Slot = {
		resources: Resource[]
		count: number
		ratios: number[]
		table: Set<number>[]
		reachable: Map<number, number>
	}
	const slots: Slot[] = []
	for (const pile of givePiles(state, playerIdx, give)) {
		const count = pile.reduce((n, r) => n + give[r], 0)
		const ratios = rates[pile[0]]
		if (!ratios || ratios.length === 0) return null
		const table = reachableGroupCounts(count, ratios)
		// group count → how many of the given cards were spent at full price
		const reachable = new Map<number, number>()
		for (const g of table[count]) reachable.set(g, count)
		if (pile.length === 1 && pile[0] === merchantResource) {
			for (let spent = 1; spent < count; spent += 1) {
				const extra = count - spent
				for (const g of table[spent]) {
					if (g < 1) continue
					if (!reachable.has(g + extra))
						reachable.set(g + extra, spent)
				}
			}
		}
		if (reachable.size === 0) return null
		slots.push({ resources: pile, count, ratios, table, reachable })
	}

	// Combine across resources: running receive total → one representative
	// per-slot group count that reaches it. Only the total constrains what the
	// remaining slots can add, so keeping a single representative is lossless.
	let combos = new Map<number, number[]>([[0, []]])
	for (const slot of slots) {
		const groupCounts = [...slot.reachable.keys()].sort((a, b) => a - b)
		const next = new Map<number, number[]>()
		for (const [total, picks] of combos) {
			for (const g of groupCounts) {
				const sum = total + g
				if (sum > receiveTotal || next.has(sum)) continue
				next.set(sum, [...picks, g])
			}
		}
		combos = next
	}

	const picks = combos.get(receiveTotal)
	if (!picks) return null

	const out: BankRate[] = []
	for (let i = 0; i < slots.length; i += 1) {
		const slot = slots[i]
		const groups = picks[i]
		const spent = slot.reachable.get(groups)
		if (spent === undefined) return null
		const extra = slot.count - spent
		const parts = witnessGroups(
			spent,
			groups - extra,
			slot.ratios,
			slot.table
		)
		if (parts.length === 0 && spent > 0) return null
		if (slot.resources.length > 1) {
			out.push(...attributePooledGroups(parts, slot.resources, give))
			continue
		}
		const byRatio = new Map<number, number>()
		for (const ratio of parts)
			byRatio.set(ratio, (byRatio.get(ratio) ?? 0) + 1)
		if (extra > 0) byRatio.set(1, (byRatio.get(1) ?? 0) + extra)
		for (const ratio of [...byRatio.keys()].sort((a, b) => a - b)) {
			out.push({
				resource: slot.resources[0],
				ratio,
				groups: byRatio.get(ratio)!,
			})
		}
	}
	return out
}

// True when every group was charged the same rate — the common case, and what
// lets the log keep saying "4:1".
function uniformRatioOf(rates: BankRate[]): number | null {
	if (rates.length === 0) return null
	const first = rates[0].ratio
	return rates.every((r) => r.ratio === first) ? first : null
}

function applyBankTradeToPlayer(
	players: PlayerState[],
	idx: number,
	give: ResourceHand,
	receive: ResourceHand
): PlayerState[] {
	return players.map((p, i) => {
		if (i !== idx) return p
		const next: ResourceHand = { ...p.resources }
		for (const r of RESOURCES) {
			next[r] = next[r] - give[r] + receive[r]
		}
		return { ...p, resources: next }
	})
}

// Standard: alternate 2:1 / 3:1 around the canonical ring (even = 2:1, odd =
// 3:1). Expanded: shuffle the 11-port composition onto the fixed slots.
// Matches lib/catan/generate.ts.
function generatePorts(variant: Variant): Port[] {
	const board = boardFor(variant)
	if (variant === 'standard') {
		const twoOnes = shuffle(RESOURCES) as Resource[]
		let twoIdx = 0
		return board.portSlots.map((edge, i) => {
			if (i % 2 === 0) return { edge, kind: twoOnes[twoIdx++] }
			return { edge, kind: '3:1' }
		})
	}
	// Reject any deal that lands the two sheep 2:1 ports next to each other
	// among the 2:1 ports (3:1s ignored) around the cyclic ring of slots.
	let kinds = shuffle(board.portKinds)
	while (sheepPortsAdjacent(kinds)) {
		kinds = shuffle(board.portKinds)
	}
	return board.portSlots.map((edge, i) => ({ edge, kind: kinds[i] }))
}

function sheepPortsAdjacent(kinds: PortKind[]): boolean {
	const twoOnes = kinds.filter((k) => k !== '3:1')
	const sheepIdx = twoOnes.flatMap((k, i) => (k === 'sheep' ? [i] : []))
	if (sheepIdx.length < 2) return false
	const [a, b] = sheepIdx
	const gap = b - a
	return gap === 1 || gap === twoOnes.length - 1
}

// --- Game generation -------------------------------------------------------

function generateHexes(
	variant: Variant,
	layout: NumberLayout
): {
	hexes: Record<Hex, HexData>
	desert: Hex
} {
	const board = boardFor(variant)
	const bag: (Resource | null)[] = []
	for (const r of RESOURCES) {
		for (let i = 0; i < board.resourceCounts[r]; i++) bag.push(r)
	}
	// Expanded has two deserts; the robber starts on the last one placed.
	const desertCount = board.hexes.length - bag.length
	for (let i = 0; i < desertCount; i++) bag.push(null)
	const resources = shuffle(bag)
	// Token per hex: shuffled bag ('random') or spiral sequence ('spiral').
	const numberFor =
		layout === 'random'
			? assignRandomNumbers(board, resources)
			: assignSpiralNumbers(board, resources)

	const out = {} as Record<Hex, HexData>
	let desert: Hex | null = null
	for (let i = 0; i < board.hexes.length; i++) {
		const hex = board.hexes[i]
		const r = resources[i]
		if (r === null) {
			out[hex] = { resource: null }
			desert = hex
		} else {
			out[hex] = { resource: r, number: numberFor.get(hex) as number }
		}
	}
	if (!desert) throw new Error('no desert generated')
	return { hexes: out, desert }
}

// Random layout: shuffle the token bag onto resource hexes in board order.
function assignRandomNumbers(
	board: Board,
	resources: readonly (Resource | null)[]
): Map<Hex, number> {
	const numbers = shuffle(board.numbers)
	const out = new Map<Hex, number>()
	let numIdx = 0
	for (let i = 0; i < board.hexes.length; i++) {
		if (resources[i] !== null) out.set(board.hexes[i], numbers[numIdx++])
	}
	return out
}

// Spiral layout: walk hexes outer ring → center (random corner + direction) and
// lay the fixed token sequence, skipping deserts. Mirror of lib/catan/generate.
function assignSpiralNumbers(
	board: Board,
	resources: readonly (Resource | null)[]
): Map<Hex, number> {
	const isDesert = new Map<Hex, boolean>()
	board.hexes.forEach((h, i) => isDesert.set(h, resources[i] === null))
	const order = spiralHexOrder(board)
	const seq = board.spiralNumberSequence
	const out = new Map<Hex, number>()
	let seqIdx = 0
	for (const hex of order) {
		if (isDesert.get(hex)) continue
		out.set(hex, seq[seqIdx++])
	}
	return out
}

type HexGeom = { hex: Hex; q: number; r: number; cx: number; cy: number }

const SQRT3 = Math.sqrt(3)

// Group the row-major hex list into rows by ID prefix (hex IDs are
// `<rowNumber><letter>`). Kept ID-derived so this stays identical to lib.
function boardRows(board: Board): Hex[][] {
	const rows: Hex[][] = []
	let lastRow = -1
	for (const hex of board.hexes) {
		const r = parseInt(hex, 10)
		if (r !== lastRow) {
			rows.push([])
			lastRow = r
		}
		rows[rows.length - 1].push(hex)
	}
	return rows
}

function hexGeometry(board: Board): HexGeom[] {
	const rows = boardRows(board)
	const maxW = Math.max(...rows.map((r) => r.length))
	const out: HexGeom[] = []
	rows.forEach((ids, r) => {
		const indent = (maxW - ids.length) / 2
		ids.forEach((hex, c) => {
			out.push({
				hex,
				q: indent + c - r / 2,
				r,
				cx: (indent + c + 0.5) * SQRT3,
				cy: r * 1.5 + 1,
			})
		})
	})
	return out
}

function ringDistance(a: HexGeom, b: HexGeom): number {
	const ax = a.q
	const az = a.r
	const bx = b.q
	const bz = b.r
	return (
		(Math.abs(ax - bx) +
			Math.abs(az - bz) +
			Math.abs(-ax - az - (-bx - bz))) /
		2
	)
}

function spiralHexOrder(board: Board): Hex[] {
	const geom = hexGeometry(board)
	const cxMean = geom.reduce((s, g) => s + g.cx, 0) / geom.length
	const cyMean = geom.reduce((s, g) => s + g.cy, 0) / geom.length
	const center = geom.reduce((best, g) => {
		const d = (g.cx - cxMean) ** 2 + (g.cy - cyMean) ** 2
		const bd = (best.cx - cxMean) ** 2 + (best.cy - cyMean) ** 2
		return d < bd ? g : best
	})
	const theta0 = Math.random() * 2 * Math.PI
	const dir = Math.random() < 0.5 ? 1 : -1
	const TWO_PI = 2 * Math.PI
	const angle = (g: HexGeom) => {
		const a = dir * Math.atan2(g.cy - cyMean, g.cx - cxMean) + theta0
		return ((a % TWO_PI) + TWO_PI) % TWO_PI
	}
	return [...geom]
		.sort((a, b) => {
			const rd = ringDistance(b, center) - ringDistance(a, center)
			if (rd !== 0) return rd
			return angle(a) - angle(b)
		})
		.map((g) => g.hex)
}

function initialPlayers(count: number): PlayerState[] {
	return Array.from({ length: count }, () => ({
		resources: { brick: 0, wood: 0, sheep: 0, wheat: 0, ore: 0 },
		devCards: [],
		devCardsPlayed: {},
		playedDevThisTurn: false,
	}))
}

const INITIAL_PHASE: Phase = {
	kind: 'initial_placement',
	round: 1,
	step: 'settlement',
}

// --- Actions ---------------------------------------------------------------

async function loadGame(
	admin: SupabaseClient,
	gameId: string
): Promise<
	| { ok: true; game: GameRow; state: GameState }
	| { ok: false; response: Response }
> {
	const { data: game, error: gErr } = await admin
		.from('games')
		.select('*')
		.eq('id', gameId)
		.maybeSingle()
	if (gErr) return { ok: false, response: err(500, 'load game failed') }
	if (!game) return { ok: false, response: err(404, 'game not found') }

	const { data: stateRow, error: sErr } = await admin
		.from('game_states')
		.select('*')
		.eq('game_id', gameId)
		.maybeSingle()
	if (sErr) return { ok: false, response: err(500, 'load state failed') }
	if (!stateRow)
		return { ok: false, response: err(404, 'game state not found') }

	// Normalize a `main` phase to the `trades[]` shape, folding in the legacy
	// single `trade` field (and a pre-trade row with neither) written before
	// multi-trade. Rebuilt explicitly so no stale `trade` key is persisted.
	const rawPhase = stateRow.phase as Phase
	const phase: Phase =
		rawPhase.kind === 'main'
			? {
					kind: 'main',
					roll: rawPhase.roll,
					trades: openTradesOf(rawPhase),
				}
			: rawPhase

	const state: GameState = {
		variant: stateRow.variant as Variant,
		hexes: stateRow.hexes,
		vertices: stateRow.vertices,
		edges: stateRow.edges,
		players: stateRow.players,
		phase,
		currentTurn: (stateRow.current_turn as number | null) ?? null,
		robber: stateRow.robber,
		ports: stateRow.ports ?? [],
		fenceTokens:
			(stateRow.fence_tokens as Partial<Record<Edge, number>> | null) ??
			undefined,
		caravanVertices:
			(stateRow.caravan_vertices as GameState['caravanVertices']) ??
			undefined,
		caravanEdges:
			(stateRow.caravan_edges as GameState['caravanEdges']) ?? undefined,
		config: game.config as GameConfig,
		devDeck: (stateRow.dev_deck as DevCardId[] | null) ?? [],
		largestArmy: (stateRow.largest_army as number | null) ?? null,
		longestRoad: (stateRow.longest_road as number | null) ?? null,
		round: (stateRow.round as number | null) ?? 0,
	}
	return { ok: true, game: game as GameRow, state }
}

type GameRow = {
	id: string
	participants: string[]
	player_order: string[]
	status: 'placement' | 'active' | 'complete' | 'canceled'
	winner: number | null
	events: unknown[]
	config: GameConfig
	// User ids holding a standing forfeit / end-game vote. See handleSetForfeit.
	forfeits: string[]
	end_votes: string[]
	// Move-timeout bookkeeping. See the timeout section below.
	deadline_at: string | null
	timeout_warned: number | null
	timed_out: string[] | null
}

// The caller's seat, or null when they aren't seated — or when nobody holds the
// turn at all, which is the whole simultaneous select_bonus phase. Hence the
// `state`: the pointer lives beside the phase now.
function currentPlayerIndex(
	game: GameRow,
	state: GameState,
	me: string
): number | null {
	const idx = game.player_order.indexOf(me)
	if (idx < 0) return null
	if (state.currentTurn === null) return null
	return idx
}

async function handleProposeGame(
	admin: SupabaseClient,
	me: string,
	body: ProposeGameBody
): Promise<Response> {
	const invitedRaw = body.invited_user_ids
	if (!Array.isArray(invitedRaw) || invitedRaw.length === 0) {
		return err(400, 'must invite at least one user')
	}
	if (!invitedRaw.every((u): u is string => typeof u === 'string')) {
		return err(400, 'invited_user_ids must be strings')
	}
	const invitedIds = invitedRaw as string[]
	if (invitedIds.includes(me)) return err(400, 'cannot invite yourself')

	const config = body.config
	if (!config || typeof config !== 'object' || Array.isArray(config)) {
		return err(400, 'config must be an object')
	}

	const invited: InvitedEntry[] = invitedIds.map((u) => ({
		user: u,
		status: 'pending',
	}))

	const { data, error } = await admin
		.from('game_requests')
		.insert({ proposer: me, invited, config })
		.select('id')
		.single()
	if (error || !data) {
		return err(500, error?.message || 'could not create request')
	}

	EdgeRuntime.waitUntil(
		sendNotifications(
			admin,
			invitedIds.map((userId) => ({
				userId,
				kind: 'game_invite',
				gate: 'gameInvite',
				senderProfileId: me,
				// Deep-links the tap to the invite screen, which is where it
				// can be accepted or declined.
				requestId: data.id,
			}))
		)
	)

	return json({ ok: true, id: data.id })
}

async function handleRespond(
	admin: SupabaseClient,
	me: string,
	body: RespondBody
): Promise<Response> {
	const { data: request, error: loadErr } = await admin
		.from('game_requests')
		.select('*')
		.eq('id', body.request_id)
		.maybeSingle()
	if (loadErr) return err(500, 'load failed')
	if (!request) return err(404, 'request not found')

	const invited = request.invited as InvitedEntry[]
	const meIdx = invited.findIndex((e) => e.user === me)
	if (meIdx < 0) return err(400, 'not invited')
	if (invited[meIdx].status !== 'pending')
		return err(400, 'already responded')

	const nextStatus: InvitedEntry['status'] = body.accept
		? 'accepted'
		: 'rejected'
	const nextInvited: InvitedEntry[] = invited.map((e, i) =>
		i === meIdx ? { ...e, status: nextStatus } : e
	)

	const allAccepted =
		body.accept && nextInvited.every((e) => e.status === 'accepted')

	if (allAccepted) {
		const participants = [
			request.proposer,
			...nextInvited.map((e) => e.user),
		]
		const playerOrder = shuffle(participants)
		const config = request.config as GameConfig
		// Colors are decided here, not at invite time: a request can sit
		// pending for days, and the ranking that counts is the one in effect
		// when the last invitee accepts.
		const colors = await resolveColorsForPlayers(admin, playerOrder)

		// One bonus and one curse each is nothing to choose between, so those
		// games skip the selection phase and open on placement with the cards
		// already assigned.
		const selecting = needsBonusSelection(config)
		const hands = config.bonuses
			? dealBonusHands(
					playerOrder.length,
					config.bonusSets,
					config.bannedCombos !== false,
					config.bonusCount,
					config.curseCount
				)
			: null

		let players = initialPlayers(playerOrder.length)
		let initialPhase: Phase = INITIAL_PHASE
		const startEvents: unknown[] = []
		if (hands && selecting) {
			initialPhase = { kind: 'select_bonus', hands }
		} else if (hands) {
			const at = new Date().toISOString()
			players = players.map((p, i) => ({
				...p,
				bonus: hands[i].offered[0],
				curse: handChosenCurse(hands[i]) ?? undefined,
			}))
			// Logged here rather than in handlePickBonus, which this path never
			// reaches — the action log and `game_results.offered_*` both read
			// these events.
			startEvents.push(
				...players.map((p, i) => ({
					kind: 'bonus_chosen',
					player: i,
					bonus: p.bonus,
					curse: p.curse,
					offered: hands[i].offered,
					offeredCurses: handCurses(hands[i]),
					at,
				}))
			)
		}

		const { data: inserted, error: insertErr } = await admin
			.from('games')
			.insert({
				participants,
				player_order: playerOrder,
				colors,
				status: 'placement',
				// Passed through whole rather than re-derived field by field —
				// the spectator policies read config.spectators off this row.
				config,
				...(startEvents.length > 0 ? { events: startEvents } : {}),
				// The clock starts the moment the game does. Whatever the
				// opening phase, it is waiting on somebody and nobody has been
				// skipped yet, so this is always the full window. Every action
				// after this one re-stamps it from `serve`.
				deadline_at: timeoutOptionOf(config)
					? new Date(
							Date.now() + TIMEOUT_MS[timeoutOptionOf(config)!]
						).toISOString()
					: null,
			})
			.select('id')
			.single()
		if (insertErr || !inserted) return err(500, 'could not create game')

		// 5-6 player games auto-select the expanded 30-hex board.
		const variant = variantForPlayerCount(playerOrder.length)
		// Older requests predate numberLayout — default to spiral.
		const { hexes: generatedHexes, desert } = generateHexes(
			variant,
			config.numberLayout ?? 'spiral'
		)
		// A forger's token starts on the robber's hex. Seeded here for the
		// auto-assign path — handlePickBonus does it for games that choose —
		// and it has to wait for generateHexes, which is what fixes the desert.
		const seatedPlayers = players.map((p) =>
			p.bonus === 'forger' ? { ...p, forgerToken: desert } : p
		)
		const { error: stateErr } = await admin.from('game_states').insert({
			game_id: inserted.id,
			variant,
			hexes: generatedHexes,
			vertices: {},
			edges: {},
			players: seatedPlayers,
			phase: initialPhase,
			// Bonus selection is simultaneous — nobody holds the turn, and
			// naming a seat there is actively wrong. Set to 0 when the phase
			// resolves to initial_placement in handlePickBonus.
			current_turn: selecting ? null : 0,
			robber: desert,
			ports: generatePorts(variant),
			dev_deck: config.devCards ? buildInitialDevDeck() : [],
			largest_army: null,
			longest_road: null,
			round: 0,
		})
		if (stateErr) return err(500, 'could not create game state')

		const { error: delErr } = await admin
			.from('game_requests')
			.delete()
			.eq('id', body.request_id)
		if (delErr) return err(500, 'could not clear request')

		const firstPlayerId = playerOrder[0]
		EdgeRuntime.waitUntil(
			sendNotifications(
				admin,
				participants.map((userId) => ({
					userId,
					kind: 'game_started',
					gate: 'yourTurn',
					gameId: inserted.id,
					firstPlayer: userId === firstPlayerId,
				}))
			)
		)

		return json({ ok: true, game_id: inserted.id })
	}

	const { error: updateErr } = await admin
		.from('game_requests')
		.update({ invited: nextInvited })
		.eq('id', body.request_id)
	if (updateErr) return err(500, 'could not update request')

	return json({ ok: true })
}

// The proposer withdraws their own invite. A game_requests row only exists
// before the game does — once every invitee accepts, handleRespond deletes it
// and inserts the game — so there is no started game to guard against here.
async function handleCancelRequest(
	admin: SupabaseClient,
	me: string,
	body: CancelRequestBody
): Promise<Response> {
	const { data: request, error: loadErr } = await admin
		.from('game_requests')
		.select('proposer')
		.eq('id', body.request_id)
		.maybeSingle()
	if (loadErr) return err(500, loadErr.message || 'load failed')
	if (!request) return err(404, 'request not found')
	if (request.proposer !== me) return err(403, 'not the proposer')

	const { error: delErr } = await admin
		.from('game_requests')
		.delete()
		.eq('id', body.request_id)
	if (delErr) return err(500, delErr.message || 'could not cancel request')

	return json({ ok: true })
}

// select_bonus: each player picks one of their offered bonuses, and one of
// their offered curses, to keep — both in the same call. Picks are parallel —
// no current_turn enforcement. When every hand's `chosen` is set, snapshot each
// player's kept cards onto PlayerState, advance to initial_placement, and tell
// seat 0 they're up.
async function handlePickBonus(
	admin: SupabaseClient,
	me: string,
	body: PickBonusBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'placement') return err(400, 'not in placement')
	if (state.phase.kind !== 'select_bonus')
		return err(400, 'not in bonus selection')

	const meIdx = game.player_order.indexOf(me)
	if (meIdx < 0) return err(403, 'not a participant')

	const hand = state.phase.hands[meIdx]
	if (!hand) return err(400, 'no bonus hand')
	if (hand.chosen !== null) return err(400, 'already chosen')

	if (!(BONUS_IDS as readonly string[]).includes(body.bonus))
		return err(400, 'unknown bonus')
	const bonus = body.bonus as BonusId
	if (!hand.offered.includes(bonus)) return err(400, 'bonus not offered')

	// A hand holding one curse was decided at deal time, so the curse may be
	// omitted — which is also what a client predating curse choice sends.
	const offeredCurses = handCurses(hand)
	let curse: CurseId | null = null
	if (body.curse !== undefined) {
		if (!(CURSE_IDS as readonly string[]).includes(body.curse))
			return err(400, 'unknown curse')
		curse = body.curse as CurseId
		if (!offeredCurses.includes(curse)) return err(400, 'curse not offered')
	} else {
		curse = handChosenCurse(hand)
		if (curse === null) return err(400, 'must pick a curse')
	}

	const nextHands: Record<number, SelectBonusHand> = {
		...state.phase.hands,
		[meIdx]: { ...hand, chosen: bonus, chosenCurse: curse },
	}

	const allChosen = game.player_order.every(
		(_, i) => nextHands[i]?.chosen !== null
	)

	let nextPhase: Phase
	let nextPlayers = state.players
	if (allChosen) {
		nextPlayers = state.players.map((p, i) => {
			const chosen = nextHands[i]!.chosen!
			return {
				...p,
				bonus: chosen,
				curse: handChosenCurse(nextHands[i]!) ?? undefined,
				// A forger's token starts on the robber's hex (the desert) and
				// from here on moves only when the forger moves it — nothing
				// else on the board relocates it.
				...(chosen === 'forger' ? { forgerToken: state.robber } : {}),
			}
		})
		nextPhase = { kind: 'initial_placement', round: 1, step: 'settlement' }
	} else {
		nextPhase = { kind: 'select_bonus', hands: nextHands }
	}

	const { error: stateErr } = await admin
		.from('game_states')
		// The snake order starts the moment the last hand lands; until then
		// nobody holds the turn and the column stays null.
		.update({
			phase: nextPhase,
			players: nextPlayers,
			...(allChosen ? { current_turn: 0 } : {}),
		})
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	// Logged only once everyone has locked in, so the log can't leak an early
	// picker's bonus to players still choosing. Bonuses and curses are public
	// from that point on (the player strip shows them).
	if (allChosen) {
		const at = new Date().toISOString()
		// The offered cards are the only surviving record of what a player
		// turned down — the hands live in `phase`, which is replaced right here
		// by initial_placement. Stats reads them back for pick rate.
		const events = nextPlayers.map((p, i) => ({
			kind: 'bonus_chosen',
			player: i,
			bonus: p.bonus,
			curse: p.curse,
			offered: nextHands[i]!.offered,
			offeredCurses: handCurses(nextHands[i]!),
			at,
		}))
		const { error: gameErr } = await admin
			.from('games')
			.update({ events: [...(game.events ?? []), ...events] })
			.eq('id', game.id)
		if (gameErr) return err(500, 'could not log event')

		// Resolving the phase hands the game to seat 0, and every other phase
		// change tells the next actor. Skipped when the last picker *is* seat
		// 0: they're looking at the screen they just acted on.
		const firstPlacerId = game.player_order[0]
		if (firstPlacerId && firstPlacerId !== me) {
			EdgeRuntime.waitUntil(
				sendNotifications(admin, [
					{
						userId: firstPlacerId,
						kind: 'your_turn',
						gate: 'yourTurn',
						gameId: game.id,
					},
				])
			)
		}
	}

	return json({ ok: true })
}

// The starting-resource grant for one settlement: 1 of each adjacent
// non-desert hex's resource. Nomad: a starting settlement on the desert
// produces a resource, same as a 7-roll. One d5 per adjacent desert hex
// (settlement = 1 each), and each rolls a `nomad_produce` event so the reveal
// animation plays.
function applyStartingGrant(
	state: GameState,
	playerIdx: number,
	vertex: Vertex
): { players: GameState['players']; nomadEvents: unknown[] } {
	const grant = startingResourcesForVertex(state, vertex)
	const nomadEvents: unknown[] = []
	const nomadGrant: ResourceHand = {
		brick: 0,
		wood: 0,
		sheep: 0,
		wheat: 0,
		ore: 0,
	}
	if (bonusOf(state, playerIdx) === 'nomad') {
		for (const h of boardFor(state.variant).adjacentHexes[vertex]) {
			if (state.hexes[h].resource !== null) continue
			const resource = nomadDie()
			nomadGrant[resource] += 1
			nomadEvents.push({
				kind: 'nomad_produce',
				player: playerIdx,
				resource,
				count: 1,
				at: new Date().toISOString(),
			})
		}
	}
	const players = state.players.map((p, i) => {
		if (i !== playerIdx) return p
		const r = p.resources
		return {
			...p,
			resources: {
				wood: r.wood + grant.wood + nomadGrant.wood,
				wheat: r.wheat + grant.wheat + nomadGrant.wheat,
				sheep: r.sheep + grant.sheep + nomadGrant.sheep,
				brick: r.brick + grant.brick + nomadGrant.brick,
				ore: r.ore + grant.ore + nomadGrant.ore,
			},
		}
	})
	return { players, nomadEvents }
}

// One placed piece: the working state with it applied, and the events it
// produced. The piece helpers below are shared by `place_start` and the
// per-piece actions so the grant rule and the log shape can't drift between
// them; both validate against the state they're handed, which is what lets
// `place_start` apply a second pair on top of the first.
type PlacedPiece = { state: GameState; events: unknown[] }

// Mirror of lib/catan/types.ts SETUP_PLACED_TURN: setup pieces predate round
// 0, which is also the first main turn, so the accountant can liquidate them
// on seat 0's first turn.
const SETUP_PLACED_TURN = -1

function placeSettlementPiece(
	state: GameState,
	meIdx: number,
	round: 1 | 2,
	vertex: Vertex
): PlacedPiece | { error: string } {
	if (!isValidSettlementVertex(state, vertex, meIdx))
		return { error: 'invalid settlement placement' }

	// The second settlement pays the starting resources; an aristocrat collects
	// on both. For the seat that places both back-to-back, "second" is whichever
	// pair the client submitted last — that ordering is the player's nomination.
	const granted =
		round === 2 || bonusOf(state, meIdx) === 'aristocrat'
			? applyStartingGrant(state, meIdx, vertex)
			: null

	return {
		state: {
			...state,
			vertices: {
				...state.vertices,
				[vertex]: {
					occupied: true as const,
					player: meIdx,
					building: 'settlement' as const,
					placedTurn: SETUP_PLACED_TURN,
				},
			},
			players: granted ? granted.players : state.players,
		},
		events: [
			{
				kind: 'settlement_placed',
				player: meIdx,
				vertex,
				round,
				at: new Date().toISOString(),
			},
			...(granted?.nomadEvents ?? []),
		],
	}
}

function placeRoadPiece(
	state: GameState,
	meIdx: number,
	round: 1 | 2,
	edge: Edge
): PlacedPiece | { error: string } {
	if (!isValidRoadEdge(state, meIdx, edge))
		return { error: 'invalid road placement' }

	return {
		state: {
			...state,
			edges: {
				...state.edges,
				[edge]: {
					occupied: true as const,
					player: meIdx,
					placedTurn: SETUP_PLACED_TURN,
				},
			},
		},
		events: [
			{
				kind: 'road_placed',
				player: meIdx,
				edge,
				round,
				at: new Date().toISOString(),
			},
		],
	}
}

// The phase the game opens on once the last road is down: `post_placement` for
// any start-of-game bonus that needs a decision, `roll` otherwise.
function endOfPlacementPhase(state: GameState): Phase {
	const specialistIdxs: number[] = []
	const explorerOwed: Partial<Record<number, number>> = {}
	const hauntIdxs: number[] = []
	const zealotIdxs: number[] = []
	state.players.forEach((p, i) => {
		if (p.bonus === 'specialist') specialistIdxs.push(i)
		if (p.bonus === 'explorer') explorerOwed[i] = 3
		if (p.bonus === 'haunt') hauntIdxs.push(i)
		if (p.bonus === 'zealot') zealotIdxs.push(i)
	})
	const explorerHas = Object.keys(explorerOwed).length > 0
	const hauntHas = hauntIdxs.length > 0
	const zealotHas = zealotIdxs.length > 0
	if (specialistIdxs.length === 0 && !explorerHas && !hauntHas && !zealotHas)
		return { kind: 'roll' }
	return {
		kind: 'post_placement',
		pending: {
			specialist: specialistIdxs,
			...(explorerHas ? { explorer: explorerOwed } : {}),
			...(hauntHas ? { haunt: hauntIdxs } : {}),
			...(zealotHas ? { zealot: zealotIdxs } : {}),
		},
	}
}

// A whole placement turn in one write: one settlement+road pair, or two for
// the seat the snake order hands both of its turns to back-to-back. The client
// chooses every piece locally first, so nobody else sees a half-placed turn
// and the player can take a piece back before anything is sent.
async function handlePlaceStart(
	admin: SupabaseClient,
	me: string,
	body: PlaceStartBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'placement') return err(400, 'not in placement')
	if (state.phase.kind !== 'initial_placement') return err(400, 'wrong phase')
	if (state.phase.step !== 'settlement')
		return err(400, 'expected settlement step')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')

	const playerCount = game.player_order.length
	const round = state.phase.round
	const pairs = Array.isArray(body.placements) ? body.placements : null
	// Exact, not "one or two": a client that miscounts fails here rather than
	// half-placing a turn.
	if (
		!pairs ||
		pairs.length !== placementPairsExpected(round, meIdx, playerCount)
	)
		return err(400, 'wrong number of placements')

	const board = boardFor(state.variant)
	let working = state
	let lastRound = round
	const events: unknown[] = []
	for (let i = 0; i < pairs.length; i++) {
		const pair = pairs[i] as { vertex?: unknown; edge?: unknown }
		if (typeof pair?.vertex !== 'string' || typeof pair?.edge !== 'string')
			return err(400, 'malformed placement')
		if (!(board.vertices as readonly string[]).includes(pair.vertex))
			return err(400, 'unknown vertex')
		if (!(board.edges as readonly string[]).includes(pair.edge))
			return err(400, 'unknown edge')

		// The second pair is that seat's round-2 turn, which the snake order
		// hands straight back to it. The round stamp is what pays out, so a
		// seat's nomination is simply which pair it put last.
		const pairRound: 1 | 2 = i === 0 ? round : 2
		const settled = placeSettlementPiece(
			working,
			meIdx,
			pairRound,
			pair.vertex as Vertex
		)
		if ('error' in settled) return err(400, settled.error)
		const roaded = placeRoadPiece(
			settled.state,
			meIdx,
			pairRound,
			pair.edge as Edge
		)
		if ('error' in roaded) return err(400, roaded.error)

		working = roaded.state
		lastRound = pairRound
		events.push(...settled.events, ...roaded.events)
	}

	const pieces = {
		vertices: working.vertices,
		edges: working.edges,
		players: working.players,
	}

	const next = nextPlacementTurn(lastRound, meIdx, playerCount)

	if (next === null) {
		const { error: stateErr } = await admin
			.from('game_states')
			.update({
				...pieces,
				phase: endOfPlacementPhase(working),
				current_turn: 0,
			})
			.eq('game_id', game.id)
		if (stateErr) return err(500, 'could not update state')

		const completeEvent = {
			kind: 'placement_complete',
			at: new Date().toISOString(),
		}
		const { error: gameErr } = await admin
			.from('games')
			.update({
				status: 'active',
				events: [...(game.events ?? []), ...events, completeEvent],
			})
			.eq('id', game.id)
		if (gameErr) return err(500, 'could not update game')

		return json({ ok: true })
	}

	const { error: stateErr } = await admin
		.from('game_states')
		.update({
			...pieces,
			phase: {
				kind: 'initial_placement',
				round: next.round,
				step: 'settlement',
			} satisfies Phase,
			current_turn: next.currentTurn,
		})
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not update game')

	const nextUserId = game.player_order[next.currentTurn]
	if (nextUserId) {
		EdgeRuntime.waitUntil(
			sendNotifications(admin, [
				{
					userId: nextUserId,
					kind: 'your_turn',
					gate: 'yourTurn',
					gameId: game.id,
				},
			])
		)
	}

	return json({ ok: true })
}

// Applies the downstream effect of a roll — distribution for non-7s, or
// the 7-chain (discard / move_robber) for 7s. Factored out so that the
// `confirm_roll` gambler handler and `handleRoll` (non-gambler) can share
// the tail logic. The caller is responsible for having already appended a
// `rolled` event for this dice value.
// Wrap a resolved `main` phase in the magician post-roll window when the
// roller holds the magician bonus (used where a 7-chain resolves to main).
// No-op otherwise. The non-7 path wraps inline (outside curio/forger).
function wrapMagicianWindow(
	phase: Phase,
	state: GameState,
	rollerIdx: number,
	roll: DiceRoll
): Phase {
	if (phase.kind !== 'main') return phase
	// Goes through magicianCanCast rather than the bonus id: a cooldown is
	// enforced by never opening the window, so the player is never shown a
	// sheet they cannot act on.
	if (!magicianCanCast(state, rollerIdx)) return phase
	// Reached only from the 7-chain, which distributes nothing — there is no
	// production to hold back.
	return {
		kind: 'magician_pick',
		resume: phase,
		roller: rollerIdx,
		roll,
		pendingGain: emptyHand(),
	}
}

async function applyRollOutcome(
	admin: SupabaseClient,
	game: {
		id: string
		events: unknown[] | null
		player_order: string[]
	},
	state: GameState,
	dice: DiceRoll,
	extraEvents: unknown[] = [],
	options: { distributeOnlyTo?: number } = {}
): Promise<Response> {
	const total = dice.a + dice.b
	const existingEvents = [...(game.events ?? []), ...extraEvents]
	const activeIdx = state.currentTurn ?? 0

	if (total === 7) {
		// Friendly robber: during the first full go-around (every seat's opening
		// turn, `round < playerCount`) a 7 does not activate the robber — no
		// discards, no move, no steal. Nomad desert production still applies and
		// the roller simply continues in `main`.
		if (
			state.config.friendlyRobber &&
			state.round < game.player_order.length
		) {
			const nomadResult = applyNomadProduce(state)
			const investorResult = applyInvestorPayout(
				{ ...state, players: nomadResult.players },
				activeIdx
			)
			// The friendly robber is the one 7 that resolves straight to main,
			// so the shepherd's declared pair lands here rather than at the end
			// of a robber chain that never runs.
			const shepherdResult = applyShepherdPayout(
				{ ...state, players: investorResult.players },
				activeIdx
			)
			// Forger: a 7 produces no copy of its own, but this is the roller's
			// own roll→main exit, so any copies owed from prior turns land here.
			const forgerPay = applyForgerPayout(
				{ ...state, players: shepherdResult.players },
				activeIdx
			)
			const rollEvents: unknown[] = [
				...nomadResult.events,
				...investorResult.events,
				...shepherdResult.events,
			]
			const mainPhase: Phase = { kind: 'main', roll: dice, trades: [] }
			// Curio collector: this friendly 7 is a straight-to-main exit, so
			// anything owed from prior turns is picked here (nothing to
			// accumulate — a 7 is never a 2/12).
			const curioWrap = wrapCurioPick(
				mainPhase,
				forgerPay.players,
				activeIdx,
				0
			)
			// Slot jockey: this friendly 7 both bumps the counter and is itself a
			// 7-chain exit, so the free build (if any jockey hit the jackpot)
			// opens right here. Monk: the roller's own 7 closes their window.
			const bumped = bumpSlotCountersForSeven(curioWrap.players)
			const magicianPhase = wrapMagicianWindow(
				curioWrap.phase,
				{ ...state, players: bumped },
				activeIdx,
				dice
			)
			const slotWrap = wrapSlotBuild(magicianPhase, bumped)
			const monkWrap = closeMonkWindowWrap(
				slotWrap.phase,
				slotWrap.players,
				activeIdx,
				rollEvents
			)
			const nextPhase = monkWrap.phase
			const stateUpdate: Record<string, unknown> = {
				phase: nextPhase,
				players: monkWrap.players,
			}
			const { error: stateErr } = await admin
				.from('game_states')
				.update(stateUpdate)
				.eq('game_id', game.id)
			if (stateErr) return err(500, 'could not update state')

			const { error: gameErr } = await admin
				.from('games')
				.update({ events: [...existingEvents, ...rollEvents] })
				.eq('id', game.id)
			if (gameErr) return err(500, 'could not log event')

			return json({ ok: true, dice, total })
		}

		// Discards are computed from the pre-nomad hands, so a nomad's own
		// desert production can never push them into discard range. Nomad
		// production is applied once every owed discard has been submitted
		// (see handleDiscard), or immediately when nobody owes one. The
		// investor's token payout rides the same deferral.
		const hoarderEvents = hoarderKeptEvents(state.players)
		// A player owing their entire hand (avarice) has nothing to decide, so
		// their discard is taken here rather than prompted for. That can empty
		// the pending set outright, in which case the discard phase is skipped.
		const forced = applyForcedDiscards(
			state.players,
			requiredDiscards(state.players)
		)
		const pending = forced.pending
		const afterForced: GameState = { ...state, players: forced.players }
		const resume: ResumePhase = { kind: 'main', roll: dice, trades: [] }
		const hasDiscards = Object.keys(pending).length > 0
		const nomadResult = hasDiscards
			? { players: forced.players, events: [] as unknown[] }
			: applyNomadProduce(afterForced)
		const investorResult = hasDiscards
			? { players: nomadResult.players, events: [] as unknown[] }
			: applyInvestorPayout(
					{ ...afterForced, players: nomadResult.players },
					activeIdx
				)
		const rollEvents = [
			...forced.events,
			...nomadResult.events,
			...investorResult.events,
		]
		const nextPhase: Phase = hasDiscards
			? { kind: 'discard', resume, pending, from7: true }
			: { kind: 'move_robber', resume, from7: true }

		// Slot jockey: bump the counter now and persist it; the free build (if a
		// counter hit the jackpot) opens later, when this 7-chain exits to main
		// in `exitRobberChain`.
		const hasSlotJockey = state.players.some(
			(p) => p.bonus === 'slot_jockey'
		)
		const bumped = hasSlotJockey
			? bumpSlotCountersForSeven(investorResult.players)
			: investorResult.players
		const stateUpdate: Record<string, unknown> = { phase: nextPhase }
		if (rollEvents.length > 0 || hasSlotJockey) {
			stateUpdate.players = bumped
		}
		const { error: stateErr } = await admin
			.from('game_states')
			.update(stateUpdate)
			.eq('game_id', game.id)
		if (stateErr) return err(500, 'could not update state')

		const { error: gameErr } = await admin
			.from('games')
			.update({
				events: [...existingEvents, ...hoarderEvents, ...rollEvents],
			})
			.eq('id', game.id)
		if (gameErr) return err(500, 'could not log event')

		if (nextPhase.kind === 'discard') {
			const targets = Object.keys(pending)
				.map((idxStr) => game.player_order[Number(idxStr)])
				.filter((id): id is string => typeof id === 'string')
			if (targets.length > 0) {
				EdgeRuntime.waitUntil(
					sendNotifications(
						admin,
						targets.map((userId) => ({
							userId,
							kind: 'discard_required' as const,
							gate: 'yourTurn' as const,
							gameId: game.id,
						}))
					)
				)
			}
		}

		return json({ ok: true, dice, total })
	}

	const perHex = distributeResourcesByHex(state, total)
	const gains: Record<number, ResourceHand> = {}
	for (const hex of Object.keys(perHex) as Hex[]) {
		const perPlayer = perHex[hex]!
		for (const idxStr of Object.keys(perPlayer)) {
			const idx = Number(idxStr)
			if (
				options.distributeOnlyTo !== undefined &&
				idx !== options.distributeOnlyTo
			) {
				continue
			}
			gains[idx] = addHandInto(gains[idx] ?? emptyHand(), perPlayer[idx])
		}
	}

	// Plutocrat: +50% on every resource the player gained ≥ 2 of. It applies to
	// the SUMMED roll gain, so it has to land here rather than inside
	// `distributeResourcesByHex` — the per-hex breakdown feeds the forger,
	// which copies base production.
	for (const idxStr of Object.keys(gains)) {
		const idx = Number(idxStr)
		if (state.players[idx]?.bonus === 'plutocrat') {
			gains[idx] = plutocratGain(gains[idx])
		}
	}

	// Production is public at the table but nothing else in the log records
	// it, so hang the per-seat gains off the roll event itself for the action
	// log to expand. Mutating the caller's event object is safe: it was built
	// moments ago and only spread (shallow) into `existingEvents`, never
	// persisted yet. A 7 returns above, so it never reaches here.
	for (let i = extraEvents.length - 1; i >= 0; i--) {
		const e = extraEvents[i] as { kind?: string; gains?: unknown }
		if (e?.kind === 'rolled' || e?.kind === 'ritual_roll') {
			e.gains = gains
			break
		}
	}

	// Magician: their own production waits out their window (below) instead of
	// landing now, so the phantom number is paid for with the hand they rolled
	// with. Everything downstream of here reads `gains`, not hands, so holding
	// the cards back is invisible to the curio / forger / log paths.
	const magicianWindow =
		options.distributeOnlyTo === undefined &&
		magicianCanCast(state, activeIdx)
	const heldForMagician = magicianWindow
		? (gains[activeIdx] ?? emptyHand())
		: emptyHand()

	let nextPlayers = state.players.map((p, i) => {
		const g = gains[i]
		if (!g) return p
		if (i === activeIdx && magicianWindow) return p
		const r = p.resources
		return {
			...p,
			resources: {
				wood: r.wood + g.wood,
				wheat: r.wheat + g.wheat,
				sheep: r.sheep + g.sheep,
				brick: r.brick + g.brick,
				ore: r.ore + g.ore,
			},
		}
	})
	let stateAfter: GameState = { ...state, players: nextPlayers }
	const events: unknown[] = [...existingEvents]

	// Monk: while a monk's no-purchase window is open, every production gain also
	// sets a copy aside. Captures on any roll — opponents' rolls through the
	// window, plus the monk's own roll here, which is the window's last capture.
	if (options.distributeOnlyTo === undefined) {
		nextPlayers = nextPlayers.map((p, i) => {
			const g = gains[i]
			if (!g || !monkWindowOpen(p)) return p
			const c = p.monkCopies ?? emptyHand()
			return {
				...p,
				monkCopies: {
					brick: c.brick + g.brick,
					wood: c.wood + g.wood,
					sheep: c.sheep + g.sheep,
					wheat: c.wheat + g.wheat,
					ore: c.ore + g.ore,
				},
			}
		})
		stateAfter = { ...stateAfter, players: nextPlayers }
	}

	// Investor: the roller collects 1 resource per investment token with the
	// roll rather than at the top of the turn, so the payout lands after the
	// 7-chain's discard check (which returns above) can ever see it.
	const investorResult = applyInvestorPayout(stateAfter, activeIdx)
	if (investorResult.events.length > 0) {
		nextPlayers = investorResult.players
		stateAfter = { ...stateAfter, players: nextPlayers }
		events.push(...investorResult.events)
	}

	// Shepherd: the pair declared before this roll. Nothing on a non-7 can
	// take it, so it lands as soon as production is in.
	const shepherdResult = applyShepherdPayout(stateAfter, activeIdx)
	if (shepherdResult.events.length > 0) {
		nextPlayers = shepherdResult.players
		stateAfter = { ...stateAfter, players: nextPlayers }
		events.push(...shepherdResult.events)
	}

	// Curio collector: accumulate `3 × (cards gained)` into `curioOwed` for
	// every collector who gained from this 2/12. The cards are NOT taken now —
	// they are picked once the collector's OWN next roll resolves (wrapCurioPick
	// below). `curioThisRollActive` is the active roller's own contribution, so
	// wrapCurioPick can carry it to their next turn rather than paying it this
	// turn. Skipped on bonus rolls and on totals other than 2/12.
	let curioThisRollActive = 0
	if (
		options.distributeOnlyTo === undefined &&
		(total === 2 || total === 12)
	) {
		for (const idxStr of Object.keys(gains)) {
			const idx = Number(idxStr)
			if (
				!curioCollectorTriggers(
					nextPlayers[idx]?.bonus,
					total,
					handTotal(gains[idx])
				)
			)
				continue
			const add = curioPickSize(handTotal(gains[idx]))
			if (idx === activeIdx) curioThisRollActive = add
			nextPlayers = nextPlayers.map((p, i) =>
				i === idx ? { ...p, curioOwed: (p.curioOwed ?? 0) + add } : p
			)
		}
		stateAfter = { ...stateAfter, players: nextPlayers }
	}

	// Forger: for any forger whose token's hex rolled, copy the cards of the one
	// player who gained the MOST from that hex (ties → lowest seat). There's no
	// prompt — the richest producer is taken automatically. The copy is deferred
	// into `forgerOwed` rather than paid now; it lands at the forger's own next
	// roll→main exit (applyForgerPayout below / in the 7-chain exits), so it
	// reaches the hand at the start of their turn. When the forger's OWN roll
	// triggered the copy, that exit is this very resolution. Skipped on bonus
	// rolls. Sourced from `gainsFromHex`, NOT `perHex` — the forger copies
	// through the robber, so a blocked token hex still pays them.
	if (options.distributeOnlyTo === undefined) {
		stateAfter.players.forEach((p, idx) => {
			if (p.bonus !== 'forger') return
			const hex = forgerTokenHex(p, state.robber)
			const perPlayer = gainsFromHex(state, hex, total)
			let best: { target: number; gain: ResourceHand } | null = null
			for (const cidStr of Object.keys(perPlayer)) {
				const cid = Number(cidStr)
				if (cid === idx) continue
				const gain = perPlayer[cid]
				if (handTotal(gain) <= 0) continue
				if (best === null || handTotal(gain) > handTotal(best.gain)) {
					best = { target: cid, gain }
				}
			}
			if (best === null) return
			const gain = best.gain
			nextPlayers = nextPlayers.map((q, i) => {
				if (i !== idx) return q
				const owed = q.forgerOwed
				return {
					...q,
					forgerOwed: {
						brick: (owed?.brick ?? 0) + gain.brick,
						wood: (owed?.wood ?? 0) + gain.wood,
						sheep: (owed?.sheep ?? 0) + gain.sheep,
						wheat: (owed?.wheat ?? 0) + gain.wheat,
						ore: (owed?.ore ?? 0) + gain.ore,
					},
				}
			})
			events.push({
				kind: 'forger_copy',
				player: idx,
				target: best.target,
				gain,
				at: new Date().toISOString(),
			})
		})
		// Pay the active roller's owed copies now: this roll's copy (if their own
		// token hex rolled) plus anything accumulated on other players' turns
		// lands at this roll→main exit.
		const forgerPay = applyForgerPayout(
			{ ...stateAfter, players: nextPlayers },
			activeIdx
		)
		nextPlayers = forgerPay.players
		stateAfter = { ...stateAfter, players: nextPlayers }
	}

	const mainPhase: Phase = { kind: 'main', roll: dice, trades: [] }
	let nextPhase: Phase = mainPhase

	// On a bonus roll, no sub-phases fire and we don't want to stomp the
	// active main phase (we're already inside it). Skip the phase update.
	if (options.distributeOnlyTo === undefined) {
		// The forger no longer opens a sub-phase — its copy is auto-resolved and
		// deferred above — so the collector's own curio pick is the only
		// post-production reaction left to wrap. We chain via the recursive
		// `resume` field on the sub-phase variants.
		const curioWrap = wrapCurioPick(
			mainPhase,
			nextPlayers,
			activeIdx,
			curioThisRollActive
		)
		nextPlayers = curioWrap.players
		nextPhase = curioWrap.phase
		// Magician: if the roller is a magician, open the post-roll window
		// first (outermost), before any curio reaction.
		if (magicianWindow) {
			nextPhase = {
				kind: 'magician_pick',
				resume: nextPhase,
				roller: activeIdx,
				roll: dice,
				pendingGain: heldForMagician,
			}
		}
		// Monk: the roller's own roll was the window's last capture — close it
		// and open the keep-pick over the accumulated copies (a monk is never
		// also a curio/forger/magician roller, so this wraps cleanly).
		const monkWrap = closeMonkWindowWrap(
			nextPhase,
			nextPlayers,
			activeIdx,
			events
		)
		nextPhase = monkWrap.phase
		nextPlayers = monkWrap.players
	}

	stateAfter = { ...stateAfter, players: nextPlayers, phase: nextPhase }

	// Fortune teller: if no pending sub-phases and active player is FT and
	// the original roll was doubles or 7, run the bonus chain synchronously.
	// Bonus rolls give resources only to FT, no robber, no curio/forger
	// triggers. Chain on doubles/7.
	if (
		nextPhase.kind === 'main' &&
		options.distributeOnlyTo === undefined &&
		fortuneTellerTriggersOn(stateAfter.players[activeIdx]?.bonus, dice)
	) {
		const ftResult = await runFortuneTellerChain(
			stateAfter,
			activeIdx,
			events
		)
		stateAfter = ftResult.state
	}

	const { error: stateErr } = await admin
		.from('game_states')
		.update({
			players: stateAfter.players,
			phase: stateAfter.phase,
		})
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const { error: gameErr } = await admin
		.from('games')
		.update({ events })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	return json({ ok: true, dice, total })
}

// Synchronous fortune-teller bonus chain. Each iteration rolls fresh dice
// and applies distribution to the FT player only (no robber, no other
// triggers). Continues while the rolled dice are doubles or sum to 7.
async function runFortuneTellerChain(
	state: GameState,
	ftIdx: number,
	events: unknown[]
): Promise<{ state: GameState }> {
	let cur = state
	// Cap the chain at 64 iterations as a safety guardrail. The expected
	// chain length is small (< 1.5) since each step has a ~1/3 chance of
	// re-triggering.
	for (let step = 0; step < 64; step++) {
		const dice = rollDice()
		const total = dice.a + dice.b
		const perHex = distributeResourcesByHex(cur, total)
		const ftGain: ResourceHand = emptyHand()
		for (const hex of Object.keys(perHex) as Hex[]) {
			const perPlayer = perHex[hex]!
			const g = perPlayer[ftIdx]
			if (g) addHandInto(ftGain, g)
		}
		// At a 5-6 player table the bonus roll pays double. Applied before the
		// hand update and the event, so the log reports what was received.
		const multiplier = fortuneTellerGainMultiplier(
			gameSizeFor(cur.players.length)
		)
		if (multiplier !== 1) {
			for (const r of RESOURCES) ftGain[r] *= multiplier
		}
		cur = {
			...cur,
			players: cur.players.map((p, i) => {
				if (i !== ftIdx) return p
				const r = p.resources
				return {
					...p,
					resources: {
						brick: r.brick + ftGain.brick,
						wood: r.wood + ftGain.wood,
						sheep: r.sheep + ftGain.sheep,
						wheat: r.wheat + ftGain.wheat,
						ore: r.ore + ftGain.ore,
					},
				}
			}),
		}
		events.push({
			kind: 'fortune_teller_roll',
			player: ftIdx,
			dice: [dice.a, dice.b],
			total,
			gain: ftGain,
			at: new Date().toISOString(),
		})
		if (!isDoubles(dice) && total !== 7) break
	}
	return { state: cur }
}

async function handleRoll(
	admin: SupabaseClient,
	me: string,
	body: RollBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'roll') return err(400, 'expected roll phase')
	if (state.phase.pending?.dice)
		return err(400, 'dice are already rolled; confirm or reroll')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')

	// Forger: moving the token is compulsory and gates the roll. The client
	// disables Roll for the same reason, so this only catches a forged body.
	if (mustMoveForgerToken(state.players[meIdx]))
		return err(400, 'move your forger token first')

	// Mad scientist: the win is checked at the START of the turn, BEFORE the
	// roll — holding three or more of every resource ends the game on the spot,
	// so the roll (and its production) never happens. Keeping that hand alive
	// through the table's 7s until your turn comes round is the whole challenge.
	if (madScientistWins(state.players[meIdx])) {
		const at = new Date().toISOString()
		const finalState: GameState = { ...state, phase: { kind: 'game_over' } }
		const resp = await commitActionWrite(
			admin,
			game as unknown as GameRow,
			{ phase: finalState.phase },
			[
				{
					kind: 'game_complete',
					winner: meIdx,
					at,
					vpCards: vpCardCountsByPlayer(finalState),
				},
			],
			meIdx,
			finalState
		)
		return resp ?? json({ ok: true })
	}

	// Admin testing: a seat flagged `dev: true` (set by hand in the row) may
	// name its own total. Silently ignored for anyone else, so a forged body
	// can't force a roll.
	let dice = rollDice()
	if (body.total !== undefined && state.players[meIdx]?.dev === true) {
		const forced = body.total
		if (
			typeof forced !== 'number' ||
			!Number.isInteger(forced) ||
			forced < 2 ||
			forced > 12
		)
			return err(400, 'invalid total (must be 2..12)')
		dice = dicePairForTotal(forced)
	}
	const total = dice.a + dice.b

	const rollEvent = {
		kind: 'rolled',
		player: meIdx,
		dice: [dice.a, dice.b],
		total,
		at: new Date().toISOString(),
	}

	// Gambler: hold the dice in phase.pending so the player can confirm or
	// reroll before distribution / 7-chain fires. No event is logged until
	// the player commits via confirm_roll. At a 5-6 player table the bonus is
	// choose-of-two instead, so a second pair is thrown now and both sit in
	// pending until confirm_roll names the winner. A dev-forced total pins the
	// first pair only, leaving the choice meaningful.
	if (bonusOf(state, meIdx) === 'gambler') {
		const chooseTwo =
			gamblerModeFor(gameSizeFor(state.players.length)) === 'choose_two'
		const pending = chooseTwo ? { dice, altDice: rollDice() } : { dice }
		const { error: stateErr } = await admin
			.from('game_states')
			.update({
				phase: { kind: 'roll', pending } satisfies Phase,
			})
			.eq('game_id', game.id)
		if (stateErr) return err(500, 'could not update state')
		return json({ ok: true, dice, total, pending: true })
	}

	return applyRollOutcome(admin, game, state, dice, [rollEvent])
}

async function handleConfirmRoll(
	admin: SupabaseClient,
	me: string,
	body: ConfirmRollBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'roll') return err(400, 'expected roll phase')
	if (!state.phase.pending?.dice)
		return err(400, 'no pending roll to confirm')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')

	// `which` names the pending pair to keep — only meaningful when the
	// gambler was dealt two (choose-of-two at a 5-6 player table). Anything
	// else keeps the single pending pair, so an old client's body still works.
	const { dice: firstDice, altDice } = state.phase.pending
	const takeAlt = body.which === 1 && !!altDice
	const dice = takeAlt && altDice ? altDice : firstDice
	const total = dice.a + dice.b
	const events: Record<string, unknown>[] = []
	if (altDice) {
		const discarded = takeAlt ? firstDice : altDice
		events.push({
			kind: 'roll_choice',
			player: meIdx,
			kept_dice: [dice.a, dice.b],
			discarded_dice: [discarded.a, discarded.b],
			at: new Date().toISOString(),
		})
	}
	events.push({
		kind: 'rolled',
		player: meIdx,
		dice: [dice.a, dice.b],
		total,
		at: new Date().toISOString(),
	})
	return applyRollOutcome(admin, game, state, dice, events)
}

async function handleRerollDice(
	admin: SupabaseClient,
	me: string,
	body: RerollDiceBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'roll') return err(400, 'expected roll phase')
	if (!state.phase.pending?.dice)
		return err(400, 'nothing to reroll — roll first')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')
	if (bonusOf(state, meIdx) !== 'gambler') return err(400, 'not a gambler')
	if (gamblerModeFor(gameSizeFor(state.players.length)) === 'choose_two')
		return err(400, 'gambler chooses between two rolls at this table size')

	const p = state.players[meIdx]
	if (p.rerolledThisTurn) return err(400, 'already rerolled this turn')

	const oldDice = state.phase.pending.dice
	const newDice = rollDice()
	const nextPlayers = state.players.map((pp, i) => {
		if (i !== meIdx) return pp
		return { ...pp, rerolledThisTurn: true }
	})
	// The reroll is the gambler's last roll for the turn — apply outcome
	// directly instead of holding it pending again. The UI shows it like any
	// other roll, with no further confirm/reroll affordance.
	const newState: GameState = { ...state, players: nextPlayers }
	const rerollEvent = {
		kind: 'reroll',
		player: meIdx,
		old_dice: [oldDice.a, oldDice.b],
		new_dice: [newDice.a, newDice.b],
		at: new Date().toISOString(),
	}
	const rolledEvent = {
		kind: 'rolled',
		player: meIdx,
		dice: [newDice.a, newDice.b],
		total: newDice.a + newDice.b,
		at: new Date().toISOString(),
	}
	return applyRollOutcome(admin, game, newState, newDice, [
		rerollEvent,
		rolledEvent,
	])
}

// --- Honk (mirror of lib/catan/honk.ts) ---------------------------------

const HONK_IDLE_MS = 60 * 1000

type LoggedEvent = {
	kind?: string
	at?: string
	from?: number
	player?: number
}

// Newest non-honk event timestamp. Honks are excluded on purpose: a honk isn't
// activity, and counting it would let the first honker's ping restart the idle
// window and lock every other player out for another full idle window.
function lastActivityAt(events: unknown[]): number | null {
	let newest: number | null = null
	for (const raw of events) {
		const e = raw as LoggedEvent
		if (!e || e.kind === 'honked' || typeof e.at !== 'string') continue
		const t = Date.parse(e.at)
		if (Number.isNaN(t)) continue
		if (newest === null || t > newest) newest = t
	}
	return newest
}

// Seats that already honked `target` this turn. The window is everything after
// the most recent `turn_ended`, so the allowance resets on turn advance with no
// stored state. Before the first `turn_ended` the whole log is the window. The
// allowance is per-target because one turn window can hold several stalled
// players: every special builder in the queue, then the roller.
function honkersThisTurn(events: unknown[], target: number): Set<number> {
	let start = 0
	for (let i = events.length - 1; i >= 0; i--) {
		if ((events[i] as LoggedEvent)?.kind === 'turn_ended') {
			start = i + 1
			break
		}
	}
	const honkers = new Set<number>()
	for (let i = start; i < events.length; i++) {
		const e = events[i] as LoggedEvent
		if (
			e?.kind === 'honked' &&
			typeof e.from === 'number' &&
			e.player === target
		)
			honkers.add(e.from)
	}
	return honkers
}

// The seat a honk would target right now, or null when nobody is honkable.
// During the special build phase the stalled player is the head of the build
// queue, NOT `current_turn` (which has already advanced to the next roller).
function honkTargetFor(phase: Phase, currentTurn: number): number | null {
	if (phase.kind === 'roll' || phase.kind === 'main') return currentTurn
	if (phase.kind === 'special_build') return phase.queue[0] ?? null
	return null
}

async function handleHonk(
	admin: SupabaseClient,
	me: string,
	body: HonkBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')

	// Honking is opt-out per game. Legacy games predate the flag — treat a
	// missing value as enabled. Mirrors `gameState.config.honk !== false`.
	if (state.config.honk === false) return err(400, 'honking disabled')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')

	const currentTurn = state.currentTurn
	if (currentTurn === null) return err(400, 'no current turn')

	// Both halves of a normal turn are honkable, plus the special build phase —
	// where the stalled player is the build-queue head, not `current_turn`. See
	// lib/catan/honk.ts.
	const target = honkTargetFor(state.phase, currentTurn)
	if (target === null) return err(400, 'not a honkable phase')
	if (target === meIdx) return err(400, 'cannot honk yourself')

	// The client gates the button on the same rules, but its clock is untrusted
	// — a stale tick or a hand-rolled call must fail here too.
	const events = game.events ?? []
	if (honkersThisTurn(events, target).has(meIdx))
		return err(400, 'already honked this turn')
	const last = lastActivityAt(events)
	if (last === null || Date.now() - last < HONK_IDLE_MS)
		return err(400, 'not idle long enough')

	const event = {
		kind: 'honked',
		player: target,
		from: meIdx,
		at: new Date().toISOString(),
	}
	const { error } = await admin
		.from('games')
		.update({ events: [...events, event] })
		.eq('id', game.id)
	if (error) return err(500, error.message)

	// Ungated by design — a honk always gets through.
	EdgeRuntime.waitUntil(
		sendNotifications(admin, [
			{
				userId: game.player_order[target],
				kind: 'honk',
				gameId: game.id,
				senderProfileId: me,
			},
		])
	)

	return json({ ok: true })
}

// --- Forfeiting and ending -------------------------------------------------
//
// Two withdrawable, per-player declarations, both stored as user-id arrays on
// the games row. A player holding a standing forfeit keeps their seat and
// resources, but `runAutopilot` plays every turn the game waits on them for —
// nothing in the rules layer reads the array; the autopilot and the threshold
// below are its only readers. An end-game vote has no mechanical effect. See
// .claude/specs/forfeit-and-end-game.md and forfeit-autopilot.md.

// The window in which a declaration can be submitted or withdrawn: the whole
// time the game is in progress.
function inProgress(game: GameRow): boolean {
	return game.status === 'placement' || game.status === 'active'
}

// The seat this user occupies, or null. Deliberately NOT `currentPlayerIndex`,
// which returns null whenever the turn pointer is null — that is the entire
// simultaneous bonus-selection phase, and neither declaration has anything to
// do with holding the turn.
function seatOf(game: GameRow, me: string): number | null {
	const idx = game.player_order.indexOf(me)
	return idx < 0 ? null : idx
}

// Adds or removes `me`, returning null when the array already says what the
// caller is asking for — an idempotent re-send writes nothing and notifies
// nobody.
function toggleMembership(
	ids: string[],
	me: string,
	on: boolean
): string[] | null {
	const has = ids.includes(me)
	if (has === on) return null
	return on ? [...ids, me] : ids.filter((id) => id !== me)
}

async function handleSetForfeit(
	admin: SupabaseClient,
	me: string,
	body: SetForfeitBody
): Promise<Response> {
	if (typeof body.on !== 'boolean') return err(400, 'invalid on')

	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (!inProgress(game)) return err(400, 'game is over')

	const meIdx = seatOf(game, me)
	if (meIdx === null) return err(403, 'not a participant')

	const next = toggleMembership(game.forfeits ?? [], me, body.on)
	if (next === null) return json({ ok: true })

	const at = new Date().toISOString()
	const events: unknown[] = [
		{
			kind: body.on ? 'forfeit_submitted' : 'forfeit_withdrawn',
			player: meIdx,
			at,
		},
	]
	const stateUpdate: Record<string, unknown> = {}

	// Every seat but one has forfeited: the survivor wins, regardless of VP —
	// `findWinner` is not consulted. An all-N-forfeited state is unreachable,
	// since the (N-1)th forfeit always ends the game here.
	const remaining = game.player_order.filter((id) => !next.includes(id))
	const endsGame = body.on && remaining.length === 1
	const winner = endsGame ? game.player_order.indexOf(remaining[0]) : null

	if (winner !== null) {
		const gameOverPhase: Phase = { kind: 'game_over' }
		stateUpdate.phase = gameOverPhase
		events.push({
			kind: 'game_complete',
			winner,
			at,
			vpCards: vpCardCountsByPlayer(state),
			by_forfeit: true,
		})
	}

	const commitErr = await commitActionWrite(
		admin,
		game,
		stateUpdate,
		events,
		winner,
		state,
		{ gameFields: { forfeits: next }, byForfeit: true }
	)
	if (commitErr) return commitErr

	// Only the winner is told when a forfeit ends the game: everyone else chose
	// to forfeit and already knows what that means. Withdrawals notify nobody.
	const targets: NotifyTarget[] =
		winner !== null
			? [
					{
						userId: game.player_order[winner],
						kind: 'game_won_by_forfeit',
						gameId: game.id,
					},
				]
			: body.on
				? game.player_order
						.filter((id) => id !== me)
						.map((userId) => ({
							userId,
							kind: 'game_forfeited' as const,
							gameId: game.id,
							senderProfileId: me,
						}))
				: []
	if (targets.length > 0)
		EdgeRuntime.waitUntil(sendNotifications(admin, targets))

	return json({ ok: true })
}

async function handleSetEndVote(
	admin: SupabaseClient,
	me: string,
	body: SetEndVoteBody
): Promise<Response> {
	if (typeof body.on !== 'boolean') return err(400, 'invalid on')

	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (!inProgress(game)) return err(400, 'game is over')

	const meIdx = seatOf(game, me)
	if (meIdx === null) return err(403, 'not a participant')

	const next = toggleMembership(game.end_votes ?? [], me, body.on)
	if (next === null) return json({ ok: true })

	const at = new Date().toISOString()
	const events: unknown[] = [
		{
			kind: body.on ? 'end_game_proposed' : 'end_game_withdrawn',
			player: meIdx,
			at,
		},
	]
	const stateUpdate: Record<string, unknown> = {}

	// Ending needs the whole table, so the threshold is every seat.
	const canceled = body.on && next.length === game.player_order.length

	if (canceled) {
		const gameOverPhase: Phase = { kind: 'game_over' }
		stateUpdate.phase = gameOverPhase
		// Deliberately not a `game_complete` event: a canceled game has no
		// winner and no scoreboard to announce, and nothing downstream should
		// treat it as a completion.
		events.push({ kind: 'game_canceled', at })
	}

	const commitErr = await commitActionWrite(
		admin,
		game,
		stateUpdate,
		events,
		null,
		state,
		{ gameFields: { end_votes: next }, canceled }
	)
	if (commitErr) return commitErr

	// The last voter just tapped it; everyone else is told.
	const targets: NotifyTarget[] = canceled
		? game.player_order
				.filter((id) => id !== me)
				.map((userId) => ({
					userId,
					kind: 'game_canceled' as const,
					gameId: game.id,
				}))
		: body.on
			? game.player_order
					.filter((id) => id !== me)
					.map((userId) => ({
						userId,
						kind: 'end_game_proposed' as const,
						gameId: game.id,
						senderProfileId: me,
					}))
			: []
	if (targets.length > 0)
		EdgeRuntime.waitUntil(sendNotifications(admin, targets))

	return json({ ok: true })
}

// --- Account deletion ------------------------------------------------------

/**
 * delete_account: erase the caller's account, permanently. Account-shaped work
 * in a games-shaped function, because ending a game is the bulk of it and
 * `commitActionWrite` is the only place that's allowed to do that.
 *
 * Only the things a foreign key can't express are done here. Everything that
 * references `profiles(id)` — friends, friend requests, chat, read cursors,
 * game results, push tokens, proposed requests — cascades off the auth user
 * delete at the end, which is therefore the whole data deletion.
 *
 * Not undone: the user's uuid stays in `games.participants` / `player_order` /
 * `events` for games that already finished. It's a bare id with no PII behind
 * it once the profile is gone, and rewriting it would corrupt the seat indices
 * those games' histories are scored against. Clients render a dangling id as
 * `[deleted user]` — see .claude/specs/account-deletion.md.
 */
async function handleDeleteAccount(
	admin: SupabaseClient,
	me: string
): Promise<Response> {
	const { data: unfinished, error: gamesErr } = await admin
		.from('games')
		.select('id')
		.in('status', ['placement', 'active'])
		.contains('participants', [me])
	if (gamesErr) return err(500, gamesErr.message || 'load games failed')

	// Every unfinished game is canceled rather than completed: a forfeit has no
	// mechanical effect on turn order, so awarding the win and walking away
	// would leave a 3+ player table stalled on a seat nobody can play — with
	// the timeout sweep auto-playing a deleted account forever. No winner and
	// no game_results rows, so such a game contributes nothing to anyone's
	// stats.
	const at = new Date().toISOString()
	const targets: NotifyTarget[] = []
	for (const row of unfinished ?? []) {
		const loaded = await loadGame(admin, row.id)
		if (!loaded.ok) return loaded.response
		const { game, state } = loaded

		const gameOverPhase: Phase = { kind: 'game_over' }
		const commitErr = await commitActionWrite(
			admin,
			game,
			{ phase: gameOverPhase },
			[{ kind: 'game_canceled', at }],
			null,
			state,
			{ canceled: true, gameFields: { deadline_at: null } }
		)
		if (commitErr) return commitErr

		for (const userId of game.player_order) {
			if (userId === me) continue
			targets.push({ userId, kind: 'game_canceled', gameId: game.id })
		}
	}

	// Awaited rather than backgrounded: `waitUntil` would race the auth delete
	// below, and the fan-out reads recipient rows to gate and to badge.
	if (targets.length > 0) await sendNotifications(admin, targets)

	// A request the user proposed dies with them (that FK cascades anyway); one
	// they were invited to can never reach all-accepted, so it's dead too. The
	// invited side is the one place a uuid is held with no foreign key
	// (`invited` is jsonb), so it's filtered here rather than cascaded. Like
	// `cancel_request`, no push goes out — the invite just disappears from the
	// other parties' Play tab over the existing realtime channel.
	const { data: requests, error: reqErr } = await admin
		.from('game_requests')
		.select('id, proposer, invited')
	if (reqErr) return err(500, reqErr.message || 'load requests failed')

	const deadRequestIds = (requests ?? [])
		.filter(
			(r) =>
				r.proposer === me ||
				(Array.isArray(r.invited) &&
					(r.invited as InvitedEntry[]).some((i) => i?.user === me))
		)
		.map((r) => r.id)

	if (deadRequestIds.length > 0) {
		const { error: delErr } = await admin
			.from('game_requests')
			.delete()
			.in('id', deadRequestIds)
		if (delErr) return err(500, delErr.message || 'could not clear invites')
	}

	// Best-effort: an orphaned storage object is a leak, not a privacy failure —
	// the path is unguessable without the profile row, and what the user is owed
	// is the account delete below. Path mirrors the upload in account.tsx.
	const { error: avatarErr } = await admin.storage
		.from('avatars')
		.remove([`${me}/avatar.jpg`])
	if (avatarErr) console.error('[delete_account] avatar', avatarErr.message)

	// Hard delete, not soft: this frees the phone number, so the same person can
	// sign up again later rather than being locked out of their own number.
	const { error: authErr } = await admin.auth.admin.deleteUser(me)
	if (authErr) return err(500, authErr.message || 'could not delete account')

	return json({ ok: true })
}

// --- Move timeouts ---------------------------------------------------------
//
// Mirror of lib/catan/timeout.ts, plus the two halves the client has no
// business owning: stamping `games.deadline_at` after every action, and the
// cron-driven sweep that warns, then acts. See .claude/specs/move-timeouts.md.

type TimeoutOption =
	'1h' | '3h' | '12h' | '1d' | '2d' | '3d' | '4d' | '5d' | '6d' | '7d'

const T_HOUR = 60 * 60 * 1000
const T_DAY = 24 * T_HOUR

const TIMEOUT_MS: Record<TimeoutOption, number> = {
	'1h': T_HOUR,
	'3h': 3 * T_HOUR,
	'12h': 12 * T_HOUR,
	'1d': T_DAY,
	'2d': 2 * T_DAY,
	'3d': 3 * T_DAY,
	'4d': 4 * T_DAY,
	'5d': 5 * T_DAY,
	'6d': 6 * T_DAY,
	'7d': 7 * T_DAY,
}

// The window a seat gets once it has already been skipped, until it acts
// again — so an absent player is skipped about once a minute rather than
// stalling the table for another full window every go-around.
const TIMEOUT_PENALTY_MS = 60 * 1000
const WARN_HOUR_MS = T_HOUR
const WARN_TEN_MIN_MS = 10 * 60 * 1000
// Timeouts at or above this get the extra one-hour warning; 1h and 3h games
// get only the ten-minute one.
const HOUR_WARNING_MIN_TIMEOUT_MS = 12 * T_HOUR
// How many auto actions one sweep will drive through a single game. Enough to
// clear an abandoned turn that rolled a 7 (roll → discard → move robber →
// steal → end turn) in one pass. Hitting it is not a failure — the next tick
// continues.
const MAX_TIMEOUT_STEPS = 12
// Games handled per sweep tick, most overdue first.
const SWEEP_BATCH = 100
// A skip can chain several auto actions, each a full handler.
const SWEEP_LOCK_TTL_MS = 30_000

// A missing or unrecognized key is no clock, never the default — a stored row
// records the clock its game is actually being played under, so raising the
// default can't silently put running games on one. Games that were in flight
// when the default moved to '2d' were backfilled by migration instead.
function timeoutOptionOf(config: GameConfig): TimeoutOption | null {
	const t = config?.timeout
	return typeof t === 'string' && t in TIMEOUT_MS
		? (t as TimeoutOption)
		: null
}

function deadlineFor(args: {
	timeout: TimeoutOption | null
	phase: Phase
	currentTurn: number | null
	playerOrder: string[]
	timedOut: string[]
	now: number
}): string | null {
	const { timeout, phase, currentTurn, playerOrder, timedOut, now } = args
	if (timeout === null) return null
	const pending = pendingSeats(phase, currentTurn)
	if (pending.length === 0) return null
	const penalized = pending.some((idx) => {
		const userId = playerOrder[idx]
		return userId !== undefined && timedOut.includes(userId)
	})
	const window = penalized ? TIMEOUT_PENALTY_MS : TIMEOUT_MS[timeout]
	return new Date(now + window).toISOString()
}

// The warning stage a game is due, or null. Stages never repeat and never go
// backwards, so a game first seen inside its final ten minutes just gets
// stage 2 rather than both.
function warningStageDue(args: {
	timeout: TimeoutOption
	deadlineAt: number
	warned: number
	now: number
}): 1 | 2 | null {
	const { timeout, deadlineAt, warned, now } = args
	const remaining = deadlineAt - now
	if (warned < 2 && remaining <= WARN_TEN_MIN_MS) return 2
	if (
		warned < 1 &&
		TIMEOUT_MS[timeout] >= HOUR_WARNING_MIN_TIMEOUT_MS &&
		remaining <= WARN_HOUR_MS
	)
		return 1
	return null
}

/**
 * "I'm back": drops the caller from `timed_out` without making them take a
 * move, which they may have no chance to do off-turn before the one-minute
 * penalty skips them again. If they are on the clock right now, their window
 * restarts too; nobody else's deadline is touched. See `.claude/specs/im-back.md`.
 */
async function handleClearTimeout(
	admin: SupabaseClient,
	me: string,
	body: ClearTimeoutBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (!inProgress(game)) return err(400, 'game is over')
	const meIdx = seatOf(game, me)
	if (meIdx === null) return err(403, 'not a participant')

	const prev = game.timed_out ?? []
	if (!prev.includes(me)) return json({ ok: true })
	const timedOut = prev.filter((id) => id !== me)

	const update: Record<string, unknown> = { timed_out: timedOut }
	if (pendingSeats(state.phase, state.currentTurn).includes(meIdx)) {
		update.deadline_at = deadlineFor({
			timeout: timeoutOptionOf(game.config),
			phase: state.phase,
			currentTurn: state.currentTurn,
			playerOrder: game.player_order,
			timedOut,
			now: Date.now(),
		})
		update.timeout_warned = 0
	}

	const { error } = await admin.from('games').update(update).eq('id', game.id)
	if (error) return err(500, error.message)
	return json({ ok: true })
}

/**
 * Re-stamps `games.deadline_at` after an action. Called from `serve` for every
 * successful game action — one place, rather than in each of the fifty
 * handlers — and inside `EdgeRuntime.waitUntil`, since nothing is waiting on it.
 *
 * `actor` is dropped from `timed_out`: taking any real action is what returns a
 * skipped player to the full window.
 *
 * Honk and chat deliberately never reach here (see `serve`). A honk writes a
 * `games.events` entry but must not push the deadline out — the same reason
 * `lastActivityAt` ignores honks: the nudge is a complaint about the stall, not
 * an escape from it.
 */
// Null out the end-turn undo snapshot, gated on one being set so the common case
// (no pending window) writes nothing and emits no realtime event. Runs in
// `serve`'s post-action hook under the lease. See `.claude/specs/end-turn-undo.md`.
async function clearEndTurnUndo(
	admin: SupabaseClient,
	gameId: string,
	column: 'end_turn_undo' | 'turn_batch_undo' = 'end_turn_undo'
): Promise<void> {
	const { error } = await admin
		.from('game_states')
		.update({ [column]: null })
		.eq('game_id', gameId)
		.not(column, 'is', null)
	if (error) console.error('[undo] clear failed', gameId, error.message)
}

async function refreshDeadline(
	admin: SupabaseClient,
	gameId: string,
	actor: string | null
): Promise<void> {
	// Deliberately not `loadGame`: this runs after every action, and a game with
	// no timeout — the default, and most of them — must not pay for a
	// `game_states` read it will do nothing with.
	const { data: row, error: loadErr } = await admin
		.from('games')
		.select('id, status, config, player_order, deadline_at, timed_out')
		.eq('id', gameId)
		.maybeSingle()
	if (loadErr || !row) return
	const game = row as Pick<
		GameRow,
		| 'id'
		| 'status'
		| 'config'
		| 'player_order'
		| 'deadline_at'
		| 'timed_out'
	>

	const prevTimedOut = game.timed_out ?? []
	const timedOut = actor
		? prevTimedOut.filter((id) => id !== actor)
		: prevTimedOut
	const timeout = timeoutOptionOf(game.config)
	const live =
		timeout !== null &&
		(game.status === 'placement' || game.status === 'active')

	let deadline: string | null = null
	if (live) {
		const { data: stateRow } = await admin
			.from('game_states')
			.select('phase, current_turn')
			.eq('game_id', gameId)
			.maybeSingle()
		if (!stateRow) return
		deadline = deadlineFor({
			timeout,
			phase: stateRow.phase as Phase,
			currentTurn: (stateRow.current_turn as number | null) ?? null,
			playerOrder: game.player_order,
			timedOut,
			now: Date.now(),
		})
	}

	const update: Record<string, unknown> = {}
	// Both null is the overwhelmingly common case — a game with no clock — and
	// writes nothing at all rather than emitting a realtime event per action.
	if (deadline !== null || game.deadline_at !== null) {
		update.deadline_at = deadline
		update.timeout_warned = 0
	}
	if (timedOut.length !== prevTimedOut.length) update.timed_out = timedOut
	if (Object.keys(update).length === 0) return

	const { error } = await admin.from('games').update(update).eq('id', gameId)
	if (error) console.warn('[timeouts] deadline refresh failed', error.message)
}

/**
 * The cron sweep. Runs every minute (see the migration), authorized by the
 * service-role key rather than a user JWT — there is no user behind it.
 *
 * Each game is swept independently: one failure never aborts the others.
 */
async function handleRunTimeouts(admin: SupabaseClient): Promise<Response> {
	// One indexed query. The horizon is the widest warning lead plus a tick of
	// slack, so a sweep only loads games that could owe something.
	const horizon = new Date(Date.now() + WARN_HOUR_MS + 60_000).toISOString()
	const { data, error } = await admin
		.from('games')
		.select('id')
		.in('status', ['placement', 'active'])
		.not('deadline_at', 'is', null)
		.lte('deadline_at', horizon)
		// Most overdue first, and bounded: a sweep that ran past the function's
		// own limit would drop whatever it hadn't reached anyway. Anything left
		// over is still expired a minute later, so the next tick takes it.
		.order('deadline_at', { ascending: true })
		.limit(SWEEP_BATCH)
	if (error) return err(500, 'timeout sweep failed')

	const rows = (data ?? []) as { id: string }[]
	if (rows.length === SWEEP_BATCH) {
		console.warn('[timeouts] sweep batch full', SWEEP_BATCH)
	}
	let warned = 0
	let expired = 0
	for (const row of rows) {
		// A game someone is acting on right now is skipped, not waited on —
		// their action may well clear the deadline, and the next tick retries.
		try {
			const swept = await withGameLock(
				admin,
				row.id,
				{ waitMs: 0, ttlMs: SWEEP_LOCK_TTL_MS },
				() => sweepGame(admin, row.id)
			)
			if (!swept.locked) continue
			if (swept.result === 'warned') warned++
			else if (swept.result === 'expired') expired++
		} catch (e) {
			console.error('[timeouts] sweep failed', row.id, e)
		}
	}
	return json({ ok: true, scanned: rows.length, warned, expired })
}

async function sweepGame(
	admin: SupabaseClient,
	gameId: string
): Promise<'warned' | 'expired' | 'none'> {
	// A forfeited seat on the clock is the autopilot's, not the timeout's —
	// reachable for a forfeit that was standing before the autopilot shipped,
	// or one whose step had no legal option last time.
	if (await runAutopilot(admin, gameId)) {
		await refreshDeadline(admin, gameId, null)
		return 'none'
	}

	const loaded = await loadGame(admin, gameId)
	if (!loaded.ok) return 'none'
	const { game, state } = loaded

	const timeout = timeoutOptionOf(game.config)
	const pending = pendingSeats(state.phase, state.currentTurn)
	// The row can't have a live deadline — clear it so the sweep stops
	// selecting it. (Reachable if a game ends through a path that somehow
	// skipped the refresh, or sits in a phase waiting on nobody.)
	if (
		!inProgress(game) ||
		timeout === null ||
		!game.deadline_at ||
		pending.length === 0
	) {
		if (game.deadline_at !== null) {
			await admin
				.from('games')
				.update({ deadline_at: null })
				.eq('id', gameId)
		}
		return 'none'
	}

	const deadlineAt = Date.parse(game.deadline_at)
	const now = Date.now()

	if (now < deadlineAt) {
		// A seat inside its one-minute penalty window is never warned — there
		// is no room for a ten-minute warning in a one-minute window.
		const flagged = new Set(game.timed_out ?? [])
		const targets = pending
			.map((idx) => game.player_order[idx])
			.filter((id) => id !== undefined && !flagged.has(id))
		if (targets.length === 0) return 'none'
		const stage = warningStageDue({
			timeout,
			deadlineAt,
			warned: game.timeout_warned ?? 0,
			now,
		})
		if (stage === null) return 'none'

		const { error } = await admin
			.from('games')
			.update({ timeout_warned: stage })
			.eq('id', gameId)
		if (error) return 'none'
		EdgeRuntime.waitUntil(
			sendNotifications(
				admin,
				targets.map((userId) => ({
					userId,
					kind: 'turn_timeout_warning' as const,
					gameId,
					bodyOverride:
						stage === 1
							? 'Your turn ends in an hour.'
							: 'Your turn ends in 10 minutes.',
				}))
			)
		)
		return 'warned'
	}

	await applyTimeout(admin, game, state, pending)
	return 'expired'
}

/**
 * The deadline passed. At two players that ends the game; above two the
 * expired seats are auto-resolved and the turn moves on.
 */
async function applyTimeout(
	admin: SupabaseClient,
	game: GameRow,
	state: GameState,
	pending: number[]
): Promise<void> {
	const expiredIds = pending
		.map((idx) => game.player_order[idx])
		.filter((id): id is string => typeof id === 'string')
	if (expiredIds.length === 0) return

	if (game.player_order.length === 2) {
		await applyTwoPlayerTimeout(admin, game, state, pending, expiredIds)
		return
	}

	// Three or more: skip. Every auto action goes through the ordinary handler
	// via `dispatch`, so no game rule is re-implemented here and the action is
	// indistinguishable from that player having tapped the button.
	const expired = new Set(expiredIds)
	// Seats we actually moved past. A phase that offered no legal choice leaves
	// its seat out of this, so it is neither flagged nor told its turn was
	// skipped — nothing was.
	const skipped = new Set<string>()
	let cur = { game, state }
	for (let step = 0; step < MAX_TIMEOUT_STEPS; step++) {
		const seats = pendingSeats(
			cur.state.phase,
			cur.state.currentTurn
		).filter((idx) => expired.has(cur.game.player_order[idx]))
		// Nobody expired is on the clock any more — the game is waiting on
		// someone who still has their own full window.
		if (seats.length === 0) break

		const body = autoActionFor(cur.state, cur.game, seats[0])
		if (!body) {
			// A state a human couldn't act on either. Leave it for the next
			// tick rather than throwing and taking the sweep down.
			console.warn('[timeouts] no legal auto action', {
				game: cur.game.id,
				phase: cur.state.phase.kind,
				seat: seats[0],
			})
			break
		}
		const res = await dispatch(admin, cur.game.player_order[seats[0]], body)
		if (!res.ok) {
			console.warn('[timeouts] auto action rejected', {
				game: cur.game.id,
				action: body.action,
				status: res.status,
			})
			break
		}
		skipped.add(cur.game.player_order[seats[0]])
		const reloaded = await loadGame(admin, cur.game.id)
		if (!reloaded.ok) return
		cur = reloaded
		if (!inProgress(cur.game)) break
	}

	// Nothing was legal to do. Leave the row untouched so the next tick tries
	// again rather than telling anyone their turn was skipped.
	if (skipped.size === 0) return

	// The skip may have handed the floor to a forfeited seat.
	if (inProgress(cur.game) && (await runAutopilot(admin, cur.game.id))) {
		const reloaded = await loadGame(admin, cur.game.id)
		if (!reloaded.ok) return
		cur = reloaded
	}

	// `dispatch` was called directly, so serve's post-action bookkeeping never
	// ran — the runner owns it. The skipped seats stay flagged (they did not
	// act; only a real action clears that), which is what shortens their next
	// window to a minute.
	const timedOut = [...new Set([...(cur.game.timed_out ?? []), ...skipped])]
	const deadline = inProgress(cur.game)
		? deadlineFor({
				timeout: timeoutOptionOf(cur.game.config),
				phase: cur.state.phase,
				currentTurn: cur.state.currentTurn,
				playerOrder: cur.game.player_order,
				timedOut,
				now: Date.now(),
			})
		: null
	await admin
		.from('games')
		.update({
			timed_out: timedOut,
			deadline_at: deadline,
			timeout_warned: 0,
		})
		.eq('id', cur.game.id)
	EdgeRuntime.waitUntil(
		sendNotifications(
			admin,
			[...skipped].map((userId) => ({
				userId,
				kind: 'turn_timed_out' as const,
				gameId: game.id,
			}))
		)
	)
}

/**
 * Two players: running out of time is losing. Reuses the forfeit machinery
 * wholesale — the timed-out player joins `games.forfeits` and the game
 * completes with the other as winner — so a timeout counts toward games played
 * and win rate exactly like a manual forfeit and needs no new stats shape.
 *
 * With both seats pending (only reachable in the simultaneous phases) nobody
 * was there to win, so the game is canceled instead: no winner, no
 * `game_results` rows.
 */
async function applyTwoPlayerTimeout(
	admin: SupabaseClient,
	game: GameRow,
	state: GameState,
	pending: number[],
	expiredIds: string[]
): Promise<void> {
	const at = new Date().toISOString()
	const gameOverPhase: Phase = { kind: 'game_over' }
	const everyoneIdle = expiredIds.length >= game.player_order.length

	if (everyoneIdle) {
		await commitActionWrite(
			admin,
			game,
			{ phase: gameOverPhase },
			[{ kind: 'game_canceled', at }],
			null,
			state,
			{
				canceled: true,
				gameFields: { deadline_at: null, timed_out: expiredIds },
			}
		)
		EdgeRuntime.waitUntil(
			sendNotifications(
				admin,
				game.player_order.map((userId) => ({
					userId,
					kind: 'game_canceled' as const,
					gameId: game.id,
				}))
			)
		)
		return
	}

	const loserIdx = pending[0]
	const loserId = game.player_order[loserIdx]
	// An in-progress 2-player game can't already hold a forfeit: the first one
	// would have ended it. So the survivor is the other seat, full stop.
	const forfeits = [...new Set([...(game.forfeits ?? []), loserId])]
	const winner = game.player_order.findIndex((id) => !forfeits.includes(id))
	if (winner < 0) return

	await commitActionWrite(
		admin,
		game,
		{ phase: gameOverPhase },
		[
			// The seat really is in `games.forfeits` now, so the log and the
			// array agree — and PlayerStrip's forfeit flag stays truthful.
			{ kind: 'forfeit_submitted', player: loserIdx, at },
			{
				kind: 'game_complete',
				winner,
				at,
				vpCards: vpCardCountsByPlayer(state),
				by_forfeit: true,
			},
		],
		winner,
		state,
		{
			byForfeit: true,
			gameFields: {
				forfeits,
				deadline_at: null,
				timed_out: [...new Set([...(game.timed_out ?? []), loserId])],
			},
		}
	)

	EdgeRuntime.waitUntil(
		sendNotifications(admin, [
			{
				userId: loserId,
				kind: 'turn_timed_out',
				gameId: game.id,
				bodyOverride: 'You ran out of time and lost the game.',
			},
			{
				userId: game.player_order[winner],
				kind: 'game_won_by_forfeit',
				gameId: game.id,
			},
		])
	)
}

/**
 * An arbitrary legal choice for the seat that ran out of time, as a body for
 * its ordinary handler. Returns null when the phase offers no legal option —
 * a state a human couldn't act on either.
 *
 * Exhaustive over `Phase['kind']`: a new phase must fail to compile rather than
 * silently becoming un-timeout-able.
 */
function autoActionFor(
	state: GameState,
	game: GameRow,
	seat: number
): Body | null {
	const gid = game.id
	const board = boardFor(state.variant)
	const phase = state.phase

	switch (phase.kind) {
		case 'select_bonus': {
			const hand = phase.hands[seat]
			if (!hand) return null
			// The curse rides along: a hand dealt more than one is only
			// resolved by naming it here.
			return {
				action: 'pick_bonus',
				game_id: gid,
				bonus: hand.offered[0],
				curse: handCurses(hand)[0],
			}
		}
		case 'initial_placement': {
			// A whole turn, the same way a player submits one: each piece is
			// picked against the board the previous pieces leave behind, so the
			// road attaches to the settlement just chosen. The pairs go out in
			// the order they were picked — for the back-to-back seat that is a
			// nomination like any other, paying out on the second settlement.
			const playerCount = game.player_order.length
			const pairs: { vertex: string; edge: string }[] = []
			let working = state
			const wanted = placementPairsExpected(
				phase.round,
				seat,
				playerCount
			)
			for (let i = 0; i < wanted; i++) {
				const round: 1 | 2 = i === 0 ? phase.round : 2
				const v = randomOf(
					board.vertices.filter((v) =>
						isValidSettlementVertex(working, v, seat)
					)
				)
				if (!v) return null
				const settled = placeSettlementPiece(working, seat, round, v)
				if ('error' in settled) return null
				const e = randomOf(
					board.edges.filter((e) =>
						isValidRoadEdge(settled.state, seat, e)
					)
				)
				if (!e) return null
				const roaded = placeRoadPiece(settled.state, seat, round, e)
				if ('error' in roaded) return null
				working = roaded.state
				pairs.push({ vertex: v, edge: e })
			}
			return { action: 'place_start', game_id: gid, placements: pairs }
		}
		case 'post_placement': {
			const p = phase.pending
			if (p.specialist.includes(seat)) {
				return {
					action: 'set_specialist_resource',
					game_id: gid,
					resource: 'brick',
				}
			}
			if ((p.explorer?.[seat] ?? 0) > 0) {
				const e = randomOf(validBuildRoadEdges(state, seat))
				return e
					? { action: 'place_explorer_road', game_id: gid, edge: e }
					: null
			}
			if ((p.haunt ?? []).includes(seat)) {
				const spots = shuffle(
					board.vertices.filter((v) =>
						isValidSettlementVertex(state, v)
					)
				).slice(0, HAUNT_SPOT_COUNT)
				return spots.length === HAUNT_SPOT_COUNT
					? { action: 'set_haunt_spots', game_id: gid, spots }
					: null
			}
			return null
		}
		case 'roll': {
			// A gambler's dice are already thrown and waiting on a decision;
			// take the first pair. A forger has to move the token before the
			// roll is allowed at all. Everyone else just rolls.
			if (phase.pending)
				return { action: 'confirm_roll', game_id: gid, which: 0 }
			const p = state.players[seat]
			if (p && mustMoveForgerToken(p)) {
				const hex = randomOf(
					hexesAdjacentTo(
						forgerTokenHex(p, state.robber),
						state.variant
					)
				)
				return hex
					? { action: 'move_forger_token', game_id: gid, hex }
					: null
			}
			return { action: 'roll', game_id: gid }
		}
		case 'main':
			return { action: 'end_turn', game_id: gid }
		case 'discard': {
			const required = phase.pending[seat]
			if (!required) return null
			const discard = arbitraryDiscard(
				state.players[seat]?.resources,
				required
			)
			return discard ? { action: 'discard', game_id: gid, discard } : null
		}
		case 'move_robber': {
			const hex = randomOf(board.hexes.filter((h) => h !== state.robber))
			return hex ? { action: 'move_robber', game_id: gid, hex } : null
		}
		case 'steal': {
			const victim = randomOf(phase.candidates)
			return victim === null
				? null
				: { action: 'steal', game_id: gid, victim }
		}
		case 'road_building': {
			const e = randomOf(validBuildRoadEdges(state, seat))
			return e ? { action: 'build_road', game_id: gid, edge: e } : null
		}
		case 'scout_pick':
			return { action: 'confirm_scout_card', game_id: gid, index: 0 }
		case 'curio_pick':
			return {
				action: 'claim_curio',
				game_id: gid,
				take: new Array(phase.count).fill('brick' as Resource),
			}
		case 'forger_pick': {
			const head = phase.queue[0]
			if (!head) return null
			const target = Object.keys(head.gainsByCandidate)[0]
			return target === undefined
				? null
				: {
						action: 'pick_forger_target',
						game_id: gid,
						target: Number(target),
					}
		}
		case 'magician_pick':
			return { action: 'skip_magic', game_id: gid }
		case 'monk_pick': {
			const pool = phase.pool
			let left = phase.keep
			const keep = emptyHand()
			for (const r of RESOURCES) {
				while (left > 0 && keep[r] < pool[r]) {
					keep[r] += 1
					left -= 1
				}
			}
			return { action: 'monk_keep', game_id: gid, keep }
		}
		case 'slot_build': {
			if (state.devDeck.length > 0)
				return {
					action: 'slot_build_choice',
					game_id: gid,
					item: 'dev_card',
				}
			const e = randomOf(validBuildRoadEdges(state, seat))
			return e
				? {
						action: 'slot_build_choice',
						game_id: gid,
						item: 'road',
						edge: e,
					}
				: null
		}
		case 'special_build':
			return { action: 'end_special_build', game_id: gid }
		case 'game_over':
			return null
	}
}

// --- Forfeit autopilot -----------------------------------------------------
//
// A standing forfeit puts the seat on autopilot: whenever the game is waiting
// on a forfeited seat, the server acts for it straight away — rolling and
// ending the turn — and any decision it would have had to make is skipped, as
// if that step never happened. Withdrawing the forfeit just turns this off;
// the seat never left turn order. See `.claude/specs/forfeit-autopilot.md`.

// Enough for consecutive forfeited seats in a six-player game each to roll a
// 7 and clear their turn. Hitting it leaves the rest to the next trigger.
const MAX_AUTOPILOT_STEPS = 24
// The serve lease, when an action may hand the floor to the autopilot. A
// chain of dispatches outlasts the default.
const AUTOPILOT_LOCK_TTL_MS = 30_000

type AutopilotSkip =
	| 'discard'
	| 'robber'
	| 'steal'
	| 'road_building'
	| 'post_placement'
	| 'curio'
	| 'forger'

type AutopilotStep = { dispatch: Body } | { skip: AutopilotSkip }

/**
 * Drives every forfeited seat the game is waiting on until it is waiting on
 * someone else (or ends). Must run under the game's lease. Returns whether
 * anything moved; a step with no legal option stops the loop and leaves the
 * seat to the move timeout.
 */
async function runAutopilot(
	admin: SupabaseClient,
	gameId: string
): Promise<boolean> {
	let moved = false
	for (let step = 0; step < MAX_AUTOPILOT_STEPS; step++) {
		const loaded = await loadGame(admin, gameId)
		if (!loaded.ok) break
		const { game, state } = loaded
		if (!inProgress(game)) break
		const forfeits = game.forfeits ?? []
		if (forfeits.length === 0) break

		const seat = pendingSeats(state.phase, state.currentTurn).find((idx) =>
			forfeits.includes(game.player_order[idx])
		)
		if (seat === undefined) break

		const next = autopilotStepFor(state, game, seat)
		if (!next) {
			console.warn('[autopilot] no legal step', {
				game: gameId,
				phase: state.phase.kind,
				seat,
			})
			break
		}
		if ('dispatch' in next) {
			const res = await dispatch(
				admin,
				game.player_order[seat],
				next.dispatch
			)
			if (!res.ok) {
				console.warn('[autopilot] step rejected', {
					game: gameId,
					action: next.dispatch.action,
					status: res.status,
				})
				break
			}
		} else if (
			!(await applyAutopilotSkip(admin, game, state, seat, next.skip))
		) {
			break
		}
		moved = true
	}
	return moved
}

/**
 * What the autopilot does for `seat`. Only the turn's spine is ever taken —
 * the roll, ending the turn, and the few choices the game can't proceed
 * without (a bonus, starting pieces, a paid-for scout card). Every other
 * decision is skipped.
 *
 * Exhaustive over `Phase['kind']`: a new phase must fail to compile rather
 * than silently stalling on a forfeited seat.
 */
function autopilotStepFor(
	state: GameState,
	game: GameRow,
	seat: number
): AutopilotStep | null {
	const phase = state.phase
	const take = (): AutopilotStep | null => {
		const body = autoActionFor(state, game, seat)
		return body ? { dispatch: body } : null
	}
	switch (phase.kind) {
		case 'select_bonus':
		case 'initial_placement':
		case 'roll':
		case 'main':
		case 'special_build':
		case 'scout_pick':
		case 'magician_pick':
		case 'monk_pick':
		case 'slot_build':
			return take()
		case 'post_placement':
			return { skip: 'post_placement' }
		case 'discard':
			return { skip: 'discard' }
		case 'move_robber':
			return { skip: 'robber' }
		case 'steal':
			return { skip: 'steal' }
		case 'road_building':
			return { skip: 'road_building' }
		case 'curio_pick':
			return { skip: 'curio' }
		case 'forger_pick':
			return { skip: 'forger' }
		case 'game_over':
			return null
	}
}

// Resolves `seat`'s obligation in the current phase without taking it, through
// the same transition the real action ends in, and logs an
// `autopilot_skipped` event. False when the phase doesn't match the skip.
async function applyAutopilotSkip(
	admin: SupabaseClient,
	game: GameRow,
	state: GameState,
	seat: number,
	skip: AutopilotSkip
): Promise<boolean> {
	const phase = state.phase
	const events: unknown[] = [
		{
			kind: 'autopilot_skipped',
			player: seat,
			step: skip,
			at: new Date().toISOString(),
		},
	]
	let next: { players: PlayerState[]; phase: Phase } | null = null

	if (skip === 'discard' && phase.kind === 'discard') {
		const resolved = resolveDiscard(state, phase, state.players, seat)
		events.push(...resolved.events)
		next = resolved
	} else if (
		(skip === 'robber' && phase.kind === 'move_robber') ||
		(skip === 'steal' && phase.kind === 'steal')
	) {
		// The robber stays where it is and nobody is robbed: the chain goes
		// straight to its resume point.
		next = await exitRobberChain(state, phase.from7, phase.resume, events)
	} else if (skip === 'road_building' && phase.kind === 'road_building') {
		next = { players: state.players, phase: phase.resume }
	} else if (skip === 'post_placement' && phase.kind === 'post_placement') {
		const explorer = { ...(phase.pending.explorer ?? {}) }
		delete explorer[seat]
		next = {
			players: state.players,
			phase: postPlacementPhaseFrom({
				specialist: phase.pending.specialist.filter((i) => i !== seat),
				explorer,
				haunt: (phase.pending.haunt ?? []).filter((i) => i !== seat),
				zealot: (phase.pending.zealot ?? []).filter((i) => i !== seat),
			}),
		}
	} else if (skip === 'curio' && phase.kind === 'curio_pick') {
		// Single-owner pick on the forfeited seat's own turn: dropped outright
		// (the owed cards are forfeited), resuming straight through.
		next = await resumeAfterReaction(
			state,
			state.players,
			phase.resume,
			events
		)
	} else if (skip === 'forger' && phase.kind === 'forger_pick') {
		const queue = phase.queue.slice(1)
		next = await resumeAfterReaction(
			state,
			state.players,
			queue.length > 0 ? { ...phase, queue } : phase.resume,
			events
		)
	}
	if (!next) return false

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: next.players, phase: next.phase })
		.eq('game_id', game.id)
	if (stateErr) {
		console.warn('[autopilot] skip write failed', stateErr.message)
		return false
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) console.warn('[autopilot] skip log failed', gameErr.message)
	return true
}

function randomOf<T>(xs: readonly T[]): T | null {
	if (xs.length === 0) return null
	return xs[Math.floor(Math.random() * xs.length)]
}

// Any legal discard of `required` cards, taken off the hand in resource order.
function arbitraryDiscard(
	hand: ResourceHand | undefined,
	required: number
): ResourceHand | null {
	if (!hand) return null
	const out = emptyHand()
	let left = required
	for (const r of RESOURCES) {
		const take = Math.min(left, hand[r])
		out[r] = take
		left -= take
		if (left === 0) break
	}
	return left === 0 ? out : null
}

// Chat has no rules layer, so unlike every other handler here it mirrors
// nothing from lib/catan/. See .claude/specs/game-chat.md.

const CHAT_MAX_CHARS = 500
// Mirrors CHAT_PRESENCE_MS in lib/catan/chatContext.tsx. The client heartbeats
// last_read_at every 15s while the panel is open, so a 30s window tolerates one
// missed beat before we consider someone away.
const CHAT_PRESENCE_MS = 30_000

// Service-role mirror of the spectator RLS predicate (see the migration and
// .claude/specs/spectating.md): the game opted in, the caller is not seated,
// and they are friends with at least one player. The admin client bypasses RLS,
// so this check is the whole authorization — keep it in step with the policy.
async function isGameSpectator(
	admin: SupabaseClient,
	participants: string[],
	spectatorsEnabled: boolean,
	me: string
): Promise<boolean> {
	if (!spectatorsEnabled) return false
	if (participants.includes(me)) return false

	const { data } = await admin
		.from('friends')
		.select('user_id_a, user_id_b')
		.or(`user_id_a.eq.${me},user_id_b.eq.${me}`)

	const friendIds = new Set(
		((data ?? []) as { user_id_a: string; user_id_b: string }[]).map((r) =>
			r.user_id_a === me ? r.user_id_b : r.user_id_a
		)
	)
	return participants.some((p) => friendIds.has(p))
}

// Chat is open to participants and to spectators the game admits (the
// service-role mirror of the game_messages select policies). Deliberately not
// loadGame: chat needs no game_state, and it stays open on completed games, so
// there is no status precondition to check.
async function loadChatGame(
	admin: SupabaseClient,
	me: string,
	gameId: string
): Promise<{ game: { id: string; participants: string[] } } | Response> {
	const { data: game, error: gameErr } = await admin
		.from('games')
		.select('id, participants, config')
		.eq('id', gameId)
		.maybeSingle()
	if (gameErr) return err(500, gameErr.message)
	if (!game) return err(404, 'game not found')

	const participants = (game.participants ?? []) as string[]
	if (
		!participants.includes(me) &&
		!(await isGameSpectator(
			admin,
			participants,
			(game.config as GameConfig | null)?.spectators === true,
			me
		))
	) {
		return err(403, 'not a participant')
	}
	return { game: { id: game.id as string, participants } }
}

async function handleSendMessage(
	admin: SupabaseClient,
	me: string,
	body: SendMessageBody
): Promise<Response> {
	if (typeof body.body !== 'string') return err(400, 'bad body')
	const text = body.body.trim()
	if (!text) return err(400, 'empty message')
	if (text.length > CHAT_MAX_CHARS) return err(400, 'message too long')
	const replyTo = body.reply_to ?? null
	if (replyTo !== null && typeof replyTo !== 'string')
		return err(400, 'bad reply_to')

	const loaded = await loadChatGame(admin, me, body.game_id)
	if (loaded instanceof Response) return loaded
	const { game } = loaded

	if (replyTo !== null) {
		const { data: parent, error: parentErr } = await admin
			.from('game_messages')
			.select('id')
			.eq('id', replyTo)
			.eq('game_id', game.id)
			.maybeSingle()
		if (parentErr) return err(500, parentErr.message)
		if (!parent) return err(400, 'replied-to message not found')
	}

	const { data: inserted, error } = await admin
		.from('game_messages')
		.insert({
			game_id: game.id,
			sender: me,
			body: text,
			reply_to: replyTo,
		})
		.select('id')
		.single()
	if (error) return err(500, error.message)

	EdgeRuntime.waitUntil(
		notifyChat(admin, game.id, game.participants, me, text)
	)

	return json({ ok: true, id: inserted.id })
}

// Reactions are exactly one emoji (RGI: flags and keycaps included, plain text
// not). The client picker only offers such strings (lib/modules/emojiData.ts).
const CHAT_REACTION_MAX_CHARS = 16
const SINGLE_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v')

// Adding a reaction pushes the message's author (gated on `chatReaction`);
// removing one never does. The unread badge doesn't count reactions. The row's
// UPDATE reaches open panels over realtime.
async function handleReactMessage(
	admin: SupabaseClient,
	me: string,
	body: ReactMessageBody
): Promise<Response> {
	if (typeof body.message_id !== 'string') return err(400, 'bad message_id')
	if (typeof body.on !== 'boolean') return err(400, 'bad on')
	const emoji = typeof body.emoji === 'string' ? body.emoji.trim() : ''
	if (
		!emoji ||
		emoji.length > CHAT_REACTION_MAX_CHARS ||
		!SINGLE_EMOJI.test(emoji)
	)
		return err(400, 'bad emoji')

	const loaded = await loadChatGame(admin, me, body.game_id)
	if (loaded instanceof Response) return loaded

	const { data: msg, error: msgErr } = await admin
		.from('game_messages')
		.select('id, sender, body, reactions')
		.eq('id', body.message_id)
		.eq('game_id', loaded.game.id)
		.maybeSingle()
	if (msgErr) return err(500, msgErr.message)
	if (!msg) return err(404, 'message not found')
	// Read before the write so a re-send of an existing reaction (or a racing
	// double tap) doesn't push twice.
	const alreadyReacted = (
		(msg.reactions ?? []) as { e: string; u: string }[]
	).some((r) => r.e === emoji && r.u === me)

	// One atomic UPDATE (see the migration), so concurrent reactors can't
	// overwrite each other.
	const { data: reactions, error } = await admin.rpc('set_chat_reaction', {
		p_message_id: body.message_id,
		p_user_id: me,
		p_emoji: emoji,
		p_on: body.on,
	})
	if (error) return err(500, error.message)

	// Spectators are never push targets (see notifyChat), so only a
	// participant's message notifies.
	const author = msg.sender as string
	if (
		body.on &&
		!alreadyReacted &&
		author !== me &&
		loaded.game.participants.includes(author)
	) {
		EdgeRuntime.waitUntil(
			notifyReaction(admin, loaded.game.id, author, me, emoji, msg.body)
		)
	}

	return json({ ok: true, reactions })
}

async function notifyReaction(
	admin: SupabaseClient,
	gameId: string,
	author: string,
	reactor: string,
	emoji: string,
	text: string
): Promise<void> {
	if ((await usersReadingChat(admin, gameId)).has(author)) return
	await sendNotifications(admin, [
		{
			userId: author,
			kind: 'chat_reaction',
			gate: 'chatReaction',
			gameId,
			senderProfileId: reactor,
			titleFrom: 'sender',
			bodyOverride: `Reacted ${emoji} to "${text}"`,
		},
	])
}

// Users whose read cursor says they are looking at the thread right now.
async function usersReadingChat(
	admin: SupabaseClient,
	gameId: string
): Promise<Set<string>> {
	const { data: reads } = await admin
		.from('game_chat_reads')
		.select('user_id, last_read_at')
		.eq('game_id', gameId)

	const cutoff = Date.now() - CHAT_PRESENCE_MS
	const reading = new Set<string>()
	for (const row of (reads ?? []) as {
		user_id: string
		last_read_at: string
	}[]) {
		if (Date.parse(row.last_read_at) >= cutoff) reading.add(row.user_id)
	}
	return reading
}

// Everyone in the game except the sender and anyone whose read cursor says they
// are looking at the thread right now.
//
// Spectators send into this thread but are never targets: they are not
// enumerable server-side (presence is ephemeral, and game_chat_reads would only
// cover ones who had opened the panel once, then keep pushing them long after
// they stopped watching). Watching is a foreground activity — realtime covers
// it. A spectator's message still pushes the players, per the spec.
async function notifyChat(
	admin: SupabaseClient,
	gameId: string,
	participants: string[],
	sender: string,
	text: string
): Promise<void> {
	const reading = await usersReadingChat(admin, gameId)

	const targets = participants
		.filter((id) => id !== sender && !reading.has(id))
		.map((userId) => ({
			userId,
			kind: 'chat_message' as const,
			gate: 'chatMessage' as const,
			gameId,
			senderProfileId: sender,
			titleFrom: 'sender' as const,
			bodyOverride: text,
		}))

	await sendNotifications(admin, targets)
}

async function handleEndTurn(
	admin: SupabaseClient,
	me: string,
	body: EndTurnBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'main') return err(400, 'expected main phase')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')

	const nextTurn = nextMainTurn(state.currentTurn!, game.player_order.length)

	// Clear the outgoing active player's one-per-turn dev flag so they can
	// play again when it becomes their turn again. Round bumps monotonically
	// so dev-cards bought last turn become playable now. Also reset the
	// age-curse per-turn spend counter, the gambler reroll flag, and the
	// carpenter per-turn flag.
	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		const next: PlayerState = { ...p, playedDevThisTurn: false }
		if (p.curse === 'age') next.cardsSpentThisTurn = 0
		if (p.rerolledThisTurn) next.rerolledThisTurn = false
		if (p.boughtCarpenterVPThisTurn) next.boughtCarpenterVPThisTurn = false
		if (p.ritualWasUsedThisTurn) next.ritualWasUsedThisTurn = false
		if (p.shepherdUsedThisTurn) next.shepherdUsedThisTurn = false
		// Belt and braces: every path out of the roll phase pays the pair out,
		// so a declaration should never still be owed here.
		if (p.shepherdPending) delete next.shepherdPending
		if (p.forgerMovedThisTurn) next.forgerMovedThisTurn = false
		// Monk: if no purchase was made this turn, open the no-purchase window —
		// production until the monk's next roll accrues copies to keep half of.
		// Read the pre-reset flag, then clear it for the new turn.
		if (openMonkWindowOnEndTurn(p)) {
			next.monkCollecting = true
			next.monkCopies = emptyHand()
		}
		if (p.builtThisTurn) delete next.builtThisTurn
		return next
	})
	const nextRound = state.round + 1

	// The investor's token payout is not applied here: it lands once the
	// incoming player's roll has resolved (see applyInvestorPayout) so the
	// gained cards can't count towards their 7-card discard.
	const events: unknown[] = [
		{ kind: 'turn_ended', player: meIdx, at: new Date().toISOString() },
	]

	// A 5-6 player game may insert a special build phase between this turn and
	// the next player's roll (config.extraBuild). Build the queue from the seat
	// that just finished, then drop leading players who can't act.
	const sbState: GameState = {
		...state,
		players: nextPlayers,
		round: nextRound,
	}
	// Games created before this feature have no `extraBuild` in their stored
	// config — default to disabled so an in-flight game is never disrupted.
	const eb: ExtraBuildConfig = state.config.extraBuild ?? {
		enabled: false,
		buildPhases: 'every',
		moreThanSeven: false,
		portTrades: false,
	}
	const sbQueue = drainSpecialBuildQueue(
		sbState,
		specialBuildQueue(eb, meIdx, game.player_order.length)
	)
	const nextPhase: Phase =
		sbQueue.length > 0
			? { kind: 'special_build', queue: sbQueue }
			: { kind: 'roll' }

	// Snapshot enough to reverse this end_turn until the next player acts. Only
	// the ending seat's player state changed, and the phase we leave is always
	// the `main` one gated at the top. See `.claude/specs/end-turn-undo.md`.
	const undo: EndTurnUndo = {
		by: meIdx,
		prevPlayer: state.players[meIdx],
		prevPhase: state.phase,
		prevRound: state.round,
		eventsLen: (game.events ?? []).length,
	}
	if (body.with_batch === true) {
		const batch = await loadTurnBatchUndo(admin, game.id)
		if (batch && batch.by === meIdx && batch.round === state.round)
			undo.batch = batch
	}

	const { error: stateErr } = await admin
		.from('game_states')
		.update({
			phase: nextPhase,
			players: nextPlayers,
			round: nextRound,
			current_turn: nextTurn,
			end_turn_undo: undo,
			turn_batch_undo: null,
		})
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not update game')

	// Notify whoever acts next: the first special-builder, else the next roller.
	const notifyIdx = sbQueue.length > 0 ? sbQueue[0] : nextTurn
	const nextUserId = game.player_order[notifyIdx]
	if (nextUserId) {
		EdgeRuntime.waitUntil(
			sendNotifications(admin, [
				{
					userId: nextUserId,
					kind: 'your_turn',
					gate: 'yourTurn',
					gameId: game.id,
				},
			])
		)
	}

	return json({ ok: true })
}

// Take back the most recent end_turn, returning the floor to the seat that
// ended. Valid only while the window is open — the next committed move clears
// `end_turn_undo` (see the central clear in `serve`), and the per-game lease
// serializes that clear ahead of this call, so a present snapshot naming the
// caller is the whole guard. Restores the four columns end_turn touched and pops
// the `turn_ended` event. See `.claude/specs/end-turn-undo.md`.
async function handleUndoEndTurn(
	admin: SupabaseClient,
	me: string,
	body: UndoEndTurnBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')

	// The ending seat is off-turn now (current_turn has moved on), so resolve the
	// seat via player_order like the forfeit setters, not currentPlayerIndex.
	const meIdx = game.player_order.indexOf(me)
	if (meIdx < 0) return err(403, 'not a participant')

	// loadGame's typed state drops the snapshot column, so read it directly.
	const { data: snapRow, error: snapErr } = await admin
		.from('game_states')
		.select('end_turn_undo')
		.eq('game_id', game.id)
		.maybeSingle()
	if (snapErr || !snapRow) return err(500, 'could not load undo state')
	const undo = (snapRow.end_turn_undo as EndTurnUndo | null) ?? null
	if (!undo) return err(409, 'nothing to undo')
	if (undo.by !== meIdx) return err(403, 'not your end turn to undo')

	// Only the ending seat changed while the window was open (any other move
	// would have cleared the snapshot), so restore just that seat. With a batch,
	// rewind past it too: the client re-queues its actions.
	const batch = undo.batch
	const players = state.players.map((p, i) =>
		i === meIdx ? (batch?.prevPlayer ?? undo.prevPlayer) : p
	)

	const { error: stateErr } = await admin
		.from('game_states')
		.update({
			phase: undo.prevPhase,
			...batch?.prevColumns,
			players,
			round: undo.prevRound,
			current_turn: meIdx,
			end_turn_undo: null,
		})
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	// Remove exactly the `turn_ended` we appended — it sits at index `eventsLen`
	// (the length just before the push). A move-neutral event that landed in the
	// window (a honk, an avarice discard) sits after it and is kept, so the log
	// stays consistent with the state those actions also changed.
	// The batch's events sit directly before it.
	const ev = game.events ?? []
	const { error: gameErr } = await admin
		.from('games')
		.update({
			events: [
				...ev.slice(0, batch?.eventsLen ?? undo.eventsLen),
				...ev.slice(undo.eventsLen + 1),
			],
		})
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not update game')

	return json({ ok: true })
}

async function handleEndSpecialBuild(
	admin: SupabaseClient,
	me: string,
	body: EndSpecialBuildBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'special_build')
		return err(400, 'expected special build phase')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.phase.queue[0] !== meIdx) return err(403, 'not your build')

	// Age-cursed SBP spend is NOT a self-contained window: it accumulates in
	// `cardsSpentThisTurn` and counts toward the card limit of the builder's own
	// following turn. The counter is only cleared on their `end_turn`.
	const nextPlayers = state.players

	// Pop the head, then skip any following players who cannot act.
	const remaining = drainSpecialBuildQueue(
		{ ...state, players: nextPlayers },
		state.phase.queue.slice(1)
	)
	const nextPhase: Phase =
		remaining.length > 0
			? { kind: 'special_build', queue: remaining }
			: { kind: 'roll' }

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ phase: nextPhase, players: nextPlayers })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	// Notify the next actor: the next builder, else the roller (current_turn).
	const notifyIdx =
		remaining.length > 0 ? remaining[0] : (state.currentTurn ?? 0)
	const nextUserId = game.player_order[notifyIdx]
	if (nextUserId) {
		EdgeRuntime.waitUntil(
			sendNotifications(admin, [
				{
					userId: nextUserId,
					kind: 'your_turn',
					gate: 'yourTurn',
					gameId: game.id,
				},
			])
		)
	}

	return json({ ok: true })
}

function applyCost(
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
		// Age-cursed players accumulate their turn spend; everyone else skips
		// the field entirely (it's sparse).
		if (p.curse === 'age') {
			next.cardsSpentThisTurn = (p.cardsSpentThisTurn ?? 0) + size
		}
		// Monk's no-purchase window hinges on whether a purchase happened; every
		// paid build routes through here (free builds skip applyCost).
		if (p.bonus === 'monk') next.builtThisTurn = true
		return next
	})
}

// One queued action, mirrored from `LocalAction` in lib/catan/types.ts. The
// client builds these, so the typed shape is the contract; `parseLocalAction`
// below is what actually admits one off the wire.
type LocalAction =
	| {
			action: 'build_road'
			edge: Edge
			use_bricklayer?: boolean
			smith_swap?: number
	  }
	| {
			action: 'build_offboard_road'
			use_bricklayer?: boolean
			smith_swap?: number
	  }
	| {
			action: 'build_settlement'
			vertex: Vertex
			use_bricklayer?: boolean
			smith_swap?: number
	  }
	| {
			action: 'build_city'
			vertex: Vertex
			use_bricklayer?: boolean
			swap_wheat_to_ore?: number
			smith_swap?: number
	  }
	| { action: 'build_super_city'; vertex: Vertex; swap_wheat_to_ore?: number }
	| { action: 'build_obelisk'; vertex: Vertex; discard: ResourceHand }
	| { action: 'build_fence'; edge: Edge }
	| { action: 'bank_trade'; give: ResourceHand; receive: ResourceHand }
	| { action: 'liquidate'; target: LiquidationTargetBody }
	| { action: 'invest'; resource: Resource }
	| { action: 'buy_carpenter_vp' }
	| { action: 'tap_knight'; r1: Resource; r2: Resource }
	| { action: 'place_explorer_road'; edge: Edge }
	| { action: 'cast_magic'; target: number; discard: ResourceHand }
	| { action: 'skip_magic' }
	| { action: 'voluntary_discard'; discard: ResourceHand }
	| {
			action: 'play_dev_card'
			id: QueueableDevCardId
			payload?: { r1: Resource; r2: Resource }
	  }

type QueueableDevCardId = 'knight' | 'road_building' | 'year_of_plenty'

type LiquidationTargetBody =
	| { kind: 'road'; edge: Edge }
	| { kind: 'settlement'; vertex: Vertex }
	| { kind: 'city'; vertex: Vertex }
	| { kind: 'super_city'; vertex: Vertex }

// Admit one action off the wire. Board membership is NOT checked here — the
// reducers already do it against the variant they are handed, and doing it
// twice would mean two places to keep in step.
function parseLocalAction(raw: unknown): LocalAction | null {
	if (!raw || typeof raw !== 'object') return null
	const o = raw as Record<string, unknown>
	const edge = typeof o.edge === 'string' ? (o.edge as Edge) : null
	const vertex = typeof o.vertex === 'string' ? (o.vertex as Vertex) : null
	const num = (v: unknown): number | undefined =>
		typeof v === 'number' && Number.isFinite(v) ? v : undefined
	switch (o.action) {
		case 'build_road':
			return edge
				? {
						action: 'build_road',
						edge,
						use_bricklayer: !!o.use_bricklayer,
						smith_swap: num(o.smith_swap),
					}
				: null
		case 'build_offboard_road':
			return {
				action: 'build_offboard_road',
				use_bricklayer: !!o.use_bricklayer,
				smith_swap: num(o.smith_swap),
			}
		case 'build_settlement':
			return vertex
				? {
						action: 'build_settlement',
						vertex,
						use_bricklayer: !!o.use_bricklayer,
						smith_swap: num(o.smith_swap),
					}
				: null
		case 'build_city':
			return vertex
				? {
						action: 'build_city',
						vertex,
						use_bricklayer: !!o.use_bricklayer,
						swap_wheat_to_ore: num(o.swap_wheat_to_ore),
						smith_swap: num(o.smith_swap),
					}
				: null
		case 'build_super_city':
			return vertex
				? {
						action: 'build_super_city',
						vertex,
						swap_wheat_to_ore: num(o.swap_wheat_to_ore),
					}
				: null
		case 'build_obelisk': {
			const discard = normalizeHand(o.discard)
			return vertex && discard
				? { action: 'build_obelisk', vertex, discard }
				: null
		}
		case 'build_fence':
			return edge ? { action: 'build_fence', edge } : null
		case 'bank_trade': {
			const give = normalizeHand(o.give)
			const receive = normalizeHand(o.receive)
			return give && receive
				? { action: 'bank_trade', give, receive }
				: null
		}
		case 'liquidate': {
			const t = o.target as Record<string, unknown> | null
			if (!t || typeof t !== 'object') return null
			if (t.kind === 'road')
				return typeof t.edge === 'string'
					? {
							action: 'liquidate',
							target: { kind: 'road', edge: t.edge as Edge },
						}
					: null
			if (
				t.kind === 'settlement' ||
				t.kind === 'city' ||
				t.kind === 'super_city'
			)
				return typeof t.vertex === 'string'
					? {
							action: 'liquidate',
							target: {
								kind: t.kind,
								vertex: t.vertex as Vertex,
							},
						}
					: null
			// Dev cards are deliberately not liquidatable.
			return null
		}
		case 'invest': {
			const resource = parseResource(o.resource)
			return resource ? { action: 'invest', resource } : null
		}
		case 'buy_carpenter_vp':
			return { action: 'buy_carpenter_vp' }
		case 'tap_knight': {
			const r1 = parseResource(o.r1)
			const r2 = parseResource(o.r2)
			return r1 && r2 ? { action: 'tap_knight', r1, r2 } : null
		}
		case 'place_explorer_road':
			return edge ? { action: 'place_explorer_road', edge } : null
		case 'cast_magic': {
			const discard = normalizeHand(o.discard)
			const target = num(o.target)
			return discard && target !== undefined
				? { action: 'cast_magic', target, discard }
				: null
		}
		case 'skip_magic':
			return { action: 'skip_magic' }
		// Legacy `avarice_discard` (older clients, queued drafts) folds in as the
		// generic action.
		case 'voluntary_discard':
		case 'avarice_discard': {
			const discard = normalizeHand(o.discard)
			return discard ? { action: 'voluntary_discard', discard } : null
		}
		// Monopoly is deliberately absent: it reads opponents' hands, so it is
		// never queueable and a batch carrying one is refused here.
		case 'play_dev_card': {
			if (o.id === 'knight' || o.id === 'road_building')
				return { action: 'play_dev_card', id: o.id }
			if (o.id !== 'year_of_plenty') return null
			const p = (o.payload ?? null) as Record<string, unknown> | null
			const r1 = p ? parseResource(p.r1) : null
			const r2 = p ? parseResource(p.r2) : null
			return r1 && r2
				? {
						action: 'play_dev_card',
						id: 'year_of_plenty',
						payload: { r1, r2 },
					}
				: null
		}
		default:
			return null
	}
}

// --- Local action queue: mirrored from lib/catan/apply.ts -------------------
//
// One reducer per member of `UNDOABLE_ACTIONS`. `handleBatch` folds a client's
// whole queue through them and writes once; each single-action handler below
// folds exactly one. Both paths therefore share one implementation of what a
// road costs, which is the point — the client folds the SAME reducers to
// decide what to show, so a drift here means a player builds four things and
// the flush rejects.
//
// `lib/catan/apply.ts` is the source of truth. See
// `.claude/specs/local-action-queue.md`.

// Events are `unknown[]` rather than a typed union for the same reason the edge
// function types them that way: this layer writes them, `ActionLog` reads them,
// and the shape contract between the two lives in `useGamesStore`'s `GameEvent`.
export type ApplyOk = { state: GameState; events: unknown[] }
export type ApplyResult = ApplyOk | { error: string }

export function isApplyError(r: ApplyResult): r is { error: string } {
	return 'error' in r
}

// `at` is a parameter rather than a `new Date()` inside, so a reducer is a pure
// function of its inputs and the check script can assert exact output. The
// client passes anything it likes — it folds for the state and drops the
// events; only the server's copy is ever persisted.
export function applyLocalAction(
	state: GameState,
	meIdx: number,
	action: LocalAction,
	at: string
): ApplyResult {
	switch (action.action) {
		case 'build_road':
			return applyBuildRoad(state, meIdx, action, at)
		case 'build_offboard_road':
			return applyBuildOffboardRoad(state, meIdx, action, at)
		case 'build_settlement':
			return applyBuildSettlement(state, meIdx, action, at)
		case 'build_city':
			return applyBuildCity(state, meIdx, action, at)
		case 'build_super_city':
			return applyBuildSuperCity(state, meIdx, action, at)
		case 'build_obelisk':
			return applyBuildObelisk(state, meIdx, action, at)
		case 'build_fence':
			return applyBuildFence(state, meIdx, action, at)
		case 'bank_trade':
			return applyBankTrade(state, meIdx, action, at)
		case 'liquidate':
			return applyLiquidate(state, meIdx, action, at)
		case 'invest':
			return applyInvest(state, meIdx, action, at)
		case 'buy_carpenter_vp':
			return applyBuyCarpenterVP(state, meIdx, at)
		case 'tap_knight':
			return applyTapKnight(state, meIdx, action, at)
		case 'place_explorer_road':
			return applyPlaceExplorerRoad(state, meIdx, action, at)
		case 'cast_magic':
			return applyCastMagic(state, meIdx, action, at)
		case 'skip_magic':
			return applySkipMagic(state, meIdx, at)
		case 'voluntary_discard':
			return applyVoluntaryDiscard(state, meIdx, action, at)
		case 'play_dev_card':
			return applyPlayDevCard(state, meIdx, action, at)
	}
}

// Fold a whole queue. Stops at the first action that doesn't apply and reports
// its index, which is what lets the client truncate a rebased queue exactly
// where it went bad instead of dropping the lot.
export function applyLocalActions(
	state: GameState,
	meIdx: number,
	actions: readonly LocalAction[],
	at: string
): { state: GameState; events: unknown[] } | { error: string; index: number } {
	let working = state
	const events: unknown[] = []
	for (let i = 0; i < actions.length; i++) {
		const res = applyLocalAction(working, meIdx, actions[i], at)
		if (isApplyError(res)) return { error: res.error, index: i }
		working = res.state
		events.push(...res.events)
	}
	return { state: working, events }
}

// --- Shared gates -----------------------------------------------------------

// The floor test every build shares: your own main turn, or your special-build
// slot where the action allows one. Super city, liquidate and the bank are
// main-only — trading of any kind during a special build caused a lockout, and
// the two accountant/metropolitan actions were never offered there.
function buildFloor(
	state: GameState,
	meIdx: number,
	allowSpecialBuild: boolean
): string | null {
	const inMain = state.phase.kind === 'main' && state.currentTurn === meIdx
	const inSpecial = allowSpecialBuild && isSpecialBuildActor(state, meIdx)
	if (inMain || inSpecial) return null
	if (state.phase.kind !== 'main' && state.phase.kind !== 'special_build')
		return 'expected main phase'
	return 'not your turn'
}

function mainTurnOnly(state: GameState, meIdx: number): string | null {
	if (state.phase.kind !== 'main') return 'expected main phase'
	if (state.currentTurn !== meIdx) return 'not your turn'
	return null
}

// The tail every action runs: Longest Road where the road graph could have
// moved, then the win check. Deliberately per action rather than once per
// batch — a batch whose second action wins should stop there, exactly as two
// separate requests would have.
function finish(
	state: GameState,
	events: unknown[],
	at: string,
	opts: { recomputeRoads: boolean }
): ApplyOk {
	let cur = state
	if (opts.recomputeRoads) {
		const holder = recomputeLongestRoad(cur)
		if (holder !== cur.longestRoad) {
			cur = { ...cur, longestRoad: holder }
			events.push({ kind: 'longest_road_changed', player: holder, at })
		}
	}
	const winner = findWinner(cur)
	if (winner !== null) {
		const gameOver: Phase = { kind: 'game_over' }
		cur = { ...cur, phase: gameOver }
		events.push({
			kind: 'game_complete',
			winner,
			at,
			vpCards: vpCardCountsByPlayer(cur),
		})
	}
	return { state: cur, events }
}

function creditHand(
	players: PlayerState[],
	meIdx: number,
	gain: ResourceHand
): PlayerState[] {
	return players.map((p, i) => {
		if (i !== meIdx) return p
		const next = { ...p.resources }
		for (const r of RESOURCES) next[r] = next[r] + gain[r]
		return { ...p, resources: next }
	})
}

// --- Builds -----------------------------------------------------------------

function applyBuildRoad(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'build_road' }>,
	at: string
): ApplyResult {
	const phase = state.phase
	const isRoadBuilding = phase.kind === 'road_building'
	if (!isRoadBuilding) {
		const floor = buildFloor(state, meIdx, true)
		if (floor) return { error: floor }
	} else if (state.currentTurn !== meIdx) {
		return { error: 'not your turn' }
	}
	if (
		!(boardFor(state.variant).edges as readonly string[]).includes(
			action.edge
		)
	)
		return { error: 'unknown edge' }
	const edge = action.edge
	if (!isValidBuildRoadEdge(state, meIdx, edge))
		return { error: 'invalid road' }

	// An already-occupied edge only passes validity for a caravaner laying their
	// road alongside another player's — it goes to the caravan side-map.
	const coLocate = edgeStateOf(state, edge).occupied
	const withRoad = (s: GameState): GameState =>
		coLocate
			? {
					...s,
					caravanEdges: {
						...(s.caravanEdges ?? {}),
						[edge]: { player: meIdx, placedTurn: state.round },
					},
				}
			: {
					...s,
					edges: {
						...s.edges,
						[edge]: {
							occupied: true as const,
							player: meIdx,
							placedTurn: state.round,
						},
					},
				}

	let nextPlayers = state.players
	let nextPhase: Phase | null = null
	if (isRoadBuilding) {
		// Place speculatively so the follow-up check sees the new edge: a
		// second free road with nowhere legal to go ends the phase early
		// rather than stranding the player in it.
		const afterPlace = withRoad(state)
		const remainingAfter = phase.remaining - 1
		nextPhase =
			remainingAfter === 0 || !hasLegalRoadPlacement(afterPlace, meIdx)
				? phase.resume
				: {
						kind: 'road_building',
						resume: phase.resume,
						remaining: remainingAfter as 1,
					}
	} else {
		const meP = state.players[meIdx]
		// Overbuilding your own fence is priced by the edge — 1 brick, no
		// payload and no cost substitution.
		let cost: ResourceHand | null
		if (isOwnFence(state, edge, meIdx)) {
			cost = canAfford(meP.resources, FENCE_UPGRADE_COST)
				? FENCE_UPGRADE_COST
				: null
		} else {
			cost = resolvePurchaseCost(
				meP,
				BUILD_COSTS.road,
				!!action.use_bricklayer,
				action.smith_swap ?? 0
			)
		}
		if (!cost) return { error: 'insufficient resources' }
		if (
			!canSpendUnderAge(
				meP,
				costSize(cost),
				gameSizeFor(state.players.length)
			)
		)
			return { error: 'age limit reached this turn' }
		nextPlayers = applyCost(state.players, meIdx, cost)
	}

	let next = withRoad({
		...state,
		players: nextPlayers,
		phase: nextPhase ?? state.phase,
	})
	// A road over your own fence consumes it, free placements included — a
	// Road Building road gets no rebate for the fence it eats. A co-located
	// road sits on an occupied edge, never a fence, so this is skipped there.
	if (!coLocate && state.fenceTokens?.[edge] === meIdx) {
		const nextFenceTokens = { ...state.fenceTokens }
		delete nextFenceTokens[edge]
		next = { ...next, fenceTokens: nextFenceTokens }
	}
	return finish(
		next,
		[{ kind: 'road_built', player: meIdx, edge, coLocated: coLocate, at }],
		at,
		{ recomputeRoads: true }
	)
}

// Mirror of apply.applyBuildOffboardRoad.
function applyBuildOffboardRoad(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'build_offboard_road' }>,
	at: string
): ApplyResult {
	const floor = buildFloor(state, meIdx, true)
	if (floor) return { error: floor }
	if (!canBuildOffboardRoad(state, meIdx))
		return { error: 'off-board road not allowed' }
	const meP = state.players[meIdx]
	const cost = resolvePurchaseCost(
		meP,
		BUILD_COSTS.road,
		!!action.use_bricklayer,
		action.smith_swap ?? 0
	)
	if (!cost) return { error: 'insufficient resources' }
	if (
		!canSpendUnderAge(
			meP,
			costSize(cost),
			gameSizeFor(state.players.length)
		)
	)
		return { error: 'age limit reached this turn' }
	const players = applyCost(state.players, meIdx, cost).map((p, i) =>
		i === meIdx ? { ...p, offboardRoads: (p.offboardRoads ?? 0) + 1 } : p
	)
	return finish(
		{ ...state, players },
		[{ kind: 'offboard_road_built', player: meIdx, at }],
		at,
		{ recomputeRoads: false }
	)
}

function applyBuildSettlement(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'build_settlement' }>,
	at: string
): ApplyResult {
	const floor = buildFloor(state, meIdx, true)
	if (floor) return { error: floor }
	if (
		!(boardFor(state.variant).vertices as readonly string[]).includes(
			action.vertex
		)
	)
		return { error: 'unknown vertex' }
	const vertex = action.vertex
	if (!isValidBuildSettlementVertex(state, meIdx, vertex))
		return { error: 'invalid settlement' }

	const meP = state.players[meIdx]
	const cost = resolvePurchaseCost(
		meP,
		BUILD_COSTS.settlement,
		!!action.use_bricklayer,
		action.smith_swap ?? 0
	)
	if (!cost) return { error: 'insufficient resources' }
	if (
		!canSpendUnderAge(
			meP,
			costSize(cost),
			gameSizeFor(state.players.length)
		)
	)
		return { error: 'age limit reached this turn' }

	// An occupied vertex only passes validity for a caravaner co-locating on
	// another player's building — it goes to the caravan side-map, invisible to
	// everyone else's board reads.
	const coLocate = vertexStateOf(state, vertex).occupied
	const events: unknown[] = [
		{
			kind: 'settlement_built',
			player: meIdx,
			vertex,
			coLocated: coLocate,
			at,
		},
	]
	let next: GameState = coLocate
		? {
				...state,
				caravanVertices: {
					...(state.caravanVertices ?? {}),
					[vertex]: {
						player: meIdx,
						building: 'settlement' as const,
						placedTurn: state.round,
					},
				},
				players: applyCost(state.players, meIdx, cost),
			}
		: {
				...state,
				vertices: {
					...state.vertices,
					[vertex]: {
						occupied: true as const,
						player: meIdx,
						building: 'settlement' as const,
						placedTurn: state.round,
					},
				},
				players: applyCost(state.players, meIdx, cost),
			}
	// A settlement on or next to a haunt player's secret spot spawns their
	// ghost there.
	const haunt = resolveHauntGhosts(next)
	next = haunt.state
	for (const s of haunt.spawned) {
		events.push({
			kind: 'ghost_spawned',
			player: s.player,
			vertex: s.vertex,
			at,
		})
	}
	// An opponent's settlement can split a road chain, so Longest Road is
	// recomputed here too — not only on road builds.
	return finish(next, events, at, { recomputeRoads: true })
}

function applyBuildCity(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'build_city' }>,
	at: string
): ApplyResult {
	const floor = buildFloor(state, meIdx, true)
	if (floor) return { error: floor }
	if (
		!(boardFor(state.variant).vertices as readonly string[]).includes(
			action.vertex
		)
	)
		return { error: 'unknown vertex' }
	const vertex = action.vertex
	if (!isValidBuildCityVertex(state, meIdx, vertex))
		return { error: 'invalid city target' }

	const meP = state.players[meIdx]
	const useBricklayer = !!action.use_bricklayer
	const requested = Number.isFinite(action.swap_wheat_to_ore)
		? Number(action.swap_wheat_to_ore)
		: 0
	const swapDelta = metropolitanWheatSwapDelta(meP.bonus, requested)
	let cost: ResourceHand | null
	if (useBricklayer) {
		cost = resolvePurchaseCost(meP, BUILD_COSTS.city, true)
	} else if (swapDelta > 0) {
		const alt = metropolitanCityCost(meP.bonus, swapDelta)
		cost = canAfford(meP.resources, alt) ? alt : null
	} else {
		cost = resolvePurchaseCost(
			meP,
			BUILD_COSTS.city,
			false,
			action.smith_swap ?? 0
		)
	}
	if (!cost) return { error: 'insufficient resources' }
	if (
		!canSpendUnderAge(
			meP,
			costSize(cost),
			gameSizeFor(state.players.length)
		)
	)
		return { error: 'age limit reached this turn' }

	// A caravaner may upgrade their own co-located settlement in place; it stays
	// in the side-map. Everyone else upgrades a base settlement.
	const cv = state.caravanVertices?.[vertex]
	const isCaravanUpgrade =
		cv?.player === meIdx && cv.building === 'settlement'
	const next: GameState = isCaravanUpgrade
		? {
				...state,
				caravanVertices: {
					...state.caravanVertices,
					[vertex]: { ...cv, building: 'city' as const },
				},
				players: applyCost(state.players, meIdx, cost),
			}
		: {
				...state,
				vertices: {
					...state.vertices,
					[vertex]: {
						occupied: true as const,
						player: meIdx,
						building: 'city' as const,
						placedTurn: state.round,
					},
				},
				players: applyCost(state.players, meIdx, cost),
			}
	// Cities don't touch the road graph.
	return finish(
		next,
		[
			{
				kind: 'city_built',
				player: meIdx,
				vertex,
				coLocated: isCaravanUpgrade,
				at,
			},
		],
		at,
		{ recomputeRoads: false }
	)
}

function applyBuildSuperCity(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'build_super_city' }>,
	at: string
): ApplyResult {
	const floor = buildFloor(state, meIdx, false)
	if (floor) return { error: floor }
	if (
		!(boardFor(state.variant).vertices as readonly string[]).includes(
			action.vertex
		)
	)
		return { error: 'unknown vertex' }
	const vertex = action.vertex
	const meP = state.players[meIdx]
	if (meP.bonus !== 'metropolitan') return { error: 'not a metropolitan' }
	if (!canBuildMoreSuperCities(state, meIdx))
		return { error: 'super city cap reached' }
	const vs = vertexStateOf(state, vertex)
	if (!vs.occupied || vs.player !== meIdx || vs.building !== 'city')
		return { error: 'must upgrade your own city' }
	if (!canPlaceUnderPower(state, meIdx, vertex))
		return { error: 'power curse blocks this upgrade' }

	const requested = Number.isFinite(action.swap_wheat_to_ore)
		? Number(action.swap_wheat_to_ore)
		: 0
	const swapDelta = metropolitanWheatSwapDelta(meP.bonus, requested)
	const cost = metropolitanCityCost(meP.bonus, swapDelta)
	if (!canAfford(meP.resources, cost))
		return { error: 'insufficient resources' }
	if (
		!canSpendUnderAge(
			meP,
			costSize(cost),
			gameSizeFor(state.players.length)
		)
	)
		return { error: 'age limit reached this turn' }

	const next: GameState = {
		...state,
		vertices: {
			...state.vertices,
			[vertex]: {
				occupied: true as const,
				player: meIdx,
				building: 'super_city' as const,
				placedTurn: state.round,
			},
		},
		players: applyCost(state.players, meIdx, cost),
	}
	return finish(
		next,
		[{ kind: 'build_super_city', player: meIdx, vertex, cost, at }],
		at,
		{ recomputeRoads: false }
	)
}

function applyBuildObelisk(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'build_obelisk' }>,
	at: string
): ApplyResult {
	// Main-turn only — not a special-build action.
	const floor = buildFloor(state, meIdx, false)
	if (floor) return { error: floor }
	if (
		!(boardFor(state.variant).vertices as readonly string[]).includes(
			action.vertex
		)
	)
		return { error: 'unknown vertex' }
	const vertex = action.vertex
	const meP = state.players[meIdx]
	if (meP?.bonus !== 'high_priest') return { error: 'not a high priest' }
	const vs = vertexStateOf(state, vertex)
	if (!vs.occupied || vs.player !== meIdx || vs.building !== 'settlement')
		return { error: 'must upgrade your own settlement' }
	if (!canBuildObelisk(state, meIdx)) return { error: 'cannot build obelisk' }
	if (!canPlaceUnderPower(state, meIdx, vertex))
		return { error: 'power curse blocks this upgrade' }

	const discard = emptyHand()
	for (const r of RESOURCES) {
		discard[r] = Math.max(0, Math.floor(action.discard?.[r] ?? 0))
	}
	if (!isValidObeliskDiscard(meP.resources, discard))
		return { error: 'must discard ten cards' }

	const next: GameState = {
		...state,
		vertices: {
			...state.vertices,
			[vertex]: {
				occupied: true as const,
				player: meIdx,
				building: 'obelisk' as const,
				placedTurn: state.round,
			},
		},
		players: state.players.map((p, i) =>
			i === meIdx
				? { ...p, resources: deductHand(p.resources, discard) }
				: p
		),
	}
	return finish(
		next,
		[
			{
				kind: 'obelisk_built',
				player: meIdx,
				vertex,
				discarded: handTotal(discard),
				at,
			},
		],
		at,
		{ recomputeRoads: false }
	)
}

function applyBuildFence(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'build_fence' }>,
	at: string
): ApplyResult {
	const floor = buildFloor(state, meIdx, true)
	if (floor) return { error: floor }
	const meP = state.players[meIdx]
	if (meP?.bonus !== 'fencer') return { error: 'not a fencer' }
	if (
		!(boardFor(state.variant).edges as readonly string[]).includes(
			action.edge
		)
	)
		return { error: 'unknown edge' }
	const edge = action.edge
	if (!isValidBuildFenceEdge(state, meIdx, edge))
		return { error: 'invalid fence' }
	if (!canAfford(meP.resources, FENCE_COST))
		return { error: 'insufficient resources' }
	if (
		!canSpendUnderAge(
			meP,
			costSize(FENCE_COST),
			gameSizeFor(state.players.length)
		)
	)
		return { error: 'age limit reached this turn' }

	const next: GameState = {
		...state,
		players: applyCost(state.players, meIdx, FENCE_COST),
		fenceTokens: { ...(state.fenceTokens ?? {}), [edge]: meIdx },
	}
	// A fence is not an entry in `edges`, so the road graph is untouched.
	return finish(
		next,
		[{ kind: 'fence_built', player: meIdx, edge, at }],
		at,
		{
			recomputeRoads: false,
		}
	)
}

// --- Bank -------------------------------------------------------------------

function applyBankTrade(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'bank_trade' }>,
	at: string
): ApplyResult {
	// Main-turn only unless `extraBuild.portTrades` opens it to the acting
	// builder (off by default: trading down could drop them under
	// `moreThanSeven` and disable the build they entered for).
	if (state.phase.kind === 'special_build') {
		const eb = state.config.extraBuild
		if (!eb.portTrades) return { error: 'no trading during special build' }
		if (!isSpecialBuildActor(state, meIdx))
			return { error: 'not your turn' }
		if (eb.moreThanSeven && handSize(state.players[meIdx].resources) <= 7)
			return { error: 'must hold more than 7 cards' }
	} else {
		const floor = mainTurnOnly(state, meIdx)
		if (floor) return { error: floor }
	}

	const { give, receive } = action
	// A non-null partition is both the validity answer and the record of what
	// was charged — there is no ratio to pick.
	const rates = bankPartitionFor(state, meIdx, give, receive)
	if (!rates) return { error: 'no valid bank rate for this trade' }
	if (!canAfford(state.players[meIdx].resources, give))
		return { error: 'insufficient resources' }

	const next: GameState = {
		...state,
		players: applyBankTradeToPlayer(state.players, meIdx, give, receive),
	}
	// `ratio` survives only for a uniform partition, which is what keeps the
	// log's "4:1" row reading the way it always has.
	const uniform = uniformRatioOf(rates)
	return finish(
		next,
		[
			{
				kind: 'bank_trade',
				player: meIdx,
				give,
				receive,
				...(uniform === null ? {} : { ratio: uniform }),
				rates,
				at,
			},
		],
		at,
		{ recomputeRoads: false }
	)
}

// --- Accountant -------------------------------------------------------------

function applyLiquidate(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'liquidate' }>,
	at: string
): ApplyResult {
	const floor = buildFloor(state, meIdx, false)
	if (floor) return { error: floor }
	if (state.players[meIdx].bonus !== 'accountant')
		return { error: 'not an accountant' }

	const board = boardFor(state.variant)
	const target = action.target
	const invalid = { error: 'invalid liquidation target' }

	if (target.kind === 'road') {
		if (!(board.edges as readonly string[]).includes(target.edge))
			return invalid
		const es = state.edges[target.edge]
		if (!es?.occupied || es.player !== meIdx) return invalid
		// Not the same turn it was bought, and not if removing it would strand
		// a piece further out.
		if (es.placedTurn >= state.round) return invalid
		if (roadLiquidationBlocked(state, meIdx, target.edge)) return invalid
		const nextEdges = { ...state.edges }
		delete nextEdges[target.edge]
		const next: GameState = {
			...state,
			edges: nextEdges,
			players: creditHand(state.players, meIdx, ROAD_REFUND),
		}
		return finish(
			next,
			[
				{
					kind: 'liquidate',
					player: meIdx,
					detail: {
						kind: 'road',
						edge: target.edge,
						at,
						refund: ROAD_REFUND,
					},
					at,
				},
			],
			at,
			// A removed road can split a chain.
			{ recomputeRoads: true }
		)
	}

	if (!(board.vertices as readonly string[]).includes(target.vertex))
		return invalid
	const vs = vertexStateOf(state, target.vertex)
	if (!vs.occupied || vs.player !== meIdx) return invalid
	if (vs.building !== target.kind) return invalid
	if (vs.placedTurn >= state.round) return invalid

	const refund =
		target.kind === 'settlement'
			? SETTLEMENT_REFUND
			: target.kind === 'city'
				? CITY_REFUND
				: SUPER_CITY_REFUND
	// A settlement comes off the board; a city and super city step down one.
	const nextVertices = { ...state.vertices }
	if (target.kind === 'settlement') {
		delete nextVertices[target.vertex]
	} else {
		nextVertices[target.vertex] = {
			occupied: true as const,
			player: meIdx,
			building: target.kind === 'city' ? 'settlement' : 'city',
			placedTurn: vs.placedTurn,
		}
	}
	const next: GameState = {
		...state,
		vertices: nextVertices,
		players: creditHand(state.players, meIdx, refund),
	}
	return finish(
		next,
		[
			{
				kind: 'liquidate',
				player: meIdx,
				detail: {
					kind: target.kind,
					vertex: target.vertex,
					at,
					refund,
				},
				at,
			},
		],
		at,
		// A removed settlement can rejoin an opponent's chain.
		{ recomputeRoads: target.kind === 'settlement' }
	)
}

// --- Investor / carpenter / veteran -----------------------------------------

function applyInvest(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'invest' }>,
	at: string
): ApplyResult {
	const floor = mainTurnOnly(state, meIdx)
	if (floor) return { error: floor }
	const meP = state.players[meIdx]
	if (meP.bonus !== 'investor') return { error: 'not an investor' }
	const { resource } = action
	if (
		!canInvest(
			meP,
			resource,
			totalVP(state, meIdx),
			gameSizeFor(state.players.length)
		)
	)
		return { error: 'cannot invest' }

	const investments = { ...(meP.investments ?? {}) }
	investments[resource] = (investments[resource] ?? 0) + 1
	const next: GameState = {
		...state,
		players: state.players.map((p, i) =>
			i === meIdx
				? {
						...p,
						resources: {
							...p.resources,
							[resource]: p.resources[resource] - INVEST_TRIO,
						},
						investments,
					}
				: p
		),
	}
	return finish(next, [{ kind: 'invest', player: meIdx, resource, at }], at, {
		recomputeRoads: false,
	})
}

function applyBuyCarpenterVP(
	state: GameState,
	meIdx: number,
	at: string
): ApplyResult {
	const floor = mainTurnOnly(state, meIdx)
	if (floor) return { error: floor }
	const meP = state.players[meIdx]
	if (meP.bonus !== 'carpenter') return { error: 'not a carpenter' }
	if (meP.boughtCarpenterVPThisTurn)
		return { error: 'already bought carpenter VP this turn' }
	if (meP.resources.wood < CARPENTER_WOOD_COST)
		return { error: 'insufficient wood' }

	const next: GameState = {
		...state,
		players: state.players.map((p, i) =>
			i === meIdx
				? {
						...p,
						resources: {
							...p.resources,
							wood: p.resources.wood - CARPENTER_WOOD_COST,
						},
						carpenterVP: (p.carpenterVP ?? 0) + 1,
						boughtCarpenterVPThisTurn: true,
					}
				: p
		),
	}
	// A VP can push the buyer over the threshold; no road-graph change.
	return finish(next, [{ kind: 'carpenter_vp', player: meIdx, at }], at, {
		recomputeRoads: false,
	})
}

function applyTapKnight(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'tap_knight' }>,
	at: string
): ApplyResult {
	const floor = mainTurnOnly(state, meIdx)
	if (floor) return { error: floor }
	const meP = state.players[meIdx]
	if (meP.bonus !== 'veteran') return { error: 'not a veteran' }
	const played = meP.devCardsPlayed.knight ?? 0
	const tapped = meP.tappedKnights ?? 0
	if (played - tapped < 1) return { error: 'no untapped played knight' }

	const { r1, r2 } = action
	const next: GameState = {
		...state,
		players: state.players.map((p, i) => {
			if (i !== meIdx) return p
			const res = { ...p.resources }
			res[r1] += 1
			res[r2] += 1
			return { ...p, resources: res, tappedKnights: tapped + 1 }
		}),
	}
	return finish(
		next,
		[{ kind: 'knight_tapped', player: meIdx, resources: [r1, r2], at }],
		at,
		{ recomputeRoads: false }
	)
}

// --- Explorer (post_placement) ----------------------------------------------

function applyPlaceExplorerRoad(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'place_explorer_road' }>,
	at: string
): ApplyResult {
	// `post_placement` is parallel — no turn test, each seat drains its own
	// entry and the phase advances when the last of them is gone.
	if (state.phase.kind !== 'post_placement')
		return { error: 'expected post_placement phase' }
	const remaining = state.phase.pending.explorer?.[meIdx] ?? 0
	if (remaining <= 0) return { error: 'no explorer roads remaining' }
	if (
		!(boardFor(state.variant).edges as readonly string[]).includes(
			action.edge
		)
	)
		return { error: 'unknown edge' }
	const edge = action.edge
	if (!isValidBuildRoadEdge(state, meIdx, edge))
		return { error: 'invalid road placement' }

	const explorer = { ...(state.phase.pending.explorer ?? {}) }
	if (remaining - 1 <= 0) delete explorer[meIdx]
	else explorer[meIdx] = remaining - 1

	const next: GameState = {
		...state,
		edges: {
			...state.edges,
			[edge]: {
				occupied: true as const,
				player: meIdx,
				placedTurn: state.round,
			},
		},
		phase: postPlacementPhaseFrom({ ...state.phase.pending, explorer }),
	}
	// Longest Road is recomputed so leaderboards reflect explorer placements;
	// no win check can fire here, but `finish` handles that by finding none.
	return finish(
		next,
		[{ kind: 'explorer_road', player: meIdx, edge, at }],
		at,
		{ recomputeRoads: true }
	)
}

// --- Magician window --------------------------------------------------------

function applyCastMagic(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'cast_magic' }>,
	at: string
): ApplyResult {
	const phase = state.phase
	if (phase.kind !== 'magician_pick')
		return { error: 'expected magician_pick phase' }
	if (phase.roller !== meIdx) return { error: 'not your magician window' }

	const actual = phase.roll.a + phase.roll.b
	const { target, discard } = action
	if (!isValidMagicTarget(actual, target)) return { error: 'invalid target' }
	if (
		handSize(discard) !==
		magicDiscardCount(actual, target, gameSizeFor(state.players.length))
	)
		return { error: 'wrong discard count' }
	const meP = state.players[meIdx]
	// The roll's own gain is still withheld on the phase, so this is the hand
	// they rolled with — the real constraint on what a cast can cost.
	if (!canAfford(meP.resources, discard))
		return { error: 'insufficient cards to discard' }

	// Phantom production: the target number pays the magician and nobody else.
	const gain = distributeResources(state, target)[meIdx] ?? emptyHand()
	const pending = phase.pendingGain ?? emptyHand()
	const resources = { ...meP.resources }
	for (const r of RESOURCES)
		resources[r] = resources[r] - discard[r] + gain[r] + pending[r]

	const next: GameState = {
		...state,
		players: state.players.map((p, i) =>
			i === meIdx ? { ...p, resources, lastMagicRound: state.round } : p
		),
		phase: phase.resume,
	}
	return finish(
		next,
		[{ kind: 'magic_cast', player: meIdx, target, discard, gain, at }],
		at,
		{ recomputeRoads: false }
	)
}

function applySkipMagic(
	state: GameState,
	meIdx: number,
	at: string
): ApplyResult {
	const phase = state.phase
	if (phase.kind !== 'magician_pick')
		return { error: 'expected magician_pick phase' }
	if (phase.roller !== meIdx) return { error: 'not your magician window' }

	// Keeping the roll still collects it: the withheld production lands here,
	// the window's other exit.
	const pending = phase.pendingGain ?? emptyHand()
	const next: GameState = {
		...state,
		players: creditHand(state.players, meIdx, pending),
		phase: phase.resume,
	}
	return finish(next, [{ kind: 'magic_skipped', player: meIdx, at }], at, {
		recomputeRoads: false,
	})
}

// --- Voluntary discard (avarice / age) --------------------------------------

// No turn gate: the cursed player may thin their hand on anyone's turn, and
// it never moves phase or turn. `finish` still runs so every reducer ends the
// same way, though a discard can't change roads or VP. Discarding is not
// spending, so `cardsSpentThisTurn` (age's spend cap) is untouched.
function applyVoluntaryDiscard(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'voluntary_discard' }>,
	at: string
): ApplyResult {
	const blocked = voluntaryDiscardBlocked(state, meIdx)
	if (blocked) return { error: blocked }
	const { discard } = action
	const count = handSize(discard)
	if (count < VOLUNTARY_MIN_DISCARD)
		return { error: `discard at least ${VOLUNTARY_MIN_DISCARD} cards` }
	if (!canAfford(state.players[meIdx].resources, discard))
		return { error: 'insufficient cards to discard' }

	const players = state.players.map((p, i) =>
		i === meIdx ? { ...p, resources: deductHand(p.resources, discard) } : p
	)
	return finish(
		{ ...state, players },
		[{ kind: 'voluntary_discarded', player: meIdx, count, at }],
		at,
		{ recomputeRoads: false }
	)
}

// --- Dev-card plays ---------------------------------------------------------

const QUEUEABLE_DEV_CARDS: readonly string[] = [
	'knight',
	'road_building',
	'year_of_plenty',
]

// The half of a dev play every card shares: the gates, then the card leaving
// the hand. Exported because Monopoly isn't queueable — its haul reads the
// opponents' hands — so the edge function's open-coded Monopoly arm starts
// here too, and the two paths can't disagree about when a card may be played.
export function startDevPlay(
	state: GameState,
	meIdx: number,
	id: DevCardId
): { error: string } | { players: PlayerState[]; resume: ResumePhase } {
	const phase = state.phase
	// Classic Catan allows pre-roll plays; everything else must be main.
	if (phase.kind !== 'main' && phase.kind !== 'roll')
		return { error: 'expected main or roll phase' }
	if (state.currentTurn !== meIdx) return { error: 'not your turn' }
	// A gambler's thrown-but-unconfirmed dice live on the roll phase, and a
	// play resumes to a bare `roll` — so allowing it would discard the dice
	// and hand out a free reroll.
	if (phase.kind === 'roll' && phase.pending)
		return { error: 'confirm your roll first' }
	if (id === 'victory_point') return { error: 'VP cards cannot be played' }
	const player = state.players[meIdx]
	if (player.playedDevThisTurn)
		return { error: 'already played a dev card this turn' }
	const entryIdx = player.devCards.findIndex(
		(c) => c.id === id && c.purchasedTurn < state.round
	)
	if (entryIdx < 0) return { error: 'no playable card of that id' }

	const resume: ResumePhase =
		phase.kind === 'main'
			? { kind: 'main', roll: phase.roll, trades: phase.trades }
			: { kind: 'roll' }
	const devCards = [...player.devCards]
	devCards.splice(entryIdx, 1)
	const played: PlayerState = {
		...player,
		devCards,
		devCardsPlayed: {
			...player.devCardsPlayed,
			[id]: (player.devCardsPlayed[id] ?? 0) + 1,
		},
		playedDevThisTurn: true,
	}
	return {
		players: state.players.map((p, i) => (i === meIdx ? played : p)),
		resume,
	}
}

// A knight stops at `move_robber`: the hex is the barrier, because the move
// can auto-steal and open other seats' reaction windows. Its Largest Army
// swing runs here, so a knight that wins projects a pending win like a build.
function applyPlayDevCard(
	state: GameState,
	meIdx: number,
	action: Extract<LocalAction, { action: 'play_dev_card' }>,
	at: string
): ApplyResult {
	// The wire is typed, but a cast or a stale client could still carry one.
	if (!QUEUEABLE_DEV_CARDS.includes(action.id))
		return { error: 'not a queueable dev card' }
	const started = startDevPlay(state, meIdx, action.id)
	if ('error' in started) return started
	const { resume } = started
	let players = started.players
	let next: GameState
	const events: unknown[] = []

	switch (action.id) {
		case 'knight': {
			const speculative: GameState = { ...state, players }
			const holder = recomputeLargestArmy(speculative)
			if (holder !== state.largestArmy && holder !== null)
				events.push({
					kind: 'largest_army_changed',
					player: holder,
					at,
				})
			next = {
				...speculative,
				largestArmy: holder,
				phase: { kind: 'move_robber', resume },
			}
			events.push({ kind: 'dev_played', player: meIdx, id: 'knight', at })
			break
		}
		case 'road_building': {
			const speculative: GameState = { ...state, players }
			// No legal spot: the card is spent and the phase doesn't move.
			next = {
				...speculative,
				phase: hasLegalRoadPlacement(speculative, meIdx)
					? { kind: 'road_building', resume, remaining: 2 }
					: resume,
			}
			events.push({
				kind: 'dev_played',
				player: meIdx,
				id: 'road_building',
				at,
			})
			break
		}
		case 'year_of_plenty': {
			const take = action.payload
			if (
				!take ||
				!RESOURCES.includes(take.r1) ||
				!RESOURCES.includes(take.r2)
			)
				return { error: 'invalid year_of_plenty payload' }
			// r1 and r2 may match, so add cumulatively.
			players = players.map((p, i) => {
				if (i !== meIdx) return p
				const resources = { ...p.resources }
				resources[take.r1] += 1
				resources[take.r2] += 1
				return { ...p, resources }
			})
			next = { ...state, players, phase: resume }
			events.push({
				kind: 'dev_played',
				player: meIdx,
				id: 'year_of_plenty',
				take: [take.r1, take.r2],
				at,
			})
			break
		}
	}
	return finish(next, events, at, { recomputeRoads: false })
}

// The mutable `game_states` columns that actually differ. The reducers only
// build a new object for something they changed, so reference inequality is
// exactly the right test — and writing only what moved keeps a seat acting in
// the parallel `post_placement` phase from clobbering another seat's columns.
function changedStateColumns(
	before: GameState,
	after: GameState
): Record<string, unknown> {
	const update: Record<string, unknown> = {}
	if (after.vertices !== before.vertices) update.vertices = after.vertices
	if (after.edges !== before.edges) update.edges = after.edges
	if (after.players !== before.players) update.players = after.players
	if (after.phase !== before.phase) update.phase = after.phase
	if (after.fenceTokens !== before.fenceTokens)
		update.fence_tokens = after.fenceTokens
	if (after.caravanVertices !== before.caravanVertices)
		update.caravan_vertices = after.caravanVertices
	if (after.caravanEdges !== before.caravanEdges)
		update.caravan_edges = after.caravanEdges
	if (after.longestRoad !== before.longestRoad)
		update.longest_road = after.longestRoad
	if (after.largestArmy !== before.largestArmy)
		update.largest_army = after.largestArmy
	return update
}

// The one write path for queued actions, single or batched. Everything the
// reducers can't see — loading, auth, game status — happens here; everything
// they can (phase, turn, validity, cost) happens in them.
async function commitLocalActions(
	admin: SupabaseClient,
	me: string,
	gameId: string,
	actions: LocalAction[],
	batchId?: string
): Promise<Response> {
	const loaded = await loadGame(admin, gameId)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	// A resend of a batch that already landed — its response was lost, so the
	// client retried. Ahead of the status check because a winning batch has
	// already ended the game.
	if (batchId && state.players[meIdx]?.lastBatchId === batchId)
		return json({ ok: true })
	if (game.status !== 'active') return err(400, 'not active')

	const at = new Date().toISOString()
	const applied = applyLocalActions(state, meIdx, actions, at)
	const folded =
		batchId && !('error' in applied)
			? { ...applied, state: stampBatchId(applied.state, meIdx, batchId) }
			: applied
	if ('error' in folded) {
		// Name which one failed: a batch is the player's whole turn, and "invalid
		// settlement" alone doesn't say which of three builds it means.
		return err(
			400,
			actions.length > 1
				? `${folded.error} (move ${folded.index + 1} of ${actions.length})`
				: folded.error
		)
	}

	// `finish` already pushed `game_complete` and moved the phase; this is only
	// recovering the index for the games-row write.
	const winner =
		folded.state.phase.kind === 'game_over'
			? findWinner(folded.state)
			: null
	const stateUpdate = changedStateColumns(state, folded.state)
	// Only a flushed queue (`batch`) records — the single-action entry points
	// come from older bundles that never re-queue.
	if (batchId) {
		stateUpdate.turn_batch_undo =
			winner === null &&
			state.phase.kind === 'main' &&
			state.currentTurn === meIdx
				? await nextTurnBatchUndo(
						admin,
						game,
						state,
						meIdx,
						stateUpdate,
						actions
					)
				: null
	}
	const commitErr = await commitActionWrite(
		admin,
		game,
		stateUpdate,
		folded.events,
		winner,
		folded.state
	)
	if (commitErr) return commitErr
	return json({ ok: true })
}

// game_states column → the pre-batch value, for each column a batch can change
// (bar `players`, kept per seat). Null rather than undefined so an absent
// optional column is written back as absent rather than dropped from the JSON.
function stateColumnValue(state: GameState, column: string): unknown {
	const values: Record<string, unknown> = {
		vertices: state.vertices,
		edges: state.edges,
		phase: state.phase,
		fence_tokens: state.fenceTokens,
		caravan_vertices: state.caravanVertices,
		caravan_edges: state.caravanEdges,
		longest_road: state.longestRoad,
		largest_army: state.largestArmy,
	}
	return values[column] ?? null
}

async function loadTurnBatchUndo(
	admin: SupabaseClient,
	gameId: string
): Promise<TurnBatchUndo | null> {
	const { data } = await admin
		.from('game_states')
		.select('turn_batch_undo')
		.eq('game_id', gameId)
		.maybeSingle()
	return (data?.turn_batch_undo as TurnBatchUndo | null) ?? null
}

// This batch's reversal record, merged onto an earlier batch from the same turn.
async function nextTurnBatchUndo(
	admin: SupabaseClient,
	game: GameRow,
	state: GameState,
	meIdx: number,
	stateUpdate: Record<string, unknown>,
	actions: LocalAction[]
): Promise<TurnBatchUndo> {
	const prev = await loadTurnBatchUndo(admin, game.id)
	const earlier =
		prev && prev.by === meIdx && prev.round === state.round ? prev : null
	const prevColumns: Record<string, unknown> = {}
	for (const column of Object.keys(stateUpdate))
		if (column !== 'players')
			prevColumns[column] = stateColumnValue(state, column)
	return {
		by: meIdx,
		round: state.round,
		prevPlayer: earlier?.prevPlayer ?? state.players[meIdx],
		prevColumns: { ...prevColumns, ...earlier?.prevColumns },
		eventsLen: earlier?.eventsLen ?? (game.events ?? []).length,
		actions: [...(earlier?.actions ?? []), ...actions],
	}
}

function stampBatchId(
	state: GameState,
	meIdx: number,
	batchId: string
): GameState {
	return {
		...state,
		players: state.players.map((p, i) =>
			i === meIdx ? { ...p, lastBatchId: batchId } : p
		),
	}
}

// A turn's worth of queued actions, applied in order and written once. Atomic
// by construction — a rejection writes nothing — and idempotent on `batch_id`,
// which together make the client's retry safe to send byte-identical.
async function handleBatch(
	admin: SupabaseClient,
	me: string,
	body: BatchBody
): Promise<Response> {
	const raw = Array.isArray(body.actions) ? body.actions : null
	if (!raw || raw.length === 0) return err(400, 'empty batch')
	// A turn can't legitimately hold this many; the cap is what stops a
	// malformed client asking the server to fold forever.
	if (raw.length > MAX_BATCH_ACTIONS) return err(400, 'too many actions')
	const actions: LocalAction[] = []
	for (let i = 0; i < raw.length; i++) {
		const parsed = parseLocalAction(raw[i])
		if (!parsed) return err(400, `malformed action at ${i + 1}`)
		actions.push(parsed)
	}
	const batchId =
		typeof body.batch_id === 'string' && body.batch_id
			? body.batch_id
			: undefined
	return commitLocalActions(admin, me, body.game_id, actions, batchId)
}

const MAX_BATCH_ACTIONS = 64

// Single-action entry points. Each is the same reducer `handleBatch` folds,
// applied one at a time — so the rules can't differ between a client on an
// older bundle, the timeout sweep, and a queued turn. The phase, turn and
// validity gates all live in the reducer; nothing is re-checked here.
async function handleBuildRoad(
	admin: SupabaseClient,
	me: string,
	body: BuildRoadBody
): Promise<Response> {
	return commitLocalActions(admin, me, body.game_id, [
		{
			action: 'build_road',
			edge: body.edge as Edge,
			use_bricklayer: !!body.use_bricklayer,
			smith_swap: body.smith_swap ?? 0,
		},
	])
}

async function handleBuildSettlement(
	admin: SupabaseClient,
	me: string,
	body: BuildSettlementBody
): Promise<Response> {
	return commitLocalActions(admin, me, body.game_id, [
		{
			action: 'build_settlement',
			vertex: body.vertex as Vertex,
			use_bricklayer: !!body.use_bricklayer,
			smith_swap: body.smith_swap ?? 0,
		},
	])
}

async function handleBuildCity(
	admin: SupabaseClient,
	me: string,
	body: BuildCityBody
): Promise<Response> {
	return commitLocalActions(admin, me, body.game_id, [
		{
			action: 'build_city',
			vertex: body.vertex as Vertex,
			use_bricklayer: !!body.use_bricklayer,
			swap_wheat_to_ore: body.swap_wheat_to_ore ?? 0,
			smith_swap: body.smith_swap ?? 0,
		},
	])
}

async function handleDiscard(
	admin: SupabaseClient,
	me: string,
	body: DiscardBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'discard')
		return err(400, 'expected discard phase')

	const meIdx = game.player_order.indexOf(me)
	if (meIdx < 0) return err(403, 'not a participant')

	const required = state.phase.pending[meIdx]
	if (required === undefined) return err(400, 'nothing to discard')

	const selection = normalizeHand(body.discard)
	if (!selection) return err(400, 'invalid discard shape')

	const hand = state.players[meIdx].resources
	if (!isValidDiscardSelection(hand, selection, required))
		return err(400, 'invalid discard selection')

	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		const r = p.resources
		return {
			...p,
			resources: {
				brick: r.brick - selection.brick,
				wood: r.wood - selection.wood,
				sheep: r.sheep - selection.sheep,
				wheat: r.wheat - selection.wheat,
				ore: r.ore - selection.ore,
			},
		}
	})

	const resolved = resolveDiscard(state, state.phase, nextPlayers, meIdx)

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: resolved.players, phase: resolved.phase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const count =
		selection.brick +
		selection.wood +
		selection.sheep +
		selection.wheat +
		selection.ore
	const event = {
		kind: 'discarded',
		player: meIdx,
		count,
		at: new Date().toISOString(),
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({
			events: [...(game.events ?? []), event, ...resolved.events],
		})
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	return json({ ok: true })
}

// `seat`'s owed discard is settled — by a real discard, or skipped by the
// forfeit autopilot — so drop it and, once nobody owes anything, move on to
// the robber. `players` is the table after `seat`'s cards (if any) are gone.
function resolveDiscard(
	state: GameState,
	phase: Extract<Phase, { kind: 'discard' }>,
	players: PlayerState[],
	seat: number
): { players: PlayerState[]; phase: Phase; events: unknown[] } {
	const nextPending: Partial<Record<number, number>> = { ...phase.pending }
	delete nextPending[seat]

	const discardsRemain = Object.keys(nextPending).length > 0
	const nextPhase: Phase = discardsRemain
		? {
				kind: 'discard',
				resume: phase.resume,
				pending: nextPending,
				from7: phase.from7,
			}
		: { kind: 'move_robber', resume: phase.resume, from7: phase.from7 }

	// Nomad production and the investor's token payout are deferred until every
	// owed discard is in, so neither gain can be discarded away (or force a
	// bigger discard).
	const settled = !discardsRemain && phase.from7
	const nomadResult = settled
		? applyNomadProduce({ ...state, players })
		: { players, events: [] as unknown[] }
	const investorResult = settled
		? applyInvestorPayout(
				{ ...state, players: nomadResult.players },
				state.currentTurn ?? 0
			)
		: { players: nomadResult.players, events: [] as unknown[] }

	return {
		players: investorResult.players,
		phase: nextPhase,
		events: [...nomadResult.events, ...investorResult.events],
	}
}

async function handleMoveRobber(
	admin: SupabaseClient,
	me: string,
	body: MoveRobberBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'move_robber')
		return err(400, 'expected move_robber phase')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')

	if (
		!(boardFor(state.variant).hexes as readonly string[]).includes(body.hex)
	)
		return err(400, 'unknown hex')
	const hex = body.hex as Hex
	if (hex === state.robber) return err(400, 'robber must move')

	const candidates = stealCandidates(state, hex, meIdx)
	if (
		body.victim !== undefined &&
		candidates.length > 1 &&
		!candidates.includes(body.victim)
	)
		return err(400, 'invalid victim')
	const now = new Date().toISOString()
	const events: unknown[] = [
		{ kind: 'robber_moved', player: meIdx, hex, at: now },
	]

	// Four cases:
	//   0 candidates → straight to main, no steal.
	//   1 candidate  → auto-steal (skip the extra selection step).
	//   2+ with a chosen victim → steal from them in this same write.
	//   2+ without   → steal phase with a picker.
	let nextPlayers: PlayerState[] = state.players
	let nextPhase: Phase = state.phase.resume

	const victim =
		candidates.length === 1
			? candidates[0]
			: candidates.length > 1 && body.victim !== undefined
				? body.victim
				: null
	if (victim !== null) {
		const stolen = applySteal(state.players, meIdx, victim, now)
		if (stolen) {
			nextPlayers = stolen.players
			events.push(stolen.event)
		}
	} else if (candidates.length > 1) {
		nextPhase = {
			kind: 'steal',
			resume: state.phase.resume,
			hex,
			candidates,
			from7: state.phase.from7,
		}
	}

	const finalState = await exitRobberChain(
		{ ...state, players: nextPlayers, robber: hex },
		state.phase.from7,
		nextPhase,
		events
	)

	const { error: stateErr } = await admin
		.from('game_states')
		.update({
			robber: hex,
			phase: finalState.phase,
			players: finalState.players,
		})
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	return json({ ok: true })
}

// The robber chain lands on `nextPhase` (its `resume`, or a steal still to
// come). Every exit to `main` — a move with no steal, a steal, or the forfeit
// autopilot skipping either — owes the same three things: the shepherd's
// declared pair (now that nothing can take it), the fortune teller's chain, and
// the magician's window. `state` carries the board as the chain left it.
async function exitRobberChain(
	state: GameState,
	from7: boolean | undefined,
	nextPhase: Phase,
	events: unknown[]
): Promise<GameState> {
	const roller = state.currentTurn ?? 0
	let players = state.players
	if (from7 && nextPhase.kind === 'main') {
		const shepherdResult = applyShepherdPayout(state, roller)
		players = shepherdResult.players
		events.push(...shepherdResult.events)
		// Forger: the roller's own roll→main exit, so copies owed from prior
		// turns land now (a 7 itself produces no copy).
		const forgerPay = applyForgerPayout({ ...state, players }, roller)
		players = forgerPay.players
	}

	let finalState: GameState = { ...state, players, phase: nextPhase }
	if (
		from7 &&
		nextPhase.kind === 'main' &&
		fortuneTellerTriggersOn(players[roller]?.bonus, nextPhase.roll)
	) {
		const ft = await runFortuneTellerChain(finalState, roller, events)
		finalState = ft.state
	}

	if (from7 && finalState.phase.kind === 'main') {
		finalState = {
			...finalState,
			phase: wrapMagicianWindow(
				finalState.phase,
				finalState,
				roller,
				finalState.phase.roll
			),
		}
	}

	// Curio collector: a 7 produces no 2/12 gain, so there's nothing to
	// accumulate here — but anything owed from prior turns is picked now, after
	// the whole chain, so even the collector's own 7 can't discard it. Innermost
	// (the roller is never also a magician, so the wrap above is a no-op here).
	if (from7 && finalState.phase.kind === 'main') {
		const curioWrap = wrapCurioPick(
			finalState.phase,
			finalState.players,
			roller,
			0
		)
		finalState = {
			...finalState,
			players: curioWrap.players,
			phase: curioWrap.phase,
		}
	}

	// Set 4: a 7 just resolved. Slot jockey — grant the free build to any jockey
	// whose counter reached the jackpot (reset to 0). Monk — the roller's own 7
	// was their window's last capture, so close it and open the keep-pick. Both
	// wrap outside the curio pick. Only on a 7 (a knight chain bumps nothing).
	if (from7) {
		const slotWrap = wrapSlotBuild(finalState.phase, finalState.players)
		const monkWrap = closeMonkWindowWrap(
			slotWrap.phase,
			slotWrap.players,
			roller,
			events
		)
		finalState = {
			...finalState,
			players: monkWrap.players,
			phase: monkWrap.phase,
		}
	}
	return finalState
}

// One random card from `victim` to `thief`. Null when the victim's hand is
// empty. Shared by `handleSteal` and the batched victim on `move_robber`.
function applySteal(
	players: PlayerState[],
	thief: number,
	victim: number,
	at: string
): { players: PlayerState[]; event: unknown } | null {
	const stolen = pickStolenResource(players[victim].resources)
	if (!stolen) return null
	return {
		players: players.map((p, i) => {
			if (i === victim) {
				return {
					...p,
					resources: {
						...p.resources,
						[stolen]: p.resources[stolen] - 1,
					},
				}
			}
			if (i === thief) {
				return {
					...p,
					resources: {
						...p.resources,
						[stolen]: p.resources[stolen] + 1,
					},
				}
			}
			return p
		}),
		event: { kind: 'stolen', thief, victim, resource: stolen, at },
	}
}

function pickStolenResource(hand: ResourceHand): Resource | null {
	const total = handSize(hand)
	if (total <= 0) return null
	let pick = Math.floor(Math.random() * total)
	for (const r of RESOURCES) {
		if (pick < hand[r]) return r
		pick -= hand[r]
	}
	return null
}

async function handleSteal(
	admin: SupabaseClient,
	me: string,
	body: StealBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'steal') return err(400, 'expected steal phase')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')

	if (!state.phase.candidates.includes(body.victim))
		return err(400, 'invalid victim')

	const stolen = applySteal(
		state.players,
		meIdx,
		body.victim,
		new Date().toISOString()
	)
	if (!stolen) return err(400, 'victim has no cards')
	const nextPlayers = stolen.players

	const nextPhase: Phase = state.phase.resume

	const events: unknown[] = [stolen.event]

	const finalState = await exitRobberChain(
		{ ...state, players: nextPlayers },
		state.phase.from7,
		nextPhase,
		events
	)

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: finalState.players, phase: finalState.phase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	return json({ ok: true })
}

async function handleProposeTrade(
	admin: SupabaseClient,
	me: string,
	body: ProposeTradeBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'main') return err(400, 'expected main phase')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')

	const phase = state.phase
	if (phase.kind !== 'main') return err(400, 'expected main phase')
	if (phase.trades.length >= MAX_OPEN_TRADES)
		return err(400, 'too many open trades')

	const give = normalizeHand(body.give)
	const receive = normalizeHand(body.receive)
	if (!give || !receive) return err(400, 'invalid resource hand')
	if (!isValidTradeShape(give, receive))
		return err(400, 'invalid trade shape')
	// Cumulative guard: the hand must cover every open give plus this one, so a
	// player can't stack offers they could never all honor. The per-accept
	// re-check below is still the backstop once hands actually move.
	let committed = give
	for (const o of phase.trades) committed = addHands(committed, o.give)
	if (!canAfford(state.players[meIdx].resources, committed))
		return err(400, 'insufficient resources')

	const playerCount = game.player_order.length
	if (!Array.isArray(body.to)) return err(400, 'invalid to list')
	const to: number[] = []
	for (const t of body.to) {
		if (typeof t !== 'number' || !Number.isInteger(t)) {
			return err(400, 'invalid to list')
		}
		if (t < 0 || t >= playerCount) return err(400, 'invalid to list')
		if (t === meIdx) return err(400, 'cannot address self')
		if (to.includes(t)) continue
		to.push(t)
	}

	const offer: TradeOffer = {
		id: newTradeId(),
		from: meIdx,
		to,
		give,
		receive,
		createdAt: new Date().toISOString(),
		rejectedBy: [],
		acceptedBy: [],
	}

	const nextPhase: Phase = { ...phase, trades: [...phase.trades, offer] }
	const { error: stateErr } = await admin
		.from('game_states')
		.update({ phase: nextPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const event = {
		kind: 'trade_proposed',
		offer_id: offer.id,
		from: meIdx,
		to,
		give,
		receive,
		at: offer.createdAt,
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), event] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	const toUserIds = addresseesOf(offer, state.players.length)
		.map((idx) => game.player_order[idx])
		.filter((id): id is string => typeof id === 'string')
	if (toUserIds.length > 0) {
		EdgeRuntime.waitUntil(
			sendNotifications(
				admin,
				toUserIds.map((userId) => ({
					userId,
					kind: 'trade_proposed',
					gate: 'trade',
					senderProfileId: me,
					gameId: game.id,
				}))
			)
		)
	}

	return json({ ok: true, offer_id: offer.id })
}

async function handleAcceptTrade(
	admin: SupabaseClient,
	me: string,
	body: AcceptTradeBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	const phase = state.phase
	if (phase.kind !== 'main') return err(400, 'expected main phase')
	const offer = phase.trades.find((o) => o.id === body.offer_id)
	if (!offer) return err(404, 'offer not found')

	const meIdx = game.player_order.indexOf(me)
	if (meIdx < 0) return err(403, 'not a participant')
	if (!isOfferAddressedTo(offer, meIdx))
		return err(403, 'not addressed to you')
	if (!canAfford(state.players[offer.from].resources, offer.give))
		return err(400, 'proposer can no longer afford')
	if (!canAfford(state.players[meIdx].resources, offer.receive))
		return err(400, 'you cannot afford')

	// Confirm mode: an Accept only registers the acceptance; the proposer picks
	// one to execute via confirm_trade. Automatic mode (default / legacy) swaps
	// immediately, as below.
	if (state.config.tradeMode === 'confirm') {
		const existingAccepted = acceptedByOf(offer)
		if (existingAccepted.includes(meIdx)) return json({ ok: true })
		const nextOffer: TradeOffer = {
			...offer,
			acceptedBy: [...existingAccepted, meIdx],
			// Accepting clears any prior rejection (defensive — a rejecter's
			// banner is hidden, so re-accepting is unusual).
			rejectedBy: rejectedByOf(offer).filter((i) => i !== meIdx),
		}
		const nextPhase: Phase = {
			...phase,
			trades: phase.trades.map((o) =>
				o.id === offer.id ? nextOffer : o
			),
		}
		const { error: acceptErr } = await admin
			.from('game_states')
			.update({ phase: nextPhase })
			.eq('game_id', game.id)
		if (acceptErr) return err(500, 'could not update state')

		const acceptEvent = {
			kind: 'trade_accept_offered',
			offer_id: offer.id,
			from: offer.from,
			by: meIdx,
			at: new Date().toISOString(),
		}
		const { error: acceptLogErr } = await admin
			.from('games')
			.update({ events: [...(game.events ?? []), acceptEvent] })
			.eq('id', game.id)
		if (acceptLogErr) return err(500, 'could not log event')

		const proposer = game.player_order[offer.from]
		if (proposer && proposer !== me) {
			EdgeRuntime.waitUntil(
				sendNotifications(admin, [
					{
						userId: proposer,
						kind: 'trade_accept_offered',
						gate: 'trade',
						senderProfileId: me,
						gameId: game.id,
					},
				])
			)
		}

		return json({ ok: true })
	}

	const nextPlayers = applyTradeToPlayers(
		state.players,
		offer.from,
		meIdx,
		offer.give,
		offer.receive
	)
	const at = new Date().toISOString()
	const { nextTrades, cancelEvents } = resolveTradesAfterSwap(
		phase.trades,
		offer.id,
		offer.from,
		nextPlayers[offer.from].resources,
		at
	)
	const nextPhase: Phase = { ...phase, trades: nextTrades }

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: nextPlayers, phase: nextPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const event = {
		kind: 'trade_accepted',
		offer_id: offer.id,
		from: offer.from,
		to: meIdx,
		give: offer.give,
		receive: offer.receive,
		at,
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), event, ...cancelEvents] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	const proposerId = game.player_order[offer.from]
	if (proposerId && proposerId !== me) {
		EdgeRuntime.waitUntil(
			sendNotifications(admin, [
				{
					userId: proposerId,
					kind: 'trade_accepted',
					gate: 'trade',
					senderProfileId: me,
					gameId: game.id,
				},
			])
		)
	}

	return json({ ok: true })
}

async function handleCancelTrade(
	admin: SupabaseClient,
	me: string,
	body: CancelTradeBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	const phase = state.phase
	if (phase.kind !== 'main') return err(400, 'expected main phase')
	const offer = phase.trades.find((o) => o.id === body.offer_id)
	if (!offer) return err(404, 'offer not found')

	const meIdx = game.player_order.indexOf(me)
	if (meIdx < 0) return err(403, 'not a participant')
	if (offer.from !== meIdx) return err(403, 'not your offer')

	const nextPhase: Phase = {
		...phase,
		trades: phase.trades.filter((o) => o.id !== offer.id),
	}
	const { error: stateErr } = await admin
		.from('game_states')
		.update({ phase: nextPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const event = {
		kind: 'trade_canceled',
		offer_id: offer.id,
		from: meIdx,
		at: new Date().toISOString(),
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), event] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	return json({ ok: true })
}

async function handleRejectTrade(
	admin: SupabaseClient,
	me: string,
	body: RejectTradeBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	const phase = state.phase
	if (phase.kind !== 'main') return err(400, 'expected main phase')
	const offer = phase.trades.find((o) => o.id === body.offer_id)
	if (!offer) return err(404, 'offer not found')

	const meIdx = game.player_order.indexOf(me)
	if (meIdx < 0) return err(403, 'not a participant')
	if (!isOfferAddressedTo(offer, meIdx))
		return err(403, 'not addressed to you')

	const existing = rejectedByOf(offer)
	if (existing.includes(meIdx)) return json({ ok: true })

	const nextOffer: TradeOffer = {
		...offer,
		rejectedBy: [...existing, meIdx],
		// Reject doubles as "withdraw" in confirm mode: drop any pending
		// acceptance so backing out fully removes this player from the offer.
		acceptedBy: acceptedByOf(offer).filter((i) => i !== meIdx),
	}
	const nextPhase: Phase = {
		...phase,
		trades: phase.trades.map((o) => (o.id === offer.id ? nextOffer : o)),
	}
	const { error: stateErr } = await admin
		.from('game_states')
		.update({ phase: nextPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const event = {
		kind: 'trade_rejected',
		offer_id: offer.id,
		from: offer.from,
		by: meIdx,
		at: new Date().toISOString(),
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), event] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	// Only the rejection that kills the offer notifies the proposer, so an
	// offer produces at most one response push. The duplicate-rejection guard
	// above means this transition is reached exactly once.
	const proposerId = game.player_order[offer.from]
	if (proposerId && isOfferRejectedByAll(nextOffer, state.players.length)) {
		EdgeRuntime.waitUntil(
			sendNotifications(admin, [
				{
					userId: proposerId,
					kind: 'trade_rejected_all',
					gate: 'trade',
					gameId: game.id,
				},
			])
		)
	}

	return json({ ok: true })
}

// Confirm mode: the proposer executes the swap with one accepter from
// offer.acceptedBy. Closes the offer; other pending acceptances are discarded.
async function handleConfirmTrade(
	admin: SupabaseClient,
	me: string,
	body: ConfirmTradeBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	const phase = state.phase
	if (phase.kind !== 'main') return err(400, 'expected main phase')
	const offer = phase.trades.find((o) => o.id === body.offer_id)
	if (!offer) return err(404, 'offer not found')

	const meIdx = game.player_order.indexOf(me)
	if (meIdx < 0) return err(403, 'not a participant')
	if (offer.from !== meIdx) return err(403, 'not your offer')

	const withIdx = body.with
	if (typeof withIdx !== 'number' || !Number.isInteger(withIdx))
		return err(400, 'invalid accepter')
	if (!acceptedByOf(offer).includes(withIdx))
		return err(400, 'player has not accepted')
	if (!canAfford(state.players[offer.from].resources, offer.give))
		return err(400, 'you can no longer afford')
	if (!canAfford(state.players[withIdx].resources, offer.receive))
		return err(400, 'accepter can no longer afford')

	const nextPlayers = applyTradeToPlayers(
		state.players,
		offer.from,
		withIdx,
		offer.give,
		offer.receive
	)
	const at = new Date().toISOString()
	const { nextTrades, cancelEvents } = resolveTradesAfterSwap(
		phase.trades,
		offer.id,
		offer.from,
		nextPlayers[offer.from].resources,
		at
	)
	const nextPhase: Phase = { ...phase, trades: nextTrades }

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: nextPlayers, phase: nextPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	// Same event shape automatic-mode Accept emits — keeps ActionLog + stats
	// (Friendliest/Antisocial) identical across both trade modes.
	const event = {
		kind: 'trade_accepted',
		offer_id: offer.id,
		from: offer.from,
		to: withIdx,
		give: offer.give,
		receive: offer.receive,
		at,
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), event, ...cancelEvents] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	const accepterId = game.player_order[withIdx]
	if (accepterId && accepterId !== me) {
		EdgeRuntime.waitUntil(
			sendNotifications(admin, [
				{
					userId: accepterId,
					kind: 'trade_confirmed',
					gate: 'trade',
					senderProfileId: me,
					gameId: game.id,
				},
			])
		)
	}

	return json({ ok: true })
}

// The one legacy shim left: a client on a pre-combination bundle still sends
// the merchant's 1:1 side-conversion as its own payload. Fold it back into
// give/receive so it goes through the same validation as everything else — the
// merchant's extras are ordinary 1:1 groups now.
async function handleBankTrade(
	admin: SupabaseClient,
	me: string,
	body: BankTradeBody
): Promise<Response> {
	let give = normalizeHand(body.give)
	let receive = normalizeHand(body.receive)
	if (!give || !receive) return err(400, 'invalid resource hand')

	if (body.merchant) {
		const resource = parseResource(body.merchant.resource)
		const take = normalizeHand(body.merchant.take)
		const count = Number(body.merchant.count)
		if (!resource || !take) return err(400, 'invalid merchant add-on')
		if (!isValidMerchantAddon(give, { resource, count, take }))
			return err(400, 'invalid merchant add-on')
		give = { ...give, [resource]: give[resource] + count }
		const merged = { ...receive }
		for (const r of RESOURCES) merged[r] += take[r]
		receive = merged
	}

	return commitLocalActions(admin, me, body.game_id, [
		{ action: 'bank_trade', give, receive },
	])
}

async function handleBuyDevCard(
	admin: SupabaseClient,
	me: string,
	body: BuyDevCardBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (!state.config.devCards) return err(400, 'dev cards disabled')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	// Buyable on your own main turn or in your special-build slot. The phase
	// check leads so that `phase` stays narrowed to those two for the scout
	// resume below; `isSpecialBuildActor` is false off `special_build` anyway.
	if (state.phase.kind !== 'main' && state.phase.kind !== 'special_build')
		return err(400, 'expected main phase')
	const phase = state.phase
	const inMain = phase.kind === 'main' && state.currentTurn === meIdx
	if (!inMain && !isSpecialBuildActor(state, meIdx))
		return err(403, 'not your turn')

	if (state.devDeck.length === 0) return err(400, 'dev deck empty')
	const useBricklayer = !!body.use_bricklayer

	// Scout: optionally pay wheat for sheep or sheep for wheat (never ore).
	// Mutually exclusive with bricklayer.
	let scoutSwap: { from: Resource; to: Resource } | null = null
	if (body.scout_swap && bonusOf(state, meIdx) === 'scout') {
		const from = parseResource(body.scout_swap.from)
		const to = parseResource(body.scout_swap.to)
		if (!from || !to) return err(400, 'invalid scout swap resource')
		const swap = { from, to }
		if (!isValidScoutSwap(swap)) return err(400, 'invalid scout swap')
		if (useBricklayer)
			return err(400, 'scout swap and bricklayer are exclusive')
		scoutSwap = swap
	}

	let cost: ResourceHand | null
	if (scoutSwap) {
		const altCost = scoutDevCardCost(scoutSwap)
		cost = canAfford(state.players[meIdx].resources, altCost)
			? altCost
			: null
	} else {
		cost = resolvePurchaseCost(
			state.players[meIdx],
			DEV_CARD_COST,
			useBricklayer,
			body.smith_swap ?? 0
		)
	}
	if (!cost) return err(400, 'insufficient resources')
	if (
		!canSpendUnderAge(
			state.players[meIdx],
			costSize(cost),
			gameSizeFor(state.players.length)
		)
	)
		return err(400, 'age limit reached this turn')

	const devSpend = costSize(cost)

	// Scout: peek at the top up-to-2 cards rather than committing the top.
	// The buyer enters the scout_pick sub-phase to choose one; the rest
	// flush back to the bottom in their drawn order on confirm. A deck down to
	// its last card offers no choice, so it falls through to the ordinary buy
	// below — the scout takes it as anyone would, with no peek to log.
	if (bonusOf(state, meIdx) === 'scout' && state.devDeck.length > 1) {
		const peekCount = Math.min(SCOUT_PEEK_SIZE, state.devDeck.length)
		const peek = state.devDeck.slice(0, peekCount)
		// Deck is rewritten only on confirm. We cannot leave the cards in
		// the deck (they'd be visible to the next buyer). Stash them on
		// the phase and remove from the deck immediately. The unchosen
		// cards return to the bottom on confirm.
		const remaining = state.devDeck.slice(peekCount)
		const nextPlayers = state.players.map((p, i) => {
			if (i !== meIdx) return p
			const next: PlayerState = {
				...p,
				// Non-null: guarded by `if (!cost) return` above; the narrowing is
				// just lost inside this closure.
				resources: deductHand(p.resources, cost!),
			}
			if (p.curse === 'age') {
				next.cardsSpentThisTurn = (p.cardsSpentThisTurn ?? 0) + devSpend
			}
			return next
		})
		// A scout buying in their special-build slot returns to that slot (the
		// queue is unchanged — only end_special_build pops it).
		const scoutPhase: Phase = {
			kind: 'scout_pick',
			resume:
				phase.kind === 'special_build'
					? { kind: 'special_build', queue: phase.queue }
					: { kind: 'main', roll: phase.roll, trades: [] },
			owner: meIdx,
			cards: peek,
		}
		const update: Record<string, unknown> = {
			players: nextPlayers,
			dev_deck: remaining,
			phase: scoutPhase,
		}
		const events: unknown[] = [
			{
				kind: 'scout_buy',
				player: meIdx,
				swap: scoutSwap,
				at: new Date().toISOString(),
			},
		]
		const { error: stateErr } = await admin
			.from('game_states')
			.update(update)
			.eq('game_id', game.id)
		if (stateErr) return err(500, 'could not update state')
		const { error: gameErr } = await admin
			.from('games')
			.update({ events: [...(game.events ?? []), ...events] })
			.eq('id', game.id)
		if (gameErr) return err(500, 'could not log event')
		return json({ ok: true })
	}

	const card = state.devDeck[0]
	const nextDeck = state.devDeck.slice(1)
	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		const next: PlayerState = {
			...p,
			// Non-null: guarded by `if (!cost) return` above; the narrowing is
			// just lost inside this closure.
			resources: deductHand(p.resources, cost!),
			devCards: [...p.devCards, { id: card, purchasedTurn: state.round }],
		}
		if (p.curse === 'age') {
			next.cardsSpentThisTurn = (p.cardsSpentThisTurn ?? 0) + devSpend
		}
		return next
	})

	const update: Record<string, unknown> = {
		players: nextPlayers,
		dev_deck: nextDeck,
	}
	const nextState: GameState = {
		...state,
		players: nextPlayers,
		devDeck: nextDeck,
	}
	// No card id in the event — the draw stays private.
	const events: unknown[] = [
		{
			kind: 'dev_bought',
			player: meIdx,
			at: new Date().toISOString(),
		},
	]
	// A VP card can push the buyer over 10; no road-graph change here.
	const winner = applyEndOfActionChecks(nextState, update, events, {
		recomputeRoads: false,
	})
	const commitErr = await commitActionWrite(
		admin,
		game,
		update,
		events,
		winner,
		nextState
	)
	if (commitErr) return commitErr

	return json({ ok: true })
}

async function handleConfirmScoutCard(
	admin: SupabaseClient,
	me: string,
	body: ConfirmScoutCardBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (state.phase.kind !== 'scout_pick')
		return err(400, 'expected scout_pick phase')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.phase.owner !== meIdx) return err(403, 'not your scout pick')
	const idx = body.index
	if (typeof idx !== 'number' || !Number.isInteger(idx))
		return err(400, 'invalid index')
	if (idx < 0 || idx >= state.phase.cards.length)
		return err(400, 'index out of range')

	const chosen = state.phase.cards[idx]
	const returned = state.phase.cards.filter((_, i) => i !== idx)
	const nextDeck = [...state.devDeck, ...returned]
	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		return {
			...p,
			devCards: [
				...p.devCards,
				{ id: chosen, purchasedTurn: state.round },
			],
		}
	})
	const update: Record<string, unknown> = {
		players: nextPlayers,
		dev_deck: nextDeck,
		phase: state.phase.resume,
	}
	const nextState: GameState = {
		...state,
		players: nextPlayers,
		devDeck: nextDeck,
		phase: state.phase.resume,
	}
	const events: unknown[] = [
		{ kind: 'dev_bought', player: meIdx, at: new Date().toISOString() },
	]
	const winner = applyEndOfActionChecks(nextState, update, events, {
		recomputeRoads: false,
	})
	const commitErr = await commitActionWrite(
		admin,
		game,
		update,
		events,
		winner,
		nextState
	)
	if (commitErr) return commitErr
	return json({ ok: true })
}

// --- Set 2 handlers --------------------------------------------------------

async function handleBuildSuperCity(
	admin: SupabaseClient,
	me: string,
	body: BuildSuperCityBody
): Promise<Response> {
	return commitLocalActions(admin, me, body.game_id, [
		{
			action: 'build_super_city',
			vertex: body.vertex as Vertex,
			swap_wheat_to_ore: body.swap_wheat_to_ore ?? 0,
		},
	])
}

async function handleLiquidate(
	admin: SupabaseClient,
	me: string,
	body: LiquidateBody
): Promise<Response> {
	const parsed = parseLocalAction({
		action: 'liquidate',
		target: body.target,
	})
	if (!parsed) return err(400, 'invalid liquidation target')
	return commitLocalActions(admin, me, body.game_id, [parsed])
}

type PostPlacementPending = {
	specialist: number[]
	explorer?: Partial<Record<number, number>>
	haunt?: number[]
	zealot?: number[]
}

function postPlacementDrained(pending: PostPlacementPending): boolean {
	if (pending.specialist.length > 0) return false
	if (pending.explorer && Object.keys(pending.explorer).length > 0)
		return false
	if (pending.haunt && pending.haunt.length > 0) return false
	if (pending.zealot && pending.zealot.length > 0) return false
	return true
}

// The next phase after a post_placement mutation: `roll` once every pending
// entry drains, otherwise a post_placement carrying only the non-empty
// entries. Preserves every bonus's pending so one draining doesn't wipe
// another's.
function postPlacementPhaseFrom(pending: PostPlacementPending): Phase {
	if (postPlacementDrained(pending)) return { kind: 'roll' }
	const out: PostPlacementPending = { specialist: pending.specialist }
	if (pending.explorer && Object.keys(pending.explorer).length > 0)
		out.explorer = pending.explorer
	if (pending.haunt && pending.haunt.length > 0) out.haunt = pending.haunt
	if (pending.zealot && pending.zealot.length > 0) out.zealot = pending.zealot
	return { kind: 'post_placement', pending: out }
}

async function handlePlaceExplorerRoad(
	admin: SupabaseClient,
	me: string,
	body: PlaceExplorerRoadBody
): Promise<Response> {
	return commitLocalActions(admin, me, body.game_id, [
		{ action: 'place_explorer_road', edge: body.edge as Edge },
	])
}

async function handleRitualRoll(
	admin: SupabaseClient,
	me: string,
	body: RitualRollBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'roll') return err(400, 'expected roll phase')
	if (state.phase.pending?.dice) return err(400, 'dice already pending')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')
	const meP = state.players[meIdx]
	if (meP.bonus !== 'ritualist') return err(400, 'not a ritualist')
	if (meP.ritualWasUsedThisTurn) return err(400, 'ritual already used')

	if (!isValidRitualTotal(body.total))
		return err(400, 'invalid total (must be 2..6 or 8..12)')
	const total = body.total

	const discard = normalizeHand(body.discard)
	if (!discard) return err(400, 'invalid discard shape')
	const required = ritualCardCost(state, meIdx)
	if (handSize(discard) !== required)
		return err(400, `must discard exactly ${required} cards`)
	for (const r of RESOURCES) {
		if (discard[r] < 0) return err(400, 'invalid discard amounts')
		if (discard[r] > meP.resources[r])
			return err(400, 'insufficient resources to discard')
	}

	const dice = dicePairForTotal(total)
	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		return {
			...p,
			resources: deductHand(p.resources, discard),
			ritualWasUsedThisTurn: true,
		}
	})
	const stateAfterDiscard: GameState = { ...state, players: nextPlayers }
	const rollEvent = {
		kind: 'ritual_roll',
		player: meIdx,
		total,
		dice: [dice.a, dice.b],
		discard,
		at: new Date().toISOString(),
	}
	return applyRollOutcome(admin, game, stateAfterDiscard, dice, [rollEvent], {
		distributeOnlyTo: meIdx,
	})
}

async function handleShepherdSwap(
	admin: SupabaseClient,
	me: string,
	body: ShepherdSwapBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'roll') return err(400, 'expected roll phase')
	if (state.phase.pending?.dice) return err(400, 'dice already pending')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')
	const meP = state.players[meIdx]
	if (meP.bonus !== 'shepherd') return err(400, 'not a shepherd')
	if (meP.shepherdUsedThisTurn) return err(400, 'shepherd already used')
	if (meP.resources.sheep < 4) return err(400, 'need 4 sheep')

	const take = body.take
	if (!Array.isArray(take) || take.length !== 2)
		return err(400, 'must take exactly 2 resources')
	const r1 = parseResource(take[0])
	const r2 = parseResource(take[1])
	if (!r1 || !r2) return err(400, 'invalid resource')
	if (r1 === 'sheep' || r2 === 'sheep')
		return err(400, 'shepherd cannot take sheep')

	// A declaration, not a swap: the sheep goes now, the pair is owed until the
	// roll resolves (applyShepherdPayout), which is what puts it out of reach
	// of a 7.
	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		const r = p.resources
		const next: ResourceHand = { ...r, sheep: r.sheep - 1 }
		return {
			...p,
			resources: next,
			shepherdUsedThisTurn: true,
			shepherdPending: [r1, r2] as [Resource, Resource],
		}
	})

	const events: unknown[] = [
		{
			kind: 'shepherd_swap',
			player: meIdx,
			take: [r1, r2],
			at: new Date().toISOString(),
		},
	]
	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: nextPlayers })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')
	return json({ ok: true })
}

async function handleClaimCurio(
	admin: SupabaseClient,
	me: string,
	body: ClaimCurioBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (state.phase.kind !== 'curio_pick')
		return err(400, 'expected curio_pick phase')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.phase.owner !== meIdx) return err(400, 'not your curio pick')
	const count = state.phase.count
	const take = body.take
	if (!Array.isArray(take) || take.length !== count)
		return err(400, `must claim exactly ${count} resources`)
	const resources: Resource[] = []
	for (const t of take) {
		const r = parseResource(t)
		if (!r) return err(400, 'invalid resource')
		resources.push(r)
	}
	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		const r = { ...p.resources }
		for (const x of resources) r[x] = r[x] + 1
		return { ...p, resources: r }
	})
	const nextPhase: Phase = state.phase.resume

	const events: unknown[] = [
		{
			kind: 'curio_collected',
			player: meIdx,
			take: resources,
			at: new Date().toISOString(),
		},
	]

	const { players: finalPlayers, phase: finalPhase } =
		await resumeAfterReaction(state, nextPlayers, nextPhase, events)

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: finalPlayers, phase: finalPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')
	return json({ ok: true })
}

async function handleMoveForgerToken(
	admin: SupabaseClient,
	me: string,
	body: MoveForgerTokenBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'roll') return err(400, 'expected roll phase')
	if (state.phase.pending?.dice) return err(400, 'dice already pending')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.currentTurn !== meIdx) return err(403, 'not your turn')
	const meP = state.players[meIdx]
	if (meP.bonus !== 'forger') return err(400, 'not a forger')
	if (meP.forgerMovedThisTurn) return err(400, 'already moved this turn')
	if (
		!(boardFor(state.variant).hexes as readonly string[]).includes(body.hex)
	)
		return err(400, 'unknown hex')
	const target = body.hex as Hex
	const from = forgerTokenHex(meP, state.robber)
	if (target === from) return err(400, 'must move to a new hex')
	if (!hexesAdjacentTo(from, state.variant).includes(target))
		return err(400, 'target hex must be adjacent to current')

	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		return { ...p, forgerToken: target, forgerMovedThisTurn: true }
	})
	const events: unknown[] = [
		{
			kind: 'forger_token_move',
			player: meIdx,
			hex: target,
			at: new Date().toISOString(),
		},
	]
	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: nextPlayers })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')
	return json({ ok: true })
}

async function handlePickForgerTarget(
	admin: SupabaseClient,
	me: string,
	body: PickForgerTargetBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (state.phase.kind !== 'forger_pick')
		return err(400, 'expected forger_pick phase')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	const head = state.phase.queue[0]
	if (!head) return err(400, 'forger queue empty')
	if (head.idx !== meIdx) return err(403, 'not your turn to pick')
	const target = body.target
	if (typeof target !== 'number' || !Number.isInteger(target))
		return err(400, 'invalid target')
	const gain = head.gainsByCandidate[target]
	if (!gain) return err(400, 'target is not a candidate')

	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		const r = p.resources
		return {
			...p,
			resources: {
				brick: r.brick + gain.brick,
				wood: r.wood + gain.wood,
				sheep: r.sheep + gain.sheep,
				wheat: r.wheat + gain.wheat,
				ore: r.ore + gain.ore,
			},
		}
	})
	const newQueue = state.phase.queue.slice(1)
	const nextPhase: Phase =
		newQueue.length > 0
			? { ...state.phase, queue: newQueue }
			: state.phase.resume

	const events: unknown[] = [
		{
			kind: 'forger_copy',
			player: meIdx,
			target,
			gain,
			at: new Date().toISOString(),
		},
	]

	const { players: finalPlayers, phase: finalPhase } =
		await resumeAfterReaction(state, nextPlayers, nextPhase, events)

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: finalPlayers, phase: finalPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')
	return json({ ok: true })
}

// A curio/forger reaction is resolved — claimed, copied, or skipped by the
// forfeit autopilot. Landing on `main` fires the active player's fortune
// teller chain, as `applyRollOutcome` does when no reaction was pending.
async function resumeAfterReaction(
	state: GameState,
	players: PlayerState[],
	nextPhase: Phase,
	events: unknown[]
): Promise<{ players: PlayerState[]; phase: Phase }> {
	const activeIdx = state.currentTurn ?? 0
	if (
		nextPhase.kind !== 'main' ||
		!fortuneTellerTriggersOn(players[activeIdx]?.bonus, nextPhase.roll)
	)
		return { players, phase: nextPhase }
	const ft = await runFortuneTellerChain(
		{ ...state, players, phase: nextPhase },
		activeIdx,
		events
	)
	return { players: ft.state.players, phase: ft.state.phase }
}

function parseResource(v: unknown): Resource | null {
	if (typeof v !== 'string') return null
	if ((RESOURCES as readonly string[]).includes(v)) return v as Resource
	return null
}

// --- Veteran (tap played knight → 2 resources) ----------------------------

async function handleTapKnight(
	admin: SupabaseClient,
	me: string,
	body: TapKnightBody
): Promise<Response> {
	const r1 = parseResource(body.r1)
	const r2 = parseResource(body.r2)
	if (!r1 || !r2) return err(400, 'invalid resource selection')
	return commitLocalActions(admin, me, body.game_id, [
		{ action: 'tap_knight', r1, r2 },
	])
}

// --- Carpenter (4 wood → 1 VP) --------------------------------------------

const CARPENTER_WOOD_COST = 4

async function handleBuyCarpenterVP(
	admin: SupabaseClient,
	me: string,
	body: BuyCarpenterVPBody
): Promise<Response> {
	return commitLocalActions(admin, me, body.game_id, [
		{ action: 'buy_carpenter_vp' },
	])
}

// --- Specialist declaration (post_placement) ------------------------------

async function handleSetSpecialistResource(
	admin: SupabaseClient,
	me: string,
	body: SetSpecialistResourceBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded

	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'post_placement')
		return err(400, 'expected post_placement phase')

	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')

	const resource = parseResource(body.resource)
	if (!resource) return err(400, 'unknown resource')

	const specialistPending = state.phase.pending.specialist
	if (!specialistPending.includes(meIdx))
		return err(400, 'not in specialist pending list')
	if (state.players[meIdx]?.bonus !== 'specialist')
		return err(400, 'not a specialist')

	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		return { ...p, specialistResource: resource }
	})
	const nextSpecialistPending = specialistPending.filter((i) => i !== meIdx)
	const nextPhase = postPlacementPhaseFrom({
		...state.phase.pending,
		specialist: nextSpecialistPending,
	})

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: nextPlayers, phase: nextPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')

	const event = {
		kind: 'specialist_set',
		player: meIdx,
		resource,
		at: new Date().toISOString(),
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), event] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')

	return json({ ok: true })
}

// --- Set 3 handlers --------------------------------------------------------

// A fence is an ordinary build: 1 wood, main turn or a special-build slot.
// Unlike a road it never touches `edges`, so nothing here recomputes Longest
// Road.
async function handleBuildFence(
	admin: SupabaseClient,
	me: string,
	body: BuildFenceBody
): Promise<Response> {
	return commitLocalActions(admin, me, body.game_id, [
		{ action: 'build_fence', edge: body.edge as Edge },
	])
}

async function handleSetHauntSpots(
	admin: SupabaseClient,
	me: string,
	body: SetHauntSpotsBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (state.phase.kind !== 'post_placement')
		return err(400, 'expected post_placement phase')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.players[meIdx]?.bonus !== 'haunt')
		return err(400, 'not a haunt player')
	const hauntPending = state.phase.pending.haunt ?? []
	if (!hauntPending.includes(meIdx))
		return err(400, 'not in haunt pending list')

	if (!Array.isArray(body.spots) || body.spots.length !== HAUNT_SPOT_COUNT)
		return err(400, 'need exactly two spots')
	const verts = boardFor(state.variant).vertices as readonly string[]
	const spots: Vertex[] = []
	for (const s of body.spots) {
		if (typeof s !== 'string' || !verts.includes(s))
			return err(400, 'unknown vertex')
		spots.push(s as Vertex)
	}
	if (spots[0] === spots[1]) return err(400, 'spots must be distinct')
	for (const spot of spots) {
		if (!isValidSettlementVertex(state, spot))
			return err(400, 'spot is not currently buildable')
	}

	const nextPlayers = state.players.map((p, i) =>
		i === meIdx ? { ...p, hauntSpots: spots } : p
	)
	const nextHaunt = hauntPending.filter((i) => i !== meIdx)
	const nextPhase = postPlacementPhaseFrom({
		...state.phase.pending,
		haunt: nextHaunt,
	})

	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: nextPlayers, phase: nextPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')
	// Coordinates stay private — the log only records that they chose.
	const event = {
		kind: 'haunt_spots_set',
		player: meIdx,
		at: new Date().toISOString(),
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), event] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')
	return json({ ok: true })
}

async function handleInvest(
	admin: SupabaseClient,
	me: string,
	body: InvestBody
): Promise<Response> {
	const resource = parseResource(body.resource)
	if (!resource) return err(400, 'unknown resource')
	return commitLocalActions(admin, me, body.game_id, [
		{ action: 'invest', resource },
	])
}

// --- Set 4 handlers --------------------------------------------------------

// Zealot: declare even or odd at post_placement, draining the pending list.
async function handleDeclareZealot(
	admin: SupabaseClient,
	me: string,
	body: DeclareZealotBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'post_placement')
		return err(400, 'expected post_placement phase')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	const parity =
		body.parity === 'even' || body.parity === 'odd' ? body.parity : null
	if (!parity) return err(400, 'parity must be even or odd')
	const zealotPending = state.phase.pending.zealot ?? []
	if (!zealotPending.includes(meIdx))
		return err(400, 'not in zealot pending list')
	if (state.players[meIdx]?.bonus !== 'zealot')
		return err(400, 'not a zealot')

	const nextPlayers = state.players.map((p, i) =>
		i === meIdx ? { ...p, zealotParity: parity } : p
	)
	const nextPhase = postPlacementPhaseFrom({
		...state.phase.pending,
		zealot: zealotPending.filter((i) => i !== meIdx),
	})
	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: nextPlayers, phase: nextPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')
	const event = {
		kind: 'zealot_declared',
		player: meIdx,
		parity,
		at: new Date().toISOString(),
	}
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), event] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')
	return json({ ok: true })
}

// Monk: keep ⌈half⌉ of the set-aside copies and discard the rest, then resume.
// Only resources move — no VP, so no win check (model on handleClaimCurio).
async function handleMonkKeep(
	admin: SupabaseClient,
	me: string,
	body: MonkKeepBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (state.phase.kind !== 'monk_pick')
		return err(400, 'expected monk_pick phase')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.phase.owner !== meIdx) return err(400, 'not your monk pick')
	const keep = normalizeHand(body.keep)
	if (!keep) return err(400, 'invalid keep')
	if (!isValidMonkKeep(state.phase.pool, keep))
		return err(400, 'must keep exactly half, rounded up')

	const nextPlayers = state.players.map((p, i) => {
		if (i !== meIdx) return p
		const r = { ...p.resources }
		for (const x of RESOURCES) r[x] += keep[x]
		return { ...p, resources: r }
	})
	const nextPhase: Phase = state.phase.resume
	const events: unknown[] = [
		{
			kind: 'monk_kept',
			player: meIdx,
			keep,
			at: new Date().toISOString(),
		},
	]
	const { players: finalPlayers, phase: finalPhase } =
		await resumeAfterReaction(state, nextPlayers, nextPhase, events)
	const { error: stateErr } = await admin
		.from('game_states')
		.update({ players: finalPlayers, phase: finalPhase })
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')
	return json({ ok: true })
}

// Slot jockey: build one item for free (road / settlement / city / dev card),
// then resume the chain. A free settlement/city can reach the VP threshold, so
// this runs a win check and ends the game through commitActionWrite when it does.
async function handleSlotBuildChoice(
	admin: SupabaseClient,
	me: string,
	body: SlotBuildChoiceBody
): Promise<Response> {
	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (game.status !== 'active') return err(400, 'not active')
	if (state.phase.kind !== 'slot_build')
		return err(400, 'expected slot_build phase')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')
	if (state.phase.owner !== meIdx) return err(400, 'not your free build')

	const at = new Date().toISOString()
	const round = state.round
	const board = boardFor(state.variant)
	const events: unknown[] = []
	let nextState: GameState = state
	const item = body.item

	if (item === 'road') {
		const edge = body.edge
		if (
			typeof edge !== 'string' ||
			!(board.edges as readonly string[]).includes(edge)
		)
			return err(400, 'unknown edge')
		if (!isValidBuildRoadEdge(state, meIdx, edge as Edge))
			return err(400, 'invalid road')
		nextState = {
			...state,
			edges: {
				...state.edges,
				[edge]: { occupied: true, player: meIdx, placedTurn: round },
			},
		}
		events.push({ kind: 'road_built', player: meIdx, edge, free: true, at })
	} else if (item === 'settlement') {
		const vertex = body.vertex
		if (
			typeof vertex !== 'string' ||
			!(board.vertices as readonly string[]).includes(vertex)
		)
			return err(400, 'unknown vertex')
		if (!isValidBuildSettlementVertex(state, meIdx, vertex as Vertex))
			return err(400, 'invalid settlement')
		nextState = {
			...state,
			vertices: {
				...state.vertices,
				[vertex]: {
					occupied: true,
					player: meIdx,
					building: 'settlement',
					placedTurn: round,
				},
			},
		}
		const haunt = resolveHauntGhosts(nextState)
		nextState = haunt.state
		for (const s of haunt.spawned)
			events.push({
				kind: 'ghost_spawned',
				player: s.player,
				vertex: s.vertex,
				at,
			})
		events.push({
			kind: 'settlement_built',
			player: meIdx,
			vertex,
			free: true,
			at,
		})
	} else if (item === 'city') {
		const vertex = body.vertex
		if (
			typeof vertex !== 'string' ||
			!(board.vertices as readonly string[]).includes(vertex)
		)
			return err(400, 'unknown vertex')
		if (!isValidBuildCityVertex(state, meIdx, vertex as Vertex))
			return err(400, 'invalid city')
		nextState = {
			...state,
			vertices: {
				...state.vertices,
				[vertex]: {
					occupied: true,
					player: meIdx,
					building: 'city',
					placedTurn: round,
				},
			},
		}
		events.push({
			kind: 'city_built',
			player: meIdx,
			vertex,
			free: true,
			at,
		})
	} else if (item === 'dev_card') {
		if (state.devDeck.length === 0) return err(400, 'deck is empty')
		const card = state.devDeck[0]
		const nextPlayers = state.players.map((p, i) =>
			i === meIdx
				? {
						...p,
						devCards: [
							...p.devCards,
							{ id: card, purchasedTurn: round },
						],
					}
				: p
		)
		nextState = {
			...state,
			devDeck: state.devDeck.slice(1),
			players: nextPlayers,
		}
		events.push({ kind: 'dev_card_bought', player: meIdx, free: true, at })
	} else {
		return err(400, 'invalid item')
	}

	// A free road or settlement can move Longest Road.
	const lr = recomputeLongestRoad(nextState)
	if (lr !== nextState.longestRoad) {
		events.push({ kind: 'longest_road_changed', player: lr, at })
		nextState = { ...nextState, longestRoad: lr }
	}

	const winner = findWinner(nextState)
	const nextPhase: Phase =
		winner !== null ? { kind: 'game_over' } : state.phase.resume
	const finalState: GameState = { ...nextState, phase: nextPhase }

	const stateUpdate: Record<string, unknown> = { phase: nextPhase }
	if (finalState.vertices !== state.vertices)
		stateUpdate.vertices = finalState.vertices
	if (finalState.edges !== state.edges) stateUpdate.edges = finalState.edges
	if (finalState.players !== state.players)
		stateUpdate.players = finalState.players
	if (finalState.devDeck !== state.devDeck)
		stateUpdate.dev_deck = finalState.devDeck
	if (finalState.longestRoad !== state.longestRoad)
		stateUpdate.longest_road = finalState.longestRoad

	if (winner !== null) {
		const resp = await commitActionWrite(
			admin,
			game,
			stateUpdate,
			[
				...events,
				{
					kind: 'game_complete',
					winner,
					at,
					vpCards: vpCardCountsByPlayer(finalState),
				},
			],
			winner,
			finalState
		)
		return resp ?? json({ ok: true })
	}

	const { error: stateErr } = await admin
		.from('game_states')
		.update(stateUpdate)
		.eq('game_id', game.id)
	if (stateErr) return err(500, 'could not update state')
	const { error: gameErr } = await admin
		.from('games')
		.update({ events: [...(game.events ?? []), ...events] })
		.eq('id', game.id)
	if (gameErr) return err(500, 'could not log event')
	return json({ ok: true })
}

async function handleCastMagic(
	admin: SupabaseClient,
	me: string,
	body: CastMagicBody
): Promise<Response> {
	const discard = normalizeHand(body.discard)
	if (!discard) return err(400, 'invalid discard hand')
	return commitLocalActions(admin, me, body.game_id, [
		{ action: 'cast_magic', target: Number(body.target), discard },
	])
}

async function handleSkipMagic(
	admin: SupabaseClient,
	me: string,
	body: SkipMagicBody
): Promise<Response> {
	return commitLocalActions(admin, me, body.game_id, [
		{ action: 'skip_magic' },
	])
}

async function handleVoluntaryDiscard(
	admin: SupabaseClient,
	me: string,
	body: VoluntaryDiscardBody
): Promise<Response> {
	const discard = normalizeHand(body.discard)
	if (!discard) return err(400, 'invalid discard hand')
	return commitLocalActions(admin, me, body.game_id, [
		{ action: 'voluntary_discard', discard },
	])
}

async function handlePlayDevCard(
	admin: SupabaseClient,
	me: string,
	body: PlayDevCardBody
): Promise<Response> {
	if (
		typeof body.id !== 'string' ||
		!DEV_CARD_IDS.includes(body.id as DevCardId)
	)
		return err(400, 'unknown dev card id')
	if (body.id !== 'monopoly') {
		// Every other card is a queueable play: one path, shared with `batch`.
		const action = parseLocalAction({
			action: 'play_dev_card',
			id: body.id,
			payload: body.payload,
		})
		if (!action) return err(400, `invalid ${body.id} play`)
		return commitLocalActions(admin, me, body.game_id, [action])
	}

	const loaded = await loadGame(admin, body.game_id)
	if (!loaded.ok) return loaded.response
	const { game, state } = loaded
	if (game.status !== 'active') return err(400, 'not active')
	const meIdx = currentPlayerIndex(game, state, me)
	if (meIdx === null) return err(403, 'not a participant')

	const started = startDevPlay(state, meIdx, 'monopoly')
	if ('error' in started) return err(400, started.error)

	const payload = body.payload as { resource?: unknown } | null
	const resource = payload ? parseResource(payload.resource) : null
	if (!resource) return err(400, 'invalid monopoly payload')
	// `limitMonopoly` caps what any single opponent loses; the total haul
	// across the table stays uncapped. A 2-player table is always uncapped.
	const perPlayerCap =
		effectiveMonopolyCap(
			!!state.config.limitMonopoly,
			started.players.length
		) ?? Infinity
	let stolen = 0
	let nextPlayers = started.players.map((p, i) => {
		if (i === meIdx) return p
		const take = Math.min(p.resources[resource], perPlayerCap)
		stolen += take
		return {
			...p,
			resources: {
				...p.resources,
				[resource]: p.resources[resource] - take,
			},
		}
	})
	nextPlayers = nextPlayers.map((p, i) =>
		i === meIdx
			? {
					...p,
					resources: {
						...p.resources,
						[resource]: p.resources[resource] + stolen,
					},
				}
			: p
	)
	const events: unknown[] = [
		{
			kind: 'dev_played',
			player: meIdx,
			id: 'monopoly',
			resource,
			total: stolen,
			at: new Date().toISOString(),
		},
	]
	const update: Record<string, unknown> = {
		players: nextPlayers,
		phase: started.resume,
	}
	const nextState: GameState = {
		...state,
		players: nextPlayers,
		phase: started.resume,
	}
	const winner = applyEndOfActionChecks(nextState, update, events, {
		recomputeRoads: false,
	})
	const commitErr = await commitActionWrite(
		admin,
		game,
		update,
		events,
		winner,
		nextState
	)
	if (commitErr) return commitErr

	return json({ ok: true })
}

serve(async (req) => {
	if (req.method === 'OPTIONS') {
		return new Response('ok', { headers: CORS_HEADERS })
	}
	if (req.method !== 'POST') return err(405, 'method not allowed')

	let body: Body
	try {
		body = (await req.json()) as Body
	} catch {
		return err(400, 'invalid body')
	}

	const admin = adminClient()

	// The cron sweep is the one action with no user behind it, so it is
	// authorized by the service-role key rather than a JWT — and parsed before
	// the usual auth for exactly that reason.
	if (body.action === 'run_timeouts') {
		if (!isServiceRoleCaller(req)) return err(401, 'not authenticated')
		return handleRunTimeouts(admin)
	}

	const me = await callerUserId(req)
	if (!me) return err(401, 'not authenticated')

	const gameId = 'game_id' in body ? body.game_id : null
	if (!gameId) return dispatch(admin, me, body)

	// `games.deadline_at` is maintained here rather than inside fifty
	// handlers. Backgrounded — nothing is waiting on it — but still under the
	// lease, since it read-modify-writes `timed_out`. See refreshDeadline.
	// Any move can hand the floor to a forfeited seat, so the autopilot runs
	// first, and the deadline is stamped for whoever it leaves on the clock.
	// The neutral actions never move the phase, so they need neither.
	const moves = !TIMEOUT_NEUTRAL_ACTIONS.has(body.action)
	const locked = await withGameLock(
		admin,
		gameId,
		moves
			? { waitMs: GAME_LOCK_WAIT_MS, ttlMs: AUTOPILOT_LOCK_TTL_MS }
			: { waitMs: GAME_LOCK_WAIT_MS },
		() => dispatch(admin, me, body),
		moves
			? async (res) => {
					if (!res.ok) return
					// Any committed move by anyone closes an open end-turn undo
					// window — except end_turn (which just opened one) and
					// undo_end_turn (which clears its own). The move-neutral
					// actions never reach this hook. Cleared before autopilot so a
					// forfeited seat's auto-end-turn can open its own window. See
					// `.claude/specs/end-turn-undo.md`.
					if (
						body.action !== 'end_turn' &&
						body.action !== 'undo_end_turn'
					)
						await clearEndTurnUndo(admin, gameId)
					// A pending turn batch survives only into the same seat's
					// next batch or end_turn — both of which write it themselves.
					// Anything between (a dev buy, a roll) isn't in it, and
					// restoring past that would revert it.
					if (body.action !== 'batch' && body.action !== 'end_turn')
						await clearEndTurnUndo(admin, gameId, 'turn_batch_undo')
					await runAutopilot(admin, gameId)
					await refreshDeadline(admin, gameId, me)
				}
			: undefined
	)
	// A 5xx, so the client's flush retries it like any transport failure.
	if (!locked.locked) return err(503, 'game busy, try again')
	return locked.result
})

// How long an action waits on another one in flight on the same game.
const GAME_LOCK_WAIT_MS = 5_000

// A honk is a complaint about the stall, not an escape from it, so it must not
// push the deadline out — the same reason `lastActivityAt` ignores honks. Chat
// isn't a move either, and nor is an avarice discard — it can land on anyone's
// turn, and must not clear the discarder's own timed-out flag. `clear_timeout`
// stamps its own deadline, and only when the caller is on the clock — the
// after-hook would hand whoever else is a fresh window.
const TIMEOUT_NEUTRAL_ACTIONS = new Set<string>([
	'honk',
	'send_message',
	'react_message',
	'voluntary_discard',
	// Legacy wire name for the same action.
	'avarice_discard',
	'clear_timeout',
])

function isServiceRoleCaller(req: Request): boolean {
	const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
	const token = (req.headers.get('Authorization') ?? '')
		.replace(/^Bearer\s+/i, '')
		.trim()
	return key.length > 0 && token === key
}

function dispatch(
	admin: SupabaseClient,
	me: string,
	body: Body
): Promise<Response> {
	switch (body.action) {
		case 'propose_game':
			return handleProposeGame(admin, me, body)
		case 'respond':
			return handleRespond(admin, me, body)
		case 'cancel_request':
			return handleCancelRequest(admin, me, body)
		case 'pick_bonus':
			return handlePickBonus(admin, me, body)
		case 'place_start':
			return handlePlaceStart(admin, me, body)
		case 'roll':
			return handleRoll(admin, me, body)
		case 'confirm_roll':
			return handleConfirmRoll(admin, me, body)
		case 'reroll_dice':
			return handleRerollDice(admin, me, body)
		case 'end_turn':
			return handleEndTurn(admin, me, body)
		case 'undo_end_turn':
			return handleUndoEndTurn(admin, me, body)
		case 'honk':
			return handleHonk(admin, me, body)
		case 'send_message':
			return handleSendMessage(admin, me, body)
		case 'react_message':
			return handleReactMessage(admin, me, body)
		case 'end_special_build':
			return handleEndSpecialBuild(admin, me, body)
		case 'build_road':
			return handleBuildRoad(admin, me, body)
		case 'build_settlement':
			return handleBuildSettlement(admin, me, body)
		case 'build_city':
			return handleBuildCity(admin, me, body)
		case 'discard':
			return handleDiscard(admin, me, body)
		case 'move_robber':
			return handleMoveRobber(admin, me, body)
		case 'steal':
			return handleSteal(admin, me, body)
		case 'propose_trade':
			return handleProposeTrade(admin, me, body)
		case 'accept_trade':
			return handleAcceptTrade(admin, me, body)
		case 'cancel_trade':
			return handleCancelTrade(admin, me, body)
		case 'reject_trade':
			return handleRejectTrade(admin, me, body)
		case 'confirm_trade':
			return handleConfirmTrade(admin, me, body)
		case 'bank_trade':
			return handleBankTrade(admin, me, body)
		case 'buy_dev_card':
			return handleBuyDevCard(admin, me, body)
		case 'play_dev_card':
			return handlePlayDevCard(admin, me, body)
		case 'set_specialist_resource':
			return handleSetSpecialistResource(admin, me, body)
		case 'buy_carpenter_vp':
			return handleBuyCarpenterVP(admin, me, body)
		case 'tap_knight':
			return handleTapKnight(admin, me, body)
		case 'build_super_city':
			return handleBuildSuperCity(admin, me, body)
		case 'liquidate':
			return handleLiquidate(admin, me, body)
		case 'place_explorer_road':
			return handlePlaceExplorerRoad(admin, me, body)
		case 'ritual_roll':
			return handleRitualRoll(admin, me, body)
		case 'shepherd_swap':
			return handleShepherdSwap(admin, me, body)
		case 'claim_curio':
			return handleClaimCurio(admin, me, body)
		case 'move_forger_token':
			return handleMoveForgerToken(admin, me, body)
		case 'pick_forger_target':
			return handlePickForgerTarget(admin, me, body)
		case 'confirm_scout_card':
			return handleConfirmScoutCard(admin, me, body)
		case 'build_fence':
			return handleBuildFence(admin, me, body)
		case 'set_haunt_spots':
			return handleSetHauntSpots(admin, me, body)
		case 'invest':
			return handleInvest(admin, me, body)
		case 'cast_magic':
			return handleCastMagic(admin, me, body)
		case 'skip_magic':
			return handleSkipMagic(admin, me, body)
		case 'declare_zealot':
			return handleDeclareZealot(admin, me, body)
		case 'monk_keep':
			return handleMonkKeep(admin, me, body)
		case 'slot_build_choice':
			return handleSlotBuildChoice(admin, me, body)
		case 'voluntary_discard':
		case 'avarice_discard':
			return handleVoluntaryDiscard(admin, me, body)
		case 'batch':
			return handleBatch(admin, me, body)
		case 'set_forfeit':
			return handleSetForfeit(admin, me, body)
		case 'set_end_vote':
			return handleSetEndVote(admin, me, body)
		case 'clear_timeout':
			return handleClearTimeout(admin, me, body)
		case 'delete_account':
			return handleDeleteAccount(admin, me)
		default:
			return Promise.resolve(err(400, 'unknown action'))
	}
}
