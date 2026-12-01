// Viewer's dev-card hand. Compact row of grouped tiles rendered in the main
// HUD, beside ResourceHand. A playable Knight or Road Building tile dispatches
// straight to board placement (no sheet); any other tile opens a play sheet
// with the card's description, where Play dispatches (an unplayable Knight or
// Road Building) or opens the resource picker (Monopoly, Year of Plenty).
// VP cards are shown for information only — they're not playable.

import { Ionicons } from '@expo/vector-icons'
import { useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { Modal } from '../modules/Modal'
import { colors, font, radius, spacing } from '../theme'
import { DEV_CARD_POOL, devCardById, type DevCardId } from './devCards'
import { MonopolyPicker } from './MonopolyPicker'
import type { DevCardEntry } from './types'
import { YearOfPlentyPicker } from './YearOfPlentyPicker'
import type { Resource } from './board'

type GroupKey = DevCardId

type Group = {
	id: GroupKey
	count: number
	// Youngest entry in the stack — used to decide if any card in the stack
	// is playable this turn.
	oldestPurchasedTurn: number
}

function groupHand(entries: DevCardEntry[]): Group[] {
	const map = new Map<GroupKey, Group>()
	for (const e of entries) {
		const prev = map.get(e.id)
		if (prev) {
			prev.count += 1
			prev.oldestPurchasedTurn = Math.min(
				prev.oldestPurchasedTurn,
				e.purchasedTurn
			)
		} else {
			map.set(e.id, {
				id: e.id,
				count: 1,
				oldestPurchasedTurn: e.purchasedTurn,
			})
		}
	}
	// Order matches DEV_CARD_POOL so the UI is stable.
	return DEV_CARD_POOL.map((c) => map.get(c.id)).filter(
		(g): g is Group => g !== undefined
	)
}

export type DevPlayPayload =
	| { id: 'knight' | 'road_building' }
	| { id: 'year_of_plenty'; r1: Resource; r2: Resource }
	| { id: 'monopoly'; resource: Resource }

export function DevCardHand({
	entries,
	round,
	myTurn,
	phaseKind,
	playedDevThisTurn,
	rollPending,
	canPlaceRoad,
	monopolyPerPlayerCap,
	onPlay,
}: {
	entries: DevCardEntry[]
	round: number
	myTurn: boolean
	phaseKind: string
	playedDevThisTurn: boolean
	// A gambler's thrown dice are waiting on confirm/reroll.
	rollPending: boolean
	// Whether a free road has anywhere to go — Road Building with none would
	// spend the card for nothing.
	canPlaceRoad: boolean
	// Per-opponent Monopoly ceiling, or null when the haul is uncapped.
	monopolyPerPlayerCap: number | null
	onPlay: (p: DevPlayPayload) => void
}) {
	const groups = useMemo(() => groupHand(entries), [entries])
	const [openGroup, setOpenGroup] = useState<GroupKey | null>(null)
	const [pickerFor, setPickerFor] = useState<
		'monopoly' | 'year_of_plenty' | null
	>(null)

	if (groups.length === 0) return null

	function reasonUnplayable(group: Group): string | null {
		if (group.id === 'victory_point')
			return 'Counts silently toward your score.'
		if (!myTurn) return 'Wait for your turn.'
		if (phaseKind !== 'main' && phaseKind !== 'roll')
			return 'Wait for the next turn.'
		if (rollPending) return 'Confirm your roll first.'
		if (playedDevThisTurn) return 'One dev card per turn.'
		if (group.oldestPurchasedTurn >= round) return 'Available next turn.'
		if (group.id === 'road_building' && !canPlaceRoad)
			return 'No room for a road.'
		return null
	}

	const openCard = openGroup ? devCardById(openGroup) : null
	const openReason = openGroup
		? reasonUnplayable(groups.find((g) => g.id === openGroup)!)
		: null

	// A playable tile acts immediately — no description/confirm sheet. Knight and
	// Road Building go straight to board placement (the robber, free roads);
	// Monopoly and Year of Plenty open their resource picker. The sheet now only
	// ever explains why an unplayable (or VP) tile can't be played.
	function onTilePress(group: Group) {
		if (reasonUnplayable(group) !== null) {
			setOpenGroup(group.id)
			return
		}
		if (group.id === 'monopoly' || group.id === 'year_of_plenty') {
			setPickerFor(group.id)
			return
		}
		onPlay({ id: group.id as 'knight' | 'road_building' })
	}

	return (
		<View style={styles.row}>
			{groups.map((g) => {
				const card = devCardById(g.id)
				if (!card) return null
				const disabled = reasonUnplayable(g) !== null
				return (
					<Pressable
						key={g.id}
						style={({ pressed }) => [
							styles.tile,
							disabled && styles.tileDim,
							pressed && styles.pressed,
						]}
						onPress={() => onTilePress(g)}
					>
						<Ionicons
							name={card.icon}
							size={18}
							color={disabled ? colors.textMuted : colors.text}
						/>
						<Text style={styles.tileLabel} numberOfLines={1}>
							{card.title}
						</Text>
						{g.count > 1 && (
							<View style={styles.badge}>
								<Text style={styles.badgeText}>{g.count}</Text>
							</View>
						)}
					</Pressable>
				)
			})}

			<Modal
				visible={openGroup !== null && pickerFor === null}
				onDismiss={() => setOpenGroup(null)}
				contentStyle={styles.sheet}
			>
				{openCard && (
					<>
						<View style={styles.sheetHeader}>
							<Ionicons
								name={openCard.icon}
								size={24}
								color={colors.text}
							/>
							<Text style={styles.sheetTitle}>
								{openCard.title}
							</Text>
						</View>
						<Text style={styles.sheetDescription}>
							{openCard.description}
						</Text>
						{openReason && (
							<Text style={styles.sheetHint}>{openReason}</Text>
						)}
					</>
				)}
			</Modal>

			{pickerFor === 'monopoly' && (
				<MonopolyPicker
					perPlayerCap={monopolyPerPlayerCap}
					onCancel={() => setPickerFor(null)}
					onConfirm={(resource) => {
						setPickerFor(null)
						setOpenGroup(null)
						onPlay({ id: 'monopoly', resource })
					}}
				/>
			)}
			{pickerFor === 'year_of_plenty' && (
				<YearOfPlentyPicker
					onCancel={() => setPickerFor(null)}
					onConfirm={(r1, r2) => {
						setPickerFor(null)
						setOpenGroup(null)
						onPlay({ id: 'year_of_plenty', r1, r2 })
					}}
				/>
			)}
		</View>
	)
}

const styles = StyleSheet.create({
	row: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: spacing.xs,
		paddingHorizontal: spacing.md,
		paddingBottom: spacing.xs,
	},
	tile: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 6,
		paddingHorizontal: spacing.sm,
		paddingVertical: 6,
		borderRadius: radius.sm,
		borderWidth: 1,
		borderColor: colors.border,
		backgroundColor: colors.card,
	},
	tileDim: {
		opacity: 0.55,
	},
	tileLabel: {
		fontSize: font.sm,
		color: colors.text,
		fontWeight: '600',
	},
	badge: {
		marginLeft: 2,
		paddingHorizontal: 6,
		paddingVertical: 1,
		borderRadius: radius.full,
		backgroundColor: colors.brand,
	},
	badgeText: {
		fontSize: font.xs,
		fontWeight: '700',
		color: colors.white,
	},
	pressed: {
		opacity: 0.75,
	},
	sheet: {
		width: '100%',
		maxWidth: 360,
		backgroundColor: colors.card,
		borderRadius: radius.md,
		padding: spacing.lg,
		gap: spacing.md,
	},
	sheetHeader: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: spacing.sm,
	},
	sheetTitle: {
		fontSize: font.lg,
		fontWeight: '700',
		color: colors.text,
	},
	sheetDescription: {
		fontSize: font.base,
		color: colors.textSecondary,
	},
	sheetHint: {
		fontSize: font.sm,
		color: colors.textMuted,
		fontStyle: 'italic',
	},
})
