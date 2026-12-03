// Per-game chat UI. Data comes from <ChatProvider> — see chatContext.tsx.
//
// Two exports, mounted at different levels of the game screen:
//
// - `ChatButton` — the floating affordance, third slot below BoardLegend and
//   ActionLog, so it lives inside the board container with them.
// - `ChatPanel` — the conversation. Mounted at the screen root (`styles.root`)
//   rather than inside the board container, so it covers the action bars too.
//   It is an absolutely-positioned view rather than a Modal so it stays inside
//   the screen's safe area and the layout's own chrome can react to it (the
//   top bars fade under it). It fills that container — a gap inside the safe
//   area at the top, the bottom of the layout's own bottom chrome at the bottom
//   — and only its bottom edge moves for the keyboard.

import { Ionicons } from '@expo/vector-icons'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
	FlatList,
	Pressable,
	StyleSheet,
	Text,
	TextInput,
	useWindowDimensions,
	View,
} from 'react-native'
import Animated, {
	Easing,
	runOnJS,
	useAnimatedKeyboard,
	useAnimatedStyle,
	useSharedValue,
	withDelay,
	withRepeat,
	withSequence,
	withTiming,
} from 'react-native-reanimated'
import { Avatar } from '../modules/Avatar'
import { EmojiPicker } from '../modules/EmojiPicker'
import { Modal } from '../modules/Modal'
import { useGamesStore } from '../stores/useGamesStore'
import type { Profile } from '../stores/useProfileStore'
import { colors, font, radius, shadow, spacing, z } from '../theme'
import {
	CHAT_MAX_CHARS,
	useChat,
	type ChatMessage,
	type ChatReaction,
	type ThreadMessage,
} from './chatContext'
import { chunkHeaderLabel, sentAtLabel, startsTimeChunk } from './chatTime'

// Translucent so the board stays faintly visible behind the conversation. The
// 0.9 is a product requirement, not an arbitrary style value.
const PANEL_BG = 'rgba(250, 243, 224, 0.9)'
const PANEL_CHROME_BG = 'rgba(235, 219, 184, 0.94)'

// The floating buttons' inset from the top of the board container. Slot 0's
// origin.
const BUTTON_INSET = spacing.sm

// Breathing room between the panel and the edges it stops short of — the top of
// its container, the sides, and the keyboard when one is up.
const PANEL_GAP = spacing.md

// Taps this far inside the panel's visible edge still dismiss: the panel is
// inset by `PANEL_GAP - DISMISS_SLOP` and pads the difference back with a
// transparent, tap-transparent ring, so the visible geometry is unchanged.
const DISMISS_SLOP = spacing.sm

// Typing row. Faces are capped because the panel is narrow — the same
// treatment (and the same reason) as GameTitle's tab faces.
const TYPING_AVATAR_SIZE = 20
const MAX_TYPING_FACES = 3
// One full up-and-down per dot, offset per dot so the three read as a wave
// travelling left to right rather than three synchronised bounces.
const WAVE_HALF_MS = 300
const WAVE_STAGGER_MS = 130
const WAVE_RISE = 3

// The tap-to-reveal send time expands and collapses rather than popping.
const REVEAL_MS = 180

// How long a jumped-to message (from a reply's quote) stays highlighted.
const FLASH_MS = 1200

// Long-press menu card: fixed so it can be placed above or below the bubble
// without measuring it first.
const MENU_HEIGHT = 2 * 44 + 2
const MENU_WIDTH = 180
const MENU_GAP = spacing.sm

// Where a long-pressed bubble sits on screen, in window coordinates.
type BubbleRect = { x: number; y: number; width: number; height: number }

export function ChatButton({
	anchorBottom,
	topOffset = 0,
}: {
	anchorBottom?: number
	topOffset?: number
}) {
	const { open, setOpen, unreadCount } = useChat()
	const SLOT = 32 + spacing.xs
	// Third floating slot. Anchor from the bottom (HUD) or the top (classic).
	const vpos =
		anchorBottom != null
			? { bottom: anchorBottom + 2 * SLOT }
			: { top: BUTTON_INSET + topOffset + 2 * SLOT }

	return (
		<Pressable
			onPress={() => setOpen(!open)}
			style={({ pressed }) => [
				styles.collapsed,
				vpos,
				pressed && styles.pressed,
			]}
			hitSlop={6}
			accessibilityLabel={
				unreadCount > 0
					? `Open chat, ${unreadCount} unread`
					: 'Open chat'
			}
		>
			<Ionicons name="chatbubble-outline" size={20} color={colors.text} />
			{unreadCount > 0 && (
				<View style={styles.badge}>
					<Text style={styles.badgeText}>
						{unreadCount > 9 ? '9+' : unreadCount}
					</Text>
				</View>
			)}
		</Pressable>
	)
}

