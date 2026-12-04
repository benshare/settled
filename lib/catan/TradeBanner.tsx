import { Ionicons } from '@expo/vector-icons'
import {
	ActivityIndicator,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	View,
} from 'react-native'
import Animated, { FadeInUp, FadeOutUp } from 'react-native-reanimated'
import type { Profile } from '../stores/useProfileStore'
import { colors, font, radius, shadow, spacing } from '../theme'
import { RESOURCES, type Resource } from './board'
import { resourceColor } from './palette'
import {
	acceptedByOf,
	canAfford,
	isOfferAddressedTo,
	isOfferRejectedByAll,
	rejectedByOf,
} from './trade'
import type { PlayerState, ResourceHand, TradeOffer } from './types'

const BANNER_IN = FadeInUp.duration(220)
const BANNER_OUT = FadeOutUp.duration(180)

const EMPTY_RESOURCES: ResourceHand = {
	brick: 0,
	wood: 0,
	sheep: 0,
	wheat: 0,
	ore: 0,
}

// One banner holding every open trade offer, shown at the top of the board.
// All open offers belong to one proposer (the turn-holder), so the proposer is
// named once, atop the first cell (not above the strip, so that cell's controls
// span name + swap rather than stacking under the name), and the offers scroll
// horizontally as a strip of cells, each with its own controls — the proposer's × to cancel, an addressee's
// Accept / Reject. `offers` arrives already ordered for the viewer (offers they
// can act on first); a player who rejected an offer no longer sees it.
//
// Confirm mode (config.tradeMode === 'confirm') rides the same cells: an
// addressee's Accept only registers into `offer.acceptedBy` (the server does not
// swap), so the proposer sees a row of accepter chips they tap to Confirm the
// swap with one of them. Every confirm-mode branch keys off `offer.acceptedBy`
// — empty in automatic mode (Accept executes immediately) — so no mode flag is
// needed. Per-offer callbacks take the offer id so each cell binds its own.
export function TradeBanner({
	offers,
	meIdx,
	myHand,
	players,
	playerOrder,
	profilesById,
	seatColors,
	submitting,
	onAccept,
	onConfirm,
	onCancel,
	onReject,
}: {
	offers: TradeOffer[]
	meIdx: number
	myHand: ResourceHand | null
	// Player resources, for gating each accepter's Confirm on affordability.
	players: PlayerState[]
	playerOrder: string[]
	profilesById: Record<string, Profile>
	// Each seat's color, in seat order. Resolved once in `gameContext`
	// (`useGame().seatColors`) so this can't disagree with the board.
	seatColors: readonly string[]
	submitting: boolean
	onAccept: (offerId: string) => void
	// Confirm mode: proposer executes the swap with `accepterIdx`.
	onConfirm: (offerId: string, accepterIdx: number) => void
	onCancel: (offerId: string) => void
	onReject: (offerId: string) => void
}) {
	const first = offers[0]
	if (!first) return null

	// Every open offer shares one proposer (only the turn-holder proposes).
	const fromIdx = first.from
	const fromColor = seatColors[fromIdx] ?? colors.textMuted
	const fromProfile = profilesById[playerOrder[fromIdx]]
	const fromName =
		meIdx === fromIdx ? 'You' : (fromProfile?.username ?? 'Player')
	const multiple = offers.length > 1

	return (
		<Animated.View
			entering={BANNER_IN}
			exiting={BANNER_OUT}
			style={[styles.banner, { borderLeftColor: fromColor }]}
		>
			<ScrollView
				horizontal
				showsHorizontalScrollIndicator={multiple}
				scrollEnabled={multiple}
				contentContainerStyle={styles.strip}
			>
				{offers.map((offer, i) => (
					<View key={offer.id} style={styles.cellWrap}>
						{i > 0 && <View style={styles.divider} />}
						<TradeCell
							proposerName={i === 0 ? fromName : undefined}
							offer={offer}
							meIdx={meIdx}
							myHand={myHand}
							players={players}
							playerOrder={playerOrder}
							profilesById={profilesById}
							seatColors={seatColors}
							submitting={submitting}
							onAccept={() => onAccept(offer.id)}
							onConfirm={(idx) => onConfirm(offer.id, idx)}
							onCancel={() => onCancel(offer.id)}
							onReject={() => onReject(offer.id)}
						/>
					</View>
				))}
			</ScrollView>
		</Animated.View>
	)
}

