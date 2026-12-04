import type { Resource } from './catan/board'
import type { ColorId } from './catan/colors'

// --- Themed palette ----------------------------------------------------------
// Warm, earthy, tabletop-friendly palette that meshes with the Catan board
// (parchment/tan/brick/wood). Keys mirror the legacy `colors` export so screens
// can move to the theme-aware API with minimal churn.

export type ColorScheme = {
	background: string
	surface: string
	card: string
	cardAlt: string

	border: string
	borderLight: string

	text: string
	textSecondary: string
	textMuted: string

	brand: string
	brandLight: string
	brandDim: string
	// A faded, browner sibling to `brand`, for a primary-weight action that
	// should read as secondary to the main one (e.g. End turn next to Roll).
	brandMuted: string

	accent: string
	accentDim: string

	success: string
	warning: string
	error: string

	white: string
	black: string
}

export const lightColors: ColorScheme = {
	background: '#F7EDD6',
	surface: '#F2E5C8',
	card: '#FAF3E0',
	cardAlt: '#EBDBB8',

	border: '#D9C395',
	borderLight: '#E8D7AE',

	text: '#3D2C1A',
	textSecondary: '#7A5D3E',
	textMuted: '#A8906E',

	brand: '#B94A2A',
	brandLight: '#D06040',
	brandDim: '#F3DCCF',
	brandMuted: '#8A6A4A',

	accent: '#3B7FBF',
	accentDim: '#D4E4F1',

	success: '#4A8A3E',
	warning: '#D19A2A',
	error: '#A03020',

	white: '#FFFFFF',
	black: '#000000',
}

export const darkColors: ColorScheme = {
	background: '#1A130C',
	surface: '#241B10',
	card: '#2D2215',
	cardAlt: '#3A2C1C',

	border: '#4C3C27',
	borderLight: '#6A543A',

	text: '#F5E8CE',
	textSecondary: '#C0A884',
	textMuted: '#78634A',

	brand: '#D4623C',
	brandLight: '#E88050',
	brandDim: '#4A261A',
	brandMuted: '#9A7A58',

	accent: '#5BA0D8',
	accentDim: '#1A2E42',

	success: '#6AAE5E',
	warning: '#F0C357',
	error: '#E06050',

	white: '#FFFFFF',
	black: '#000000',
}

// Legacy alias used by a handful of Catan chrome components. Points at the
// light palette so un-themed game code keeps a consistent look regardless of
// the app-wide theme setting. Prefer `useTheme().colors` in new code.
export const colors = lightColors

// --- Catan game palette ------------------------------------------------------
// These are the physical-game colors: hex tiles, number tokens, robber, player
// pieces. They are intentionally NOT theme-dependent — the board looks the
// same in light or dark mode so a physical game doesn't change character.

export const catanColors = {
	water: '#3B7FBF',
	hexStroke: '#2B2B2B',
	hexStrokeWidth: 1.5,

	resource: {
		wood: '#1F7A3A',
		wheat: '#E3B23C',
		sheep: '#9BD16B',
		brick: '#B94A2A',
		ore: '#7A7F86',
		desert: '#E2C98A',
	} as Record<Resource | 'desert', string>,

	// Desaturated "ghost" variants — each `resource` hue blended heavily toward
	// a warm neutral gray. Used for shadow cards (the receive-side source hand
	// in the trade composer): still faintly tinted so the resource is legible,
	// but visibly not-yet-real next to a solid card.
	resourceShadow: {
		wood: '#93A985',
		wheat: '#D1BB85',
		sheep: '#BAC594',
		brick: '#C49A80',
		ore: '#B0AB9D',
	} as Record<Resource, string>,

	tokenFace: '#F4EAD0',
	tokenRing: '#2B2B2B',
	tokenTextCool: '#1A1A1A',
	tokenTextHot: '#B02020',

	hotNumbers: new Set([6, 8]) as ReadonlySet<number>,

	// Keyed by ColorId rather than seat index — which color a seat gets is a
	// property of the game (`games.colors`), not of the palette. Green and
	// brown are the 5–6 player extension's; green is pulled brighter than the
	// wood hex (#1F7A3A) so pieces stay legible on it.
	players: {
		red: '#D32F2F',
		blue: '#1565C0',
		orange: '#F57C00',
		white: '#FFFFFF',
		green: '#43A047',
		brown: '#6D4C41',
		purple: '#7B1FA2',
	} as Record<ColorId, string>,

	pieceStroke: '#2B2B2B',
	// A muted `pieceStroke`, for a board marker that is offered but not yet
	// chosen. Same hue, so "chosen" reads purely as the darker of the two.
	pieceStrokeSoft: '#9A9A9A',
}

export const spacing = {
	xs: 4,
	sm: 8,
	md: 16,
	lg: 24,
	xl: 32,
	xxl: 48,
} as const

export const radius = {
	sm: 6,
	md: 12,
	lg: 20,
	full: 999,
} as const

// Stacking order for the in-tree overlays on the game screen. React Native's
// `<Modal>` renders in its own layer (a native window; a body portal on web), so
// modals always win — these values only order the non-modal overlays, which is
// where the ambiguity actually lives.
export const z = {
	// The board container. Lifts it above the player strip and the action bars
	// (its siblings), so the panels floating inside it can overhang them.
	playArea: 10,
	// The HUD's status banner. Over the board, under the floating buttons and
	// the panels they open — it shares their line, so it has to lose to them.
	banner: 15,
	// Collapsed floating buttons in the board's top-right stack.
	floatingButton: 20,
	// What those buttons open, plus the other floating panels over the board.
	panel: 30,
	// Chat — mounted at the play-area root so it covers the action bars.
	chat: 40,
} as const

export const font = {
	xs: 11,
	sm: 13,
	base: 15,
	md: 17,
	lg: 20,
	xl: 28,
} as const

// Drop shadows, as `boxShadow` strings rather than the `shadow*` style props —
// those are deprecated (react-native-web warns on every one) and `boxShadow`
// renders on iOS, Android and web alike, so it stands in for `elevation` too.
// Pair one of these with a matching `zIndex` if the view also needs to stack;
// `elevation` used to do both on Android and `boxShadow` does not.
export const shadow = {
	// The floating chrome: the board's stacked buttons and the panels they open.
	card: '0px 2px 6px rgba(0, 0, 0, 0.12)',
	// Bars that sit against the board rather than over it — a lighter lift.
	bar: '0px 2px 6px rgba(0, 0, 0, 0.08)',
	// Things that interrupt: the trade banner, the pre-roll bonus modal.
	raised: '0px 3px 8px rgba(0, 0, 0, 0.12)',
	overlay: '0px 4px 12px rgba(0, 0, 0, 0.18)',
} as const

/** `#RRGGBB` → `rgba(...)`, for the CSS color strings `boxShadow` takes. */
export function alpha(hex: string, a: number): string {
	const n = parseInt(hex.slice(1), 16)
	return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`
}
