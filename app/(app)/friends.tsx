import { useAuth } from '@/lib/auth'
import {
	contactsAvailable,
	dismissContactSuggestion,
	loadContactSuggestions,
	requestContactsPermission,
	useContactsPermission,
	type ContactsPermission,
} from '@/lib/contacts'
import { Avatar } from '@/lib/modules/Avatar'
import { Button } from '@/lib/modules/Button'
import {
	ContactSuggestion,
	IncomingRequest,
	OutgoingRequest,
	useFriendsStore,
} from '@/lib/stores/useFriendsStore'
import { useProfileStore, type Profile } from '@/lib/stores/useProfileStore'
import { useTheme } from '@/lib/ThemeContext'
import { ColorScheme, font, radius, spacing } from '@/lib/theme'
import { Ionicons } from '@expo/vector-icons'
import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
	ActivityIndicator,
	Pressable,
	Linking,
	ScrollView,
	Share,
	StyleSheet,
	Text,
	View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

const INVITE_MESSAGE =
	'Play Catan bonuses and curses with me: https://apps.apple.com/us/app/settled-bonuses-and-curses/id6763673208'

function invite() {
	Share.share({ message: INVITE_MESSAGE }).catch(() => {})
}

export default function FriendsScreen() {
	const router = useRouter()
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const friends = useFriendsStore((s) => s.friends)
	const pendingIncoming = useFriendsStore((s) => s.pendingIncoming)
	const pendingOutgoing = useFriendsStore((s) => s.pendingOutgoing)
	const loading = useFriendsStore((s) => s.loading)
	const contactSuggestions = useFriendsStore((s) => s.contactSuggestions)
	const { user } = useAuth()
	const { permission, refresh, setPermission } = useContactsPermission()
	// Also re-read on focus: the onboarding screen can grant it while this
	// screen sits mounted underneath.
	useFocusEffect(
		useCallback(() => {
			refresh()
		}, [refresh])
	)

	// A grant from the banner or Settings: the launch match found nothing to
	// read. Deduped, so this is a no-op once a match has run.
	useEffect(() => {
		if (permission === 'granted' && user?.id)
			loadContactSuggestions(user.id, user.phone)
	}, [permission, user?.id, user?.phone])

	const askForContacts =
		contactsAvailable &&
		(permission === 'undetermined' ||
			permission === 'denied' ||
			permission === 'blocked')

	// The match ran at launch; anyone befriended or requested since (from
	// either side) drops out here rather than waiting for the next launch.
	const suggestion = useMemo(() => {
		const taken = new Set([
			...friends.map((f) => f.otherId),
			...pendingIncoming.map((r) => r.profile.id),
			...pendingOutgoing.map((r) => r.profile.id),
		])
		return contactSuggestions.find((c) => !taken.has(c.id))
	}, [contactSuggestions, friends, pendingIncoming, pendingOutgoing])

	const showBanner = pendingIncoming.length + pendingOutgoing.length > 0

	return (
		<SafeAreaView style={styles.safe} edges={['top', 'left', 'right']}>
			<ScrollView contentContainerStyle={styles.container}>
				<View style={styles.header}>
					<Text style={styles.title}>Friends</Text>
					<View style={styles.headerActions}>
						<Pressable
							onPress={invite}
							style={({ pressed }) => [
								styles.addButton,
								pressed && styles.pressed,
							]}
							hitSlop={8}
							accessibilityLabel="Invite friends to Settled"
						>
							<Ionicons
								name="share-outline"
								size={22}
								color={colors.text}
							/>
						</Pressable>
						<Pressable
							onPress={() => router.push('/send-request')}
							style={({ pressed }) => [
								styles.addButton,
								pressed && styles.pressed,
							]}
							hitSlop={8}
							accessibilityLabel="Add friend"
						>
							<Ionicons
								name="person-add-outline"
								size={22}
								color={colors.text}
							/>
						</Pressable>
					</View>
				</View>

				{askForContacts && (
					<EnableContactsBanner
						blocked={permission === 'blocked'}
						onResult={setPermission}
					/>
				)}

				{suggestion && (
					<SuggestionBanner
						key={suggestion.id}
						suggestion={suggestion}
					/>
				)}

				{showBanner && (
					<ManageRequestsBanner
						incoming={pendingIncoming}
						outgoing={pendingOutgoing}
					/>
				)}

				{loading && friends.length === 0 ? (
					<ActivityIndicator color={colors.textMuted} />
				) : friends.length === 0 ? (
					<Text style={styles.emptyText}>
						No friends yet. Tap + to add one.
					</Text>
				) : (
					<View style={styles.list}>
						{friends.map((f) => (
							<FriendRow key={f.otherId} profile={f.profile} />
						))}
					</View>
				)}
			</ScrollView>
		</SafeAreaView>
	)
}

