// Resource picker for Year of Plenty (and the veteran's knight-tap, which also
// grants two resources). A compact popover of five resource circles — tap to
// take up to two, duplicates allowed, then Confirm — matching the minimal style
// the specialist's declare banner uses.

import { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { Modal } from '../modules/Modal'
import { colors, font, radius, spacing } from '../theme'
import { RESOURCES, type Resource } from './board'
import { resourceColor } from './palette'

export function YearOfPlentyPicker({
	onCancel,
	onConfirm,
}: {
	onCancel: () => void
	onConfirm: (r1: Resource, r2: Resource) => void
}) {
	const [picks, setPicks] = useState<Resource[]>([])

	function onTap(r: Resource) {
		setPicks((prev) => (prev.length >= 2 ? prev : [...prev, r]))
	}

	function onSubmit() {
		if (picks.length !== 2) return
		onConfirm(picks[0], picks[1])
	}

	const ready = picks.length === 2

	return (
		<Modal visible onDismiss={onCancel} contentStyle={styles.sheet}>
			<Text style={styles.title}>Take 2 resources</Text>
			<Text style={styles.subtitle}>
				Tap to take from the bank — tap one twice for a pair.
			</Text>
			<View style={styles.circleRow}>
				{RESOURCES.map((r) => {
					const count = picks.filter((p) => p === r).length
					return (
						<Pressable
							key={r}
							onPress={() => onTap(r)}
							disabled={picks.length >= 2}
							hitSlop={4}
							style={({ pressed }) => [
								styles.circle,
								{ backgroundColor: resourceColor[r] },
								pressed && styles.pressed,
							]}
						>
							{count > 0 && (
								<View style={styles.countBadge}>
									<Text style={styles.countText}>
										{count}
									</Text>
								</View>
							)}
						</Pressable>
					)
				})}
			</View>
			<View style={styles.actions}>
				<Pressable
					onPress={() => setPicks([])}
					disabled={picks.length === 0}
					style={({ pressed }) => [
						styles.secondaryBtn,
						picks.length === 0 && styles.disabled,
						pressed && styles.pressed,
					]}
				>
					<Text style={styles.secondaryText}>Clear</Text>
				</Pressable>
				<Pressable
					onPress={onSubmit}
					disabled={!ready}
					style={({ pressed }) => [
						styles.primaryBtn,
						!ready && styles.disabled,
						pressed && ready && styles.pressed,
					]}
				>
					<Text style={styles.primaryText}>Confirm</Text>
				</Pressable>
			</View>
			<Pressable
				style={({ pressed }) => [
					styles.cancelBtn,
					pressed && styles.pressed,
				]}
				onPress={onCancel}
			>
				<Text style={styles.cancelText}>Cancel</Text>
			</Pressable>
		</Modal>
	)
}

const styles = StyleSheet.create({
	sheet: {
		width: '100%',
		maxWidth: 340,
		backgroundColor: colors.card,
		borderRadius: radius.md,
		padding: spacing.lg,
		gap: spacing.sm,
	},
	title: {
		fontSize: font.md,
		fontWeight: '700',
		color: colors.text,
	},
	subtitle: {
		fontSize: font.sm,
		color: colors.textSecondary,
	},
	circleRow: {
		flexDirection: 'row',
		gap: spacing.sm,
		justifyContent: 'center',
		paddingVertical: spacing.xs,
	},
	circle: {
		width: 36,
		height: 36,
		borderRadius: radius.full,
		borderWidth: 1,
		borderColor: '#2B2B2B',
		alignItems: 'center',
		justifyContent: 'center',
	},
	countBadge: {
		position: 'absolute',
		top: -6,
		right: -6,
		minWidth: 18,
		paddingHorizontal: 5,
		paddingVertical: 1,
		borderRadius: radius.full,
		backgroundColor: colors.brand,
		alignItems: 'center',
	},
	countText: {
		color: colors.white,
		fontWeight: '700',
		fontSize: font.xs,
	},
	actions: {
		flexDirection: 'row',
		gap: spacing.sm,
	},
	primaryBtn: {
		flex: 1,
		backgroundColor: colors.brand,
		borderRadius: radius.sm,
		paddingVertical: spacing.sm,
		alignItems: 'center',
	},
	primaryText: {
		color: colors.white,
		fontWeight: '700',
		fontSize: font.base,
	},
	secondaryBtn: {
		flex: 1,
		borderRadius: radius.sm,
		paddingVertical: spacing.sm,
		alignItems: 'center',
		borderWidth: 1,
		borderColor: colors.border,
	},
	secondaryText: {
		color: colors.text,
		fontWeight: '600',
		fontSize: font.base,
	},
	disabled: {
		opacity: 0.4,
	},
	pressed: {
		opacity: 0.7,
	},
	cancelBtn: {
		alignItems: 'center',
		paddingVertical: spacing.xs,
	},
	cancelText: {
		fontSize: font.base,
		color: colors.textSecondary,
		fontWeight: '600',
	},
})
