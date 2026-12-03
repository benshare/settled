export type NotificationPrefs = {
	gameInvite: boolean
	yourTurn: boolean
	trade: boolean
	friendRequest: boolean
	chatMessage: boolean
	chatReaction: boolean
}

// Every key defaults on, matching `_notify`, which only skips a gate explicitly
// set to false.
export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
	gameInvite: true,
	yourTurn: true,
	trade: true,
	friendRequest: true,
	chatMessage: true,
	chatReaction: true,
}

// Narrow the JSONB blob to NotificationPrefs. Silently falls back on shape
// drift (mirrors parseGameDefaults).
export function parseNotificationPrefs(raw: unknown): NotificationPrefs {
	if (!raw || typeof raw !== 'object') return DEFAULT_NOTIFICATION_PREFS
	const src = raw as Record<string, unknown>
	const out = { ...DEFAULT_NOTIFICATION_PREFS }
	for (const key of Object.keys(out) as (keyof NotificationPrefs)[]) {
		const v = src[key]
		if (typeof v === 'boolean') out[key] = v
	}
	return out
}