function ManageRequestsBanner({
	incoming,
	outgoing,
}: {
	incoming: IncomingRequest[]
	outgoing: OutgoingRequest[]
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	return (
		<View style={styles.banner}>
			{incoming.length > 0 && (
				<View style={styles.bannerSection}>
					<Text style={styles.bannerHeading}>Requests</Text>
					{incoming.map((r) => (
						<IncomingRow key={r.request.id} incoming={r} />
					))}
				</View>
			)}
			{outgoing.length > 0 && (
				<View style={styles.bannerSection}>
					<Text style={styles.bannerHeading}>Sent</Text>
					{outgoing.map((r) => (
						<OutgoingRow key={r.request.id} outgoing={r} />
					))}
				</View>
			)}
		</View>
	)
}

function EnableContactsBanner({
	blocked,
	onResult,
}: {
	blocked: boolean
	onResult: (permission: ContactsPermission) => void
}) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])

	async function onPress() {
		if (blocked) {
			// Picked up by the foreground re-read on the way back.
			Linking.openSettings()
			return
		}
		const next = await requestContactsPermission().catch(
			() => 'denied' as const
		)
		// Answering here counts as the onboarding, so it never pushes later.
		if (next === 'granted')
			useProfileStore.getState().markContactsOnboarded()
		onResult(next)
	}

	return (
		<View style={[styles.banner, styles.row]}>
			<Ionicons
				name="people-circle-outline"
				size={36}
				color={colors.brand}
			/>
			<View style={styles.rowText}>
				<Text style={styles.enableTitle}>
					Find your friends on Settled
				</Text>
				<Text style={styles.rowContact}>
					{blocked
						? 'Turn on contacts access in Settings to see who is already playing.'
						: 'Turn on contacts to see who is already playing.'}
				</Text>
			</View>
			<Button onPress={onPress} style={styles.rowAction}>
				{blocked ? 'Settings' : 'Turn on'}
			</Button>
		</View>
	)
}

function SuggestionBanner({ suggestion }: { suggestion: ContactSuggestion }) {
	const { user } = useAuth()
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const sendRequest = useFriendsStore((s) => s.sendRequest)
	const removeContactSuggestion = useFriendsStore(
		(s) => s.removeContactSuggestion
	)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)

	async function onAdd() {
		if (!user?.id) return
		setBusy(true)
		setError(null)
		const { error } = await sendRequest(user.id, suggestion.id)
		setBusy(false)
		if (error) setError(error)
		else removeContactSuggestion(suggestion.id)
	}

	function onDismiss() {
		if (user?.id) dismissContactSuggestion(user.id, suggestion.id)
	}

	return (
		<View style={styles.banner}>
			<Text style={styles.bannerHeading}>From your contacts</Text>
			<View style={styles.row}>
				<Avatar profile={suggestion} size={40} />
				<View style={styles.rowText}>
					<Text style={styles.rowUsername} numberOfLines={1}>
						{suggestion.username}
					</Text>
					{!!suggestion.contactName && (
						<Text style={styles.rowContact} numberOfLines={1}>
							{suggestion.contactName}
						</Text>
					)}
				</View>
				<Button
					onPress={onAdd}
					loading={busy}
					disabled={busy}
					style={styles.rowAction}
				>
					Add
				</Button>
				<Pressable
					onPress={onDismiss}
					disabled={busy}
					hitSlop={8}
					style={({ pressed }) => pressed && styles.pressed}
					accessibilityLabel="Dismiss suggestion"
				>
					<Ionicons name="close" size={22} color={colors.textMuted} />
				</Pressable>
			</View>
			{error && <Text style={styles.errorText}>{error}</Text>}
		</View>
	)
}