export function ChatPanel({
	bottomOffset = 0,
	containerBottomInset = 0,
	playerOrder,
	profilesById,
	seatColors,
	meId,
}: {
	// Where the panel's bottom edge rests, as a distance up from the bottom of
	// the container it's mounted in. Callers line it up with the bottom of their
	// own bottom chrome — the HUD's floating dock, the classic screen's action
	// bar — so the conversation and the layout share a baseline.
	bottomOffset?: number
	// How far the container's own bottom edge already sits above the screen's
	// bottom edge. The keyboard's height is measured from the screen, so this is
	// what resolves it into the container's coordinates: the classic screen sits
	// inside a full safe area (so the safe-area bottom), the HUD runs to the
	// screen edge (so 0).
	containerBottomInset?: number
	playerOrder: string[]
	profilesById: Record<string, Profile>
	// Each seat's color, in seat order. Resolved once in `gameContext`
	// (`useGame().seatColors`) so this can't disagree with the board.
	seatColors: readonly string[]
	meId: string | undefined
}) {
	const {
		open,
		setOpen,
		messages,
		thread,
		send,
		retry,
		discard,
		typingIds,
		noteTyping,
		toggleReaction,
		findMessage,
	} = useChat()
	const [draft, setDraft] = useState('')
	// The message the composer is replying to, iMessage style.
	const [replyTarget, setReplyingTo] = useState<ThreadMessage | null>(null)
	// The long-pressed message and where its bubble is, while its menu is up.
	const [menu, setMenu] = useState<{
		message: ThreadMessage
		rect: BubbleRect
	} | null>(null)
	// The message the emoji picker is reacting to.
	const [reactingTo, setReactingTo] = useState<string | null>(null)
	const inputRef = useRef<TextInput>(null)

	// Closing drops any menu or picker. A reply target survives a close (like
	// the draft) but only while it's in this thread — a game switch drops it.
	useEffect(() => {
		if (!open) {
			setMenu(null)
			setReactingTo(null)
		}
	}, [open])
	const replyingTo =
		replyTarget && thread?.some((m) => m.id === replyTarget.id)
			? replyTarget
			: null

	// Spectators send into this thread but were never in a participant list, so
	// their profiles aren't in the store's cache. Without this they'd all
	// render as 'Player' — and a typing spectator as the '?' fallback avatar.
	const ensureProfiles = useGamesStore((s) => s.ensureProfiles)
	useEffect(() => {
		if (!messages || messages.length === 0) return
		ensureProfiles(messages.map((m) => m.sender))
	}, [messages, ensureProfiles])
	useEffect(() => {
		if (typingIds.length === 0) return
		ensureProfiles(typingIds)
	}, [typingIds, ensureProfiles])

	// The panel's top never moves: it sits PANEL_GAP below the top of its
	// container (which is already inside the safe area), keyboard or not. Only
	// the bottom edge tracks the keyboard, so the conversation shortens from
	// below rather than sliding up off the screen — and nothing about the header
	// or the message list moves under a keyboard opening.
	const keyboard = useAnimatedKeyboard()
	const bottomStyle = useAnimatedStyle(() => {
		const aboveKeyboard =
			keyboard.height.value > 0
				? keyboard.height.value - containerBottomInset + PANEL_GAP
				: 0
		return { bottom: Math.max(bottomOffset, aboveKeyboard) - DISMISS_SLOP }
	})

	// Sends are optimistic, so nothing waits on the previous one.
	const canSend = draft.trim().length > 0

	// An inverted list sticks to the bottom as messages arrive, which is what a
	// chat wants, and saves a manual scrollToEnd on every insert.
	const inverted = useMemo(
		() => (thread ? thread.slice().reverse() : []),
		[thread]
	)

	// iOS commits a pending autocorrect when a send clears the input, so the
	// corrected copy of what was just sent lands back in the composer, primed
	// to be sent twice. A whole multi-character change right after a send,
	// with the sent text's word count, is that echo: drop it.
	const lastSend = useRef<{ words: number; at: number } | null>(null)

	function onChangeDraft(v: string) {
		const sent = lastSend.current
		lastSend.current = null
		if (
			sent &&
			Date.now() - sent.at < AUTOCORRECT_ECHO_MS &&
			v.length > 1 &&
			wordCount(v) === sent.words
		) {
			inputRef.current?.clear()
			return
		}
		setDraft(v)
		noteTyping(v.trim().length > 0)
	}

	function onSend() {
		const text = draft.trim()
		if (!text) return
		lastSend.current = { words: wordCount(text), at: Date.now() }
		setDraft('')
		noteTyping(false)
		// A failure stays in the thread as a failed bubble with retry/remove,
		// so the draft isn't restored.
		send(text, replyingTo?.id ?? null)
		setReplyingTo(null)
	}

	function nameOf(uid: string): string {
		return uid === meId ? 'You' : (profilesById[uid]?.username ?? 'Player')
	}

	const reactingMessage = reactingTo
		? thread?.find((m) => m.id === reactingTo)
		: undefined
	const myReactions = reactingMessage
		? reactingMessage.reactions.filter((r) => r.u === meId).map((r) => r.e)
		: []

	if (!open) return null

	return (
		// A light scrim: the panel itself is the translucent element, and a
		// heavy backdrop on top of it would defeat glimpsing the board.
		<View style={styles.scrim}>
			{/* Behind the panel, so every tap outside it — including the slop
			    ring — dismisses. */}
			<Pressable
				style={StyleSheet.absoluteFill}
				onPress={() => setOpen(false)}
				accessibilityLabel="Close chat"
			/>

			{/* box-none: the slop ring isn't a tap target itself, so taps in it
			    fall through to the dismiss layer. */}
			<Animated.View
				pointerEvents="box-none"
				style={[styles.panelWrap, bottomStyle]}
			>
				{/* An opaque View swallows taps on its own (it sits above the
				    dismiss layer), so no Pressable is needed here — and a
				    Pressable would claim the touch responder and stop the
				    message list from scrolling on native. */}
				<View style={styles.panel}>
					<View style={styles.header}>
						<Text style={styles.title}>Chat</Text>
						<Pressable
							onPress={() => setOpen(false)}
							style={({ pressed }) => [
								styles.closeBtn,
								pressed && styles.pressed,
							]}
							accessibilityLabel="Close chat"
							hitSlop={14}
						>
							<Ionicons
								name="close"
								size={20}
								color={colors.textSecondary}
							/>
						</Pressable>
					</View>

					<ChatBody
						loading={thread === undefined}
						inverted={inverted}
						onRetry={retry}
						onDiscard={discard}
						onLongPress={(message, rect) =>
							setMenu({ message, rect })
						}
						onToggleReaction={toggleReaction}
						onAddReaction={setReactingTo}
						findMessage={findMessage}
						nameOf={nameOf}
						playerOrder={playerOrder}
						profilesById={profilesById}
						seatColors={seatColors}
						meId={meId}
					/>

					<TypingRow
						typingIds={typingIds}
						profilesById={profilesById}
					/>

					{replyingTo && (
						<ReplyBar
							name={nameOf(replyingTo.sender)}
							body={replyingTo.body}
							onCancel={() => setReplyingTo(null)}
						/>
					)}

					<ChatComposer
						inputRef={inputRef}
						draft={draft}
						setDraft={onChangeDraft}
						canSend={canSend}
						onSend={onSend}
					/>
				</View>
			</Animated.View>

			<MessageMenu
				menu={menu}
				mine={menu?.message.sender === meId}
				onDismiss={() => setMenu(null)}
				// The menu hands back its message rather than these reading
				// `menu`: the React Compiler hoists a closure's property reads
				// into render as cache keys, so `menu!.message` here threw on
				// every render with the menu closed.
				onReact={(message) => {
					setReactingTo(message.id)
					setMenu(null)
				}}
				onReply={(message) => {
					setReplyingTo(message)
					setMenu(null)
					inputRef.current?.focus()
				}}
			/>

			<EmojiPicker
				visible={!!reactingMessage}
				selected={myReactions}
				onPick={(emoji) => {
					if (reactingTo) toggleReaction(reactingTo, emoji)
					setReactingTo(null)
				}}
				onDismiss={() => setReactingTo(null)}
			/>
		</View>
	)
}

