import { useAdminStore } from '@/lib/admin'
import { useAuth } from '@/lib/auth'
import { parseColorPrefs } from '@/lib/catan/colors'
import { Avatar } from '@/lib/modules/Avatar'
import { Button } from '@/lib/modules/Button'
import { ConfirmModal } from '@/lib/modules/ConfirmModal'
import { Input } from '@/lib/modules/Input'
import {
	DEFAULT_NOTIFICATION_PREFS,
	deregisterCurrentToken,
	getPushPermissionStatus,
	parseNotificationPrefs,
	setAppBadge,
	type NotificationPrefs,
	type PushPermissionStatus,
} from '@/lib/notifications'
import { clearAllUserStores } from '@/lib/stores'
import {
	parsePlayPrefs,
	useProfileStore,
	type PlayPrefs,
} from '@/lib/stores/useProfileStore'
import { supabase } from '@/lib/supabase'
import { ColorScheme, font, radius, spacing } from '@/lib/theme'
import { ThemeMode, useTheme } from '@/lib/ThemeContext'
import { bannedUsernameError } from '@/lib/username'
import { VERSION_LABEL } from '@/lib/version'
import * as ImagePicker from 'expo-image-picker'
import { useFocusEffect, useRouter } from 'expo-router'
import * as Updates from 'expo-updates'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
	ActivityIndicator,
	Animated,
	Linking,
	Platform,
	Pressable,
	ScrollView,
	StyleSheet,
	Switch,
	Text,
	View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

const USERNAME_REGEX = /^[a-zA-Z0-9_]+$/

// `currentUsername` grandfathers a reserved name the user already holds, so
// opening edit on it never flashes an error.
function validateUsername(
	value: string,
	currentUsername?: string | null
): string | null {
	if (value.length < 3) return 'At least 3 characters'
	if (value.length > 20) return '20 characters max'
	if (!USERNAME_REGEX.test(value)) return 'Letters, numbers, underscores only'
	return bannedUsernameError(value, currentUsername)
}

const THEME_OPTIONS: { key: ThemeMode; label: string }[] = [
	{ key: 'light', label: 'Light' },
	{ key: 'dark', label: 'Dark' },
	{ key: 'system', label: 'System' },
]

