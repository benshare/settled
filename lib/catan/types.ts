import type {
	Edge,
	Hex,
	HexNumber,
	PortKind,
	Resource,
	Vertex,
	VertexBuilding,
} from './board'
// Type-only, so the cycle with `bonus.ts` (which imports this file) is erased
// at compile time and never exists at runtime.
import type { LiquidationTarget } from './bonus'
import type { BonusId, CurseId } from './bonuses'
import type { ColorId } from './colors'
import type { DevCardId } from './devCards'
import { isTimeoutOption, timeoutLabel, type TimeoutOption } from './timeout'

// `placedTurn` is the value of `GameState.round` at the moment a piece was
// placed; main-phase builds are stamped with the current round. Used by the
// accountant bonus to gate liquidation ("not the same turn it was bought").
// Initial-placement pieces are stamped SETUP_PLACED_TURN (-1), not 0: the
// first main turn is also round 0, so a 0 stamp read as "bought this turn"
// on seat 0's first turn. Rows from before the change still carry 0.
export const SETUP_PLACED_TURN = -1

// 'standard' = 19-hex board (2-4 players); 'expanded' = 30-hex 5-6 player
// extension board. Chosen automatically from player count, not user config.
export type Variant = 'standard' | 'expanded'

// The expanded board is used for 5-6 player games; 2-4 players use standard.
export function variantForPlayerCount(playerCount: number): Variant {
	return playerCount >= 5 ? 'expanded' : 'standard'
}

// How big the table is, for bonus / curse tuning. Deliberately separate from
// `Variant`: a card may want to read or behave differently at 2 players, where
// the board does not change. Derived from player count, never persisted — see
// `bonuses/sizes.ts` for the per-card overrides keyed by this.
export const GAME_SIZES = ['small', 'standard', 'expanded'] as const
export type GameSize = (typeof GAME_SIZES)[number]

// 'standard' (3-4) is the baseline every card's pool description is written
// against; 'small' is heads-up, 'expanded' is the 5-6 player table.
export function gameSizeFor(playerCount: number): GameSize {
	if (playerCount <= 2) return 'small'
	return playerCount >= 5 ? 'expanded' : 'standard'
}

// Max players supported (expanded board tops out at 6).
export const MAX_PLAYERS = 6

// How number tokens are placed on the board. 'spiral' lays the fixed high/low
// token sequence along a spiral path (like classic Catan, so 6s/8s spread out);
// 'random' shuffles the token bag onto the hexes with no spacing guarantees.
// Resource/desert placement is always random regardless.
export const NUMBER_LAYOUTS = ['spiral', 'random'] as const
export type NumberLayout = (typeof NUMBER_LAYOUTS)[number]

// Special build phase for 5-6 player games (standard Catan expansion rule):
// between one player's turn and the next, other players get a chance to
// build/buy (no rolling; bank/port trades only if `portTrades`). Configured by `GameConfig.extraBuild`.
// Only meaningful for games with >4 players — ignored on 2-4 player games.
//
// `buildPhases` = when the phase fires: 'every' turn (the expansion default),
// or only 'across' — after the turn of the player seated across from you
// (fewer, faster phases).
export const BUILD_PHASE_FREQUENCIES = ['every', 'across'] as const
export type BuildPhaseFrequency = (typeof BUILD_PHASE_FREQUENCIES)[number]

// How player-to-player trade offers resolve. 'automatic' (today's behaviour,
// the backfill default): an addressee's Accept executes the swap immediately.
// 'confirm': Accept only registers an acceptance; the proposer then confirms
// one of the acceptances to execute the swap.
export const TRADE_MODES = ['automatic', 'confirm'] as const
export type TradeMode = (typeof TRADE_MODES)[number]

// `enabled` is the top-level on/off. When enabled, `buildPhases` sets the
// cadence and `moreThanSeven` gates who may build: false = anyone in the phase
// may build; true = only players holding more than 7 cards (the discard
// threshold) — a "spend down before a 7" house rule. `portTrades` opens bank
// and port trades (never player trades) to the acting builder.
export type ExtraBuildConfig = {
	enabled: boolean
	buildPhases: BuildPhaseFrequency
	moreThanSeven: boolean
	portTrades: boolean
}

// Bounds on `GameConfig.bonusCount` / `curseCount`.
export const MIN_CARD_COUNT = 1
export const MAX_CARD_COUNT = 3

// Config arrives as unvalidated JSON on both the client and the edge function,
// so every read of a card count goes through this.
export function clampCardCount(raw: unknown, fallback: number): number {
	if (typeof raw !== 'number' || !Number.isInteger(raw)) return fallback
	return Math.max(MIN_CARD_COUNT, Math.min(MAX_CARD_COUNT, raw))
}

