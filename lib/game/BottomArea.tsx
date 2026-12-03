// The bottom menu zone: whatever the local player acts with right now — the
// placement confirm, the roll/end-turn bar, the trade composer, and their own
// hand. A spectator gets none of it (which is why TopArea's status line has to
// cover every phase). Rendered inside the shell's sliding area, so this is
// content only — the background it slides against belongs to the frame (see
// `styles.bottomMenu` in `[id].tsx`).
//
// Also owns the pre-roll bonus modals its own bar opens: ritual and the
// shepherd swap. (The forger's token move is a board interaction, not a modal
// — see `ForgerMoveLayer`.)

import { hasLegalRoadPlacement } from '@/lib/catan/dev'
import { DevCardHand } from '@/lib/catan/DevCardHand'
import { DevRollPicker } from '@/lib/catan/DevRollPicker'
import {
	DiscardPanel,
	ObeliskDiscardPanel,
	VoluntaryDiscardPanel,
} from '@/lib/catan/DiscardPanel'
import { canShepherdSwap } from '@/lib/catan/bonus'
import type { Resource } from '@/lib/catan/board'
import { InvestmentTokens } from '@/lib/catan/InvestmentTokens'
import { KnightTapBar } from '@/lib/catan/KnightTapBar'
import { ResourceHand } from '@/lib/catan/ResourceHand'
import { ScoutBuyPanel } from '@/lib/catan/ScoutBuyPanel'
import {
	ShepherdSwapPicker,
	shepherdPendingLabel,
} from '@/lib/catan/ShepherdSwapPicker'
import { TradePanel } from '@/lib/catan/TradePanel'
import { effectiveMonopolyCap, type GameState } from '@/lib/catan/types'
import { Button } from '@/lib/modules/Button'
import type { Game, GameEvent } from '@/lib/stores/useGamesStore'
import type { Profile } from '@/lib/stores/useProfileStore'
import { colors, font, spacing } from '@/lib/theme'
import { StyleSheet, Text, View } from 'react-native'
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated'
import { useGameScreen, type PlacementStage } from './gameScreenContext'
import {
	DieFaceView,
	HonkButton,
	isWeb,
	sharedStyles,
	UndoButton,
} from './gameScreenShared'

const PANEL_IN = FadeIn.duration(160)
const PANEL_OUT = FadeOut.duration(120)