// iMessage's long-press: the pressed bubble lifts over a dim, with the menu
// beside it — below if there's room, above otherwise — on the bubble's side.
function MessageMenu({
	menu,
	mine,
	onDismiss,
	onReact,
	onReply,
}: {
	menu: { message: ThreadMessage; rect: BubbleRect } | null
	mine: boolean
	onDismiss: () => void
	onReact: (message: ThreadMessage) => void
	onReply: (message: ThreadMessage) => void
}) {
	const { width, height } = useWindowDimensions()
	if (!menu) return null
	const { rect, message } = menu
	const below = rect.y + rect.height + MENU_GAP + MENU_HEIGHT < height - 24
	const top = below
		? rect.y + rect.height + MENU_GAP
		: Math.max(24, rect.y - MENU_GAP - MENU_HEIGHT)
	const side = mine
		? { right: Math.max(spacing.sm, width - rect.x - rect.width) }
		: { left: Math.max(spacing.sm, rect.x) }

	return (
		<Modal
			visible
			onDismiss={onDismiss}
			fullScreenContent
			backdropStyle={styles.menuBackdrop}
		>
			<View
				pointerEvents="none"
				style={[
					styles.bubble,
					mine && styles.bubbleMine,
					styles.menuPreview,
					{
						left: rect.x,
						top: rect.y,
						width: rect.width,
						minHeight: rect.height,
					},
				]}
			>
				<Text style={mine ? styles.bubbleTextMine : styles.bubbleText}>
					{message.body}
				</Text>
			</View>
			<View style={[styles.menuCard, { top }, side]}>
				<MenuItem
					icon="happy-outline"
					label="React"
					onPress={() => onReact(message)}
				/>
				<View style={styles.menuDivider} />
				<MenuItem
					icon="arrow-undo-outline"
					label="Reply"
					onPress={() => onReply(message)}
				/>
			</View>
		</Modal>
	)
}

function MenuItem({
	icon,
	label,
	onPress,
}: {
	icon: React.ComponentProps<typeof Ionicons>['name']
	label: string
	onPress: () => void
}) {
	return (
		<Pressable
			onPress={onPress}
			style={({ pressed }) => [
				styles.menuItem,
				pressed && styles.menuItemPressed,
			]}
		>
			<Text style={styles.menuLabel}>{label}</Text>
			<Ionicons name={icon} size={18} color={colors.text} />
		</Pressable>
	)
}

// Pinned above the composer while replying: who and what, with a cancel.
function ReplyBar({
	name,
	body,
	onCancel,
}: {
	name: string
	body: string
	onCancel: () => void
}) {
	return (
		<View style={styles.replyBar}>
			<View style={styles.replyBarRail} />
			<View style={styles.replyBarText}>
				<Text style={styles.replyBarTitle}>Replying to {name}</Text>
				<Text style={styles.replyBarBody} numberOfLines={1}>
					{body}
				</Text>
			</View>
			<Pressable
				onPress={onCancel}
				hitSlop={10}
				accessibilityLabel="Cancel reply"
				style={({ pressed }) => pressed && styles.pressed}
			>
				<Ionicons
					name="close-circle"
					size={20}
					color={colors.textMuted}
				/>
			</Pressable>
		</View>
	)
}