// Top-level game config. Serialized to JSONB on game_requests and
// game_states. New options get added here (and wired through the
// propose_game RPC + handleRespond in the edge function).
export type GameConfig = {
	bonuses: boolean
	// Which bonus sets are in the draw pool when `bonuses` is on. Only '1' is
	// live today; '2' and '3' are defined in the data but disabled in the UI.
	bonusSets: string[]
	// When true (the default), a player is never offered a bonus their curse
	// bans — see BANNED_BONUSES_BY_CURSE in lib/catan/bonuses/combos.ts. Only
	// meaningful while `bonuses` is on.
	bannedCombos: boolean
	// How many bonus / curse cards each player is dealt to choose between in
	// the select_bonus phase, 1..3. A count of 1 is no choice at all — that
	// card is simply assigned. When both are 1 the phase is skipped entirely
	// (see handleRespond in the edge function).
	bonusCount: number
	curseCount: number
	devCards: boolean
	numberLayout: NumberLayout
	// Whether the Honk nudge (ping a stalled player after the idle threshold)
	// is available in this game. See lib/catan/honk.ts.
	honk: boolean
	// When true, a roll of 7 during the first full go-around (every player's
	// opening turn, `round < playerCount`) does not activate the robber — no
	// discards, no move, no steal. The 7 is still rolled and nomads still
	// collect their desert d5; only the robber is held back.
	friendlyRobber: boolean
	// When true, Monopoly takes at most `monopolyCap(playerCount)` of the named
	// resource from any single opponent (the aggregate haul is uncapped).
	limitMonopoly: boolean
	// How player-to-player trades resolve. See TradeMode.
	tradeMode: TradeMode
	// Whether friends of any player may watch this game. The spectator RLS
	// policies read this field straight off `games.config`, so it is the
	// authority for access — see .claude/specs/spectating.md.
	spectators: boolean
	// See ExtraBuildConfig. Only affects games with >4 players; ignored
	// otherwise.
	extraBuild: ExtraBuildConfig
	// How long the game may sit idle before whoever is holding it up is skipped
	// (at 2 players, loses). Defaults to two days; `null` is no clock at all.
	// See lib/catan/timeout.ts.
	timeout: TimeoutOption | null
}

// System-shipped defaults for a standard game. Used as the reference when
// summarizing a game's options (e.g. "bonuses enabled" means this game
// differs from the global default). Mirrors the server-side default on
// `profiles.game_defaults`, kept in a flat GameConfig shape for consumers.
export const DEFAULT_CONFIG: GameConfig = {
	bonuses: false,
	bonusSets: ['1'],
	bannedCombos: true,
	bonusCount: 2,
	curseCount: 1,
	devCards: true,
	numberLayout: 'spiral',
	honk: true,
	friendlyRobber: false,
	limitMonopoly: false,
	tradeMode: 'automatic',
	spectators: true,
	extraBuild: {
		enabled: true,
		buildPhases: 'every',
		moreThanSeven: false,
		portTrades: false,
	},
	timeout: '2d',
}

// Whether a game needs the simultaneous `select_bonus` phase at all. With one
// card of each kind nobody has a decision to make, so the cards are assigned at
// creation and the game opens on initial placement instead.
export function needsBonusSelection(config: GameConfig): boolean {
	if (!config.bonuses) return false
	return config.bonusCount > 1 || config.curseCount > 1
}

// Defensive JSON reader. `raw` comes off `game_requests.config` /
// `games.config` as `Json`; any missing fields fall back to the
// global defaults so a partially-written row still renders sanely.
export function parseGameConfig(raw: unknown): GameConfig {
	if (!raw || typeof raw !== 'object') return DEFAULT_CONFIG
	const src = raw as Record<string, unknown>
	return {
		bonuses:
			typeof src.bonuses === 'boolean'
				? src.bonuses
				: DEFAULT_CONFIG.bonuses,
		bonusSets:
			Array.isArray(src.bonusSets) &&
			src.bonusSets.every((s) => typeof s === 'string')
				? (src.bonusSets as string[])
				: DEFAULT_CONFIG.bonusSets,
		bannedCombos:
			typeof src.bannedCombos === 'boolean'
				? src.bannedCombos
				: DEFAULT_CONFIG.bannedCombos,
		bonusCount: clampCardCount(src.bonusCount, DEFAULT_CONFIG.bonusCount),
		curseCount: clampCardCount(src.curseCount, DEFAULT_CONFIG.curseCount),
		devCards:
			typeof src.devCards === 'boolean'
				? src.devCards
				: DEFAULT_CONFIG.devCards,
		honk: typeof src.honk === 'boolean' ? src.honk : DEFAULT_CONFIG.honk,
		friendlyRobber:
			typeof src.friendlyRobber === 'boolean'
				? src.friendlyRobber
				: DEFAULT_CONFIG.friendlyRobber,
		limitMonopoly:
			typeof src.limitMonopoly === 'boolean'
				? src.limitMonopoly
				: DEFAULT_CONFIG.limitMonopoly,
		tradeMode:
			src.tradeMode === 'confirm' || src.tradeMode === 'automatic'
				? src.tradeMode
				: DEFAULT_CONFIG.tradeMode,
		// Every stored row carries the key — the migration that moved config
		// onto `games` pinned any that didn't to false, and the policies read
		// it as a plain boolean. This default is for configs built in memory
		// (a new game's form state), where watchable is the product default.
		spectators:
			typeof src.spectators === 'boolean'
				? src.spectators
				: DEFAULT_CONFIG.spectators,
		numberLayout:
			src.numberLayout === 'spiral' || src.numberLayout === 'random'
				? src.numberLayout
				: DEFAULT_CONFIG.numberLayout,
		extraBuild: parseExtraBuild(src.extraBuild, DEFAULT_CONFIG.extraBuild),
		// The one field that does NOT fall back to DEFAULT_CONFIG: a stored row
		// records the clock the game was actually played under, and the default
		// moving to '2d' must not retroactively rewrite that. Games in flight
		// when it moved were given the key by migration instead — see
		// 20260806120000_default_move_timeout.sql.
		timeout: isTimeoutOption(src.timeout) ? src.timeout : null,
	}
}

