// A bottom-sheet emoji picker: category tabs over a virtualized grid, with
// recent picks first. Emojis the caller marks `selected` are ringed,
// so a picker used to toggle (chat reactions) shows what picking would undo.

import { Ionicons } from '@expo/vector-icons'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
	Pressable,
	SectionList,
	StyleSheet,
	Text,
	useWindowDimensions,
	View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { authStorage } from '../supabase'
import { useTheme } from '../ThemeContext'
import { ColorScheme, font, radius, spacing } from '../theme'
import { EMOJI_CATEGORIES, type EmojiCategory } from './emojiData'
import { Modal } from './Modal'

const CELL = 44
// Fixed so `getItemLayout` can place every row without measuring — which is
// what lets a category tab jump to a section that hasn't rendered yet.
const HEADER_HEIGHT = 28
const MAX_RECENT = 16

// Device-wide (not per user), shared by every picker, and kept in memory with
// a write-through to storage. Read once at import; a pick made before that
// read lands wins over the disk, which is merged in behind it.
const RECENT_KEY = 'settled.emoji-recent'
let recent: string[] = []

authStorage
	.getItem(RECENT_KEY)
	.then((raw) => {
		const stored: unknown = raw ? JSON.parse(raw) : []
		if (!Array.isArray(stored)) return
		const valid = stored.filter((e): e is string => typeof e === 'string')
		recent = [...recent, ...valid.filter((e) => !recent.includes(e))].slice(
			0,
			MAX_RECENT
		)
	})
	.catch(() => {})

function noteRecent(emoji: string) {
	recent = [emoji, ...recent.filter((e) => e !== emoji)].slice(0, MAX_RECENT)
	authStorage.setItem(RECENT_KEY, JSON.stringify(recent)).catch(() => {})
}

type Section = {
	key: string
	title: string
	icon: EmojiCategory['icon']
	data: string[][]
}