// One offer within the strip: the swap (plus any accepter/rejection lines), with
// its controls to the right — the proposer's ×, or an addressee's Accept over
// Reject, sized so the stack fits within the name + swap height and never makes
// the banner taller. The cell sizes to its
// content; the strip scrolls when the offers overflow.
function TradeCell({
	proposerName,
	offer,
	meIdx,
	myHand,
	players,
	playerOrder,
	profilesById,
	seatColors,
	submitting,
	onAccept,
	onConfirm,
	onCancel,
	onReject,
}: {
	proposerName?: string
	offer: TradeOffer
	meIdx: number
	myHand: ResourceHand | null
	players: PlayerState[]
	playerOrder: string[]
	profilesById: Record<string, Profile>
	seatColors: readonly string[]
	submitting: boolean
	onAccept: () => void
	onConfirm: (accepterIdx: number) => void
	onCancel: () => void
	onReject: () => void
}) {
	const playerCount = playerOrder.length
	const amProposer = meIdx === offer.from
	const amAddressed = !amProposer && isOfferAddressedTo(offer, meIdx)
	const rejected = rejectedByOf(offer)
	const accepted = acceptedByOf(offer)
	const allRejected = isOfferRejectedByAll(offer, playerCount)
	// I've accepted and am awaiting the proposer's confirmation (confirm mode).
	const amWaiting = amAddressed && accepted.includes(meIdx)

	const canAccept =
		amAddressed && !!myHand && canAfford(myHand, offer.receive)

	const rejectedNames =
		amProposer && rejected.length > 0
			? rejected
					.map(
						(idx) =>
							profilesById[playerOrder[idx]]?.username ?? 'Player'
					)
					.join(', ')
			: ''

	// Confirm mode: the proposer gets a tappable chip per accepter, disabled if
	// that accepter can no longer afford the receive side (hands shift between
	// accept and confirm — the server re-checks too).
	const showAccepters = amProposer && !allRejected && accepted.length > 0

	return (
		<View style={styles.cell}>
			<View style={styles.cellContent}>
				{proposerName !== undefined && (
					<Text style={styles.proposer} numberOfLines={1}>
						{proposerName}
					</Text>
				)}
				{allRejected ? (
					<Text style={styles.terminal} numberOfLines={1}>
						Rejected by everyone
					</Text>
				) : (
					<View style={styles.swapRow}>
						<HandChips hand={offer.give} label="Selling" />
						<Ionicons
							name="swap-horizontal"
							size={16}
							color={colors.textSecondary}
							style={styles.swapIcon}
						/>
						<HandChips hand={offer.receive} label="Buying" />
					</View>
				)}

				{showAccepters && (
					<View style={styles.acceptersWrap}>
						<Text style={styles.acceptersLabel} numberOfLines={1}>
							Confirm with
						</Text>
						<View style={styles.acceptersRow}>
							{accepted.map((idx) => {
								const name =
									profilesById[playerOrder[idx]]?.username ??
									`P${idx + 1}`
								const color =
									seatColors[idx] ?? colors.textMuted
								const affordable = canAfford(
									players[idx]?.resources ?? EMPTY_RESOURCES,
									offer.receive
								)
								return (
									<Pressable
										key={idx}
										onPress={() => onConfirm(idx)}
										disabled={submitting || !affordable}
										style={({ pressed }) => [
											styles.confirmChip,
											{ borderColor: color },
											(submitting || !affordable) &&
												styles.confirmChipDisabled,
											pressed && styles.pressed,
										]}
									>
										<Ionicons
											name="checkmark"
											size={13}
											color={colors.text}
										/>
										<Text
											style={styles.confirmChipText}
											numberOfLines={1}
										>
											{name}
										</Text>
									</Pressable>
								)
							})}
						</View>
					</View>
				)}

				{amProposer && !allRejected && rejectedNames.length > 0 && (
					<Text style={styles.rejectedLine} numberOfLines={1}>
						Rejected by {rejectedNames}
					</Text>
				)}
			</View>

			{amAddressed && (
				<View style={styles.actions}>
					{amWaiting ? (
						<Text style={styles.waiting} numberOfLines={1}>
							Waiting…
						</Text>
					) : (
						<ActionPill
							label="Accept"
							primary
							onPress={onAccept}
							disabled={!canAccept || submitting}
							loading={submitting}
						/>
					)}
					<ActionPill
						label={amWaiting ? 'Withdraw' : 'Reject'}
						onPress={onReject}
						disabled={submitting}
					/>
				</View>
			)}

			{amProposer && (
				<Pressable
					onPress={onCancel}
					disabled={submitting}
					style={({ pressed }) => [
						styles.cancelBtn,
						pressed && styles.pressed,
					]}
					hitSlop={10}
				>
					<Ionicons name="close" size={11} color={colors.text} />
				</Pressable>
			)}
		</View>
	)
}

// The shared `Button` has no size this dense, so the cell's Accept / Reject are
// their own pills; `hitSlop` restores a comfortable tap target.
function ActionPill({
	label,
	primary = false,
	onPress,
	disabled,
	loading = false,
}: {
	label: string
	primary?: boolean
	onPress: () => void
	disabled: boolean
	loading?: boolean
}) {
	const fg = primary ? colors.white : colors.text
	return (
		<Pressable
			onPress={onPress}
			disabled={disabled}
			hitSlop={{ left: 6, right: 6 }}
			style={({ pressed }) => [
				styles.pill,
				primary ? styles.pillPrimary : styles.pillSecondary,
				disabled && styles.pillDisabled,
				pressed && styles.pressed,
			]}
		>
			{loading ? (
				<ActivityIndicator size="small" color={fg} />
			) : (
				<Text
					style={[styles.pillText, { color: fg }]}
					numberOfLines={1}
				>
					{label}
				</Text>
			)}
		</Pressable>
	)
}