function ChatBody({
	loading,
	inverted,
	onRetry,
	onDiscard,
	onLongPress,
	onToggleReaction,
	onAddReaction,
	findMessage,
	nameOf,
	playerOrder,
	profilesById,
	seatColors,
	meId,
}: {
	loading: boolean
	inverted: ThreadMessage[]
	onRetry: (id: string) => void
	onDiscard: (id: string) => void
	onLongPress: (message: ThreadMessage, rect: BubbleRect) => void
	onToggleReaction: (messageId: string, emoji: string) => void
	onAddReaction: (messageId: string) => void
	findMessage: (id: string) => ChatMessage | undefined
	nameOf: (uid: string) => string
	playerOrder: string[]
	profilesById: Record<string, Profile>
	// Each seat's color, in seat order. Resolved once in `gameContext`
	// (`useGame().seatColors`) so this can't disagree with the board.
	seatColors: readonly string[]
	meId: string | undefined
}) {
	// The one message showing its exact send time. One at a time, so a tap
	// elsewhere moves the detail rather than accumulating them.
	const [revealedId, setRevealedId] = useState<string | null>(null)
	// A message just jumped to from a reply's quote, briefly highlighted.
	const [flashId, setFlashId] = useState<string | null>(null)
	const listRef = useRef<FlatList<ThreadMessage>>(null)
	const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
	useEffect(
		() => () => {
			if (flashTimer.current) clearTimeout(flashTimer.current)
		},
		[]
	)

	// iMessage's "N Replies" under a message, newest reply last.
	const repliesTo = useMemo(() => {
		const out = new Map<string, string[]>()
		for (let i = inverted.length - 1; i >= 0; i -= 1) {
			const parent = inverted[i].reply_to
			if (!parent) continue
			out.set(parent, [...(out.get(parent) ?? []), inverted[i].id])
		}
		return out
	}, [inverted])

	function jumpTo(id: string) {
		const index = inverted.findIndex((m) => m.id === id)
		if (index < 0) return
		listRef.current?.scrollToIndex({
			index,
			animated: true,
			viewPosition: 0.5,
		})
		setFlashId(id)
		if (flashTimer.current) clearTimeout(flashTimer.current)
		flashTimer.current = setTimeout(() => setFlashId(null), FLASH_MS)
	}

	if (loading) {
		return (
			<View style={styles.centered}>
				<Text style={styles.empty}>Loading…</Text>
			</View>
		)
	}

	if (inverted.length === 0) {
		return (
			<View style={styles.centered}>
				<Text style={styles.empty}>No messages yet.</Text>
			</View>
		)
	}

	return (
		<FlatList
			ref={listRef}
			data={inverted}
			inverted
			keyExtractor={(m) => m.id}
			style={styles.list}
			contentContainerStyle={styles.listBody}
			keyboardShouldPersistTaps="handled"
			extraData={`${revealedId}|${flashId}`}
			// Rows vary in height, so a jump past the rendered window lands
			// near the target first and then settles on it.
			onScrollToIndexFailed={(info) => {
				listRef.current?.scrollToOffset({
					offset: info.averageItemLength * info.index,
					animated: false,
				})
				setTimeout(
					() =>
						listRef.current?.scrollToIndex({
							index: info.index,
							animated: true,
							viewPosition: 0.5,
						}),
					60
				)
			}}
			renderItem={({ item, index }) => {
				// The list is reversed, so index + 1 is the chronologically
				// previous message. A time chunk opens after a silence; a run
				// opens where the sender changes or a new chunk starts.
				const prev = inverted[index + 1]
				const startsChunk = startsTimeChunk(prev, item)
				const replies = repliesTo.get(item.id) ?? []
				const parent = item.reply_to
					? findMessage(item.reply_to)
					: undefined
				return (
					<MessageRow
						message={item}
						startsChunk={startsChunk}
						// A reply's quote separates it like a new run does.
						startsRun={
							startsChunk ||
							prev?.sender !== item.sender ||
							!!item.reply_to
						}
						revealed={revealedId === item.id}
						flashing={flashId === item.id}
						parent={item.reply_to ? (parent ?? null) : undefined}
						parentName={parent ? nameOf(parent.sender) : ''}
						replyCount={replies.length}
						onJumpToParent={() =>
							item.reply_to && jumpTo(item.reply_to)
						}
						onJumpToReplies={() =>
							replies.length &&
							jumpTo(replies[replies.length - 1])
						}
						onLongPress={(rect) => onLongPress(item, rect)}
						onToggleReaction={(emoji) =>
							onToggleReaction(item.id, emoji)
						}
						onAddReaction={() => onAddReaction(item.id)}
						nameOf={nameOf}
						onRetry={() => onRetry(item.id)}
						onDiscard={() => onDiscard(item.id)}
						onToggleReveal={() =>
							setRevealedId((id) =>
								id === item.id ? null : item.id
							)
						}
						playerOrder={playerOrder}
						profilesById={profilesById}
						seatColors={seatColors}
						meId={meId}
					/>
				)
			}}
		/>
	)
}

// Who else is composing right now. Pinned between the list and the composer
// rather than living inside the list, so it doesn't move when the thread is
// scrolled back. Absent — not blank — when nobody is typing: the list simply
// grows back into the space.
function TypingRow({
	typingIds,
	profilesById,
}: {
	typingIds: string[]
	profilesById: Record<string, Profile>
}) {
	if (typingIds.length === 0) return null

	const faces = typingIds.slice(0, MAX_TYPING_FACES)
	const overflow = typingIds.length - faces.length

	return (
		<View
			style={styles.typingRow}
			// One element to a screen reader — the faces and the dots are a
			// single statement, and neither half means anything alone.
			accessible
			accessibilityLabel={
				typingIds.length === 1
					? 'Someone is typing'
					: `${typingIds.length} people are typing`
			}
		>
			{faces.map((uid, i) => (
				<View key={uid} style={i > 0 && styles.typingFaceStacked}>
					<Avatar
						profile={profilesById[uid]}
						size={TYPING_AVATAR_SIZE}
					/>
				</View>
			))}
			{overflow > 0 && (
				<Text style={styles.typingOverflow}>+{overflow}</Text>
			)}
			<View style={[styles.bubble, styles.typingBubble]}>
				<WaveDot index={0} />
				<WaveDot index={1} />
				<WaveDot index={2} />
			</View>
		</View>
	)
}

// One dot of the wave. Its own component so the three shared values aren't
// built in a loop inside TypingRow's body.
function WaveDot({ index }: { index: number }) {
	const rise = useSharedValue(0)

	useEffect(() => {
		rise.value = withDelay(
			index * WAVE_STAGGER_MS,
			withRepeat(
				withSequence(
					withTiming(1, {
						duration: WAVE_HALF_MS,
						easing: Easing.inOut(Easing.quad),
					}),
					withTiming(0, {
						duration: WAVE_HALF_MS,
						easing: Easing.inOut(Easing.quad),
					})
				),
				-1
			)
		)
	}, [index, rise])

	const style = useAnimatedStyle(() => ({
		transform: [{ translateY: -rise.value * WAVE_RISE }],
	}))

	return <Animated.View style={[styles.typingDot, style]} />
}

const AUTOCORRECT_ECHO_MS = 1000

