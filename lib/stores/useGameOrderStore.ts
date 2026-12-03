// The player's own arrangement of their Active games, dragged on the Games
// screen. Device state, like `useLocalDraftStore`: written through to
// `authStorage` under a user-scoped key and never sent anywhere.

import { create } from 'zustand'
import { authStorage } from '../supabase'
import type { AutoLoadedStore } from './index'

type GameOrderStore = {
	userId: string | null
	// Game ids, top first. Only ever the games that were active at the last
	// drag, so it can't grow without bound (SecureStore warns past 2 KB).
	order: string[]
	setOrder: (ids: string[]) => void
	loadForUser: (userId: string) => Promise<void>
	clear: () => void
}

export const useGameOrderStore = create<GameOrderStore>((set, get) => ({
	userId: null,
	order: [],

	setOrder(ids) {
		set({ order: ids })
		const { userId } = get()
		if (!userId) return
		authStorage
			.setItem(storageKey(userId), JSON.stringify(ids))
			.catch((err) => console.warn('[game-order] write failed', err))
	},

	// Read once per user: the foreground resync has nothing new to learn from
	// the disk, and re-reading could clobber a drag still being written.
	async loadForUser(userId) {
		if (get().userId === userId) return
		set({ userId, order: [] })
		try {
			const raw = await authStorage.getItem(storageKey(userId))
			const parsed: unknown = raw ? JSON.parse(raw) : []
			if (get().userId !== userId) return
			if (Array.isArray(parsed))
				set({ order: parsed.filter((x) => typeof x === 'string') })
		} catch (err) {
			console.warn('[game-order] read failed', err)
		}
	},

	clear() {
		set({ userId: null, order: [] })
	},
}))

/**
 * Games the player has never arranged (a game started since their last drag,
 * or every game before their first) lead, in the incoming (newest-first)
 * order; the rest follow in the stored order.
 */
export function applyGameOrder<T extends { id: string }>(
	games: T[],
	order: string[]
): T[] {
	const rank = new Map(order.map((id, i) => [id, i]))
	const unranked = games.filter((g) => !rank.has(g.id))
	const ranked = games
		.filter((g) => rank.has(g.id))
		.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!)
	return [...unranked, ...ranked]
}

function storageKey(userId: string): string {
	return `settled.gameOrder.${userId}`
}

export const gameOrderStoreRegistration: AutoLoadedStore = {
	name: 'gameOrder',
	loadForUser: (userId) => useGameOrderStore.getState().loadForUser(userId),
	clear: () => useGameOrderStore.getState().clear(),
}