export function BottomArea() {
	const {
		game,
		gameState,
		meIdx,
		myHand,
		displayHand,
		myPlayer,
		isDev,
		devRollTotal,
		setDevRollTotal,
		profilesById,
		isSpectator,
		submitting,
		placementDraft,
		placementPairs,
		placementStage,
		canUndoPlacement,
		canConfirmPlacement,
		needsNomination,
		onUndoPlacement,
		inPlacement,
		isMyPlacementTurn,
		isMyActiveTurn,
		inMainLoop,
		inPostPlacement,
		postPlacementData,
		inGameOver,
		inBonusSelection,
		canUndo,
		tradePanelOpen,
		tradeBankOnly,
		setTradePanelOpen,
		openRitual,
		shepherdOpen,
		setShepherdOpen,
		forgerMustMove,
		onConfirm,
		onRoll,
		onEndTurn,
		onHonk,
		onProposeTrade,
		onBankTrade,
		onPlayDevCard,
		onTapKnight,
		onShepherdSwap,
		onDiscard,
		voluntaryDiscardOpen,
		setVoluntaryDiscardOpen,
		showVoluntaryDiscard,
		canVoluntaryDiscard,
		voluntaryDiscardCurseTitle,
		onVoluntaryDiscard,
		onVoluntaryDiscardPress,
		scoutBuyOpen,
		setScoutBuyOpen,
		submitBuyDevCard,
		obeliskPending,
		onBuildObelisk,
		onCancelObelisk,
		onUndo,
		canUndoEndTurn,
		onUndoEndTurn,
		pendingWin,
	} = useGameScreen()

	if (!game) return null

	// How many cards the viewer still owes on a 7. The discard is composed out
	// of the hand itself, so it takes the hand's place in this zone rather than
	// sitting in a bar of its own.
	const owedDiscard =
		gameState?.phase.kind === 'discard' && meIdx >= 0
			? (gameState.phase.pending[meIdx] ?? null)
			: null
	// Either discard composer, or the scout's dev-card payment, takes the
	// hand's place, and with it the rows that hang off the hand.
	const composingDiscard =
		owedDiscard !== null ||
		voluntaryDiscardOpen ||
		scoutBuyOpen ||
		obeliskPending !== null

	return (
		<>
			{inPlacement && isMyPlacementTurn && (
				<View style={sharedStyles.actionBar}>
					<View style={styles.placementRow}>
						{/* Takes back the last piece chosen. Nothing has been
						    sent yet, so this is local, not the server's undo. */}
						{canUndoPlacement && (
							<UndoButton
								submitting={submitting}
								onPress={onUndoPlacement}
							/>
						)}
						<Button
							style={styles.placementConfirm}
							onPress={onConfirm}
							disabled={!canConfirmPlacement}
							loading={submitting}
						>
							{confirmLabel(
								placementStage,
								placementPairs,
								placementDraft.length,
								needsNomination
							)}
						</Button>
					</View>
				</View>
			)}

			{/* A queued winning move projects to `game_over`, which the main
			    loop bar doesn't render — but it isn't sent yet, so the undo
			    and End turn still belong here. */}
			{pendingWin && !isSpectator && (
				<View style={sharedStyles.actionBar}>
					<View style={styles.actionRow}>
						{canUndo && (
							<UndoButton
								submitting={submitting}
								onPress={onUndo}
							/>
						)}
						<Button
							variant="muted"
							style={styles.actionFill}
							onPress={onEndTurn}
							loading={submitting}
						>
							End turn
						</Button>
					</View>
				</View>
			)}

			{inMainLoop &&
				!inGameOver &&
				!isSpectator &&
				gameState &&
				!tradePanelOpen && (
					<Animated.View entering={PANEL_IN} exiting={PANEL_OUT}>
						<MainLoopBar
							game={game}
							gameState={gameState}
							meIdx={meIdx}
							isMyTurn={isMyActiveTurn}
							profilesById={profilesById}
							submitting={submitting}
							onRoll={onRoll}
							onEndTurn={onEndTurn}
							onHonk={onHonk}
							onRitualPress={
								isMyActiveTurn &&
								gameState.phase.kind === 'roll' &&
								!gameState.phase.pending?.dice &&
								myPlayer?.bonus === 'ritualist' &&
								!myPlayer?.ritualWasUsedThisTurn
									? openRitual
									: undefined
							}
							onShepherdPress={
								isMyActiveTurn &&
								gameState.phase.kind === 'roll' &&
								!gameState.phase.pending?.dice &&
								myPlayer &&
								canShepherdSwap(myPlayer)
									? () => setShepherdOpen(true)
									: undefined
							}
							shepherdPending={
								isMyActiveTurn &&
								gameState.phase.kind === 'roll'
									? myPlayer?.shepherdPending
									: undefined
							}
							forgerMustMove={forgerMustMove}
							canUndo={canUndo}
							onUndo={onUndo}
							canUndoEndTurn={canUndoEndTurn}
							onUndoEndTurn={onUndoEndTurn}
							devRollTotal={isDev ? devRollTotal : undefined}
							onDevRollTotalChange={
								isDev ? setDevRollTotal : undefined
							}
						/>
					</Animated.View>
				)}

			{tradePanelOpen && myHand && gameState && (
				<Animated.View entering={PANEL_IN} exiting={PANEL_OUT}>
					<TradePanel
						meIdx={meIdx}
						myHand={myHand}
						state={gameState}
						playerOrder={game.player_order}
						profilesById={profilesById}
						submitting={submitting}
						onSend={onProposeTrade}
						onSendBank={onBankTrade}
						onCancel={() => setTradePanelOpen(false)}
						bankOnly={tradeBankOnly}
					/>
				</Animated.View>
			)}

			{/* post_placement has no MainLoopBar to hang the arrow off, so the
			    fencer's tokens and the explorer's roads get their own row. The
			    explorer's last road may already project past post_placement,
			    so the pending Confirm keeps the row too. */}
			{canUndo &&
				(inPostPlacement ||
					postPlacementData?.kind === 'explorer_confirm') && (
					<View style={styles.undoRow}>
						<UndoButton submitting={submitting} onPress={onUndo} />
					</View>
				)}

			{!inPlacement &&
				!inGameOver &&
				!inBonusSelection &&
				!tradePanelOpen &&
				gameState &&
				meIdx >= 0 &&
				gameState.players[meIdx] && (
					<Animated.View entering={PANEL_IN} exiting={PANEL_OUT}>
						{/* A discard is chosen by tapping the hand, so the
						    composer replaces it rather than stacking above it.
						    It reads the live hand — the cards it selects are
						    real, so a reveal animation must not hide one. */}
						{owedDiscard !== null ? (
							<DiscardPanel
								hand={gameState.players[meIdx].resources}
								required={owedDiscard}
								submitting={submitting}
								isShepherd={
									gameState.players[meIdx].bonus ===
									'shepherd'
								}
								onSubmit={onDiscard}
							/>
						) : voluntaryDiscardOpen ? (
							<VoluntaryDiscardPanel
								hand={gameState.players[meIdx].resources}
								curseTitle={voluntaryDiscardCurseTitle}
								submitting={submitting}
								onSubmit={onVoluntaryDiscard}
								onCancel={() => setVoluntaryDiscardOpen(false)}
							/>
						) : scoutBuyOpen ? (
							<ScoutBuyPanel
								hand={gameState.players[meIdx].resources}
								submitting={submitting}
								onSubmit={submitBuyDevCard}
								onCancel={() => setScoutBuyOpen(false)}
							/>
						) : obeliskPending ? (
							<ObeliskDiscardPanel
								hand={gameState.players[meIdx].resources}
								submitting={submitting}
								onSubmit={onBuildObelisk}
								onCancel={onCancelObelisk}
							/>
						) : (
							/* `displayHand`, not the live hand: a card a reveal
							   animation is still working up to stays hidden
							   until it lands. See gameScreenContext.tsx. */
							<ResourceHand
								hand={
									displayHand ??
									gameState.players[meIdx].resources
								}
							/>
						)}
						{!composingDiscard && gameState.config.devCards && (
							<DevCardHand
								entries={gameState.players[meIdx].devCards}
								round={gameState.round}
								myTurn={isMyActiveTurn}
								phaseKind={gameState.phase.kind}
								playedDevThisTurn={
									gameState.players[meIdx].playedDevThisTurn
								}
								rollPending={
									gameState.phase.kind === 'roll' &&
									!!gameState.phase.pending
								}
								canPlaceRoad={hasLegalRoadPlacement(
									gameState,
									meIdx
								)}
								monopolyPerPlayerCap={effectiveMonopolyCap(
									gameState.config.limitMonopoly,
									gameState.players.length
								)}
								onPlay={onPlayDevCard}
							/>
						)}
						{!composingDiscard &&
							myPlayer?.bonus === 'investor' && (
								<View style={styles.investRow}>
									<InvestmentTokens
										investments={myPlayer.investments}
									/>
								</View>
							)}
						{!composingDiscard && showVoluntaryDiscard && (
							<View style={styles.voluntaryDiscardRow}>
								<Button
									size="small"
									variant="secondary"
									onPress={onVoluntaryDiscardPress}
									disabled={
										!canVoluntaryDiscard || submitting
									}
								>
									Discard
								</Button>
							</View>
						)}
						{!composingDiscard && myPlayer?.bonus === 'veteran' && (
							<KnightTapBar
								untappedKnights={
									(myPlayer.devCardsPlayed.knight ?? 0) -
									(myPlayer.tappedKnights ?? 0)
								}
								enabled={
									isMyActiveTurn &&
									gameState.phase.kind === 'main'
								}
								onTap={onTapKnight}
							/>
						)}
					</Animated.View>
				)}

			{shepherdOpen && (
				<ShepherdSwapPicker
					submitting={submitting}
					onCancel={() => setShepherdOpen(false)}
					onConfirm={onShepherdSwap}
				/>
			)}
		</>
	)
}