// Defensive reader for the nested extraBuild block. Missing/invalid fields fall
// back to `fallback` (the caller's default), so a partial row still parses.
export function parseExtraBuild(
	raw: unknown,
	fallback: ExtraBuildConfig
): ExtraBuildConfig {
	if (!raw || typeof raw !== 'object') return fallback
	const src = raw as Record<string, unknown>
	return {
		enabled:
			typeof src.enabled === 'boolean' ? src.enabled : fallback.enabled,
		buildPhases: BUILD_PHASE_FREQUENCIES.includes(
			src.buildPhases as BuildPhaseFrequency
		)
			? (src.buildPhases as BuildPhaseFrequency)
			: fallback.buildPhases,
		moreThanSeven:
			typeof src.moreThanSeven === 'boolean'
				? src.moreThanSeven
				: fallback.moreThanSeven,
		portTrades:
			typeof src.portTrades === 'boolean'
				? src.portTrades
				: fallback.portTrades,
	}
}

// Per-opponent ceiling on a Monopoly haul when `config.limitMonopoly` is on.
// Tighter at a bigger table, where more opponents already mean a bigger total.
export function monopolyCap(playerCount: number): number {
	return playerCount > 4 ? 2 : 3
}

// The per-opponent Monopoly ceiling actually in effect: null (uncapped) when
// the limit is off, and ALSO at a 2-player table — with one opponent, taking
// everything of the named resource is the whole point. Otherwise `monopolyCap`.
export function effectiveMonopolyCap(
	limitMonopoly: boolean,
	playerCount: number
): number | null {
	if (!limitMonopoly) return null
	if (playerCount <= 2) return null
	return monopolyCap(playerCount)
}

// Human-readable one-liner for a game's config relative to DEFAULT_CONFIG.
// Only non-default options get called out. Example outputs:
//   "3 player game"
//   "2 player game. Bonuses enabled"
//   "4 player game. Bonuses enabled (sets 1, 2). Dev cards disabled"
export function summarizeGameConfig(
	config: GameConfig,
	playerCount: number
): string {
	const parts: string[] = [`${playerCount} player game`]
	const nonDefaultSets =
		config.bonuses &&
		!sameStringSet(config.bonusSets, DEFAULT_CONFIG.bonusSets)
	if (config.bonuses !== DEFAULT_CONFIG.bonuses) {
		if (config.bonuses) {
			const suffix = nonDefaultSets
				? ` (sets ${[...config.bonusSets].sort().join(', ')})`
				: ''
			parts.push(`Bonuses enabled${suffix}`)
		} else {
			parts.push('Bonuses disabled')
		}
	} else if (nonDefaultSets) {
		parts.push(`Bonuses (sets ${[...config.bonusSets].sort().join(', ')})`)
	}
	if (config.bonuses && !config.bannedCombos) {
		parts.push('Curse pairings unrestricted')
	}
	if (config.bonuses && config.bonusCount !== DEFAULT_CONFIG.bonusCount) {
		parts.push(
			config.bonusCount === 1
				? 'One bonus card'
				: `${config.bonusCount} bonus cards`
		)
	}
	if (config.bonuses && config.curseCount !== DEFAULT_CONFIG.curseCount) {
		parts.push(`${config.curseCount} curse cards`)
	}
	if (config.devCards !== DEFAULT_CONFIG.devCards) {
		parts.push(config.devCards ? 'Dev cards enabled' : 'Dev cards disabled')
	}
	if (config.numberLayout !== DEFAULT_CONFIG.numberLayout) {
		parts.push(
			config.numberLayout === 'random'
				? 'Random numbers'
				: 'Spiral numbers'
		)
	}
	if (config.honk !== DEFAULT_CONFIG.honk) {
		parts.push(config.honk ? 'Honking enabled' : 'Honking disabled')
	}
	if (config.friendlyRobber !== DEFAULT_CONFIG.friendlyRobber) {
		parts.push(
			config.friendlyRobber ? 'Friendly robber' : 'Standard robber'
		)
	}
	if (config.limitMonopoly !== DEFAULT_CONFIG.limitMonopoly) {
		parts.push(
			config.limitMonopoly
				? `Monopoly capped (${monopolyCap(playerCount)} per player)`
				: 'Uncapped monopoly'
		)
	}
	if (config.tradeMode !== DEFAULT_CONFIG.tradeMode) {
		parts.push('Confirm trades')
	}
	if (config.spectators !== DEFAULT_CONFIG.spectators) {
		parts.push('Spectators disabled')
	}
	if (config.timeout !== DEFAULT_CONFIG.timeout) {
		parts.push(
			config.timeout === null
				? 'No move timeout'
				: `${timeoutLabel(config.timeout)} move timeout`
		)
	}
	// Extra build phases only apply to >4 player games, so only surface a
	// non-default value there.
	if (playerCount > 4) {
		const eb = config.extraBuild
		const def = DEFAULT_CONFIG.extraBuild
		if (!eb.enabled && def.enabled) {
			parts.push('Extra build phases off')
		} else if (eb.enabled) {
			const quals: string[] = []
			if (
				eb.buildPhases !== def.buildPhases &&
				eb.buildPhases === 'across'
			)
				quals.push('across')
			if (eb.moreThanSeven) quals.push('over 7 cards')
			if (eb.portTrades) quals.push('port trades')
			if (quals.length) parts.push(`Extra build (${quals.join(', ')})`)
		}
	}
	return parts.join('. ')
}