export default function AccountScreen() {
	const { user, signOut } = useAuth()
	const router = useRouter()
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const profile = useProfileStore((s) => s.profile)
	const loadProfile = useProfileStore((s) => s.loadProfile)
	const updateUsername = useProfileStore((s) => s.updateUsername)
	const updateAvatarPath = useProfileStore((s) => s.updateAvatarPath)
	const clearProfile = useProfileStore((s) => s.clearProfile)
	const deleteAccount = useProfileStore((s) => s.deleteAccount)
	const actingAs = useAdminStore((s) => s.actingAs)

	const [editing, setEditing] = useState(false)
	const [draft, setDraft] = useState('')
	const [formatError, setFormatError] = useState<string | null>(null)
	const [checking, setChecking] = useState(false)
	const [taken, setTaken] = useState(false)
	const [saving, setSaving] = useState(false)
	const [saveError, setSaveError] = useState<string | null>(null)
	const [uploading, setUploading] = useState(false)
	const [uploadError, setUploadError] = useState<string | null>(null)
	const [confirmingDelete, setConfirmingDelete] = useState(false)
	const [deleting, setDeleting] = useState(false)
	const [deleteError, setDeleteError] = useState<string | null>(null)

	const checkSeq = useRef(0)

	useEffect(() => {
		if (user && !profile) {
			loadProfile(user.id)
		}
	}, [user, profile, loadProfile])

	useEffect(() => {
		if (!editing) return
		setFormatError(null)
		setTaken(false)
		setSaveError(null)

		const err = validateUsername(draft, profile?.username)
		if (err) {
			setFormatError(err)
			return
		}
		if (draft === profile?.username) return

		const seq = ++checkSeq.current
		setChecking(true)
		const handle = setTimeout(async () => {
			const { count, error } = await supabase
				.from('profiles')
				.select('id', { count: 'exact', head: true })
				.ilike('username', draft)
				.neq('id', user!.id)
			if (seq !== checkSeq.current) return
			setChecking(false)
			if (!error) setTaken((count ?? 0) > 0)
		}, 400)

		return () => clearTimeout(handle)
	}, [draft, editing, profile?.username, user])

	function startEditing() {
		setDraft(profile?.username ?? '')
		setFormatError(null)
		setTaken(false)
		setSaveError(null)
		setEditing(true)
	}

	function cancelEditing() {
		setEditing(false)
		setDraft('')
	}

	async function handleSave() {
		if (!profile) return
		const err = validateUsername(draft, profile.username)
		if (err) {
			setFormatError(err)
			return
		}
		setSaving(true)
		setSaveError(null)
		const { error } = await updateUsername(draft)
		setSaving(false)
		if (error) {
			setSaveError(error)
			return
		}
		setEditing(false)
	}

	async function handleChangePhoto() {
		if (!user) return
		setUploadError(null)

		const perm = await ImagePicker.requestMediaLibraryPermissionsAsync()
		if (!perm.granted) {
			setUploadError('Photo library permission is required.')
			return
		}

		const result = await ImagePicker.launchImageLibraryAsync({
			mediaTypes: ['images'],
			allowsEditing: true,
			aspect: [1, 1],
			quality: 0.7,
			base64: true,
		})
		if (result.canceled || !result.assets[0]?.base64) return

		setUploading(true)
		try {
			const binary = atob(result.assets[0].base64)
			const bytes = new Uint8Array(binary.length)
			for (let i = 0; i < binary.length; i++) {
				bytes[i] = binary.charCodeAt(i)
			}
			const path = `${user.id}/avatar.jpg`
			const { error: uploadErr } = await supabase.storage
				.from('avatars')
				.upload(path, bytes, {
					contentType: 'image/jpeg',
					upsert: true,
				})
			if (uploadErr) {
				setUploadError('Upload failed. Try again.')
				return
			}
			const { error: dbErr } = await updateAvatarPath(path)
			if (dbErr) {
				setUploadError(dbErr)
				return
			}
		} finally {
			setUploading(false)
		}
	}

	async function handleSignOut() {
		await deregisterCurrentToken()
		// The store clears to `undefined`, which `useAppBadge` deliberately
		// ignores — so a signed-out icon would keep the last player's count.
		await setAppBadge(0)
		clearProfile()
		clearAllUserStores()
		await signOut()
		router.replace('/')
	}

	async function handleDeleteAccount() {
		setDeleting(true)
		setDeleteError(null)
		const { error } = await deleteAccount()
		if (error) {
			setDeleting(false)
			setDeleteError(error)
			return
		}
		setConfirmingDelete(false)
		// The account is gone; the local teardown is the same as a sign out.
		// Its `push_tokens` delete is a no-op — the row went with the profile.
		await handleSignOut()
	}

	const colorPrefsSet = parseColorPrefs(profile?.color_prefs).length > 0

	const saveDisabled =
		saving ||
		checking ||
		!!formatError ||
		taken ||
		draft === profile?.username ||
		draft.length < 3

	const usernameError =
		formatError ?? (taken ? 'Username already taken' : saveError)

	return (
		<SafeAreaView style={styles.safe} edges={['top', 'left', 'right']}>
			<ScrollView contentContainerStyle={styles.container}>
				<View style={styles.avatarSection}>
					<View>
						<Avatar profile={profile} size={112} />
						{uploading && (
							<View style={styles.avatarOverlay}>
								<ActivityIndicator color={colors.white} />
							</View>
						)}
					</View>
					<Pressable onPress={handleChangePhoto} disabled={uploading}>
						<Text style={styles.changePhoto}>
							{uploading ? 'Uploading…' : 'Change photo'}
						</Text>
					</Pressable>
					{uploadError && (
						<Text style={styles.errorText}>{uploadError}</Text>
					)}
					<Text style={styles.displayUsername}>
						{profile?.username ?? ''}
					</Text>
				</View>

				<View style={styles.section}>
					<Text style={styles.sectionLabel}>Username</Text>
					{editing ? (
						<View style={styles.editBlock}>
							<Input
								value={draft}
								onChangeText={setDraft}
								autoCapitalize="none"
								autoCorrect={false}
								maxLength={20}
								autoFocus
								error={usernameError ?? undefined}
								hint={
									!usernameError && checking
										? 'Checking…'
										: undefined
								}
							/>
							<View style={styles.editActions}>
								<Button
									variant="secondary"
									onPress={cancelEditing}
									style={styles.editButton}
								>
									Cancel
								</Button>
								<Button
									loading={saving}
									disabled={saveDisabled}
									onPress={handleSave}
									style={styles.editButton}
								>
									Save
								</Button>
							</View>
						</View>
					) : (
						<Pressable
							onPress={startEditing}
							style={({ pressed }) => [
								styles.row,
								pressed && styles.rowPressed,
							]}
						>
							<Text style={styles.rowValue}>
								{profile?.username ?? 'Set username'}
							</Text>
							<Text style={styles.rowAction}>Edit</Text>
						</Pressable>
					)}
				</View>

				<View style={styles.section}>
					<Text style={styles.sectionLabel}>Appearance</Text>
					<ThemeSegmentControl />
				</View>

				<View style={styles.section}>
					<Text style={styles.sectionLabel}>Colors</Text>
					<Pressable
						onPress={() => router.push('/player-colors')}
						style={({ pressed }) => [
							styles.row,
							pressed && styles.rowPressed,
						]}
					>
						<Text style={styles.rowValue}>Player colors</Text>
						<Text style={styles.rowAction}>
							{colorPrefsSet ? 'Ranked' : 'No preference'}
						</Text>
					</Pressable>
				</View>

				<View style={styles.section}>
					<Text style={styles.sectionLabel}>Gameplay</Text>
					<GameplaySettings />
				</View>

				{Platform.OS !== 'web' && (
					<View style={styles.section}>
						<Text style={styles.sectionLabel}>Notifications</Text>
						<NotificationsSettings />
					</View>
				)}

				<View style={styles.section}>
					<Text style={styles.sectionLabel}>About</Text>
					<UpdatesSettings />
					<Pressable
						onPress={() => router.push('/all-patch-notes')}
						style={({ pressed }) => [
							styles.row,
							pressed && styles.rowPressed,
						]}
					>
						<Text style={styles.rowValue}>What&apos;s new</Text>
						<Text style={styles.rowAction}>View</Text>
					</Pressable>
				</View>

				<View style={styles.signOutWrap}>
					<Button variant="secondary" onPress={handleSignOut}>
						Sign out
					</Button>
					{/* Irreversible against whoever the borrowed session
					    belongs to, so it isn't offered while impersonating. */}
					{!actingAs && (
						<Pressable
							onPress={() => {
								setDeleteError(null)
								setConfirmingDelete(true)
							}}
							style={({ pressed }) =>
								pressed && styles.rowPressed
							}
						>
							<Text style={styles.deleteAccount}>
								Delete account
							</Text>
						</Pressable>
					)}
				</View>
			</ScrollView>

			<ConfirmModal
				visible={confirmingDelete}
				title="Delete account?"
				message={
					'Your profile, stats, and friends will be permanently deleted. ' +
					'Games in progress will end and pending invites will be canceled. ' +
					"This can't be undone."
				}
				confirmLabel="Delete account"
				destructive
				submitting={deleting}
				error={deleteError}
				onConfirm={handleDeleteAccount}
				onCancel={() => setConfirmingDelete(false)}
			/>
		</SafeAreaView>
	)
}

