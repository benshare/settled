import { useAuth } from '@/lib/auth'
import { Avatar } from '@/lib/modules/Avatar'
import { useChatUnreadStore } from '@/lib/stores/useChatUnreadStore'
import {
	applyGameOrder,
	useGameOrderStore,
} from '@/lib/stores/useGameOrderStore'
import { useGameStatesStore } from '@/lib/stores/useGameStatesStore'
import {
	describePendingRequest,
	isDeclined,
	isFinished,
	isMyTurn,
	needsMyResponse,
	tradeAwaitsMe,
	useGamesStore,
	type Game,
	type GameRequest,
} from '@/lib/stores/useGamesStore'
import type { Profile } from '@/lib/stores/useProfileStore'
import { useTheme } from '@/lib/ThemeContext'
import { ColorScheme, font, radius, spacing } from '@/lib/theme'
import { Ionicons } from '@expo/vector-icons'
import { useRouter } from 'expo-router'
import { useCallback, useMemo, useState } from 'react'
import {
	ActivityIndicator,
	Pressable,
	StyleSheet,
	Text,
	View,
} from 'react-native'
import Animated, { useAnimatedRef } from 'react-native-reanimated'
import { SafeAreaView } from 'react-native-safe-area-context'
import Sortable, { type SortableGridRenderItem } from 'react-native-sortables'

const TURN_BADGE_SIZE = 10
// Chat/trade indicators are deliberately small and muted so the accent turn dot
// stays the row's loudest signal.
const INDICATOR_ICON_SIZE = 12

