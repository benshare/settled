// The board and everything that floats over it. Rendered inside the shell's
// sliding area, so this is content only — the water background and its edge
// shadows are the fixed frame and stay put (see `styles.gameArea` in
// `[id].tsx`). The pane it sits in is `flex: 1`, which is what lets the
// floating panels position against the water's edges rather than their own
// content.
//
// Also owns the overlays whose choice is about the board: the minimizable
// pickers (scout / forger / magician / ritualist), the curio banner, the
// metropolitan cost picker a board tap opens, and the inline confirm bar.

import { ActionLog } from '@/lib/catan/ActionLog'
import { BoardLegend } from '@/lib/catan/BoardLegend'
import { BoardView } from '@/lib/catan/BoardView'
import type { BuildSelection } from '@/lib/catan/BuildLayer'
import { BonusSelection } from '@/lib/catan/BonusSelection'
import type { Vertex } from '@/lib/catan/board'
import { CurioPickBanner } from '@/lib/catan/CurioPickBanner'
import { ForgerPickOverlay } from '@/lib/catan/ForgerPickOverlay'
import { ChatButton } from '@/lib/catan/GameChat'
import { MagicianPickOverlay } from '@/lib/catan/MagicianPickOverlay'
import { MetropolitanCostPicker } from '@/lib/catan/MetropolitanCostPicker'
import { ritualCardCost } from '@/lib/catan/bonus'
import { RitualistPicker } from '@/lib/catan/RitualistPicker'
import {
	ExplorerStatusBanner,
	HauntStatusBanner,
	SpecialistDeclareBanner,
} from '@/lib/catan/PostPlacementOverlay'
import {
	MonkKeepBanner,
	SlotBuildBanner,
	ZealotDeclareBanner,
} from '@/lib/catan/Set4Banners'
import { setupSettlementOrdinals } from '@/lib/catan/placement'
import { distributeResources } from '@/lib/catan/roll'
import { ScoutPickOverlay } from '@/lib/catan/ScoutPickOverlay'
import { TimeoutBanner } from '@/lib/catan/TimeoutBanner'
import { TradeBanner } from '@/lib/catan/TradeBanner'
import { emptyHand } from '@/lib/catan/trade'
import { gameSizeFor, type ResourceHand } from '@/lib/catan/types'
import { StopWatchingButton, WatcherButton } from '@/lib/catan/Watchers'
import { ConfirmModal } from '@/lib/modules/ConfirmModal'
import { type GameEvent } from '@/lib/stores/useGamesStore'
import { parsePlayPrefs, useProfileStore } from '@/lib/stores/useProfileStore'
import { BUBBLE_SIZE } from '@/lib/modules/MinimizableSheet'
import { colors, font, radius, shadow, spacing, z } from '@/lib/theme'
import { useMemo } from 'react'
import {
	ActivityIndicator,
	Pressable,
	StyleSheet,
	Text,
	View,
} from 'react-native'
import { useGameScreen } from './gameScreenContext'
import { sharedStyles } from './gameScreenShared'