function UpdatesSettings() {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const [checking, setChecking] = useState(false)
	const [status, setStatus] = useState<string | null>(null)
	const [error, setError] = useState<string | null>(null)

	async function handleCheck() {
		if (!Updates.isEnabled) {
			setStatus(null)
			setError('Over-the-air updates are disabled in this build.')
			return
		}
		setChecking(true)
		setStatus(null)
		setError(null)
		try {
			const result = await Updates.checkForUpdateAsync()
			if (!result.isAvailable) {
				setStatus("You're up to date.")
				return
			}
			setStatus('Downloading update…')
			await Updates.fetchUpdateAsync()
			// Reload swaps in the new bundle; nothing after this runs.
			await Updates.reloadAsync()
		} catch (err) {
			setStatus(null)
			setError((err as Error).message || 'Update check failed.')
		} finally {
			setChecking(false)
		}
	}

	return (
		<View style={styles.updatesBlock}>
			<View style={styles.row}>
				<Text style={styles.rowValue}>{VERSION_LABEL}</Text>
				<Pressable onPress={handleCheck} disabled={checking}>
					<Text style={styles.rowAction}>
						{checking ? 'Checking…' : 'Check for updates'}
					</Text>
				</Pressable>
			</View>
			{status && <Text style={styles.hintText}>{status}</Text>}
			{error && <Text style={styles.errorText}>{error}</Text>}
		</View>
	)
}