function IncomingRow({ incoming }: { incoming: IncomingRequest }) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const acceptRequest = useFriendsStore((s) => s.acceptRequest)
	const rejectRequest = useFriendsStore((s) => s.rejectRequest)
	const [busy, setBusy] = useState<'accept' | 'reject' | null>(null)
	const [error, setError] = useState<string | null>(null)

	async function onAccept() {
		setBusy('accept')
		setError(null)
		const { error } = await acceptRequest(incoming.request.id)
		setBusy(null)
		if (error) setError(error)
	}

	async function onReject() {
		setBusy('reject')
		setError(null)
		const { error } = await rejectRequest(incoming.request.id)
		setBusy(null)
		if (error) setError(error)
	}

	return (
		<View>
			<View style={styles.row}>
				<Avatar profile={incoming.profile} size={40} />
				<Text style={styles.rowUsername} numberOfLines={1}>
					{incoming.profile.username}
				</Text>
				<Button
					onPress={onAccept}
					loading={busy === 'accept'}
					disabled={busy !== null}
					style={styles.rowAction}
				>
					Accept
				</Button>
				<Button
					variant="secondary"
					onPress={onReject}
					loading={busy === 'reject'}
					disabled={busy !== null}
					style={styles.rowAction}
				>
					Reject
				</Button>
			</View>
			{error && <Text style={styles.errorText}>{error}</Text>}
		</View>
	)
}

function OutgoingRow({ outgoing }: { outgoing: OutgoingRequest }) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const cancelRequest = useFriendsStore((s) => s.cancelRequest)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)

	async function onCancel() {
		setBusy(true)
		setError(null)
		const { error } = await cancelRequest(outgoing.request.id)
		setBusy(false)
		if (error) setError(error)
	}

	return (
		<View>
			<View style={styles.row}>
				<Avatar profile={outgoing.profile} size={40} />
				<Text style={styles.rowUsername} numberOfLines={1}>
					{outgoing.profile.username}
				</Text>
				<Button
					variant="secondary"
					onPress={onCancel}
					loading={busy}
					disabled={busy}
					style={styles.rowAction}
				>
					Cancel
				</Button>
			</View>
			{error && <Text style={styles.errorText}>{error}</Text>}
		</View>
	)
}

function FriendRow({ profile }: { profile: Profile }) {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	return (
		<View style={styles.row}>
			<Avatar profile={profile} size={40} />
			<Text style={styles.rowUsername} numberOfLines={1}>
				{profile.username}
			</Text>
		</View>
	)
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
		headerActions: {
			flexDirection: 'row',
			gap: spacing.sm,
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
		enableTitle: {
			fontSize: font.base,
			fontWeight: '600',
			color: colors.text,
		},
		banner: {
			borderWidth: 1,
			borderColor: colors.border,
			backgroundColor: colors.card,
			borderRadius: radius.md,
			padding: spacing.md,
			gap: spacing.md,
		},
		bannerSection: {
			gap: spacing.sm,
		},
		bannerHeading: {
			fontSize: font.sm,
			fontWeight: '600',
			letterSpacing: 0.5,
			textTransform: 'uppercase',
			color: colors.textSecondary,
		},
		list: {
			gap: spacing.sm,
		},
		row: {
			flexDirection: 'row',
			alignItems: 'center',
			gap: spacing.sm,
		},
		rowUsername: {
			flex: 1,
			fontSize: font.md,
			color: colors.text,
		},
		rowText: {
			flex: 1,
		},
		rowContact: {
			fontSize: font.sm,
			color: colors.textMuted,
		},
		rowAction: {
			paddingHorizontal: spacing.md,
			minHeight: 40,
			paddingVertical: 0,
		},
		emptyText: {
			fontSize: font.base,
			color: colors.textMuted,
			textAlign: 'center',
			marginTop: spacing.xl,
		},
		errorText: {
			color: colors.error,
			fontSize: font.sm,
			marginTop: spacing.xs,
		},
	})
}