function wordCount(s: string): number {
	return s.trim().split(/\s+/).filter(Boolean).length
}

function ChatComposer({
	inputRef,
	draft,
	setDraft,
	canSend,
	onSend,
}: {
	inputRef: React.RefObject<TextInput | null>
	draft: string
	setDraft: (v: string) => void
	canSend: boolean
	onSend: () => void
}) {
	return (
		<View style={styles.inputRow}>
			<TextInput
				ref={inputRef}
				style={styles.input}
				value={draft}
				onChangeText={setDraft}
				placeholder="Say something…"
				placeholderTextColor={colors.textMuted}
				maxLength={CHAT_MAX_CHARS}
				multiline
				returnKeyType="send"
				onSubmitEditing={onSend}
				blurOnSubmit={false}
			/>
			<Pressable
				onPress={onSend}
				disabled={!canSend}
				style={({ pressed }) => [
					styles.sendBtn,
					!canSend && styles.sendBtnDisabled,
					pressed && canSend && styles.pressed,
				]}
				accessibilityLabel="Send message"
				// Left is capped at the row's gap so it doesn't eat taps on the
				// input's right edge.
				hitSlop={{ top: 14, bottom: 14, left: spacing.sm, right: 14 }}
			>
				<Ionicons
					name="send"
					size={18}
					color={canSend ? colors.white : colors.textMuted}
				/>
			</Pressable>
		</View>
	)
}

function MessageRow({
	message,
	startsChunk,
	startsRun,
	revealed,
	flashing,
	parent,
	parentName,
	replyCount,
	onJumpToParent,
	onJumpToReplies,
	onLongPress,
	onToggleReaction,
	onAddReaction,
	nameOf,
	onToggleReveal,
	onRetry,
	onDiscard,
	playerOrder,
	profilesById,
	seatColors,
	meId,
}: {
	message: ThreadMessage
	// First message after a silence of `CHAT_CHUNK_GAP_MS`: it carries the
	// centered time header.
	startsChunk: boolean
	// First message of a consecutive run by one sender, or of a time chunk: it
	// carries the name header and the extra separation from the run above.
	startsRun: boolean
	// Showing the send time under the bubble (toggled by a tap).
	revealed: boolean
	// Just jumped to from a reply's quote.
	flashing: boolean
	// What this message replies to: undefined when it isn't a reply, null
	// while the parent is unknown (being fetched, or deleted).
	parent: ChatMessage | null | undefined
	parentName: string
	// How many messages in the thread reply to this one.
	replyCount: number
	onJumpToParent: () => void
	onJumpToReplies: () => void
	onLongPress: (rect: BubbleRect) => void
	onToggleReaction: (emoji: string) => void
	onAddReaction: () => void
	nameOf: (uid: string) => string
	onToggleReveal: () => void
	onRetry: () => void
	onDiscard: () => void
	playerOrder: string[]
	profilesById: Record<string, Profile>
	// Each seat's color, in seat order. Resolved once in `gameContext`
	// (`useGame().seatColors`) so this can't disagree with the board.
	seatColors: readonly string[]
	meId: string | undefined
}) {
	const mine = message.sender === meId
	const seat = playerOrder.indexOf(message.sender)
	const name = profilesById[message.sender]?.username ?? 'Player'
	const outgoing = message.outgoing
	const bubbleRef = useRef<View>(null)

	function longPress() {
		// An unconfirmed send has no row to react or reply to yet.
		if (outgoing) return
		bubbleRef.current?.measureInWindow((x, y, width, height) =>
			onLongPress({ x, y, width, height })
		)
	}

	// A chunk header already separates the run from what's above it.
	const gap = startsRun && !startsChunk && styles.rowGroupStart

	// One element per cell, header included. An inverted list lays each cell's
	// children out column-reverse (it's how it keeps separators in place), so a
	// header returned as a sibling of the row lands *below* it.
	return (
		<View style={gap}>
			{startsChunk && (
				<Text style={styles.chunkHeader}>
					{chunkHeaderLabel(message.created_at)}
				</Text>
			)}
			<View style={[styles.row, mine && styles.rowMine]}>
				{!mine && startsRun && (
					<View style={styles.senderLine}>
						<Text
							style={[
								styles.sender,
								{
									color:
										seat >= 0
											? (seatColors[seat] ??
												colors.textSecondary)
											: colors.textSecondary,
								},
							]}
						>
							{name}
						</Text>
						{/* No seat means the sender isn't at the table — they're
						    spectating. Labeled once per run, alongside the name. */}
						{seat < 0 && (
							<Text style={styles.spectatorTag}>watching</Text>
						)}
					</View>
				)}
				{parent !== undefined && (
					<ReplyQuote
						parent={parent}
						parentName={parentName}
						replyMine={mine}
						parentMine={parent?.sender === meId}
						onPress={onJumpToParent}
					/>
				)}
				<Pressable
					ref={bubbleRef}
					onPress={onToggleReveal}
					onLongPress={longPress}
					delayLongPress={350}
					style={[
						styles.bubble,
						mine && styles.bubbleMine,
						outgoing?.status === 'sending' && styles.bubbleSending,
						outgoing?.status === 'failed' && styles.bubbleFailed,
						flashing && styles.bubbleFlash,
					]}
					accessibilityHint="Tap for the send time; long-press to react or reply"
				>
					<Text
						style={mine ? styles.bubbleTextMine : styles.bubbleText}
					>
						{message.body}
					</Text>
				</Pressable>
				{message.reactions.length > 0 && (
					<ReactionChips
						reactions={message.reactions}
						alignEnd={mine}
						meId={meId}
						nameOf={nameOf}
						onToggle={onToggleReaction}
						onAdd={onAddReaction}
					/>
				)}
				{replyCount > 0 && (
					<Pressable
						onPress={onJumpToReplies}
						hitSlop={6}
						style={({ pressed }) => pressed && styles.pressed}
					>
						<Text style={styles.replyCount}>
							{replyCount === 1
								? '1 Reply'
								: `${replyCount} Replies`}
						</Text>
					</Pressable>
				)}
				<Reveal open={revealed} alignEnd={mine}>
					<Text style={styles.sentDetail}>
						{sentAtLabel(message.created_at)}
					</Text>
				</Reveal>
				{outgoing?.status === 'failed' && (
					<View style={styles.failedLine}>
						<Text style={styles.failedText} numberOfLines={2}>
							Not sent
							{outgoing.error ? ` — ${outgoing.error}` : ''}
						</Text>
						<Pressable onPress={onRetry} hitSlop={8}>
							<Text style={styles.failedAction}>Retry</Text>
						</Pressable>
						<Pressable onPress={onDiscard} hitSlop={8}>
							<Text style={styles.failedAction}>Remove</Text>
						</Pressable>
					</View>
				)}
			</View>
		</View>
	)
}