function GameplaySettings() {
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const profile = useProfileStore((s) => s.profile)
	const updatePlayPrefs = useProfileStore((s) => s.updatePlayPrefs)
	const prefs = parsePlayPrefs(profile?.play_prefs)
	const [saving, setSaving] = useState(false)
	const [error, setError] = useState<string | null>(null)

	async function togglePref(key: keyof PlayPrefs) {
		if (saving) return
		setSaving(true)
		setError(null)
		const res = await updatePlayPrefs({ ...prefs, [key]: !prefs[key] })
		setSaving(false)
		if (res.error) setError(res.error)
	}

	return (
		<View style={styles.notifBlock}>
			{error && <Text style={styles.errorText}>{error}</Text>}
			<NotifToggleRow
				label="Confirm when buying dev cards"
				value={prefs.confirmDevCardBuy}
				onToggle={() => togglePref('confirmDevCardBuy')}
				disabled={!profile || saving}
				dimmed={false}
				styles={styles}
			/>
			<NotifToggleRow
				label="Honking animation"
				value={prefs.honkAnimation}
				onToggle={() => togglePref('honkAnimation')}
				disabled={!profile || saving}
				dimmed={false}
				styles={styles}
			/>
			<NotifToggleRow
				label="Show placement numbers"
				value={prefs.showPlacementNumbers}
				onToggle={() => togglePref('showPlacementNumbers')}
				disabled={!profile || saving}
				dimmed={false}
				styles={styles}
			/>
			<NotifToggleRow
				label="Keep road placement selected"
				value={prefs.keepRoadSelected}
				onToggle={() => togglePref('keepRoadSelected')}
				disabled={!profile || saving}
				dimmed={false}
				styles={styles}
			/>
		</View>
	)
}

function NotificationsSettings() {
	const { colors } = useTheme()
	const { user } = useAuth()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const profile = useProfileStore((s) => s.profile)
	const updateNotificationPrefs = useProfileStore(
		(s) => s.updateNotificationPrefs
	)

	const prefs = profile
		? parseNotificationPrefs(profile.notification_prefs)
		: DEFAULT_NOTIFICATION_PREFS

	const [permission, setPermission] = useState<PushPermissionStatus | null>(
		null
	)
	const [savingKey, setSavingKey] = useState<keyof NotificationPrefs | null>(
		null
	)
	const [permError, setPermError] = useState<string | null>(null)

	const refreshPermission = useCallback(async () => {
		setPermission(await getPushPermissionStatus())
	}, [])

	useEffect(() => {
		refreshPermission()
	}, [refreshPermission])

	// Re-read the OS status when the user returns from system Settings.
	useFocusEffect(
		useCallback(() => {
			refreshPermission()
		}, [refreshPermission])
	)

	async function handleEnable() {
		if (!user?.id) return
		setPermError(null)
		const { ensurePermissionAndRegister } =
			await import('@/lib/notifications')
		await ensurePermissionAndRegister(user.id)
		await refreshPermission()
	}

	async function handleOpenSettings() {
		setPermError(null)
		try {
			await Linking.openSettings()
		} catch {
			setPermError('Could not open settings.')
		}
	}

	async function toggle(key: keyof NotificationPrefs) {
		if (permission !== 'granted') return
		if (savingKey) return
		setSavingKey(key)
		const next: NotificationPrefs = { ...prefs, [key]: !prefs[key] }
		const { error } = await updateNotificationPrefs(next)
		setSavingKey(null)
		if (error) setPermError(error)
	}

	const granted = permission === 'granted'

	return (
		<View style={styles.notifBlock}>
			{permission === 'undetermined' && (
				<View style={styles.notifPermissionRow}>
					<Text style={styles.notifPermissionLabel}>
						Enable push notifications
					</Text>
					<Button
						onPress={handleEnable}
						style={styles.notifEnableBtn}
					>
						Enable
					</Button>
				</View>
			)}
			{permission === 'denied' && (
				<View style={styles.notifPermissionRow}>
					<Text style={styles.notifPermissionLabel}>
						Push notifications disabled
					</Text>
					<Button
						variant="secondary"
						onPress={handleOpenSettings}
						style={styles.notifEnableBtn}
					>
						Open settings
					</Button>
				</View>
			)}
			{permError && <Text style={styles.errorText}>{permError}</Text>}

			{NOTIF_GROUPS.map((group) => (
				<View key={group.label} style={styles.notifGroup}>
					<Text style={styles.notifGroupLabel}>{group.label}</Text>
					{group.toggles.map(({ key, label }) => (
						<NotifToggleRow
							key={key}
							label={label}
							value={prefs[key]}
							onToggle={() => toggle(key)}
							disabled={!granted || savingKey === key}
							dimmed={!granted}
							styles={styles}
						/>
					))}
				</View>
			))}
		</View>
	)
}

