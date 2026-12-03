// Which of the viewer's active games hold chat they haven't read — the Games
// list's chat icon. The in-game badge counts from the open thread instead
// (`chatContext`); this exists so the list needn't fetch every thread.
//
// `game_chat_reads` isn't in the realtime publication, so reading is reported
// locally (`markRead`, called by `chatContext` whenever it moves the cursor)
// and the server is re-asked on every load / foreground. New messages arrive
// over a channel bound to the active game ids, like `useGameStatesStore`.

import type { RealtimeChannel } from '@supabase/supabase-js'
import { create } from 'zustand'
import { uniqueTopic } from '../realtime'
import { supabase } from '../supabase'
import type { AutoLoadedStore } from './index'
import { useGamesStore } from './useGamesStore'

type ChatUnreadStore = {
	unread: Record<string, true>
	loadForUser: (userId: string) => Promise<void>
	markRead: (gameId: string) => void
	clear: () => void
}

let channel: RealtimeChannel | null = null
let unsubscribeGames: (() => void) | null = null
let lastKey = ''
let meId: string | null = null
let seq = 0

export const useChatUnreadStore = create<ChatUnreadStore>((set, get) => ({
	unread: {},

	async loadForUser(userId) {
		meId = userId
		if (!unsubscribeGames) {
			unsubscribeGames = useGamesStore.subscribe((s) => {
				const key = keyOf(s.activeGames)
				if (key === lastKey) return
				lastKey = key
				void sync()
			})
		}
		lastKey = keyOf(useGamesStore.getState().activeGames)
		await sync()
	},

	markRead(gameId) {
		if (!get().unread[gameId]) return
		set((s) => {
			const unread = { ...s.unread }
			delete unread[gameId]
			return { unread }
		})
	},

	clear() {
		unsubscribeGames?.()
		unsubscribeGames = null
		if (channel) void supabase.removeChannel(channel)
		channel = null
		lastKey = ''
		meId = null
		seq += 1
		set({ unread: {} })
	},
}))

function keyOf(games: { id: string }[] | undefined): string {
	return (games ?? [])
		.map((g) => g.id)
		.sort()
		.join(',')
}

async function fetchUnread(): Promise<void> {
	const mine = ++seq
	const { data, error } = await supabase.rpc('unread_chat_games')
	if (mine !== seq || error || !data) return
	const unread: Record<string, true> = {}
	for (const id of data as string[]) unread[id] = true
	useChatUnreadStore.setState({ unread })
}

// Rebind the channel to the current active ids, then re-read. Re-read from
// `SUBSCRIBED` too, so a message landing between the read and the join isn't
// missed (see lib/stores/CLAUDE.md).
async function sync(): Promise<void> {
	if (channel) await supabase.removeChannel(channel)
	channel = null
	const ids = lastKey ? lastKey.split(',') : []
	if (ids.length === 0) {
		seq += 1
		useChatUnreadStore.setState({ unread: {} })
		return
	}
	channel = supabase
		.channel(uniqueTopic('chat_unread'))
		.on(
			'postgres_changes',
			{
				event: 'INSERT',
				schema: 'public',
				table: 'game_messages',
				filter: `game_id=in.(${ids.join(',')})`,
			},
			(payload) => {
				const row = payload.new as { game_id: string; sender: string }
				if (row.sender === meId) return
				useChatUnreadStore.setState((s) => ({
					unread: { ...s.unread, [row.game_id]: true },
				}))
			}
		)
		.subscribe((status) => {
			if (status === 'SUBSCRIBED') void fetchUnread()
		})
	await fetchUnread()
}

export const chatUnreadStoreRegistration: AutoLoadedStore = {
	name: 'chatUnread',
	loadForUser: (userId) => useChatUnreadStore.getState().loadForUser(userId),
	clear: () => useChatUnreadStore.getState().clear(),
}