function MainLoopBar({
	game,
	gameState,
	meIdx,
	isMyTurn,
	profilesById,
	submitting,
	onRoll,
	onEndTurn,
	onHonk,
	onRitualPress,
	onShepherdPress,
	shepherdPending,
	forgerMustMove,
	canUndo,
	onUndo,
	canUndoEndTurn,
	onUndoEndTurn,
	devRollTotal,
	onDevRollTotalChange,
}: {
	game: Game
	gameState: GameState
	meIdx: number
	isMyTurn: boolean
	profilesById: Record<string, Profile>
	submitting: boolean
	onRoll: () => void
	onEndTurn: () => void
	onHonk: () => void
	// Set-2 pre-roll affordances. Each is `undefined` when the bar should
	// not show the corresponding button (wrong player / wrong phase / cap
	// reached).
	onRitualPress?: () => void
	onShepherdPress?: () => void
	// Shepherd: the pair already declared this turn, owed until the roll
	// resolves. Shown in place of the button so the sheep don't just vanish.
	shepherdPending?: [Resource, Resource]
	// Forger: the token move is compulsory and gates the roll. There is no
	// button — the board pulses the valid hexes — so this only disables Roll
	// and retitles the status line.
	forgerMustMove?: boolean
	// Already narrowed to "my main-phase turn, on my own last action" by the
	// screen context — the bar only decides where the arrow sits.
	canUndo: boolean
	onUndo: () => void
	// The just-ended seat's take-back, surfaced as the same undo arrow (a
	// server round-trip, gated on the server snapshot). Mutually exclusive
	// with `canUndo` in practice — the ending seat has no queue.
	canUndoEndTurn: boolean
	onUndoEndTurn: () => void
	// Admin testing. `onDevRollTotalChange` is undefined for every normal
	// seat, which is what hides the force-roll picker.
	devRollTotal?: number | null
	onDevRollTotalChange?: (total: number | null) => void
}) {
	const phase = gameState.phase
	if (phase.kind !== 'roll' && phase.kind !== 'main') return null

	const currentIdx = gameState.currentTurn ?? 0
	const currentId = game.player_order[currentIdx]
	const currentName =
		meIdx === currentIdx
			? 'You'
			: (profilesById[currentId]?.username ?? 'Player')

	// Gambler pending-dice path: dice are shown but not yet applied. The
	// keep-or-reroll decision itself sits in the top zone's status area (see
	// `GamblerRollDecision`), so this bar only narrates it. Non-gambler rolls
	// skip this — dice go from roll → main atomically.
	const pendingDice =
		phase.kind === 'roll' ? (phase.pending?.dice ?? null) : null
	// Present only for the choose-of-two gambler: both pairs are already
	// thrown and the player keeps one.
	const altDice =
		phase.kind === 'roll' ? (phase.pending?.altDice ?? null) : null
	const committedDice = phase.kind === 'main' ? phase.roll : null
	const dice = pendingDice ?? committedDice
	const total = dice ? dice.a + dice.b : null
	const altTotal = altDice ? altDice.a + altDice.b : null

	let status: string
	if (pendingDice && altDice) {
		status = isMyTurn
			? `You rolled ${total} and ${altTotal} — keep one above`
			: `${currentName} is choosing between ${total} and ${altTotal}`
	} else if (pendingDice) {
		status = isMyTurn
			? `You rolled ${total} — keep it above`
			: `${currentName} rolled ${total}`
	} else if (phase.kind === 'roll') {
		status = !isMyTurn
			? `${currentName} to roll`
			: forgerMustMove
				? 'Move your forger token to an adjacent hex'
				: 'Your turn — roll the dice'
	} else {
		status = isMyTurn
			? `You rolled ${total}`
			: `${currentName} rolled ${total}`
	}

	const showBonusRow =
		!!onRitualPress || !!onShepherdPress || !!shepherdPending
	return (
		<View style={styles.mainLoopBar}>
			<View style={sharedStyles.mainLoopRow}>
				<View style={styles.diceSlot}>
					{dice && !altDice && (
						<View style={sharedStyles.diceRow}>
							<DieFaceView value={dice.a} tone="red" />
							<DieFaceView value={dice.b} tone="yellow" />
						</View>
					)}
				</View>
				<Text style={sharedStyles.mainLoopStatus} numberOfLines={2}>
					{status}
				</Text>
				{isMyTurn && phase.kind === 'roll' && !pendingDice && (
					<View style={styles.rollActions}>
						{onDevRollTotalChange && (
							<DevRollPicker
								value={devRollTotal ?? null}
								disabled={submitting}
								onChange={onDevRollTotalChange}
							/>
						)}
						<Button
							onPress={onRoll}
							loading={submitting}
							disabled={forgerMustMove}
						>
							Roll
						</Button>
					</View>
				)}
				{/* One arrow for both undos: the local queue take-back on your
				    own turn, and the just-ended seat's take-back of ending it
				    (a server round-trip) while the next player hasn't acted. */}
				{(canUndo || canUndoEndTurn) && (
					<UndoButton
						submitting={submitting}
						onPress={canUndoEndTurn ? onUndoEndTurn : onUndo}
					/>
				)}
				{isMyTurn && phase.kind === 'main' && (
					<Button
						variant="muted"
						onPress={onEndTurn}
						loading={submitting}
					>
						End turn
					</Button>
				)}
				{!isMyTurn && (
					<HonkButton
						events={(game.events ?? []) as GameEvent[]}
						phase={phase}
						meIdx={meIdx}
						currentTurn={currentIdx}
						enabled={gameState.config.honk !== false}
						submitting={submitting}
						onHonk={onHonk}
					/>
				)}
			</View>
			{showBonusRow && (
				<View style={styles.bonusRow}>
					{onRitualPress && (
						<Button
							variant="secondary"
							onPress={onRitualPress}
							disabled={submitting}
						>
							Ritual roll
						</Button>
					)}
					{onShepherdPress && (
						<Button
							variant="secondary"
							onPress={onShepherdPress}
							disabled={submitting}
						>
							Shepherd swap
						</Button>
					)}
					{shepherdPending && (
						<Text style={styles.shepherdPending}>
							{shepherdPendingLabel(shepherdPending)}
						</Text>
					)}
				</View>
			)}
		</View>
	)
}