export function sameStringSet(
	a: readonly string[],
	b: readonly string[]
): boolean {
	if (a.length !== b.length) return false
	const as = new Set(a)
	for (const x of b) if (!as.has(x)) return false
	return true
}

export type HexData =
	{ resource: null } | { resource: Resource; number: HexNumber }

export type VertexState =
	| { occupied: false }
	| {
			occupied: true
			player: number
			building: VertexBuilding
			placedTurn: number
	  }

export type EdgeState =
	{ occupied: false } | { occupied: true; player: number; placedTurn: number }

export type ResourceHand = Record<Resource, number>

export type DevCardEntry = {
	id: DevCardId
	// Value of `state.round` at time of purchase. Playable once `state.round`
	// has advanced past this value — enforces "can't play on turn bought".
	purchasedTurn: number
}

export type PlayerState = {
	resources: ResourceHand
	// Kept bonus + dealt curse. Populated when the select_bonus phase ends;
	// absent on standard (non-bonuses) games.
	bonus?: BonusId
	curse?: CurseId
	// Dev-card hand (unplayed cards + VP). VP cards never leave the hand.
	devCards: DevCardEntry[]
	// Count per id, for Largest Army + stats. Incremented on play.
	devCardsPlayed: Partial<Record<DevCardId, number>>
	// Reset on end_turn for the outgoing active player.
	playedDevThisTurn: boolean
	// Sum of resource cards spent this turn on a traditional build (road,
	// settlement, city, dev-card buy). Used by the `age` curse (cap 6). Reset
	// to 0 on end_turn for the outgoing active player. Sparse — only written
	// for players actually affected.
	cardsSpentThisTurn?: number
	// Id of the last queued batch this seat committed. Transport metadata, not a
	// rule: it rides the same write as the batch so the client can tell its own
	// moves have reached the row, and makes a resent batch a no-op. See
	// `.claude/specs/queue-flush-and-persist.md`.
	lastBatchId?: string
	// Curse of Nomadism: roads bought with no legal spot left on the board.
	// They count toward the curse's requirement and nothing else (not supply,
	// not Longest Road). See `canBuildOffboardRoad`.
	offboardRoads?: number
	// --- Bonus-specific fields (sparse; only set when the owning bonus is
	// present on this player).
	//
	// `specialist`: the resource the player declared during post_placement.
	// Port bank trades with this resource on the give side get a −1 ratio
	// (floor of 2:1).
	specialistResource?: Resource
	// `gambler`: set to true once the player has used their one per-turn
	// reroll. Reset on end_turn.
	rerolledThisTurn?: boolean
	// Round in which the magician last cast. Only read where the bonus has a
	// cooldown, which no size declares today — kept stamped so re-adding one
	// costs nothing. A player's turns are exactly `playerCount` rounds apart,
	// so a cooldown blocks their next turn and not the one after.
	lastMagicRound?: number
	// `carpenter`: set to true when the player has already bought a Wood→VP
	// this turn. Reset on end_turn. Paired counter `carpenterVP` cumulative.
	boughtCarpenterVPThisTurn?: boolean
	carpenterVP?: number
	// `veteran`: number of played knights this player has already "tapped"
	// for the +2 resource effect. The knight stays counted in
	// devCardsPlayed.knight for Largest Army purposes.
	tappedKnights?: number
	// `ritualist`: set to true once the player has used their per-turn
	// `ritual_roll` choose-your-roll action. Reset on end_turn.
	ritualWasUsedThisTurn?: boolean
	// `shepherd`: set to true once the player has used their per-turn
	// shepherd swap (needs 4 sheep, costs 1). Reset on end_turn.
	shepherdUsedThisTurn?: boolean
	// `shepherd`: the pair declared by that swap, owed until the roll fully
	// resolves. The sheep leave the hand at declaration but the cards land
	// only once the turn reaches `main`, which is what keeps them out of
	// reach of a 7 (see `.claude/specs/shepherd-deferred-gain.md`).
	shepherdPending?: [Resource, Resource]
	// `curio_collector`: curio cards owed, accumulated across turns. Each 2/12
	// on which the collector gains ≥1 card adds `3 × (cards gained)` here; the
	// cards are picked once the collector's OWN next roll resolves (see
	// `.claude/specs/curio-collector-deferred-scaling.md`). Deliberately NOT
	// cleared on end_turn — it is designed to cross turns. Legacy hands with no
	// field read as 0.
	curioOwed?: number
	// `forger`: hex where the forger token currently sits. Seeded to the
	// robber's starting hex (the desert) when bonuses lock in, and moved by
	// the forger alone — nothing else on the board relocates it. Undefined
	// only in games dealt before the seeding existed, where readers fall
	// back to the robber's hex (`forgerTokenHex`).
	forgerToken?: Hex
	// `forger`: set to true once the player has moved the token this turn.
	// The move is compulsory — a forger cannot roll until it is true. Reset
	// on end_turn.
	forgerMovedThisTurn?: boolean
	// `forger`: copied cards owed, accumulated as other players (and the forger
	// themselves) gain from the token's hex. The cards are NOT taken at the
	// triggering roll — they land once the forger's OWN next roll resolves to
	// `main` (`applyForgerPayout`), so they reach the hand at the start of the
	// forger's turn, after the roll. When the forger's own roll triggered the
	// copy, that exit is the same resolution, so the cards arrive at once.
	// Deliberately crosses turns; legacy hands with no field read as empty.
	forgerOwed?: ResourceHand
	// `investor`: set-aside investment tokens keyed by resource. Each token
	// cost 3 of that resource and pays 1 back at the start of the player's
	// turn, with no cap on how many. Set-aside cards live here, NOT in
	// `resources`, so they're immune to steal and don't count toward the
	// 7-discard hand limit. Sparse — only written for investor players.
	investments?: Partial<Record<Resource, number>>
	// Admin testing flag, set by hand in the `game_states.players` row — never
	// written by the app. A dev player may name their own dice total on the
	// roll bar (see `DevRollPicker`); the edge function's `handleRoll` honours
	// a `total` override only for a seat carrying this.
	dev?: boolean
	// `haunt`: two vertices the player secretly picked at post_placement.
	// Soft-hidden — stored in shared state but never rendered for other
	// players (same model as opponents' hidden VP dev cards). Entries are
	// consumed as they resolve into `ghosts`.
	hauntSpots?: Vertex[]
	// TEMPORARY (revert once every game started before 2026-12-05 has ended):
	// set by hand on the haunt seat of games in flight when haunt switched to
	// "another player's build only", so those games keep the old any-builder
	// rule. Read only by resolveHauntGhosts.
	hauntLegacyAnyBuilder?: true
	// `haunt`: spawned ghosts. Kept off `vertices` so a ghost can share its
	// corner with a real building and never occupies anything — production,
	// steal, ports and pips read them via `producersAt`.
	ghosts?: Vertex[]
	// `zealot`: the parity declared at post_placement. Hexes whose number token
	// has this parity produce double for the zealot; the other parity produces
	// nothing. Applied in `gainsFromHex` via `zealotMultiplierFor`.
	zealotParity?: 'even' | 'odd'
	// `monk`: the no-purchase window is open — every production gain until the
	// monk's next roll also accrues a copy in `monkCopies`. At that roll's
	// resolution the monk keeps ⌈half⌉ of the copies and both fields clear.
	monkCollecting?: boolean
	monkCopies?: ResourceHand
	// `slot_jockey`: 7-counter. Each 7 at the table bumps it; at 3 the jockey is
	// owed a free build and it resets to 0. Public.
	slotCounter?: number
	// Set true by any purchase (build or dev-card buy) this turn; drives the
	// monk's no-purchase trigger. Reset on end_turn for the outgoing player.
	// Sparse.
	builtThisTurn?: boolean
}