// Display grouping only; the stored prefs blob stays flat.
const NOTIF_GROUPS: {
	label: string
	toggles: { key: keyof NotificationPrefs; label: string }[]
}[] = [
	{
		label: 'Gameplay',
		toggles: [
			{ key: 'gameInvite', label: 'Game invites' },
			{ key: 'yourTurn', label: 'Your turn / game updates' },
			{ key: 'trade', label: 'Trade offers' },
		],
	},
	{
		label: 'Chats',
		toggles: [
			{ key: 'chatMessage', label: 'Chat messages' },
			{ key: 'chatReaction', label: 'Reactions to your messages' },
		],
	},
	{
		label: 'Other',
		toggles: [{ key: 'friendRequest', label: 'Friend requests' }],
	},
]

function NotifToggleRow({
	label,
	value,
	onToggle,
	disabled,
	dimmed,
	styles,
}: {
	label: string
	value: boolean
	onToggle: () => void
	disabled: boolean
	dimmed: boolean
	styles: ReturnType<typeof makeStyles>
}) {
	return (
		<Pressable
			onPress={onToggle}
			disabled={disabled}
			style={({ pressed }) => [
				styles.row,
				dimmed && styles.notifRowDimmed,
				pressed && !disabled && styles.rowPressed,
			]}
		>
			<Text style={styles.rowValue}>{label}</Text>
			<View style={styles.notifSwitchWrap}>
				<Switch
					value={value}
					onValueChange={onToggle}
					disabled={disabled}
				/>
			</View>
		</Pressable>
	)
}