export default function GamesScreen() {
	const { user } = useAuth()
	const router = useRouter()
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const pendingRequests = useGamesStore((s) => s.pendingRequests)
	const activeGames = useGamesStore((s) => s.activeGames)
	const spectatableGames = useGamesStore((s) => s.spectatableGames)
	const completeGames = useGamesStore((s) => s.completeGames)
	const unseenGameIds = useGamesStore((s) => s.unseenGameIds)
	const unseenDeclineIds = useGamesStore((s) => s.unseenDeclineIds)
	const pinnedGames = useGamesStore((s) => s.pinnedGames)
	const profilesById = useGamesStore((s) => s.profilesById)
	const gameOrder = useGameOrderStore((s) => s.order)
	const setGameOrder = useGameOrderStore((s) => s.setOrder)
	const [historyOpen, setHistoryOpen] = useState(false)
	const scrollRef = useAnimatedRef<Animated.ScrollView>()

	const orderedActive = useMemo(
		() => applyGameOrder(activeGames ?? [], gameOrder),
		[activeGames, gameOrder]
	)

	const renderActiveGame = useCallback<SortableGridRenderItem<Game>>(
		({ item }) => (
			<GameRow
				game={item}
				profilesById={profilesById}
				meId={user?.id}
				sortable
				onPress={() => router.push(`/game/${item.id}`)}
			/>
		),
		[profilesById, user?.id, router]
	)

	// Invites I still owe an answer sit unheaded at the very top — they're the
	// only thing on this screen asking for an action outside a game. The rest
	// (mine to send, already answered) wait under Pending. A declined one
	// waits there too only if I was in on it and haven't opened it since;
	// otherwise it's History.
	const [toAnswer, awaitingOthers, declinedHistory] = useMemo(() => {
		const toAnswer: GameRequest[] = []
		const awaitingOthers: GameRequest[] = []
		const declined: GameRequest[] = []
		for (const r of pendingRequests ?? []) {
			if (needsMyResponse(r, user?.id)) toAnswer.push(r)
			else if (isDeclined(r) && !unseenDeclineIds.includes(r.id))
				declined.push(r)
			else awaitingOthers.push(r)
		}
		return [toAnswer, awaitingOthers, declined]
	}, [pendingRequests, unseenDeclineIds, user?.id])

	// A finished game stays up under Active, tagged, until I've opened its
	// result; only then does it drop to History.
	const [unseenFinished, history] = useMemo(() => {
		const unseen: Game[] = []
		const seen: Game[] = []
		for (const g of completeGames ?? []) {
			if (unseenGameIds.includes(g.id)) unseen.push(g)
			else seen.push(g)
		}
		return [unseen, seen]
	}, [completeGames, unseenGameIds])

	// Finished games and declined invites share History, newest first: a game
	// by when it ended, an invite by when it was sent (the decline itself
	// isn't timestamped).
	const historyItems = useMemo(() => {
		const items: HistoryItem[] = [
			...history.map((game) => ({
				kind: 'game' as const,
				game,
				at: game.completed_at ?? game.created_at,
			})),
			...declinedHistory.map((request) => ({
				kind: 'request' as const,
				request,
				at: request.created_at,
			})),
		]
		return items.sort((a, b) => b.at.localeCompare(a.at))
	}, [history, declinedHistory])

	// A pinned game is lifted out of Watch rather than listed twice.
	const watchable = useMemo(() => {
		const pinnedIds = new Set((pinnedGames ?? []).map((g) => g.id))
		return (spectatableGames ?? []).filter((g) => !pinnedIds.has(g.id))
	}, [spectatableGames, pinnedGames])

	const storeLoaded =
		pendingRequests !== undefined &&
		activeGames !== undefined &&
		spectatableGames !== undefined &&
		completeGames !== undefined
	// A populated Watch list isn't "no games yet" in spirit, but the prompt to
	// start one reads as wrong sitting under a list of games on screen.
	const showEmpty =
		storeLoaded &&
		pendingRequests.length === 0 &&
		activeGames.length === 0 &&
		spectatableGames.length === 0 &&
		completeGames.length === 0 &&
		(pinnedGames ?? []).length === 0

	return (
		<SafeAreaView style={styles.safe} edges={['top', 'left', 'right']}>
			<Animated.ScrollView
				ref={scrollRef}
				contentContainerStyle={styles.container}
			>
				<View style={styles.header}>
					<Text style={styles.title}>Games</Text>
					<Pressable
						onPress={() => router.push('/create-game')}
						style={({ pressed }) => [
							styles.addButton,
							pressed && styles.pressed,
						]}
						hitSlop={8}
					>
						<Ionicons
							name="add-outline"
							size={24}
							color={colors.text}
						/>
					</Pressable>
				</View>

				{!storeLoaded ? (
					<ActivityIndicator color={colors.textMuted} />
				) : null}

				{toAnswer.length > 0 && (
					<View style={styles.section}>
						{toAnswer.map((r) => (
							<PendingRow
								key={r.id}
								request={r}
								meId={user?.id}
								profilesById={profilesById}
								onPress={() =>
									router.push(`/game/request/${r.id}`)
								}
							/>
						))}
					</View>
				)}

				{unseenFinished.length + (activeGames ?? []).length > 0 && (
					<View style={styles.section}>
						<Text style={styles.sectionHeading}>Active</Text>
						{unseenFinished.map((g) => (
							<GameRow
								key={g.id}
								game={g}
								profilesById={profilesById}
								meId={user?.id}
								onPress={() => router.push(`/game/${g.id}`)}
							/>
						))}
						{/* Long-press to drag. Unseen results stay pinned above:
						    they leave the list once opened. */}
						<Sortable.Grid
							columns={1}
							data={orderedActive}
							keyExtractor={(g) => g.id}
							renderItem={renderActiveGame}
							rowGap={spacing.sm}
							scrollableRef={scrollRef}
							onDragEnd={({ data }) =>
								setGameOrder(data.map((g) => g.id))
							}
						/>
					</View>
				)}

				{awaitingOthers.length > 0 && (
					<View style={styles.section}>
						<Text style={styles.sectionHeading}>Pending</Text>
						{awaitingOthers.map((r) => (
							<PendingRow
								key={r.id}
								request={r}
								meId={user?.id}
								profilesById={profilesById}
								onPress={() =>
									router.push(`/game/request/${r.id}`)
								}
							/>
						))}
					</View>
				)}

				{(pinnedGames ?? []).length > 0 && (
					<View style={styles.section}>
						<Text style={styles.sectionHeading}>Pinned</Text>
						{(pinnedGames ?? []).map((g) => (
							<SpectateRow
								key={g.id}
								game={g}
								profilesById={profilesById}
								onPress={() => router.push(`/game/${g.id}`)}
							/>
						))}
					</View>
				)}

				{watchable.length > 0 && (
					<View style={styles.section}>
						<Text style={styles.sectionHeading}>Watch</Text>
						{watchable.map((g) => (
							<SpectateRow
								key={g.id}
								game={g}
								profilesById={profilesById}
								onPress={() => router.push(`/game/${g.id}`)}
							/>
						))}
					</View>
				)}

				{historyItems.length > 0 && (
					<View style={styles.section}>
						<Pressable
							onPress={() => setHistoryOpen((open) => !open)}
							style={({ pressed }) => [
								styles.historyHeader,
								pressed && styles.pressed,
							]}
							hitSlop={8}
						>
							<Text style={styles.sectionHeading}>History</Text>
							<Ionicons
								name={
									historyOpen
										? 'chevron-down'
										: 'chevron-forward'
								}
								size={16}
								color={colors.textSecondary}
							/>
						</Pressable>
						{historyOpen &&
							historyItems.map((item) =>
								item.kind === 'game' ? (
									<GameHistoryRow
										key={item.game.id}
										game={item.game}
										profilesById={profilesById}
										meId={user?.id}
										onPress={() =>
											router.push(`/game/${item.game.id}`)
										}
									/>
								) : (
									<DeclinedHistoryRow
										key={item.request.id}
										request={item.request}
										profilesById={profilesById}
										meId={user?.id}
										onPress={() =>
											router.push(
												`/game/request/${item.request.id}`
											)
										}
									/>
								)
							)}
					</View>
				)}

				{showEmpty && (
					<Text style={styles.emptyText}>
						No games yet. Tap + to start one.
					</Text>
				)}
			</Animated.ScrollView>
		</SafeAreaView>
	)
}

