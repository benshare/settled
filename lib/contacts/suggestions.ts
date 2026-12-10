import { useSegments } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { useAppForeground } from '../appState'
import { useFriendsStore } from '../stores/useFriendsStore'
import { useProfileStore } from '../stores/useProfileStore'
import { authStorage } from '../supabase'
import {
	contactsAvailable,
	getContactsPermission,
	readContactPhones,
	type ContactsPermission,
} from './device'

// The match for this process, per user: each run spends the server's daily
// quota (see `.claude/specs/contacts-onboarding.md`), so once one has read the
// address book, later calls (foreground, a fresh grant) share it. A run that
// found no grant clears itself so the next call can try again.
let current: { userId: string; run: Promise<void> } | null = null

// Dismissals are device-local and capped (SecureStore warns past 2 KB); the
// oldest falls off first. Adding needs no record: the server already excludes
// anyone with a request row in either direction.
const MAX_DISMISSED = 50
const dismissedKey = (userId: string) =>
	`settled.contactSuggestionsDismissed.${userId}`

async function readDismissed(userId: string): Promise<string[]> {
	try {
		const raw = await authStorage.getItem(dismissedKey(userId))
		const parsed: unknown = raw ? JSON.parse(raw) : []
		return Array.isArray(parsed)
			? parsed.filter((x): x is string => typeof x === 'string')
			: []
	} catch {
		return []
	}
}

export async function dismissContactSuggestion(userId: string, id: string) {
	useFriendsStore.getState().removeContactSuggestion(id)
	const dismissed = (await readDismissed(userId)).filter((d) => d !== id)
	dismissed.push(id)
	await authStorage
		.setItem(
			dismissedKey(userId),
			JSON.stringify(dismissed.slice(-MAX_DISMISSED))
		)
		.catch((err) => console.warn('[contact-suggestions] write failed', err))
}

/**
 * Matches the address book and replaces `useFriendsStore.contactSuggestions`.
 * Never prompts: without a standing grant it does nothing. Failures are
 * silent; the banner just stays empty.
 */
export function loadContactSuggestions(
	userId: string,
	ownPhone: string | null | undefined
): Promise<void> {
	if (current?.userId === userId) return current.run
	const run: Promise<void> = match(userId, ownPhone).then((read) => {
		if (!read && current?.run === run) current = null
	})
	current = { userId, run }
	return run
}

// Whether it got as far as reading the address book.
async function match(
	userId: string,
	ownPhone: string | null | undefined
): Promise<boolean> {
	try {
		if ((await getContactsPermission()) !== 'granted') return false
		const { phones, names } = await readContactPhones(ownPhone)
		if (phones.length === 0) return true
		const [{ matches, error }, dismissed] = await Promise.all([
			useFriendsStore.getState().matchContacts(phones),
			readDismissed(userId),
		])
		if (error) return true
		const skip = new Set(dismissed)
		useFriendsStore
			.getState()
			.setContactSuggestions(
				matches
					.filter((m) => !skip.has(m.id))
					.map((m) => ({
						...m,
						contactName: names[m.contact_index] ?? '',
					}))
			)
		return true
	} catch (err) {
		console.warn('[contact-suggestions] failed', err)
		return true
	}
}

/**
 * Once the contacts onboarding has run, re-matches on launch for the Friends
 * screen's one-at-a-time banner. Waits until the tab group is on top so it
 * runs after the onboarding screen (which shares the quota) has been left.
 */
export function useContactSuggestions(
	userId: string | undefined,
	ownPhone: string | null | undefined,
	ready: boolean
) {
	const segments = useSegments()
	const inTabs = segments[0] === '(app)'
	const onboarded = useProfileStore(
		(s) => s.profile != null && s.profile.contacts_onboarded_at != null
	)

	useEffect(() => {
		if (!userId || !ready || !inTabs || !onboarded) return
		if (!contactsAvailable) return
		loadContactSuggestions(userId, ownPhone)
	}, [userId, ownPhone, ready, inTabs, onboarded])
}

/**
 * The OS contacts permission, re-read on every return to the app so a grant
 * made in Settings shows up. `null` until the first read, and always
 * `'unavailable'` on a binary without the native module.
 */
export function useContactsPermission() {
	const [permission, setPermission] = useState<ContactsPermission | null>(
		null
	)
	const refresh = useCallback(async () => {
		const next = await getContactsPermission().catch(
			() => 'unavailable' as const
		)
		setPermission(next)
		return next
	}, [])
	useEffect(() => {
		refresh()
	}, [refresh])
	useAppForeground(refresh)
	return { permission, refresh, setPermission }
}
