import { useAuth } from '@/lib/auth'
import { useProfileStore } from '@/lib/stores/useProfileStore'
import { supabase } from '@/lib/supabase'
import { useTheme } from '@/lib/ThemeContext'
import { ColorScheme, font, radius, spacing } from '@/lib/theme'
import { useRouter } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import {
	KeyboardAvoidingView,
	Platform,
	Pressable,
	StyleSheet,
	Text,
	TextInput,
	View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

// Dev-only: each entry must exist in the profiles table and have its password
// set by dev/set-test-passwords.mjs. Each renders as its own sign-in button.
const DEV_TEST_USERNAMES = ['ben', 'testuser1', 'testuser2', 'testuser3']
const DEV_TEST_PASSWORD = 'testpassword'

// SMS bypasses: typing one of these numbers signs into the paired account
// without sending an SMS — '1234567890' is the App Store reviewer (ben's
// account), the other Papa_Bear. The `reviewer-login` edge function mints the
// session server-side and hands back tokens; no credential for the account
// exists in this bundle. Active in release builds.
const BYPASS_ACCOUNTS: Record<string, 'reviewer' | 'papa_bear' | undefined> = {
	'1234567890': 'reviewer',
	'4159901227': 'papa_bear',
}
const REVIEWER_KEY = 'a2f6f1c4-reviewer-settled-2c9b7d3e'

export default function LoginScreen() {
	const [phone, setPhone] = useState('')
	const [loading, setLoading] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const { signInWithPhone } = useAuth()
	const router = useRouter()
	const { colors } = useTheme()
	const styles = useMemo(() => makeStyles(colors), [colors])

	const digits = phone.replace(/\D/g, '')
	const canContinue = digits.length >= 10

	useEffect(() => {
		if (canContinue && !loading) handleContinue()
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [canContinue])

	async function handleDevSignIn(username: string) {
		setLoading(true)
		setError(null)
		const n = parseInt(username.replace(/\D/g, ''), 10)
		if (Number.isNaN(n)) {
			setLoading(false)
			setError(`${username} must end in a number`)
			return
		}
		const phone = `+1555${String(n).padStart(7, '0')}`
		const { data, error } = await supabase.auth.signInWithPassword({
			phone,
			password: DEV_TEST_PASSWORD,
		})
		if (error || !data.session?.user) {
			setLoading(false)
			setError(error?.message ?? 'dev sign-in failed')
			return
		}
		const profile = await useProfileStore
			.getState()
			.loadProfile(data.session.user.id)
		setLoading(false)
		if (profile) {
			router.replace('/(app)/games')
		} else {
			router.replace('/(auth)/set-username')
		}
	}

	async function handleContinue() {
		setLoading(true)
		setError(null)

		const bypassAccount =
			BYPASS_ACCOUNTS[digits.replace(/^1(?=\d{10}$)/, '')]
		if (bypassAccount) {
			const { data, error } = await supabase.functions.invoke(
				'reviewer-login',
				{
					headers: { 'x-reviewer-key': REVIEWER_KEY },
					body: { account: bypassAccount },
				}
			)
			if (error || !data?.access_token) {
				setLoading(false)
				setError(
					error?.message ?? data?.error ?? 'bypass sign-in failed'
				)
				return
			}
			const { data: sessionData, error: sessionError } =
				await supabase.auth.setSession({
					access_token: data.access_token,
					refresh_token: data.refresh_token,
				})
			if (sessionError || !sessionData.session?.user) {
				setLoading(false)
				setError(sessionError?.message ?? 'bypass sign-in failed')
				return
			}
			const profile = await useProfileStore
				.getState()
				.loadProfile(sessionData.session.user.id)
			setLoading(false)
			if (profile) {
				router.replace('/(app)/games')
			} else {
				router.replace('/(auth)/set-username')
			}
			return
		}

		const normalized = digits.length === 10 ? `+1${digits}` : `+${digits}`

		const { error } = await signInWithPhone(normalized)
		setLoading(false)
		if (error) {
			setError(error)
		} else {
			router.push({
				pathname: '/(auth)/verify',
				params: { phone: normalized },
			})
		}
	}

	return (
		<SafeAreaView style={styles.safe}>
			<KeyboardAvoidingView
				style={styles.flex}
				behavior={Platform.OS === 'ios' ? 'padding' : undefined}
			>
				<View style={styles.container}>
					<View style={styles.intro}>
						<Text style={styles.title}>Welcome</Text>
						<Text style={styles.subtitle}>
							Enter your phone number to sign in or create an
							account.
						</Text>
					</View>

					<View style={styles.form}>
						<TextInput
							style={styles.input}
							placeholder="+1 (555) 000-0000"
							placeholderTextColor={colors.textMuted}
							keyboardType="phone-pad"
							textContentType="telephoneNumber"
							value={phone}
							onChangeText={(t) => {
								setPhone(t)
								setError(null)
							}}
							autoFocus
						/>
						{error ? (
							<Text style={styles.error}>{error}</Text>
						) : null}
						<Pressable
							style={({ pressed }) => [
								styles.button,
								(!canContinue || loading) &&
									styles.buttonDisabled,
								pressed && styles.buttonPressed,
							]}
							disabled={!canContinue || loading}
							onPress={handleContinue}
						>
							<Text style={styles.buttonText}>
								{loading ? 'Sending…' : 'Continue'}
							</Text>
						</Pressable>
					</View>

					<Text style={styles.footer}>
						By continuing you agree to our Terms of Service and
						Privacy Policy.
					</Text>

					{__DEV__ && (
						<View style={styles.devGroup}>
							{DEV_TEST_USERNAMES.map((u) => (
								<Pressable
									key={u}
									style={({ pressed }) => [
										styles.devButton,
										pressed && styles.buttonPressed,
									]}
									onPress={() => handleDevSignIn(u)}
									disabled={loading}
								>
									<Text style={styles.devButtonText}>
										Dev: sign in as {u}
									</Text>
								</Pressable>
							))}
						</View>
					)}
				</View>
			</KeyboardAvoidingView>
		</SafeAreaView>
	)
}

function makeStyles(colors: ColorScheme) {
	return StyleSheet.create({
		safe: {
			flex: 1,
			backgroundColor: colors.background,
		},
		flex: {
			flex: 1,
		},
		container: {
			flex: 1,
			justifyContent: 'space-between',
			paddingHorizontal: spacing.lg,
			paddingVertical: spacing.xl,
		},
		intro: {
			gap: spacing.sm,
			marginTop: spacing.xl,
		},
		title: {
			fontSize: font.xl,
			fontWeight: '700',
			color: colors.text,
		},
		subtitle: {
			fontSize: font.md,
			color: colors.textSecondary,
		},
		form: {
			gap: spacing.sm,
		},
		input: {
			minHeight: 52,
			borderWidth: 1,
			borderColor: colors.border,
			borderRadius: radius.md,
			paddingHorizontal: spacing.md,
			paddingVertical: 14,
			fontSize: font.md,
			color: colors.text,
			backgroundColor: colors.card,
		},
		error: {
			color: colors.error,
			fontSize: font.sm,
		},
		button: {
			minHeight: 52,
			borderRadius: radius.md,
			backgroundColor: colors.brand,
			alignItems: 'center',
			justifyContent: 'center',
		},
		buttonDisabled: {
			opacity: 0.4,
		},
		buttonPressed: {
			opacity: 0.85,
		},
		buttonText: {
			color: colors.white,
			fontSize: font.md,
			fontWeight: '600',
		},
		footer: {
			fontSize: font.xs,
			color: colors.textMuted,
			textAlign: 'center',
		},
		devGroup: {
			marginTop: spacing.md,
			gap: spacing.sm,
		},
		devButton: {
			paddingVertical: 10,
			borderRadius: radius.sm,
			borderWidth: 1,
			borderColor: colors.border,
			backgroundColor: colors.card,
			alignItems: 'center',
		},
		devButtonText: {
			fontSize: font.sm,
			color: colors.textSecondary,
			fontWeight: '600',
		},
	})
}