export function EmojiPicker({
	visible,
	title = 'React',
	selected = [],
	onPick,
	onDismiss,
}: {
	visible: boolean
	title?: string
	selected?: readonly string[]
	onPick: (emoji: string) => void
	onDismiss: () => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const { width, height } = useWindowDimensions()
	const insets = useSafeAreaInsets()
	const list = useRef<SectionList<string[], Section>>(null)
	const [activeKey, setActiveKey] = useState<string | null>(null)

	// Every open starts on the first section (Recent, when there is one), not
	// on whichever tab the last open ended on.
	useEffect(() => {
		if (visible) setActiveKey(null)
	}, [visible])

	const sheetWidth = Math.min(width, 520)
	const columns = Math.max(
		6,
		Math.floor((sheetWidth - 2 * spacing.sm) / CELL)
	)

	// Rebuilt per open so the recent row reflects the last pick.
	const sections = useMemo<Section[]>(() => {
		const rows = (emojis: string[]) => {
			const out: string[][] = []
			for (let i = 0; i < emojis.length; i += columns)
				out.push(emojis.slice(i, i + columns))
			return out
		}
		const cats = EMOJI_CATEGORIES.map((c) => ({
			key: c.key,
			title: c.title,
			icon: c.icon,
			data: rows(c.emojis),
		}))
		return recent.length
			? [
					{
						key: 'recent',
						title: 'Recent',
						icon: 'time-outline',
						data: rows(recent),
					},
					...cats,
				]
			: cats
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [columns, visible])

	// SectionList's flat index counts a header and a footer around each
	// section's rows; both are fixed height (the footer is empty).
	const layouts = useMemo(() => {
		const out: { length: number; offset: number }[] = []
		let offset = 0
		for (const sec of sections) {
			out.push({ length: HEADER_HEIGHT, offset })
			offset += HEADER_HEIGHT
			for (let i = 0; i < sec.data.length; i += 1) {
				out.push({ length: CELL, offset })
				offset += CELL
			}
			out.push({ length: 0, offset })
		}
		return out
	}, [sections])

	function pick(emoji: string) {
		noteRecent(emoji)
		onPick(emoji)
	}

	return (
		<Modal
			visible={visible}
			onDismiss={onDismiss}
			animationType="slide"
			backdropStyle={styles.backdrop}
			contentStyle={[
				styles.sheet,
				{
					width: sheetWidth,
					height: Math.round(height * 0.55),
					paddingBottom: insets.bottom,
				},
			]}
		>
			<View style={styles.header}>
				<Text style={styles.title}>{title}</Text>
				<Pressable
					onPress={onDismiss}
					hitSlop={12}
					accessibilityLabel="Close"
					style={({ pressed }) => pressed && styles.pressed}
				>
					<Ionicons
						name="close"
						size={20}
						color={colors.textSecondary}
					/>
				</Pressable>
			</View>

			<View style={styles.tabs}>
				{sections.map((s, i) => (
					<Pressable
						key={s.key}
						onPress={() => {
							setActiveKey(s.key)
							list.current?.scrollToLocation({
								sectionIndex: i,
								itemIndex: 0,
								viewOffset: 0,
								viewPosition: 0,
							})
						}}
						style={({ pressed }) => [
							styles.tab,
							(activeKey ?? sections[0]?.key) === s.key &&
								styles.tabActive,
							pressed && styles.pressed,
						]}
						accessibilityLabel={s.title}
						hitSlop={4}
					>
						<Ionicons
							name={s.icon}
							size={18}
							color={colors.textSecondary}
						/>
					</Pressable>
				))}
			</View>

			<SectionList
				ref={list}
				sections={sections}
				keyExtractor={(row, i) => `${row[0]}:${i}`}
				stickySectionHeadersEnabled={false}
				initialNumToRender={12}
				getItemLayout={(_, index) => ({
					...(layouts[index] ?? { length: 0, offset: 0 }),
					index,
				})}
				onViewableItemsChanged={({ viewableItems }) => {
					const first = viewableItems.find((v) => v.section)
					if (first) setActiveKey((first.section as Section).key)
				}}
				renderSectionHeader={({ section }) => (
					<Text style={styles.sectionTitle}>{section.title}</Text>
				)}
				renderItem={({ item }) => (
					<View style={styles.row}>
						{item.map((emoji) => (
							<Pressable
								key={emoji}
								onPress={() => pick(emoji)}
								style={({ pressed }) => [
									styles.cell,
									selected.includes(emoji) &&
										styles.cellSelected,
									pressed && styles.cellPressed,
								]}
								accessibilityLabel={emoji}
							>
								<Text style={styles.emoji}>{emoji}</Text>
							</Pressable>
						))}
					</View>
				)}
				contentContainerStyle={styles.listBody}
			/>
		</Modal>
	)
}

const makeStyles = (colors: ColorScheme) =>
	StyleSheet.create({
		backdrop: {
			justifyContent: 'flex-end',
			padding: 0,
			backgroundColor: 'rgba(0,0,0,0.3)',
		},
		sheet: {
			backgroundColor: colors.background,
			borderTopLeftRadius: radius.lg,
			borderTopRightRadius: radius.lg,
			borderBottomLeftRadius: 0,
			borderBottomRightRadius: 0,
			overflow: 'hidden',
		},
		header: {
			flexDirection: 'row',
			alignItems: 'center',
			justifyContent: 'space-between',
			paddingHorizontal: spacing.md,
			paddingTop: spacing.md,
			paddingBottom: spacing.xs,
		},
		title: {
			fontSize: font.md,
			fontWeight: '700',
			color: colors.text,
		},
		tabs: {
			flexDirection: 'row',
			justifyContent: 'space-between',
			paddingHorizontal: spacing.sm,
			paddingBottom: spacing.xs,
			borderBottomWidth: 1,
			borderBottomColor: colors.border,
		},
		tab: {
			paddingHorizontal: spacing.xs,
			paddingVertical: spacing.xs,
			borderRadius: radius.sm,
		},
		tabActive: {
			backgroundColor: colors.cardAlt,
		},
		listBody: {
			paddingHorizontal: spacing.sm,
			paddingBottom: spacing.md,
		},
		sectionTitle: {
			height: HEADER_HEIGHT,
			lineHeight: HEADER_HEIGHT,
			paddingHorizontal: spacing.xs,
			fontSize: font.xs,
			fontWeight: '700',
			color: colors.textMuted,
		},
		row: {
			flexDirection: 'row',
			height: CELL,
		},
		cell: {
			width: CELL,
			height: CELL,
			alignItems: 'center',
			justifyContent: 'center',
			borderRadius: radius.sm,
		},
		cellSelected: {
			backgroundColor: colors.cardAlt,
			borderWidth: 1,
			borderColor: colors.accent,
		},
		cellPressed: {
			backgroundColor: colors.cardAlt,
		},
		emoji: {
			fontSize: 28,
		},
		pressed: {
			opacity: 0.7,
		},
	})