// The placement bar's one button: an instruction until every piece is chosen,
// then the confirm. `pairs` is 2 only for the seat that places both
// settlements back-to-back, whose whole four-piece turn is one confirm.
function confirmLabel(
	stage: PlacementStage,
	pairs: 1 | 2,
	drafted: number,
	needsNomination: boolean
): string {
	switch (stage) {
		case 'settlement':
			return drafted === 1
				? 'Tap a spot to place your second settlement'
				: 'Tap a spot to place settlement'
		case 'road':
			return drafted === 2
				? 'Tap an edge to place your second road'
				: 'Tap an edge to place road'
		case 'ready':
			// The button is disabled until the nomination is made, so it names
			// what is owed rather than sitting there as an inert 'Confirm'.
			if (needsNomination) return 'Tap the settlement you placed second'
			return pairs === 2
				? 'Confirm both placements'
				: 'Confirm settlement and road'
		default:
			return 'Select a spot'
	}
}

const styles = StyleSheet.create({
	mainLoopBar: {
		paddingHorizontal: spacing.md,
		paddingTop: isWeb ? spacing.xs : spacing.sm,
		paddingBottom: isWeb ? spacing.xs : spacing.md,
		height: isWeb ? 60 : 76,
		justifyContent: 'center',
	},
	diceSlot: {
		width: 72,
		height: 32,
		justifyContent: 'center',
	},
	bonusRow: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		alignItems: 'center',
		gap: spacing.xs,
		marginTop: spacing.xs,
	},
	shepherdPending: {
		fontSize: font.sm,
		color: colors.textSecondary,
		fontWeight: '600',
	},
	rollActions: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: spacing.xs,
	},
	placementRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: spacing.sm,
	},
	placementConfirm: {
		flex: 1,
	},
	actionRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: spacing.sm,
	},
	actionFill: {
		flex: 1,
	},
	investRow: {
		paddingHorizontal: spacing.md,
		paddingBottom: spacing.xs,
	},
	voluntaryDiscardRow: {
		flexDirection: 'row',
		justifyContent: 'flex-end',
		paddingHorizontal: spacing.md,
		paddingBottom: spacing.xs,
	},
	undoRow: {
		flexDirection: 'row',
		justifyContent: 'flex-end',
		paddingHorizontal: spacing.md,
		paddingBottom: spacing.xs,
	},
})
