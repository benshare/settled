// Resource picker for the Monopoly dev card. A compact popover of five resource
// circles — tapping one plays the card immediately (no separate confirm), the
// same minimal style the specialist's declare banner uses.

import { Pressable, StyleSheet, Text, View } from 'react-native'
import { Modal } from '../modules/Modal'
import { colors, font, radius, spacing } from '../theme'
import { RESOURCES, type Resource } from './board'
import { resourceColor } from './palette'

export function MonopolyPicker({
	perPlayerCap,
	onCancel,
	onConfirm,
}: {
	// Most cards a single opponent can lose, or null when uncapped.
	perPlayerCap: number | null
	onCancel: () => void
	onConfirm: (resource: Resource) => void
}) {
	return (
		<Modal visible onDismiss={onCancel} contentStyle={styles.sheet}>
			<Text style={styles.title}>Monopoly: name a resource</Text>
			<Text style={styles.subtitle}>
				{perPlayerCap === null
					? 'Every opponent hands you all of their cards of that type.'
					: `Every opponent hands you up to ${perPlayerCap} of their cards of that type.`}
			</Text>
			<View style={styles.circleRow}>
				{RESOURCES.map((r) => (
					<Pressable
						key={r}
						onPress={() => onConfirm(r)}
						hitSlop={4}
						style={({ pressed }) => [
							styles.circle,
							{ backgroundColor: resourceColor[r] },
							pressed && styles.pressed,
						]}
					/>
				))}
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