export function BoardArea({
	floatingButtonsBottom,
	active = true,
}: {
	// When set, the top-right utility buttons (legend / log / chat / watchers)
	// anchor this many px from the bottom of the board instead of the top — the
	// HUD moves the column above its dock. The classic screen leaves it
	// undefined and keeps them top-right.
	floatingButtonsBottom?: number
	// False for an off-screen HUD pane: the board + in-tree chrome still render
	// (they slide), but the board-blocking `Modal` pickers are suppressed so a
	// background game's picker can't portal over the game you're looking at.
	// Defaults true (classic and the active pane).
	active?: boolean
} = {}) {
	const {
		game,
		gameState,
		meIdx,
		seatColors,
		myHand,
		myPlayer,
		profilesById,
		isSpectator,
		submitting,
		canNominate,
		nominatedVertex,
		placementDraft,
		placementPairs,
		onPlacementSelect,
		inPlacement,
		isMyPlacementTurn,
		isCurrentPlayer,
		isMyActiveTurn,
		isMySpecialBuild,
		inRoadBuilding,
		inBonusSelection,
		postPlacementTool,
		postPlacementData,
		onConfirmExplorerRoads,
		hauntPicks,
		buildTool,
		tradePanelOpen,
		liveOffers,
		pendingConfirm,
		robberDraftHex,
		devBuyConfirmOpen,
		setDevBuyConfirmOpen,
		onConfirmDevCardBuy,
		offboardRoadConfirmOpen,
		setOffboardRoadConfirmOpen,
		onConfirmOffboardRoad,
		setPendingConfirm,
		runPendingConfirm,
		bonusSelectionData,
		promptMinimized,
		togglePromptMinimized,
		metroPending,
		setMetroPending,
		forgerMustMove,
		forgerTokenFrom,
		onBuildSpotSelect,
		onLiquidateSelect,
		onMoveForgerTokenRequest,
		onMoveRobberRequest,
		onStealRequest,
		onAcceptTrade,
		onConfirmTrade,
		onCancelTrade,
		onRejectTrade,
		onPickBonus,
		onConfirmScoutCard,
		onClaimCurio,
		onPickForgerTarget,
		onCastMagic,
		onSkipMagic,
		ritualOpen,
		setRitualOpen,
		onRitualRoll,
		myTimedOut,
		onClearTimeout,
		onConfirmMetropolitanCost,
		onSetSpecialistResource,
		onSetHauntSpots,
		onDeclareZealot,
		monkPick,
		onMonkKeep,
		slotBuild,
		slotBuildItem,
		onSlotBuildItem,
		onSlotBuildDevCard,
		onSlotBuildSpot,
	} = useGameScreen()

	// What every number in range would pay the viewer, for the magician
	// window's arc. Eleven `distributeResources` passes over the live board, so
	// the preview and the cast read the same robber and the same buildings.
	const magicianGains = useMemo(() => {
		if (
			!gameState ||
			gameState.phase.kind !== 'magician_pick' ||
			gameState.phase.roller !== meIdx
		) {
			return null
		}
		const out: Record<number, ResourceHand> = {}
		for (let total = 2; total <= 12; total++) {
			out[total] =
				distributeResources(gameState, total)[meIdx] ?? emptyHand()
		}
		return out
	}, [gameState, meIdx])

	// Placement-only by default; the viewer's `showPlacementNumbers` play pref
	// keeps them for the whole game.
	const keepOrdinals = parsePlayPrefs(
		useProfileStore((s) => s.profile?.play_prefs)
	).showPlacementNumbers
	const setupOrdinals = useMemo(
		() =>
			inPlacement || keepOrdinals
				? setupSettlementOrdinals((game?.events ?? []) as GameEvent[])
				: undefined,
		[inPlacement, keepOrdinals, game?.events]
	)

	const phase = gameState?.phase
	const showScoutPick = phase?.kind === 'scout_pick' && phase.owner === meIdx
	const showForgerPick =
		phase?.kind === 'forger_pick' &&
		phase.queue.length > 0 &&
		phase.queue[0].idx === meIdx
	const showMagicianPick =
		phase?.kind === 'magician_pick' && phase.roller === meIdx && !!myPlayer
	const showRitual = ritualOpen && !!myPlayer
	// A minimized picker's bubble takes the top slot of the classic top-right
	// stack, pushing the utility buttons down one. The HUD's stack sits at the
	// bottom and never meets it; the bonus pane hides the stack outright.
	const stackOffset =
		promptMinimized &&
		floatingButtonsBottom == null &&
		(showScoutPick || showForgerPick || showMagicianPick || showRitual)
			? STACK_SLOT
			: 0

	if (!game) return null

	return (
		<>
			{active &&
				gameState?.phase.kind === 'scout_pick' &&
				showScoutPick && (
					<ScoutPickOverlay
						minimized={promptMinimized}
						onToggleMinimized={togglePromptMinimized}
						cards={gameState.phase.cards}
						submitting={submitting}
						onConfirm={onConfirmScoutCard}
					/>
				)}

			{active &&
				gameState?.phase.kind === 'forger_pick' &&
				showForgerPick && (
					<ForgerPickOverlay
						minimized={promptMinimized}
						onToggleMinimized={togglePromptMinimized}
						hex={gameState.phase.queue[0].hex}
						gainsByCandidate={
							gameState.phase.queue[0].gainsByCandidate
						}
						seatColors={seatColors}
						playerNames={Object.fromEntries(
							game.player_order.map((uid, i) => [
								i,
								i === meIdx
									? 'You'
									: (profilesById[uid]?.username ??
										`Player ${i + 1}`),
							])
						)}
						submitting={submitting}
						onConfirm={onPickForgerTarget}
					/>
				)}

			{active &&
				gameState?.phase.kind === 'magician_pick' &&
				showMagicianPick &&
				myPlayer && (
					<MagicianPickOverlay
						minimized={promptMinimized}
						onToggleMinimized={togglePromptMinimized}
						hand={myPlayer.resources}
						actualTotal={
							gameState.phase.roll.a + gameState.phase.roll.b
						}
						rolledGain={gameState.phase.pendingGain ?? emptyHand()}
						gainsByTotal={magicianGains ?? {}}
						size={gameSizeFor(gameState.players.length)}
						submitting={submitting}
						onSkip={onSkipMagic}
						onCast={onCastMagic}
					/>
				)}

			{active && showRitual && gameState && myPlayer && (
				<RitualistPicker
					minimized={promptMinimized}
					onToggleMinimized={togglePromptMinimized}
					hand={myPlayer.resources}
					cardCost={ritualCardCost(gameState, meIdx)}
					submitting={submitting}
					onCancel={() => setRitualOpen(false)}
					onConfirm={onRitualRoll}
				/>
			)}

			{active && metroPending && myHand && (
				<MetropolitanCostPicker
					hand={myHand}
					titleKind={metroPending.kind}
					submitting={submitting}
					onCancel={() => setMetroPending(null)}
					onConfirm={onConfirmMetropolitanCost}
				/>
			)}

			{myTimedOut && (
				<TimeoutBanner
					submitting={submitting}
					onImBack={onClearTimeout}
				/>
			)}
			{liveOffers.length > 0 && !isSpectator && (
				<TradeBanner
					offers={liveOffers}
					meIdx={meIdx}
					seatColors={seatColors}
					myHand={myHand}
					players={gameState?.players ?? []}
					playerOrder={game.player_order}
					profilesById={profilesById}
					submitting={submitting}
					onAccept={onAcceptTrade}
					onConfirm={onConfirmTrade}
					onCancel={onCancelTrade}
					onReject={onRejectTrade}
				/>
			)}
			{/* In-tree, like the banners below, so it needs no `active` gate. */}
			{gameState?.phase.kind === 'curio_pick' &&
				gameState.phase.owner === meIdx && (
					<CurioPickBanner
						count={gameState.phase.count}
						submitting={submitting}
						onConfirm={onClaimCurio}
					/>
				)}
			{monkPick && (
				<MonkKeepBanner
					pool={monkPick.pool}
					keepCount={monkPick.keepCount}
					submitting={submitting}
					onConfirm={onMonkKeep}
				/>
			)}
			{slotBuild && (
				<SlotBuildBanner
					available={slotBuild.available}
					armed={slotBuildItem}
					submitting={submitting}
					onPickItem={onSlotBuildItem}
					onPickDevCard={onSlotBuildDevCard}
				/>
			)}
			{/* Persistent reminder that curio cards are owed — shown on and off
			    turn (it may bear on trading mid-round) until they're collected at
			    the start of the viewer's next turn. Hidden while the pick banner
			    above is up, which is that payout moment. */}
			{(myPlayer?.curioOwed ?? 0) > 0 &&
				gameState?.phase.kind !== 'curio_pick' && (
					<View style={styles.curioHint}>
						<Text style={styles.curioHintText}>
							{`Curio: collect ${myPlayer?.curioOwed} card${
								myPlayer?.curioOwed === 1 ? '' : 's'
							} at the start of your turn`}
						</Text>
					</View>
				)}
			{/* Post-placement bonus picks ride above the board like the trade
			    banner rather than blocking it. Specialists declare first; until
			    every one has, the explorer/haunt banners don't render at all —
			    `postPlacementData` holds that ordering. */}
			{postPlacementData?.kind === 'specialist' && (
				<SpecialistDeclareBanner
					waitingOn={postPlacementData.waitingOn}
					submitting={submitting}
					onConfirm={onSetSpecialistResource}
				/>
			)}
			{postPlacementData?.kind === 'zealot' && (
				<ZealotDeclareBanner
					waitingOn={postPlacementData.waitingOn}
					submitting={submitting}
					onConfirm={onDeclareZealot}
				/>
			)}
			{postPlacementData?.kind === 'explorer' && (
				<ExplorerStatusBanner
					remaining={postPlacementData.remaining}
					waitingOn={postPlacementData.waitingOn}
				/>
			)}
			{postPlacementData?.kind === 'explorer_confirm' && (
				<ExplorerStatusBanner
					remaining={0}
					waitingOn={postPlacementData.waitingOn}
					submitting={submitting}
					onConfirm={onConfirmExplorerRoads}
				/>
			)}
			{postPlacementData?.kind === 'haunt' && (
				<HauntStatusBanner
					picked={hauntPicks.length}
					waitingOn={postPlacementData.waitingOn}
					submitting={submitting}
					onConfirm={() => {
						if (hauntPicks.length === 2)
							onSetHauntSpots([hauntPicks[0], hauntPicks[1]])
					}}
				/>
			)}
			{postPlacementData?.kind === 'waiting' && (
				<ExplorerStatusBanner
					remaining={0}
					waitingOn={postPlacementData.waitingOn}
				/>
			)}
			{gameState ? (
				<BoardView
					state={gameState}
					viewerIdx={meIdx}
					setupOrdinals={setupOrdinals}
					interaction={
						inPlacement && isMyPlacementTurn
							? {
									meIdx,
									draft: placementDraft,
									pairsExpected: placementPairs,
									canNominate,
									nominated: nominatedVertex,
									onSelect: onPlacementSelect,
								}
							: undefined
					}
					build={
						// Slot jockey's free build: an armed piece turns the
						// board into a one-tap placer, sending the located
						// choice straight to the server (not the local queue).
						slotBuild && slotBuildItem
							? {
									meIdx,
									tool: slotBuildItem,
									onSelect: (sel: BuildSelection) => {
										if (sel.kind === 'road')
											onSlotBuildSpot('road', {
												edge: sel.edge,
											})
										else if (sel.kind === 'settlement')
											onSlotBuildSpot('settlement', {
												vertex: sel.vertex,
											})
										else if (sel.kind === 'city')
											onSlotBuildSpot('city', {
												vertex: sel.vertex,
											})
									},
								}
							: buildTool &&
								  buildTool !== 'liquidate' &&
								  (isMyActiveTurn || isMySpecialBuild) &&
								  !tradePanelOpen
								? {
										meIdx,
										tool: buildTool,
										onSelect: onBuildSpotSelect,
									}
								: inRoadBuilding && isCurrentPlayer
									? {
											meIdx,
											tool: 'road',
											onSelect: onBuildSpotSelect,
										}
									: postPlacementTool
										? {
												meIdx,
												tool: postPlacementTool,
												onSelect: onBuildSpotSelect,
												selected:
													postPlacementTool ===
													'haunt_spot'
														? (hauntPicks as Vertex[])
														: undefined,
											}
										: undefined
					}
					liquidate={
						buildTool === 'liquidate' &&
						isMyActiveTurn &&
						!tradePanelOpen
							? {
									// No confirm bar to preview against any
									// more — a tap liquidates, and the arrow
									// takes it back.
									meIdx,
									pending: null,
									onSelect: onLiquidateSelect,
								}
							: undefined
					}
					forgerMove={
						forgerMustMove && forgerTokenFrom
							? {
									meIdx,
									from: forgerTokenFrom,
									onMove: onMoveForgerTokenRequest,
								}
							: undefined
					}
					robber={
						isMyActiveTurn &&
						(gameState.phase.kind === 'move_robber' ||
							gameState.phase.kind === 'steal')
							? {
									meIdx,
									draftHex: robberDraftHex,
									onMoveRobber: onMoveRobberRequest,
									onSteal: onStealRequest,
								}
							: undefined
					}
				/>
			) : (
				<View style={styles.loadingFill}>
					<ActivityIndicator color={colors.brand} />
				</View>
			)}
			{gameState && (!inBonusSelection || isSpectator) && (
				<BoardLegend
					devCardsEnabled={!!gameState.config.devCards}
					anchorBottom={floatingButtonsBottom}
					topOffset={stackOffset}
				/>
			)}
			{gameState && (!inBonusSelection || isSpectator) && (
				<ActionLog
					events={(game.events ?? []) as GameEvent[]}
					playerOrder={game.player_order}
					profilesById={profilesById}
					meIdx={meIdx}
					seatColors={seatColors}
					anchorBottom={floatingButtonsBottom}
					topOffset={stackOffset}
				/>
			)}
			{gameState && (!inBonusSelection || isSpectator) && (
				<ChatButton
					anchorBottom={floatingButtonsBottom}
					topOffset={stackOffset}
				/>
			)}
			{gameState && (!inBonusSelection || isSpectator) && (
				<WatcherButton
					anchorBottom={floatingButtonsBottom}
					topOffset={stackOffset}
				/>
			)}
			{gameState && (!inBonusSelection || isSpectator) && (
				<StopWatchingButton
					anchorBottom={floatingButtonsBottom}
					topOffset={stackOffset}
				/>
			)}
			<ConfirmModal
				visible={devBuyConfirmOpen}
				title="Buy a development card?"
				confirmLabel="Buy"
				submitting={submitting}
				onConfirm={onConfirmDevCardBuy}
				onCancel={() => setDevBuyConfirmOpen(false)}
			/>
			<ConfirmModal
				visible={offboardRoadConfirmOpen}
				title="No room for a road"
				message="This will spend the resources of a road and count towards your nomadism road count, but it won't place a road on the board."
				confirmLabel="Build"
				onConfirm={onConfirmOffboardRoad}
				onCancel={() => setOffboardRoadConfirmOpen(false)}
			/>
			{pendingConfirm && (
				<ConfirmBar
					title={pendingConfirm.title}
					submitting={submitting}
					onConfirm={runPendingConfirm}
					onCancel={() => setPendingConfirm(null)}
				/>
			)}
			{bonusSelectionData && !isSpectator && (
				<View style={styles.bonusPaneFloat} pointerEvents="box-none">
					<BonusSelection
						hand={bonusSelectionData.myHand}
						seatColors={seatColors}
						waitingOn={bonusSelectionData.waitingOn}
						submitting={submitting}
						minimized={promptMinimized}
						onToggleMinimized={togglePromptMinimized}
						onPick={onPickBonus}
						playerOrder={game.player_order}
						meIdx={meIdx}
						profilesById={profilesById}
						phaseHands={bonusSelectionData.phaseHands}
					/>
				</View>
			)}
		</>
	)
}