function ThemeSegmentControl() {
	const { colors, mode, setMode } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])
	const [containerWidth, setContainerWidth] = useState(0)
	const activeIndex = THEME_OPTIONS.findIndex((o) => o.key === mode)
	const [slideAnim] = useState(() => new Animated.Value(activeIndex))

	useEffect(() => {
		Animated.spring(slideAnim, {
			toValue: activeIndex,
			useNativeDriver: true,
			damping: 20,
			stiffness: 200,
		}).start()
	}, [activeIndex, slideAnim])

	const pillWidth = containerWidth > 0 ? (containerWidth - 12) / 3 : 0
	const translateX = slideAnim.interpolate({
		inputRange: [0, 1, 2],
		outputRange: [4, 4 + pillWidth + 2, 4 + (pillWidth + 2) * 2],
	})

	return (
		<View
			style={styles.segmentControl}
			onLayout={(e) => setContainerWidth(e.nativeEvent.layout.width)}
		>
			{containerWidth > 0 && (
				<Animated.View
					style={[
						styles.slidingPill,
						{
							width: pillWidth,
							transform: [{ translateX }],
						},
					]}
				/>
			)}
			{THEME_OPTIONS.map((opt) => {
				const isActive = mode === opt.key
				return (
					<Pressable
						key={opt.key}
						style={styles.segmentPill}
						onPress={() => setMode(opt.key)}
					>
						<Text
							style={[
								styles.segmentLabel,
								{
									color: isActive
										? colors.white
										: colors.textSecondary,
								},
							]}
						>
							{opt.label}
						</Text>
					</Pressable>
				)
			})}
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
			gap: spacing.xl,
		},
		avatarSection: {
			alignItems: 'center',
			gap: spacing.sm,
			marginTop: spacing.lg,
		},
		avatarOverlay: {
			...StyleSheet.absoluteFill,
			borderRadius: 999,
			backgroundColor: 'rgba(0,0,0,0.45)',
			alignItems: 'center',
			justifyContent: 'center',
		},
		changePhoto: {
			fontSize: font.base,
			fontWeight: '600',
			color: colors.brand,
			paddingVertical: spacing.xs,
		},
		displayUsername: {
			fontSize: font.xl,
			fontWeight: '700',
			color: colors.text,
			marginTop: spacing.sm,
		},
		section: {
			gap: spacing.sm,
		},
		sectionLabel: {
			fontSize: font.sm,
			fontWeight: '600',
			letterSpacing: 0.5,
			textTransform: 'uppercase',
			color: colors.textSecondary,
		},
		row: {
			flexDirection: 'row',
			alignItems: 'center',
			justifyContent: 'space-between',
			minHeight: 52,
			paddingHorizontal: spacing.md,
			borderRadius: radius.md,
			borderWidth: 1,
			borderColor: colors.border,
			backgroundColor: colors.card,
		},
		rowPressed: {
			opacity: 0.7,
		},
		rowValue: {
			fontSize: font.md,
			color: colors.text,
		},
		rowAction: {
			fontSize: font.base,
			color: colors.brand,
			fontWeight: '600',
		},
		editBlock: {
			gap: spacing.sm,
		},
		editActions: {
			flexDirection: 'row',
			gap: spacing.sm,
		},
		editButton: {
			flex: 1,
		},
		errorText: {
			color: colors.error,
			fontSize: font.sm,
		},
		hintText: {
			color: colors.textSecondary,
			fontSize: font.sm,
		},
		updatesBlock: {
			gap: spacing.sm,
		},
		signOutWrap: {
			marginTop: spacing.xl,
			gap: spacing.md,
		},
		deleteAccount: {
			fontSize: font.base,
			fontWeight: '600',
			color: colors.error,
			textAlign: 'center',
			paddingVertical: spacing.sm,
		},
		segmentControl: {
			flexDirection: 'row',
			borderRadius: radius.full,
			padding: 4,
			gap: 2,
			backgroundColor: colors.cardAlt,
		},
		slidingPill: {
			position: 'absolute',
			top: 4,
			bottom: 4,
			borderRadius: radius.full,
			backgroundColor: colors.brand,
		},
		segmentPill: {
			flex: 1,
			paddingVertical: spacing.sm,
			borderRadius: radius.full,
			alignItems: 'center',
		},
		segmentLabel: {
			fontSize: font.sm,
			fontWeight: '600',
		},
		notifBlock: {
			gap: spacing.sm,
		},
		notifPermissionRow: {
			flexDirection: 'row',
			alignItems: 'center',
			justifyContent: 'space-between',
			minHeight: 52,
			paddingHorizontal: spacing.md,
			borderRadius: radius.md,
			borderWidth: 1,
			borderColor: colors.border,
			backgroundColor: colors.cardAlt,
			gap: spacing.sm,
		},
		notifPermissionLabel: {
			flex: 1,
			fontSize: font.base,
			color: colors.text,
		},
		notifEnableBtn: {
			minWidth: 120,
		},
		notifGroup: {
			gap: spacing.sm,
			marginTop: spacing.xs,
		},
		notifGroupLabel: {
			fontSize: font.xs,
			fontWeight: '600',
			color: colors.textMuted,
			paddingHorizontal: spacing.xs,
		},
		notifRowDimmed: {
			opacity: 0.5,
		},
		notifSwitchWrap: {
			alignSelf: 'stretch',
			justifyContent: 'center',
		},
	})
}