function PendingRow({
	request,
	meId,
	profilesById,
	onPress,
}: {
	request: GameRequest
	meId: string | undefined
	profilesById: Record<string, Profile>
	onPress: () => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const { label, proposerProfile, mineIsProposer } = describePendingRequest(
		request,
		meId,
		profilesById
	)
	return (
		<Pressable
			onPress={onPress}
			style={({ pressed }) => [styles.row, pressed && styles.pressed]}
		>
			{mineIsProposer ? (
				<Ionicons
					name="paper-plane-outline"
					size={24}
					color={colors.text}
					style={styles.rowIcon}
				/>
			) : proposerProfile ? (
				<Avatar profile={proposerProfile} size={40} />
			) : (
				<View style={styles.avatarPlaceholder} />
			)}
			<Text style={styles.rowText} numberOfLines={1}>
				{label}
			</Text>
			<Ionicons
				name="chevron-forward"
				size={20}
				color={colors.textMuted}
			/>
		</Pressable>
	)
}

function GameRow({
	game,
	profilesById,
	meId,
	sortable,
	onPress,
}: {
	game: Game
	profilesById: Record<string, Profile>
	meId: string | undefined
	// Inside a Sortable.Grid a Pressable would also fire on releasing a drag,
	// so the tap goes through the library's own touchable instead.
	sortable?: boolean
	onPress: () => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const names = game.participants
		.map((id) => {
			if (id === meId) return 'me'
			return profilesById[id]?.username ?? '…'
		})
		.join(', ')

	const state = useGameStatesStore((s) => s.byId[game.id])
	const myTurn = isMyTurn(game, meId, state)
	const tradeForMe = tradeAwaitsMe(game, meId, state)
	const unreadChat = useChatUnreadStore((s) => !!s.unread[game.id])
	const finished = isFinished(game.status)

	const content = (
		<>
			<Ionicons
				name="game-controller-outline"
				size={24}
				color={colors.text}
				style={styles.rowIcon}
			/>
			<Text style={styles.rowText} numberOfLines={1}>
				{names}
			</Text>
			{finished ? (
				<FinishedTag game={game} />
			) : (
				<View style={styles.indicators}>
					{unreadChat && (
						<Ionicons
							name="chatbubble"
							size={INDICATOR_ICON_SIZE}
							color={colors.textMuted}
							accessibilityLabel="Unread chat"
						/>
					)}
					{tradeForMe && (
						<Ionicons
							name="swap-horizontal"
							size={INDICATOR_ICON_SIZE}
							color={colors.textMuted}
							accessibilityLabel="Trade offer for you"
						/>
					)}
					{myTurn && <View style={styles.turnBadge} />}
				</View>
			)}
			<Ionicons
				name="chevron-forward"
				size={20}
				color={colors.textMuted}
			/>
		</>
	)

	return sortable ? (
		<Sortable.Touchable onTap={onPress} style={styles.row}>
			{content}
		</Sortable.Touchable>
	) : (
		<Pressable
			onPress={onPress}
			style={({ pressed }) => [styles.row, pressed && styles.pressed]}
		>
			{content}
		</Pressable>
	)
}

// A game the viewer isn't in but is allowed to watch. No "me" in the name list
// — they're not at the table — and no seat, so the row is purely descriptive.
function SpectateRow({
	game,
	profilesById,
	onPress,
}: {
	game: Game
	profilesById: Record<string, Profile>
	onPress: () => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const names = game.participants.map(
		(id) => profilesById[id]?.username ?? '…'
	)
	const label =
		names.length > 3
			? `${names.slice(0, 3).join(', ')}, +${names.length - 3}`
			: names.join(', ')
	return (
		<Pressable
			onPress={onPress}
			style={({ pressed }) => [styles.row, pressed && styles.pressed]}
		>
			<Ionicons
				name="eye-outline"
				size={24}
				color={colors.text}
				style={styles.rowIcon}
			/>
			<Text style={styles.rowText} numberOfLines={1}>
				{label}
			</Text>
			{isFinished(game.status) && <FinishedTag game={game} />}
			<Ionicons
				name="chevron-forward"
				size={20}
				color={colors.textMuted}
			/>
		</Pressable>
	)
}

// Marks a finished game sitting in a list of live ones (an unseen result under
// Active, an ended game under Pinned).
function FinishedTag({ game }: { game: Game }) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	return (
		<View style={styles.tag}>
			<Text style={styles.tagText}>
				{game.status === 'canceled' ? 'Canceled' : 'Complete'}
			</Text>
		</View>
	)
}

// A finished game, listed under History: same participants, but dated rather
// than tappable-into-a-turn, so the row carries a secondary line instead of an
// icon.
function GameHistoryRow({
	game,
	profilesById,
	meId,
	onPress,
}: {
	game: Game
	profilesById: Record<string, Profile>
	meId: string | undefined
	onPress: () => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const names = game.participants
		.map((id) => {
			if (id === meId) return 'me'
			return profilesById[id]?.username ?? '…'
		})
		.join(', ')
	return (
		<Pressable
			onPress={onPress}
			style={({ pressed }) => [styles.row, pressed && styles.pressed]}
		>
			<View style={styles.historyRowText}>
				<Text style={styles.rowPrimary} numberOfLines={1}>
					{names}
				</Text>
				<Text style={styles.rowSecondary}>
					{formatDate(game.created_at)}
					{game.status === 'canceled' && ' · Canceled'}
				</Text>
			</View>
			<Ionicons
				name="chevron-forward"
				size={20}
				color={colors.textMuted}
			/>
		</Pressable>
	)
}

type HistoryItem =
	| { kind: 'game'; game: Game; at: string }
	| { kind: 'request'; request: GameRequest; at: string }

// A declined invite under History: everyone it was for, dated like a game.
function DeclinedHistoryRow({
	request,
	profilesById,
	meId,
	onPress,
}: {
	request: GameRequest
	profilesById: Record<string, Profile>
	meId: string | undefined
	onPress: () => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const names = [request.proposer, ...request.invited.map((i) => i.user)]
		.map((id) => {
			if (id === meId) return 'me'
			return profilesById[id]?.username ?? '…'
		})
		.join(', ')
	return (
		<Pressable
			onPress={onPress}
			style={({ pressed }) => [styles.row, pressed && styles.pressed]}
		>
			<View style={styles.historyRowText}>
				<Text style={styles.rowPrimary} numberOfLines={1}>
					{names}
				</Text>
				<Text style={styles.rowSecondary}>
					{formatDate(request.created_at)} · Declined
				</Text>
			</View>
			<Ionicons
				name="chevron-forward"
				size={20}
				color={colors.textMuted}
			/>
		</Pressable>
	)
}

function formatDate(iso: string): string {
	const d = new Date(iso)
	return d.toLocaleDateString(undefined, {
		month: 'short',
		day: 'numeric',
		year: 'numeric',
	})
}

function makeStyles(colors: ColorScheme) {
	return StyleSheet.create({
		safe: {
			flex: 1,
			backgroundColor: colors.background,
		},
		container: {
			padding: spacing.lg,
			gap: spacing.lg,
		},
		header: {
			flexDirection: 'row',
			alignItems: 'center',
			justifyContent: 'space-between',
		},
		title: {
			fontSize: font.xl,
			fontWeight: '700',
			color: colors.text,
		},
		addButton: {
			width: 40,
			height: 40,
			borderRadius: 999,
			alignItems: 'center',
			justifyContent: 'center',
			backgroundColor: colors.card,
			borderWidth: 1,
			borderColor: colors.border,
		},
		pressed: {
			opacity: 0.7,
		},
		section: {
			gap: spacing.sm,
		},
		sectionHeading: {
			fontSize: font.sm,
			fontWeight: '600',
			letterSpacing: 0.5,
			textTransform: 'uppercase',
			color: colors.textSecondary,
		},
		row: {
			flexDirection: 'row',
			alignItems: 'center',
			gap: spacing.sm,
			paddingVertical: spacing.sm,
			paddingHorizontal: spacing.md,
			borderWidth: 1,
			borderColor: colors.border,
			backgroundColor: colors.card,
			borderRadius: radius.md,
		},
		rowIcon: {
			width: 40,
			textAlign: 'center',
		},
		avatarPlaceholder: {
			width: 40,
			height: 40,
		},
		rowText: {
			flex: 1,
			fontSize: font.md,
			color: colors.text,
		},
		indicators: {
			flexDirection: 'row',
			alignItems: 'center',
			gap: spacing.xs,
		},
		turnBadge: {
			width: TURN_BADGE_SIZE,
			height: TURN_BADGE_SIZE,
			borderRadius: TURN_BADGE_SIZE / 2,
			backgroundColor: colors.accent,
		},
		tag: {
			paddingHorizontal: spacing.sm,
			paddingVertical: 2,
			borderRadius: radius.full,
			backgroundColor: colors.accentDim,
		},
		tagText: {
			fontSize: font.xs,
			fontWeight: '600',
			color: colors.accent,
		},
		historyHeader: {
			flexDirection: 'row',
			alignItems: 'center',
			gap: spacing.xs,
		},
		historyRowText: {
			flex: 1,
			gap: 2,
		},
		rowPrimary: {
			fontSize: font.md,
			color: colors.text,
		},
		rowSecondary: {
			fontSize: font.sm,
			color: colors.textMuted,
		},
		emptyText: {
			fontSize: font.base,
			color: colors.textMuted,
			textAlign: 'center',
			marginTop: spacing.xl,
		},
	})
}
