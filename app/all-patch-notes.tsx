// The full changelog, every entry newest first. Pushed from Account → About;
// unlike `patch-notes` it's a plain browse — no "seen" stamp, no `from` filter,
// no "Got it". On the root stack with a back chevron, like `find-friends`.

import {
	dayLabel,
	groupByDay,
	PATCH_NOTES,
} from '@/lib/patchNotes'
import { ColorScheme, font, spacing } from '@/lib/theme'
import { useTheme } from '@/lib/ThemeContext'
import { Ionicons } from '@expo/vector-icons'
import { useRouter } from 'expo-router'
import { useCallback, useMemo } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

export default function AllPatchNotesScreen() {
	const router = useRouter()
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])

	const days = useMemo(() => groupByDay([...PATCH_NOTES].reverse()), [])

	const leave = useCallback(() => {
		if (router.canGoBack()) router.back()
		else router.replace('/(app)/account')
	}, [router])

	return (
		<SafeAreaView style={styles.safe}>
			<View style={styles.header}>
				<Pressable
					onPress={leave}
					hitSlop={8}
					style={({ pressed }) => [
						styles.back,
						pressed && styles.pressed,
					]}
				>
					<Ionicons name="chevron-back" size={26} color={colors.text} />
				</Pressable>
				<Text style={styles.title}>App updates</Text>
				<View style={styles.back} />
			</View>

			{days.length === 0 ? (
				<View style={styles.empty}>
					<Text style={styles.emptyText}>No updates yet.</Text>
				</View>
			) : (
				<ScrollView
					contentContainerStyle={styles.list}
					showsVerticalScrollIndicator={false}
				>
					{days.map((day) => (
						<View key={day.date} style={styles.group}>
							<Text style={styles.date}>{dayLabel(day.date)}</Text>
							{day.notes.map((note, i) => (
								<View key={i} style={styles.row}>
									<Text style={styles.bullet}>{'•'}</Text>
									<Text style={styles.note}>{note}</Text>
								</View>
							))}
						</View>
					))}
				</ScrollView>
			)}
		</SafeAreaView>
	)
}

function makeStyles(colors: ColorScheme) {
	return StyleSheet.create({
		safe: {
			flex: 1,
			backgroundColor: colors.background,
		},
		header: {
			flexDirection: 'row',
			alignItems: 'center',
			justifyContent: 'space-between',
			paddingHorizontal: spacing.md,
			paddingTop: spacing.sm,
			paddingBottom: spacing.sm,
		},
		back: {
			width: 40,
			height: 40,
			alignItems: 'center',
			justifyContent: 'center',
		},
		pressed: {
			opacity: 0.7,
		},
		title: {
			fontSize: font.md,
			fontWeight: '700',
			color: colors.text,
		},
		list: {
			padding: spacing.lg,
			gap: spacing.lg,
		},
		group: {
			gap: spacing.sm,
		},
		date: {
			fontSize: font.sm,
			fontWeight: '600',
			color: colors.textMuted,
			textTransform: 'uppercase',
		},
		row: {
			flexDirection: 'row',
			gap: spacing.sm,
		},
		bullet: {
			fontSize: font.base,
			color: colors.textMuted,
		},
		note: {
			flex: 1,
			fontSize: font.base,
			color: colors.text,
			lineHeight: 21,
		},
		empty: {
			flex: 1,
			alignItems: 'center',
			justifyContent: 'center',
			padding: spacing.lg,
		},
		emptyText: {
			fontSize: font.base,
			color: colors.textMuted,
		},
	})
}