function ConfirmBar({
	title,
	submitting,
	onConfirm,
	onCancel,
}: {
	title: string
	submitting: boolean
	onConfirm: () => void
	onCancel: () => void
}) {
	return (
		<View style={styles.confirmFloat}>
			<Text style={styles.confirmTitle}>{title}</Text>
			<View style={styles.confirmRow}>
				<Pressable
					onPress={onCancel}
					disabled={submitting}
					style={({ pressed }) => [
						styles.confirmBtn,
						styles.confirmCancel,
						pressed && !submitting && sharedStyles.pressed,
					]}
				>
					<Text style={styles.confirmCancelText}>Cancel</Text>
				</Pressable>
				<Pressable
					onPress={onConfirm}
					disabled={submitting}
					style={({ pressed }) => [
						styles.confirmBtn,
						styles.confirmOk,
						pressed && !submitting && sharedStyles.pressed,
					]}
				>
					<Text style={styles.confirmOkText}>
						{submitting ? '…' : 'Confirm'}
					</Text>
				</Pressable>
			</View>
		</View>
	)
}

// The utility stack's pitch: a 32px button plus its gap, same as the bubble.
const STACK_SLOT = BUBBLE_SIZE + spacing.xs

const styles = StyleSheet.create({
	loadingFill: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
	},
	bonusPaneFloat: {
		position: 'absolute',
		top: spacing.sm,
		left: spacing.sm,
		right: spacing.sm,
		bottom: spacing.sm,
		zIndex: z.panel,
	},
	curioHint: {
		marginHorizontal: spacing.md,
		marginBottom: spacing.xs,
		paddingHorizontal: spacing.sm,
		paddingVertical: spacing.xs,
		backgroundColor: colors.card,
		borderRadius: radius.sm,
		borderWidth: 1,
		borderColor: colors.border,
		alignSelf: 'center',
	},
	curioHintText: {
		fontSize: font.xs,
		fontWeight: '600',
		color: colors.textSecondary,
	},
	confirmFloat: {
		position: 'absolute',
		top: spacing.sm,
		right: spacing.sm,
		backgroundColor: colors.card,
		borderWidth: 1,
		borderColor: colors.border,
		borderRadius: radius.md,
		paddingHorizontal: spacing.sm,
		paddingVertical: spacing.xs,
		gap: spacing.xs,
		boxShadow: shadow.card,
		maxWidth: 220,
		// Shares the buttons' corner, so it has to win against them.
		zIndex: z.panel,
	},
	confirmTitle: {
		fontSize: font.sm,
		fontWeight: '600',
		color: colors.text,
	},
	confirmRow: {
		flexDirection: 'row',
		gap: spacing.xs,
	},
	confirmBtn: {
		paddingHorizontal: spacing.sm,
		paddingVertical: 4,
		borderRadius: radius.sm,
		borderWidth: 1,
	},
	confirmCancel: {
		borderColor: colors.border,
		backgroundColor: colors.white,
	},
	confirmCancelText: {
		fontSize: font.sm,
		color: colors.text,
	},
	confirmOk: {
		borderColor: colors.brand,
		backgroundColor: colors.brand,
	},
	confirmOkText: {
		fontSize: font.sm,
		fontWeight: '600',
		color: colors.white,
	},
})