// Per-player card hand during the select_bonus phase. `offered` and `curses`
// are the cards dealt to the player — `config.bonusCount` / `config.curseCount`
// of each, distinct within a hand. `chosen` and `chosenCurse` flip from null on
// commit, always together. A single-card kind is decided at deal time, so its
// `chosen*` may stay null (read through the helpers below).
export type SelectBonusHand = {
	offered: BonusId[]
	curses: CurseId[]
	chosen: BonusId | null
	chosenCurse: CurseId | null
	// Hands dealt before curse counts existed carried one `curse` and no
	// `curses` / `chosenCurse`. Never read directly — use `handCurses` /
	// `handChosenCurse`, which cover both shapes.
	curse?: CurseId
}

export function handCurses(hand: SelectBonusHand): CurseId[] {
	if (hand.curses?.length) return hand.curses
	return hand.curse ? [hand.curse] : []
}

// The curse this hand ends up carrying, or null while it's still an open
// choice. A one-card deal needs no pick, so it resolves immediately.
export function handChosenCurse(hand: SelectBonusHand): CurseId | null {
	if (hand.chosenCurse) return hand.chosenCurse
	const curses = handCurses(hand)
	return curses.length === 1 ? curses[0] : null
}

export type DieFace = 1 | 2 | 3 | 4 | 5 | 6
export type DiceRoll = { a: DieFace; b: DieFace }

export type TradeOffer = {
	id: string
	from: number
	// Empty means "all other players". Never contains `from`.
	to: number[]
	give: ResourceHand
	receive: ResourceHand
	createdAt: string
	// Indexes of addressed players who have rejected. Never contains `from`.
	// Older offers written before reject existed may omit this; readers should
	// default a missing array to `[]`.
	rejectedBy?: number[]
	// Indexes of addressed players who have accepted and are awaiting the
	// proposer's confirmation (confirm mode only — unused in automatic mode,
	// where Accept executes immediately). Never contains `from`; a player is in
	// at most one of acceptedBy / rejectedBy. Readers default a missing array
	// to `[]`.
	acceptedBy?: number[]
}

export type Port = { edge: Edge; kind: PortKind }

// Ratio + resource scoping chosen by the player for a single bank trade.
// '4:1' is the always-available default; '3:1' requires a generic port; the
// resource-scoped '2:1-*' variants require the matching specific port; '5:1'
// is the only option available to players under the `provinciality` curse.
export type BankKind =
	| '5:1'
	| '4:1'
	| '3:1'
	| '2:1-brick'
	| '2:1-wood'
	| '2:1-sheep'
	| '2:1-wheat'
	| '2:1-ore'

// Phase to return to after a sub-phase (discard → move_robber → steal,
// road_building) completes. A knight played during `roll` (pre-roll) resumes
// to `roll`; anything triggered from main (or the 7-roll chain) resumes to
// `main` with its open trades snapshot.
export type ResumePhase =
	{ kind: 'roll' } | { kind: 'main'; roll: DiceRoll; trades: TradeOffer[] }

