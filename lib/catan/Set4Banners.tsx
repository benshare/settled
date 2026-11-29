// Inline banners for the set-4 bonuses that resolve a decision over the board
// (styled after `SpecialistDeclareBanner`/`CurioPickBanner`), so the board, hand
// and table stay in view while choosing. Three live here:
//
//  - `ZealotDeclareBanner` — post_placement even/odd oath (hexes of the chosen
//    parity produce double; the other produces nothing).
//  - `MonkKeepBanner` — the start-of-turn keep-pick over the resources a monk
//    gathered while it made no purchase; keep ⌈half⌉, discard the rest.
//  - `SlotBuildBanner` — the slot_jockey's free build: pick the item type, then
//    (road/settlement/city) a board spot via the armed build tool.

import { useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { ColorScheme, font, radius, spacing } from '../theme'
import { useTheme } from '../ThemeContext'
import { RESOURCES, type Resource } from './board'
import { resourceColor } from './palette'
import { emptyHand } from './trade'
import type { ResourceHand } from './types'

// Zealot's even/odd oath. Two large buttons; the choice is irrevocable, so no
// pre-selection — a tap confirms.
export function ZealotDeclareBanner({
	waitingOn,
	submitting,
	onConfirm,
}: {
	waitingOn: string[]
	submitting: boolean
	onConfirm: (parity: 'even' | 'odd') => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	return (
		<View style={styles.banner}>
			<Text style={styles.text}>
				Zealot: swear to even or odd numbers.
			</Text>
			<Text style={styles.sub}>
				Hexes of your parity pay double; the rest pay nothing.
			</Text>
			<View style={styles.parityRow}>
				{(['even', 'odd'] as const).map((parity) => (
					<Pressable
						key={parity}
						onPress={() => !submitting && onConfirm(parity)}
						disabled={submitting}
						style={({ pressed }) => [
							styles.parityBtn,
							submitting && styles.disabled,
							pressed && styles.pressed,
						]}
					>
						<Text style={styles.parityText}>
							{parity === 'even' ? 'Even' : 'Odd'}
						</Text>
						<Text style={styles.paritySub}>
							{parity === 'even' ? '2 4 6 8 10 12' : '3 5 9 11'}
						</Text>
					</Pressable>
				))}
			</View>
			{waitingOn.length > 0 && (
				<Text style={styles.waitSub}>
					Waiting on {waitingOn.join(', ')}.
				</Text>
			)}
		</View>
	)
}

// Monk's start-of-turn keep-pick. The player taps resources from the gathered
// `pool` until `keepCount` are chosen; the rest are discarded on Confirm.
export function MonkKeepBanner({
	pool,
	keepCount,
	submitting,
	onConfirm,
}: {
	pool: ResourceHand
	keepCount: number
	submitting: boolean
	onConfirm: (keep: ResourceHand) => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const [keep, setKeep] = useState<ResourceHand>(() => emptyHand())
	const total = RESOURCES.reduce((n, r) => n + keep[r], 0)
	const poolTotal = RESOURCES.reduce((n, r) => n + pool[r], 0)
	const full = total >= keepCount
	const canSubmit = total === keepCount && !submitting

	const add = (r: Resource) => {
		if (full || keep[r] >= pool[r]) return
		setKeep({ ...keep, [r]: keep[r] + 1 })
	}

	return (
		<View style={styles.banner}>
			<View style={styles.row}>
				<View style={styles.body}>
					<Text style={styles.text}>
						{`Monk: keep ${keepCount} of ${poolTotal} gathered · ${total}/${keepCount}`}
					</Text>
					<View style={styles.circleRow}>
						{RESOURCES.map((r) => {
							const held = keep[r]
							const avail = pool[r]
							if (avail === 0) return null
							return (
								<Pressable
									key={r}
									onPress={() => add(r)}
									disabled={full || held >= avail}
									hitSlop={4}
									accessibilityLabel={`Keep ${r}`}
									style={({ pressed }) => [
										styles.circle,
										{ backgroundColor: resourceColor[r] },
										held > 0 && styles.circlePicked,
										pressed && styles.pressed,
									]}
								>
									<View style={styles.poolBadge}>
										<Text style={styles.poolBadgeText}>
											{held}/{avail}
										</Text>
									</View>
								</Pressable>
							)
						})}
					</View>
				</View>
				<View style={styles.actions}>
					<Pressable
						onPress={() => canSubmit && onConfirm(keep)}
						disabled={!canSubmit}
						style={({ pressed }) => [
							styles.confirmBtn,
							!canSubmit && styles.disabled,
							pressed && styles.pressed,
						]}
					>
						<Text style={styles.confirmText}>
							{submitting ? '…' : 'Keep'}
						</Text>
					</Pressable>
					<Pressable
						onPress={() => setKeep(emptyHand())}
						disabled={total === 0 || submitting}
						hitSlop={4}
						style={({ pressed }) => [
							styles.clearBtn,
							total === 0 && styles.disabled,
							pressed && styles.pressed,
						]}
					>
						<Text style={styles.clearText}>Clear</Text>
					</Pressable>
				</View>
			</View>
		</View>
	)
}

// Slot jockey's free build. Picks the item type; for a board piece it then
// arms the matching build tool (the banner stays up as a reminder while the
// player taps a spot). `available` gates each button to what is legal now.
export function SlotBuildBanner({
	available,
	armed,
	submitting,
	onPickItem,
	onPickDevCard,
}: {
	available: {
		road: boolean
		settlement: boolean
		city: boolean
		dev_card: boolean
	}
	armed: 'road' | 'settlement' | 'city' | null
	submitting: boolean
	onPickItem: (item: 'road' | 'settlement' | 'city') => void
	onPickDevCard: () => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const items: {
		key: 'road' | 'settlement' | 'city'
		label: string
	}[] = [
		{ key: 'road', label: 'Road' },
		{ key: 'settlement', label: 'Settlement' },
		{ key: 'city', label: 'City' },
	]
	return (
		<View style={styles.banner}>
			<Text style={styles.text}>Jackpot! Build one item free.</Text>
			<Text style={styles.sub}>
				{armed
					? `Tap a spot on the board to place your free ${armed}.`
					: 'Pick what to build.'}
			</Text>
			<View style={styles.itemRow}>
				{items.map(({ key, label }) => (
					<Pressable
						key={key}
						onPress={() => available[key] && onPickItem(key)}
						disabled={!available[key] || submitting}
						style={({ pressed }) => [
							styles.itemBtn,
							armed === key && styles.itemArmed,
							(!available[key] || submitting) && styles.disabled,
							pressed && styles.pressed,
						]}
					>
						<Text
							style={[
								styles.itemText,
								armed === key && styles.itemTextArmed,
							]}
						>
							{label}
						</Text>
					</Pressable>
				))}
				<Pressable
					onPress={() => available.dev_card && onPickDevCard()}
					disabled={!available.dev_card || submitting}
					style={({ pressed }) => [
						styles.itemBtn,
						(!available.dev_card || submitting) && styles.disabled,
						pressed && styles.pressed,
					]}
				>
					<Text style={styles.itemText}>Dev Card</Text>
				</Pressable>
			</View>
		</View>
	)
}

function makeStyles(colors: ColorScheme) {
	return StyleSheet.create({
		banner: {
			marginHorizontal: spacing.md,
			marginBottom: spacing.xs,
			padding: spacing.sm,
			backgroundColor: colors.card,
			borderRadius: radius.sm,
			borderWidth: 1,
			borderColor: colors.border,
			gap: spacing.xs,
		},
		text: {
			fontSize: font.sm,
			fontWeight: '600',
			color: colors.text,
		},
		sub: {
			fontSize: font.xs,
			color: colors.textSecondary,
		},
		waitSub: {
			fontSize: font.xs,
			color: colors.textSecondary,
			fontStyle: 'italic',
		},
		row: {
			flexDirection: 'row',
			alignItems: 'center',
			justifyContent: 'space-between',
			gap: spacing.sm,
		},
		body: {
			flex: 1,
			gap: spacing.xs,
		},
		parityRow: {
			flexDirection: 'row',
			gap: spacing.sm,
			marginTop: spacing.xs,
		},
		parityBtn: {
			flex: 1,
			paddingVertical: spacing.sm,
			borderRadius: radius.sm,
			backgroundColor: colors.brand,
			alignItems: 'center',
		},
		parityText: {
			fontSize: font.md,
			fontWeight: '700',
			color: colors.white,
		},
		paritySub: {
			fontSize: font.xs,
			color: colors.white,
			opacity: 0.85,
			marginTop: 2,
		},
		circleRow: {
			flexDirection: 'row',
			gap: spacing.sm,
			paddingTop: spacing.sm,
		},
		circle: {
			width: 32,
			height: 32,
			borderRadius: radius.full,
			borderWidth: 1,
			borderColor: '#2B2B2B',
		},
		circlePicked: {
			borderWidth: 3,
			borderColor: colors.brand,
		},
		poolBadge: {
			position: 'absolute',
			top: -8,
			right: -10,
			paddingHorizontal: 5,
			paddingVertical: 1,
			borderRadius: radius.full,
			backgroundColor: colors.brand,
		},
		poolBadgeText: {
			color: colors.white,
			fontWeight: '700',
			fontSize: font.xs,
		},
		actions: {
			alignItems: 'center',
			gap: spacing.xs,
		},
		confirmBtn: {
			paddingVertical: spacing.xs,
			paddingHorizontal: spacing.md,
			borderRadius: radius.sm,
			backgroundColor: colors.brand,
		},
		confirmText: {
			fontSize: font.sm,
			fontWeight: '700',
			color: colors.white,
		},
		clearBtn: {
			paddingVertical: 2,
			paddingHorizontal: spacing.sm,
		},
		clearText: {
			fontSize: font.xs,
			fontWeight: '600',
			color: colors.textSecondary,
		},
		itemRow: {
			flexDirection: 'row',
			flexWrap: 'wrap',
			gap: spacing.sm,
			marginTop: spacing.xs,
		},
		itemBtn: {
			paddingVertical: spacing.xs,
			paddingHorizontal: spacing.md,
			borderRadius: radius.sm,
			borderWidth: 1,
			borderColor: colors.border,
			backgroundColor: colors.background,
		},
		itemArmed: {
			backgroundColor: colors.brand,
			borderColor: colors.brand,
		},
		itemText: {
			fontSize: font.sm,
			fontWeight: '600',
			color: colors.text,
		},
		itemTextArmed: {
			color: colors.white,
		},
		disabled: {
			opacity: 0.4,
		},
		pressed: {
			opacity: 0.8,
		},
	})
}