// iMessage's quoted original above a reply: a faded, smaller copy of the
// message on its sender's side, with a rail curving down into the reply.
// Tapping it jumps to the original.
function ReplyQuote({
	parent,
	parentName,
	replyMine,
	parentMine,
	onPress,
}: {
	parent: ChatMessage | null
	parentName: string
	replyMine: boolean
	parentMine: boolean
	onPress: () => void
}) {
	return (
		<View style={[styles.quoteBlock, replyMine && styles.quoteBlockMine]}>
			<Pressable
				onPress={onPress}
				disabled={!parent}
				style={({ pressed }) => [
					styles.quote,
					parentMine ? styles.quoteSelfEnd : styles.quoteSelfStart,
					pressed && styles.pressed,
				]}
				accessibilityLabel={
					parent
						? `Reply to ${parentName}: ${parent.body}`
						: 'Reply to an earlier message'
				}
			>
				{parent && !parentMine && (
					<Text style={styles.quoteName}>{parentName}</Text>
				)}
				<Text style={styles.quoteText} numberOfLines={2}>
					{parent ? parent.body : 'Earlier message'}
				</Text>
			</Pressable>
			<View
				style={[
					styles.quoteRail,
					replyMine ? styles.quoteRailMine : styles.quoteRailTheirs,
				]}
			/>
		</View>
	)
}

// Reactions grouped by emoji in the order each was first added, with a count;
// the viewer's own are highlighted, and tapping a chip toggles theirs. The
// trailing chip opens the picker for another.
function ReactionChips({
	reactions,
	alignEnd,
	meId,
	nameOf,
	onToggle,
	onAdd,
}: {
	reactions: ChatReaction[]
	alignEnd: boolean
	meId: string | undefined
	nameOf: (uid: string) => string
	onToggle: (emoji: string) => void
	onAdd: () => void
}) {
	const groups = useMemo(() => {
		const out = new Map<string, string[]>()
		for (const r of reactions) out.set(r.e, [...(out.get(r.e) ?? []), r.u])
		return [...out.entries()]
	}, [reactions])

	return (
		<View style={[styles.reactions, alignEnd && styles.reactionsEnd]}>
			{groups.map(([emoji, users]) => {
				const minePicked = !!meId && users.includes(meId)
				return (
					<Pressable
						key={emoji}
						onPress={() => onToggle(emoji)}
						style={({ pressed }) => [
							styles.reactionChip,
							minePicked && styles.reactionChipMine,
							pressed && styles.pressed,
						]}
						accessibilityLabel={`${emoji} from ${users
							.map(nameOf)
							.join(', ')}`}
						accessibilityState={{ selected: minePicked }}
					>
						<Text style={styles.reactionEmoji}>{emoji}</Text>
						<Text
							style={[
								styles.reactionCount,
								minePicked && styles.reactionCountMine,
							]}
						>
							{users.length}
						</Text>
					</Pressable>
				)
			})}
			<Pressable
				onPress={onAdd}
				style={({ pressed }) => [
					styles.reactionChip,
					pressed && styles.pressed,
				]}
				accessibilityLabel="Add reaction"
				hitSlop={4}
			>
				<Ionicons
					name="happy-outline"
					size={14}
					color={colors.textSecondary}
				/>
				<Ionicons name="add" size={10} color={colors.textSecondary} />
			</Pressable>
		</View>
	)
}

// Expands to its content's height and fades in; collapses the same way, then
// unmounts. The content is laid out absolutely so it reports its natural height
// while the clip around it is still animating up from zero.
function Reveal({
	open,
	alignEnd,
	children,
}: {
	open: boolean
	alignEnd: boolean
	children: ReactNode
}) {
	const [mounted, setMounted] = useState(open)
	const [height, setHeight] = useState(0)
	const progress = useSharedValue(open ? 1 : 0)

	useEffect(() => {
		// Every row mounts closed; don't run a no-op animation for each.
		if (!open && progress.value === 0) return
		if (open) setMounted(true)
		progress.value = withTiming(
			open ? 1 : 0,
			{ duration: REVEAL_MS, easing: Easing.out(Easing.quad) },
			(finished) => {
				if (finished && !open) runOnJS(setMounted)(false)
			}
		)
	}, [open, progress])

	const style = useAnimatedStyle(() => ({
		height: progress.value * height,
		opacity: progress.value,
	}))

	if (!mounted) return null

	return (
		<Animated.View style={[styles.revealClip, style]}>
			<View
				style={[styles.revealContent, alignEnd && styles.revealEnd]}
				onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
			>
				{children}
			</View>
		</Animated.View>
	)
}