export type Phase =
	// Bonus-game-only pre-placement phase. Each player is dealt two bonus
	// cards + one curse, picks one bonus to keep. Picks happen in parallel;
	// once every `hands[i].chosen` is non-null, the phase advances to
	// initial_placement and the kept bonus/curse snapshots onto PlayerState.
	| { kind: 'select_bonus'; hands: Record<number, SelectBonusHand> }
	// `settlement` is a whole turn: the settlement and its road are chosen on
	// the acting client and submitted together, so the step never names which
	// piece is being placed — that stage is local (see `placementStage` in
	// lib/game/gameScreenContext.tsx).
	//
	// The seat that places both settlements back-to-back submits all four
	// pieces — and its choice of which settlement counts as the second, which
	// rides on the order of the submitted pairs — in that same one turn.
	| { kind: 'initial_placement'; round: 1 | 2; step: 'settlement' }
	// Start-of-game bonus resolutions (specialist declaration, explorer free
	// roads, etc). Inserted between the final initial_placement road and
	// the first roll when any player has a bonus that requires an up-front
	// decision. `pending.specialist` lists indices owing a specialist
	// declaration; `pending.explorer` maps explorer player indices to the
	// number of free roads they still owe (3 → 0). Picks are parallel —
	// not turn-serialized. Phase advances to `roll` when every entry is
	// drained. Skipped entirely when no such bonus is in play.
	| {
			kind: 'post_placement'
			pending: {
				specialist: number[]
				explorer?: Partial<Record<number, number>>
				// `haunt` lists haunt player indices owing their two-spot
				// pick, draining in parallel with specialist/explorer.
				haunt?: number[]
				// `zealot` lists zealot player indices owing their even/odd
				// declaration, draining in parallel with the others.
				zealot?: number[]
			}
	  }
	// `roll` is the default pre-roll state. For gambler players, after the
	// initial roll the dice sit in `pending` while the player decides
	// between `confirm_roll` (apply distribution / 7-chain) and
	// `reroll_dice` (once per turn). Non-gambler players skip this
	// intermediate: their `roll` action distributes / enters 7-chain
	// atomically.
	// `altDice` is the gambler's second option at a 5-6 player table (see
	// `gamblerModeFor`): both rolls are thrown up front and `confirm_roll`
	// names which one counts. Absent everywhere else, where the gambler
	// instead rerolls the single pending pair.
	| { kind: 'roll'; pending?: { dice: DiceRoll; altDice?: DiceRoll } }
	| {
			kind: 'discard'
			resume: ResumePhase
			// Amount each player still owes. Entries are removed as players submit.
			pending: Partial<Record<number, number>>
			// True iff the chain was triggered by a 7-roll (vs a knight).
			// Used to trigger fortune_teller bonus rolls on resume.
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
	// Fires when a player pops `Play` on a Road Building card. Active player
	// places free roads one at a time; on completion we transition to
	// `resume`.
	| { kind: 'road_building'; resume: ResumePhase; remaining: 1 | 2 }
	// Open trade offers piggy-back on the main phase so we don't need a separate
	// top-level field (and a DB column). All belong to `currentTurn`, capped at
	// MAX_OPEN_TRADES, and the list is always cleared ([]) when leaving main.
	| { kind: 'main'; roll: DiceRoll; trades: TradeOffer[] }
	// Scout dev-card peek. After the buy commits, the buyer sees the top
	// up-to-2 cards and picks one. The other returns to the bottom of
	// the deck in their drawn order. `cards` is the drawn slice (top-most
	// first); `owner` is the buying player. `resume` also accepts a
	// `special_build` snapshot, since a scout may buy in their special-build
	// slot and must land back on the queue they came from.
	| {
			kind: 'scout_pick'
			resume: ResumePhase | { kind: 'special_build'; queue: number[] }
			owner: number
			cards: DevCardId[]
	  }
	// Curio collector's deferred pick. Opens on the collector's OWN turn once
	// their roll resolves to `main`, draining the `curioOwed` accumulated from
	// 2/12 rolls since their last pick. `owner` is the acting collector;
	// `count` is how many resources of their choice they take via `claim_curio`
	// (`3 × cards gained`, summed across the owed rolls). Single-seat: only the
	// active roller is ever owed a pick at this point.
	//
	// `resume` accepts any Phase (recursive) so a forger reaction on the same
	// roll can chain outside it: forger_pick(resume = curio_pick(resume =
	// main)). See `.claude/specs/curio-collector-deferred-scaling.md`.
	| {
			kind: 'curio_pick'
			resume: Phase
			owner: number
			count: number
	  }
	// Forger token-hex production. Each forger whose token's hex rolled AND
	// for whom two or more other players would gain from that hex is queued
	// here — a single eligible player is copied automatically, no prompt.
	// "Would gain" is robber-blind (`gainsFromHex`): the forger copies even
	// when the robber stops the hex paying out.
	// Each entry resolves serially (head of queue acts first). The acting
	// forger picks one candidate, gains a copy of that candidate's hex
	// gain, queue pops, and `resume` fires once empty.
	| {
			kind: 'forger_pick'
			resume: Phase
			queue: ForgerPickEntry[]
	  }
	// Magician post-roll window. Opens after the roller's own roll fully
	// resolves (distribution + any 7-chain) when the roller is a magician.
	// Fires before any curio/forger reactions (the magician is the active
	// player and its phantom production doesn't affect their inputs). The
	// magician either `cast_magic` (discard N+1 to also produce as if a
	// number N away from `roll` was rolled) or `skip_magic`, then `resume`.
	| {
			kind: 'magician_pick'
			resume: Phase
			roller: number
			roll: DiceRoll
			// The roller's own production from `roll`, held out of their hand
			// until they answer and paid out by both exits. It is not theirs
			// to discard while deciding. Absent on a phase written before the
			// field existed, and empty whenever the roll was a 7 (nothing
			// distributes). See `.claude/specs/magician-window-ui.md`.
			pendingGain?: ResourceHand
	  }
	// Special build phase (5-6 player games, `config.extraBuild`). Sits between
	// a player's `end_turn` and the next player's `roll`. `queue[0]` is the
	// acting builder (may build/buy/bank-trade only — no roll/robber/trade/dev
	// play); the rest are pending, in acting order. `end_special_build` pops the
	// head; when the queue empties the phase advances to `roll` for the
	// already-advanced `current_turn`. See lib/catan/CLAUDE.md.
	// Monk's deferred keep-pick. Opens when the monk's own roll resolves to
	// `main` with set-aside copies accrued (their no-purchase window ran from
	// last turn's end through this roll — the own roll is its last capture). The
	// monk keeps `keep` = ⌈half⌉ of `pool` via `monk_keep`, discarding the rest.
	| {
			kind: 'monk_pick'
			resume: Phase
			owner: number
			pool: ResourceHand
			keep: number
	  }
	// Slot jockey's free build. Opens the moment a 7 fully resolves when a slot
	// jockey's counter reached 3 (reset to 0 on open). `owner` builds one item of
	// their choice for free via `slot_build_choice`, then `resume`. Fires
	// regardless of whose turn the 7 fell on; nests when several triggered.
	| {
			kind: 'slot_build'
			resume: Phase
			owner: number
	  }
	| { kind: 'special_build'; queue: number[] }
	| { kind: 'game_over' }

export type ForgerPickEntry = {
	idx: number
	hex: Hex
	// `gainsByCandidate` maps candidate player index → resources THAT
	// candidate received (or would have, had the robber not been sitting
	// there) from `hex` on the original roll. The forger picks one
	// candidate and copies that hand into their own.
	gainsByCandidate: Record<number, ResourceHand>
}

// vertices / edges are Partial — a missing key means the default
// `{ occupied: false }`. Keeps storage for a fresh game tiny and avoids
// needing to pre-populate 54 + 72 empty entries at insert time.
export type GameState = {
	variant: Variant
	hexes: Record<Hex, HexData>
	vertices: Partial<Record<Vertex, VertexState>>
	edges: Partial<Record<Edge, EdgeState>>
	players: PlayerState[]
	phase: Phase
	// Seat holding the turn, or null when nobody does — the whole simultaneous
	// `select_bonus` phase. Beside `phase` because it is progress, not identity
	// (see `.claude/specs/current-turn-on-game-states.md`). **Not the answer to
	// "who is the game waiting on"** — that is `pendingSeats`.
	currentTurn: number | null
	robber: Hex
	// Optional so games created before ports existed still parse. New games
	// always seed 9 ports; readers should default a missing array to empty.
	ports?: Port[]
	// `fencer` bonus: fences, keyed by edge → owning player index. A fence is
	// deliberately NOT an entry in `edges`, which is what keeps it invisible to
	// Longest Road, road counts, and opponent road chaining. No other player
	// may build on a fenced edge; the owner overbuilds it with a road for 1
	// brick, which deletes the entry. Sparse — absent when no fencer plays.
	fenceTokens?: Partial<Record<Edge, number>>
	// `caravaner` bonus: pieces the caravaner built on top of another player's
	// piece (co-location). Kept OUT of `vertices` / `edges` so single-occupancy
	// and every other player's "who is here" read stay correct — only the
	// caravaner's own production / longest-road / VP / supply / ports / steal and
	// their own placement reachability consult these side-maps. Sparse — absent
	// when no caravaner plays. See `.claude/specs/catan-bonuses-set-4.md`.
	caravanVertices?: Partial<
		Record<
			Vertex,
			{ player: number; building: VertexBuilding; placedTurn: number }
		>
	>
	caravanEdges?: Partial<Record<Edge, { player: number; placedTurn: number }>>
	config: GameConfig
	// One color per seat, in seat order. Like `config` this is persisted on the
	// `games` row (`games.colors`) rather than on `game_states` — it is
	// immutable metadata written once at creation, resolved there from every
	// player's ranking. `gameContext.tsx` joins the two rows. Read it through
	// `seatColor` in `palette.ts` rather than indexing the palette by seat.
	colors: ColorId[]
	// Top = index 0. Edge function splices from the front on buy. `[]` when
	// config.devCards is off.
	devDeck: DevCardId[]
	// Player index holding Largest Army, or null. Recomputed after every
	// knight play; ties keep the existing holder.
	largestArmy: number | null
	// Player index holding Longest Road (≥ 5-edge trail, strict majority), or
	// null. Recomputed after every road build, Road Building card finalization,
	// and settlement build (an opponent's settlement can split a road). Ties
	// keep the existing holder; falling below threshold releases the bonus.
	longestRoad: number | null
	// Monotonic turn counter. Increments on each `end_turn`. Used to enforce
	// "can't play dev card on turn bought" (stamped on DevCardEntry.purchasedTurn).
	round: number
	// Snapshot the last `end_turn` left behind so the ending seat can take it
	// back until the next player acts — null when no window is open. Surfaced here
	// purely to drive the client's "Undo end turn" affordance; the rules layer
	// ignores it and the edge function owns writing, clearing and reversing it as
	// a plain column. See `.claude/specs/end-turn-undo.md`.
	endTurnUndo?: EndTurnUndo | null
}

// The reversal record written on `end_turn` (`game_states.end_turn_undo`).
// Mirror of the edge function's `EndTurnUndo`. The client only ever reads `by`;
// the rest is the server's reversal payload, carried on the broadcast row.
export type EndTurnUndo = {
	by: number
	prevPlayer: PlayerState
	prevPhase: Phase
	prevRound: number
	eventsLen: number
	// The turn's last batch, undone along with the end turn; the client
	// re-queues `actions`. The rest is server-only reversal payload.
	batch?: { round: number; actions: LocalAction[] }
}

// Actions the client holds in its **local queue** instead of sending when they
// are taken: they are folded onto the server row to produce the projected state
// every surface reads, and flushed as one `batch` at the next action that isn't
// one of them. Undo pops the last entry, so membership here is exactly "can be
// taken back".
//
// The rule for membership is unchanged and still the reason the list is short:
// solo and information-free. Rolling, buying a dev card, playing Monopoly, and
// anything involving another player are excluded — taking them reveals
// something, so unwinding them would leak it. The other dev plays qualify: a
// knight is undoable up to its robber move, which is the barrier.
//
// Mirrored in the edge function, where it is what `handleBatch` will accept.
// See `.claude/specs/local-action-queue.md`.
export const UNDOABLE_ACTIONS = [
	'build_road',
	'build_offboard_road',
	'build_settlement',
	'build_city',
	'build_super_city',
	'build_obelisk',
	'bank_trade',
	'liquidate',
	'invest',
	'buy_carpenter_vp',
	'tap_knight',
	'build_fence',
	'place_explorer_road',
	// The magician window is the one reaction-chain step that qualifies: the
	// phantom number is chosen, not drawn, so casting (or skipping) teaches the
	// magician nothing they didn't already know before they acted.
	'cast_magic',
	'skip_magic',
	// The only member with no turn gate: off-turn it is sent straight away
	// rather than queued (see gameScreenContext), but on the player's own turn
	// it is as solo and information-free as a bank trade. Shared by the avarice
	// and age curses; the legacy wire name `avarice_discard` is still parsed.
	'voluntary_discard',
	// Every card but Monopoly, whose haul reads opponents' hands — see
	// `QueueableDevCardId` and `.claude/specs/reversible-dev-cards.md`.
	'play_dev_card',
] as const

export type UndoableAction = (typeof UNDOABLE_ACTIONS)[number]

// One queued action, as the `batch` flush will send it: the wire body minus
// `game_id`, so nothing is re-derived at flush time and a retry resends bytes
// that already passed the client's own validation.
//
// Deliberately typed tighter than the edge function's `*Body` types (which take
// `unknown` for anything off the wire) — these are built by our own UI, and the
// server re-validates everything regardless.
export type LocalAction =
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
	| { action: 'liquidate'; target: LiquidationTarget }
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

export type QueueableDevCardId = 'knight' | 'road_building' | 'year_of_plenty'

// Compile-time proof that the queue covers exactly `UNDOABLE_ACTIONS` — adding
// one without a `LocalAction` arm (or the reverse) fails here rather than at
// runtime, where it would mean an action that silently never sends.
type _QueueCoversUndoable = UndoableAction extends LocalAction['action']
	? LocalAction['action'] extends UndoableAction
		? true
		: never
	: never
const _queueCoversUndoable: _QueueCoversUndoable = true
void _queueCoversUndoable

export const EMPTY_VERTEX: VertexState = { occupied: false }
export const EMPTY_EDGE: EdgeState = { occupied: false }

export function vertexStateOf(state: GameState, vertex: Vertex): VertexState {
	return state.vertices[vertex] ?? EMPTY_VERTEX
}

// Resources a producing building yields per adjacent hex: settlement 1, city 2,
// obelisk 2 (city-rate), super_city 3.
export function buildingBase(building: VertexBuilding): number {
	return building === 'super_city'
		? 3
		: building === 'city' || building === 'obelisk'
			? 2
			: 1
}

// Every producing piece on a corner: the real building first, then a caravaner's
// co-located building sharing the corner, then one base-1 entry per haunt ghost
// there. Anything that asks "whose building touches this hex/port" must go
// through this, or ghosts / caravan co-locations silently drop out — this single
// read backs production, power-pips, port access and steal candidates.
export function producersAt(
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

// Does `playerIdx` own a road on `edge` — their base road, or a caravaner
// co-located road (`caravanEdges`)? The caravan side-maps are only ever
// populated for the caravaner, so this folds safely for every player.
export function ownsRoadFor(
	state: Pick<GameState, 'edges' | 'caravanEdges'>,
	playerIdx: number,
	edge: Edge
): boolean {
	const es = state.edges[edge]
	if (es?.occupied && es.player === playerIdx) return true
	return state.caravanEdges?.[edge]?.player === playerIdx
}

// Does `playerIdx` own a vertex building here — base, or a caravaner co-located
// building (`caravanVertices`)?
export function ownsVertexFor(
	state: Pick<GameState, 'vertices' | 'caravanVertices'>,
	playerIdx: number,
	vertex: Vertex
): boolean {
	const vs = state.vertices[vertex]
	if (vs?.occupied && vs.player === playerIdx) return true
	return state.caravanVertices?.[vertex]?.player === playerIdx
}

export function edgeStateOf(state: GameState, edge: Edge): EdgeState {
	return state.edges[edge] ?? EMPTY_EDGE
}