function HandChips({ hand, label }: { hand: ResourceHand; label: string }) {
	const shown = RESOURCES.filter((r) => hand[r] > 0)
	if (shown.length === 0) return null
	return (
		<View style={styles.chipStack}>
			<Text style={styles.chipLabel} numberOfLines={1}>
				{label}
			</Text>
			<View style={styles.chipGroup}>
				{shown.map((r) => (
					<View
						key={r}
						style={[
							styles.chip,
							{ backgroundColor: resourceColor[r] },
						]}
					>
						<Text style={styles.chipText}>
							{hand[r]} {SHORT[r]}
						</Text>
					</View>
				))}
			</View>
		</View>
	)
}

const SHORT: Record<Resource, string> = {
	wood: 'Wd',
	wheat: 'Wh',
	sheep: 'Sh',
	brick: 'Br',
	ore: 'Or',
}

const styles = StyleSheet.create({
	banner: {
		marginHorizontal: spacing.md,
		marginTop: spacing.sm,
		padding: spacing.sm,
		backgroundColor: colors.background,
		borderRadius: radius.md,
		borderWidth: 1,
		borderColor: colors.border,
		borderLeftWidth: 4,
		boxShadow: shadow.raised,
	},
	proposer: {
		fontSize: font.sm,
		fontWeight: '700',
		color: colors.text,
	},
	strip: {
		flexDirection: 'row',
		alignItems: 'flex-start',
	},
	cellWrap: {
		flexDirection: 'row',
		alignItems: 'stretch',
	},
	// A hairline between adjacent offers, so the strip still reads as one banner.
	divider: {
		width: StyleSheet.hairlineWidth,
		alignSelf: 'stretch',
		backgroundColor: colors.border,
		marginHorizontal: spacing.sm,
	},
	cell: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: spacing.sm,
	},
	cellContent: {
		gap: 4,
	},
	swapRow: {
		flexDirection: 'row',
		alignItems: 'flex-end',
		gap: spacing.xs,
	},
	// Nudged up so the arrow reads as centered against the chip row rather
	// than sitting on its baseline.
	swapIcon: {
		marginBottom: 1,
	},
	chipStack: {
		gap: 1,
	},
	chipLabel: {
		fontSize: 9,
		fontWeight: '700',
		color: colors.textSecondary,
		textTransform: 'uppercase',
		letterSpacing: 0.3,
	},
	chipGroup: {
		flexDirection: 'row',
		gap: 4,
	},
	chip: {
		borderRadius: radius.sm,
		paddingHorizontal: 6,
		paddingVertical: 2,
	},
	chipText: {
		fontSize: 11,
		fontWeight: '700',
		color: '#1A1A1A',
	},
	rejectedLine: {
		fontSize: font.xs,
		color: colors.textSecondary,
	},
	acceptersWrap: {
		gap: 4,
	},
	acceptersLabel: {
		fontSize: font.xs,
		fontWeight: '700',
		color: colors.textSecondary,
		textTransform: 'uppercase',
		letterSpacing: 0.3,
	},
	acceptersRow: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: spacing.xs,
	},
	confirmChip: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 3,
		paddingHorizontal: spacing.sm,
		paddingVertical: 4,
		borderRadius: radius.full,
		borderWidth: 2,
		backgroundColor: colors.white,
	},
	confirmChipDisabled: {
		opacity: 0.4,
	},
	confirmChipText: {
		fontSize: font.sm,
		fontWeight: '700',
		color: colors.text,
	},
	waiting: {
		fontSize: font.sm,
		fontWeight: '600',
		color: colors.textSecondary,
		textAlign: 'center',
	},
	terminal: {
		fontSize: font.sm,
		fontWeight: '600',
		color: colors.textSecondary,
	},
	// The proposer's per-offer cancel — a small icon-only × to the right of the
	// trade. Kept compact; `hitSlop` gives it a comfortable tap target.
	cancelBtn: {
		width: 18,
		height: 18,
		borderRadius: radius.full,
		alignItems: 'center',
		justifyContent: 'center',
		backgroundColor: colors.white,
		borderWidth: 1,
		borderColor: colors.border,
	},
	actions: {
		gap: 4,
		alignItems: 'stretch',
	},
	pill: {
		height: 22,
		paddingHorizontal: spacing.sm,
		borderRadius: radius.sm,
		alignItems: 'center',
		justifyContent: 'center',
	},
	pillPrimary: {
		backgroundColor: colors.brand,
	},
	pillSecondary: {
		backgroundColor: colors.card,
		borderWidth: 1,
		borderColor: colors.border,
	},
	pillDisabled: {
		opacity: 0.4,
	},
	pillText: {
		fontSize: 12,
		fontWeight: '600',
	},
	pressed: {
		opacity: 0.7,
	},
})