const styles = StyleSheet.create({
	// Third floating slot, stacked below BoardLegend (slot 0) and ActionLog
	// (slot 1). Vertical anchor is applied inline (top vs. bottom).
	collapsed: {
		position: 'absolute',
		right: spacing.sm,
		width: 32,
		height: 32,
		borderRadius: 16,
		backgroundColor: colors.card,
		borderWidth: 1,
		borderColor: colors.border,
		alignItems: 'center',
		justifyContent: 'center',
		boxShadow: shadow.card,
		zIndex: z.floatingButton,
	},
	badge: {
		position: 'absolute',
		top: -4,
		right: -4,
		minWidth: 16,
		height: 16,
		borderRadius: 8,
		paddingHorizontal: 3,
		backgroundColor: colors.error,
		alignItems: 'center',
		justifyContent: 'center',
	},
	badgeText: {
		fontSize: font.xs,
		fontWeight: '700',
		color: colors.white,
	},
	// The whole container it's mounted in: everything outside the panel is a
	// dismiss target, including the strip the layout's own bottom chrome
	// occupies (the panel covers it while open).
	scrim: {
		...StyleSheet.absoluteFill,
		// No dark shading: the panel itself is translucent, so the board stays
		// visible behind an open chat with no dimming.
		backgroundColor: 'transparent',
		zIndex: z.chat,
	},
	// Inset by the gap less the slop ring, which `panel` pads back — so the
	// panel's visible edge still sits PANEL_GAP from its container. `bottom` is
	// animated (see `bottomStyle`); the other three edges never move.
	panelWrap: {
		position: 'absolute',
		top: PANEL_GAP - DISMISS_SLOP,
		left: PANEL_GAP - DISMISS_SLOP,
		right: PANEL_GAP - DISMISS_SLOP,
		padding: DISMISS_SLOP,
	},
	panel: {
		flex: 1,
		backgroundColor: PANEL_BG,
		borderRadius: radius.md,
		borderWidth: 1,
		borderColor: colors.border,
		overflow: 'hidden',
		boxShadow: shadow.overlay,
	},
	header: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		paddingHorizontal: spacing.md,
		paddingVertical: spacing.sm,
		backgroundColor: PANEL_CHROME_BG,
		borderBottomWidth: 1,
		borderBottomColor: colors.border,
	},
	title: {
		fontSize: font.md,
		fontWeight: '700',
		color: colors.text,
	},
	closeBtn: {
		width: 28,
		height: 28,
		alignItems: 'center',
		justifyContent: 'center',
	},
	list: {
		flex: 1,
	},
	listBody: {
		padding: spacing.md,
		// Tight baseline: messages within one sender's run read as a block.
		// Run starts add their own separation via `rowGroupStart`.
		gap: 2,
	},
	centered: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
	},
	empty: {
		fontSize: font.sm,
		color: colors.textMuted,
	},
	// No `gap`: the reveal below the bubble is a 0-height child when closed,
	// and a gap would jump 2px the moment it mounts. Spacing is per child.
	row: {
		alignItems: 'flex-start',
	},
	rowMine: {
		alignItems: 'flex-end',
	},
	rowGroupStart: {
		// The run's first (oldest) message is the visual top of the run, so its
		// separation from the run above is a marginTop.
		marginTop: spacing.sm,
	},
	// iMessage-style: centered, small and subdued, with room above it to read
	// as a break in the conversation.
	chunkHeader: {
		alignSelf: 'center',
		marginTop: spacing.md,
		marginBottom: spacing.xs,
		fontSize: font.xs,
		fontWeight: '600',
		color: colors.textMuted,
	},
	revealClip: {
		alignSelf: 'stretch',
		overflow: 'hidden',
	},
	revealContent: {
		position: 'absolute',
		top: 0,
		left: 0,
		right: 0,
		alignItems: 'flex-start',
	},
	revealEnd: {
		alignItems: 'flex-end',
	},
	sentDetail: {
		paddingTop: 2,
		paddingHorizontal: spacing.xs,
		fontSize: font.xs,
		color: colors.textMuted,
	},
	senderLine: {
		marginBottom: 2,
		flexDirection: 'row',
		alignItems: 'center',
		gap: spacing.xs,
	},
	sender: {
		fontSize: font.xs,
		fontWeight: '700',
		paddingHorizontal: spacing.xs,
	},
	spectatorTag: {
		fontSize: font.xs,
		fontWeight: '600',
		color: colors.textMuted,
		backgroundColor: PANEL_CHROME_BG,
		borderRadius: radius.sm,
		paddingHorizontal: spacing.xs,
	},
	bubble: {
		maxWidth: '85%',
		backgroundColor: colors.card,
		borderWidth: 1,
		borderColor: colors.border,
		borderRadius: radius.md,
		paddingHorizontal: spacing.sm,
		paddingVertical: spacing.xs,
		boxShadow: shadow.bar,
	},
	bubbleMine: {
		backgroundColor: colors.accent,
		borderColor: colors.accent,
	},
	// Optimistic: shown at once, dimmed until the server confirms it.
	bubbleSending: {
		opacity: 0.6,
	},
	bubbleFailed: {
		opacity: 0.6,
		borderColor: colors.error,
	},
	failedLine: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: spacing.sm,
		paddingTop: 2,
		paddingHorizontal: spacing.xs,
		maxWidth: '85%',
	},
	failedText: {
		flexShrink: 1,
		fontSize: font.xs,
		color: colors.error,
	},
	failedAction: {
		fontSize: font.xs,
		fontWeight: '700',
		color: colors.error,
	},
	bubbleText: {
		fontSize: font.base,
		color: colors.text,
	},
	bubbleTextMine: {
		fontSize: font.base,
		color: colors.white,
	},
	// Horizontal padding matches `listBody` so the faces sit in the same column
	// as the message bubbles above them.
	typingRow: {
		flexDirection: 'row',
		alignItems: 'center',
		paddingHorizontal: spacing.md,
		paddingBottom: spacing.xs,
	},
	typingFaceStacked: {
		marginLeft: -TYPING_AVATAR_SIZE / 3,
	},
	typingOverflow: {
		marginLeft: spacing.xs,
		fontSize: font.xs,
		fontWeight: '700',
		color: colors.textSecondary,
	},
	// Reuses the incoming-bubble chrome so it reads as a message being
	// composed; only the padding differs, since it holds dots rather than text.
	typingBubble: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 3,
		marginLeft: spacing.xs,
		paddingHorizontal: spacing.sm,
		paddingVertical: 6,
	},
	typingDot: {
		width: 4,
		height: 4,
		borderRadius: 2,
		backgroundColor: colors.textMuted,
	},
	inputRow: {
		flexDirection: 'row',
		alignItems: 'flex-end',
		gap: spacing.sm,
		paddingHorizontal: spacing.md,
		paddingVertical: spacing.sm,
		borderTopWidth: 1,
		borderTopColor: colors.border,
		backgroundColor: PANEL_CHROME_BG,
	},
	input: {
		flex: 1,
		minHeight: 40,
		maxHeight: 120,
		backgroundColor: colors.card,
		borderWidth: 1,
		borderColor: colors.border,
		borderRadius: radius.md,
		paddingHorizontal: spacing.sm,
		paddingVertical: spacing.xs,
		fontSize: font.base,
		color: colors.text,
		outlineWidth: 0,
	},
	sendBtn: {
		width: 40,
		height: 40,
		borderRadius: 20,
		backgroundColor: colors.brand,
		alignItems: 'center',
		justifyContent: 'center',
		boxShadow: shadow.card,
	},
	// No `cursor` override: RN's CursorValue only admits auto|pointer, and the
	// default arrow is already what a disabled affordance should show.
	// Sits flat too — a disabled button shouldn't look liftable.
	sendBtnDisabled: {
		backgroundColor: colors.cardAlt,
		boxShadow: 'none',
	},
	bubbleFlash: {
		borderColor: colors.brand,
		borderWidth: 2,
	},
	// --- Replies ---
	quoteBlock: {
		alignSelf: 'stretch',
		alignItems: 'flex-start',
	},
	quoteBlockMine: {
		alignItems: 'flex-end',
	},
	quote: {
		maxWidth: '75%',
		opacity: 0.55,
		backgroundColor: colors.card,
		borderWidth: 1,
		borderColor: colors.border,
		borderRadius: radius.md,
		paddingHorizontal: spacing.sm,
		paddingVertical: 3,
	},
	quoteSelfStart: {
		alignSelf: 'flex-start',
	},
	quoteSelfEnd: {
		alignSelf: 'flex-end',
	},
	quoteName: {
		fontSize: font.xs,
		fontWeight: '700',
		color: colors.textSecondary,
	},
	quoteText: {
		fontSize: font.sm,
		color: colors.text,
	},
	// The hook from the quote into the reply's bubble: a short line down the
	// reply's outer edge, curving in at the bottom.
	quoteRail: {
		width: spacing.md,
		height: spacing.sm + 2,
		borderColor: colors.textMuted,
		borderBottomWidth: 1.5,
		opacity: 0.6,
	},
	quoteRailTheirs: {
		marginLeft: spacing.sm,
		borderLeftWidth: 1.5,
		borderBottomLeftRadius: radius.sm,
	},
	quoteRailMine: {
		marginRight: spacing.sm,
		borderRightWidth: 1.5,
		borderBottomRightRadius: radius.sm,
	},
	replyCount: {
		paddingTop: 2,
		paddingHorizontal: spacing.xs,
		fontSize: font.xs,
		fontWeight: '600',
		color: colors.accent,
	},
	replyBar: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: spacing.sm,
		paddingHorizontal: spacing.md,
		paddingVertical: spacing.xs,
		borderTopWidth: 1,
		borderTopColor: colors.border,
		backgroundColor: PANEL_CHROME_BG,
	},
	replyBarRail: {
		alignSelf: 'stretch',
		width: 3,
		borderRadius: 2,
		backgroundColor: colors.accent,
	},
	replyBarText: {
		flex: 1,
	},
	replyBarTitle: {
		fontSize: font.xs,
		fontWeight: '700',
		color: colors.textSecondary,
	},
	replyBarBody: {
		fontSize: font.sm,
		color: colors.text,
	},
	// --- Reactions ---
	reactions: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: spacing.xs,
		maxWidth: '85%',
		// Tucked up under the bubble's edge, as most chat apps do.
		marginTop: -spacing.xs,
		paddingHorizontal: spacing.xs,
	},
	reactionsEnd: {
		justifyContent: 'flex-end',
	},
	reactionChip: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 3,
		minHeight: 24,
		paddingHorizontal: 6,
		borderRadius: 12,
		backgroundColor: colors.card,
		borderWidth: 1,
		borderColor: colors.border,
		boxShadow: shadow.bar,
	},
	reactionChipMine: {
		borderColor: colors.accent,
		backgroundColor: 'rgba(59, 127, 191, 0.14)',
	},
	reactionEmoji: {
		fontSize: font.sm,
	},
	reactionCount: {
		fontSize: font.xs,
		fontWeight: '600',
		color: colors.textSecondary,
	},
	reactionCountMine: {
		color: colors.accent,
	},
	// --- Long-press menu ---
	menuBackdrop: {
		backgroundColor: 'rgba(0,0,0,0.35)',
	},
	menuPreview: {
		position: 'absolute',
		maxWidth: undefined,
		boxShadow: shadow.overlay,
	},
	menuCard: {
		position: 'absolute',
		width: MENU_WIDTH,
		height: MENU_HEIGHT,
		backgroundColor: colors.card,
		borderRadius: radius.md,
		borderWidth: 1,
		borderColor: colors.border,
		overflow: 'hidden',
		boxShadow: shadow.overlay,
	},
	menuItem: {
		height: 44,
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		paddingHorizontal: spacing.md,
	},
	menuItemPressed: {
		backgroundColor: colors.cardAlt,
	},
	menuLabel: {
		fontSize: font.base,
		color: colors.text,
	},
	menuDivider: {
		height: 1,
		backgroundColor: colors.border,
	},
	pressed: {
		opacity: 0.7,
	},
})
