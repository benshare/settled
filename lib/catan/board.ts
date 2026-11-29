// Catan board structure — IDs, adjacency, and constants for both variants.
// The top-level HEXES/VERTICES/EDGES/adjacency exports describe the STANDARD
// 19-hex board; the expanded 30-hex board's geometry lives in ./boardExpanded.
// Resolve the variant-correct bundle with boardFor(variant) (see BOARDS below).
// Per-game state (which resource/number lands on which hex, placed pieces,
// hands, phase) lives in GameState (see ./types.ts), not here.

import {
	EXPANDED_HEXES,
	EXPANDED_VERTICES,
	EXPANDED_EDGES,
	EXPANDED_HEX_ROWS,
	EXPANDED_adjacentVertices,
	EXPANDED_COASTAL_EDGES,
	EXPANDED_PORT_SLOTS,
} from './boardExpanded'
import type { Variant } from './types'

// --- IDs -------------------------------------------------------------------

// 19 hexes, top-to-bottom row-by-row, left-to-right within each row.
export const HEXES = [
	'1A',
	'1B',
	'1C',
	'2A',
	'2B',
	'2C',
	'2D',
	'3A',
	'3B',
	'3C',
	'3D',
	'3E',
	'4A',
	'4B',
	'4C',
	'4D',
	'5A',
	'5B',
	'5C',
] as const
// Board IDs are opaque strings so the two board variants (standard 19-hex and
// expanded 30-hex, whose ID namespaces overlap and differ in totality) share
// one type. Per-variant validity is enforced at runtime by the check scripts,
// not the compiler. `HEXES`/`VERTICES`/`EDGES` here are the STANDARD board;
// use `boardFor(variant)` for the variant-correct data.
export type Hex = string

// 54 vertices, six rows of widths 7, 9, 11, 11, 9, 7.
export const VERTICES = [
	'1A',
	'1B',
	'1C',
	'1D',
	'1E',
	'1F',
	'1G',
	'2A',
	'2B',
	'2C',
	'2D',
	'2E',
	'2F',
	'2G',
	'2H',
	'2I',
	'3A',
	'3B',
	'3C',
	'3D',
	'3E',
	'3F',
	'3G',
	'3H',
	'3I',
	'3J',
	'3K',
	'4A',
	'4B',
	'4C',
	'4D',
	'4E',
	'4F',
	'4G',
	'4H',
	'4I',
	'4J',
	'4K',
	'5A',
	'5B',
	'5C',
	'5D',
	'5E',
	'5F',
	'5G',
	'5H',
	'5I',
	'6A',
	'6B',
	'6C',
	'6D',
	'6E',
	'6F',
	'6G',
] as const
export type Vertex = string

// 72 edges. Canonical form is `"${a} - ${b}"` with a < b lexically.
export const EDGES = [
	'1A - 1B',
	'1A - 2B',
	'1B - 1C',
	'1C - 1D',
	'1C - 2D',
	'1D - 1E',
	'1E - 1F',
	'1E - 2F',
	'1F - 1G',
	'1G - 2H',
	'2A - 2B',
	'2A - 3B',
	'2B - 2C',
	'2C - 2D',
	'2C - 3D',
	'2D - 2E',
	'2E - 2F',
	'2E - 3F',
	'2F - 2G',
	'2G - 2H',
	'2G - 3H',
	'2H - 2I',
	'2I - 3J',
	'3A - 3B',
	'3A - 4A',
	'3B - 3C',
	'3C - 3D',
	'3C - 4C',
	'3D - 3E',
	'3E - 3F',
	'3E - 4E',
	'3F - 3G',
	'3G - 3H',
	'3G - 4G',
	'3H - 3I',
	'3I - 3J',
	'3I - 4I',
	'3J - 3K',
	'3K - 4K',
	'4A - 4B',
	'4B - 4C',
	'4B - 5A',
	'4C - 4D',
	'4D - 4E',
	'4D - 5C',
	'4E - 4F',
	'4F - 4G',
	'4F - 5E',
	'4G - 4H',
	'4H - 4I',
	'4H - 5G',
	'4I - 4J',
	'4J - 4K',
	'4J - 5I',
	'5A - 5B',
	'5B - 5C',
	'5B - 6A',
	'5C - 5D',
	'5D - 5E',
	'5D - 6C',
	'5E - 5F',
	'5F - 5G',
	'5F - 6E',
	'5G - 5H',
	'5H - 5I',
	'5H - 6G',
	'6A - 6B',
	'6B - 6C',
	'6C - 6D',
	'6D - 6E',
	'6E - 6F',
	'6F - 6G',
] as const
export type Edge = string

// --- Resources, numbers, buildings -----------------------------------------

// Canonical display order: brick, wood, sheep, wheat, ore. Iteration order is
// not semantically meaningful (bags are shuffled, hands are summed), but UI
// that renders resources in sequence should rely on this order.
export const RESOURCES = ['brick', 'wood', 'sheep', 'wheat', 'ore'] as const
export type Resource = (typeof RESOURCES)[number]

// Standard board: 3/4/4/4/3 + 1 desert = 19 hexes.
export const STANDARD_RESOURCE_COUNTS: Record<Resource, number> = {
	brick: 3,
	wood: 4,
	sheep: 4,
	wheat: 4,
	ore: 3,
}

// 18 tokens spread across the 18 non-desert hexes.
export const STANDARD_NUMBERS = [
	2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 9, 9, 10, 10, 11, 11, 12,
] as const
export type HexNumber = (typeof STANDARD_NUMBERS)[number]

// Expanded (5-6 player) board: 3/5/6/6/6/5 + 2 deserts = 30 hexes. Adds the
// extension's +2 each of wheat/wood/sheep/ore/brick and +1 desert to standard.
export const EXPANDED_RESOURCE_COUNTS: Record<Resource, number> = {
	brick: 5,
	wood: 6,
	sheep: 6,
	wheat: 6,
	ore: 5,
}

// 28 tokens for the 28 non-desert hexes of the expanded board.
export const EXPANDED_NUMBERS: readonly HexNumber[] = [
	2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 8, 8, 8, 9, 9, 9, 10, 10, 10, 11,
	11, 11, 12, 12,
]

// Ordered token sequences for the 'spiral' number layout. Laid along a spiral
// path over the board (skipping deserts) so consecutive tokens alternate
// high/low pips and the red numbers (6/8) stay spaced apart — the classic Catan
// number-placement feel. Each sequence's multiset equals the variant's *_NUMBERS
// bag (validated by dev/check-catan-board.ts).

// Authentic Catan A-R token order (A=5, B=2, C=6, … R=4).
export const STANDARD_SPIRAL_SEQUENCE: readonly HexNumber[] = [
	5, 2, 6, 3, 8, 10, 9, 12, 11, 4, 8, 10, 9, 5, 6, 3, 11, 4,
]

// Authored for this app's custom 30-hex board (no official 5-6 spiral exists).
// Tuned against the actual spiral geometry (dev search over randomized
// corner/direction/desert) so the six red tokens (6/8) never land adjacent —
// verified 0 adjacent-red pairs over 40k generations by dev/check-catan-board.
export const EXPANDED_SPIRAL_SEQUENCE: readonly HexNumber[] = [
	6, 11, 8, 9, 6, 5, 3, 6, 11, 2, 10, 5, 12, 4, 10, 9, 11, 5, 3, 4, 2, 3, 9,
	8, 12, 8, 4, 10,
]

// Vertex buildings only. An occupied edge is implicitly a road.
// `super_city` is the metropolitan-bonus upgrade above `city` — worth 3 VP
// and yielding 3 resources per producing adjacent hex.
// `obelisk` is the high_priest-bonus upgrade from a settlement — worth 5 VP
// and yielding 2 per producing adjacent hex (city-rate). Terminal (not
// upgradeable) and not a city, so it never trips the "control no city" gate.
// Haunt ghosts are not vertex buildings — see `PlayerState.ghosts`.
export const VERTEX_BUILDINGS = [
	'settlement',
	'city',
	'super_city',
	'obelisk',
] as const
export type VertexBuilding = (typeof VERTEX_BUILDINGS)[number]

// --- Ports (harbors) -------------------------------------------------------

// Coastal ring: the 30 edges where only one land hex borders the edge. Listed
// in clockwise order starting from the top of hex 1A — order matters because
// PORT_SLOTS picks by index and `dev/check-catan-ports.ts` validates the
// 1-adjacent-hex property of every entry.
export const COASTAL_EDGES: readonly Edge[] = [
	'1B - 1C',
	'1C - 1D',
	'1D - 1E',
	'1E - 1F',
	'1F - 1G',
	'1G - 2H',
	'2H - 2I',
	'2I - 3J',
	'3J - 3K',
	'3K - 4K',
	'4J - 4K',
	'4J - 5I',
	'5H - 5I',
	'5H - 6G',
	'6F - 6G',
	'6E - 6F',
	'6D - 6E',
	'6C - 6D',
	'6B - 6C',
	'6A - 6B',
	'5B - 6A',
	'5A - 5B',
	'4B - 5A',
	'4A - 4B',
	'3A - 4A',
	'3A - 3B',
	'2A - 3B',
	'2A - 2B',
	'1A - 2B',
	'1A - 1B',
]

// The 9 canonical port slots. Picked from COASTAL_EDGES with a 3-3-4 spacing
// pattern (indices 0, 3, 7, 10, 13, 17, 20, 23, 27) so no two ports share a
// coastal vertex — matching how standard Catan keeps ports visually spaced.
// Port positions are fixed across games; only port kinds are shuffled.
export const PORT_SLOTS: readonly Edge[] = [
	'1B - 1C',
	'1E - 1F',
	'2I - 3J',
	'4J - 4K',
	'5H - 6G',
	'6C - 6D',
	'5B - 6A',
	'4A - 4B',
	'2A - 2B',
]

// '3:1' is a generic port (any resource at 3:1). Resource-kinded ports are
// 2:1 for that specific resource.
export const PORT_KINDS = [
	'3:1',
	'brick',
	'wood',
	'sheep',
	'wheat',
	'ore',
] as const
export type PortKind = (typeof PORT_KINDS)[number]

// Standard distribution: 4 generic + 1 per resource = 9.
export const STANDARD_PORT_KINDS: readonly PortKind[] = [
	'3:1',
	'3:1',
	'3:1',
	'3:1',
	'brick',
	'wood',
	'sheep',
	'wheat',
	'ore',
]

// Expanded distribution: 5 generic + 1 per resource + an extra sheep 2:1 = 11
// (the extension adds one 3:1 and one wool/sheep 2:1 to the standard 9).
export const EXPANDED_PORT_KINDS: readonly PortKind[] = [
	'3:1',
	'3:1',
	'3:1',
	'3:1',
	'3:1',
	'brick',
	'wood',
	'sheep',
	'sheep',
	'wheat',
	'ore',
]

// --- Adjacency -------------------------------------------------------------

// Each hex's 6 corner vertices in clockwise order starting from N.
// This is the only hand-authored adjacency; everything else is derived.
// Runtime validator checks that each row is exactly 6 unique vertices.
export const adjacentVertices: Record<Hex, readonly Vertex[]> = {
	'1A': ['1B', '1C', '2D', '2C', '2B', '1A'],
	'1B': ['1D', '1E', '2F', '2E', '2D', '1C'],
	'1C': ['1F', '1G', '2H', '2G', '2F', '1E'],
	'2A': ['2B', '2C', '3D', '3C', '3B', '2A'],
	'2B': ['2D', '2E', '3F', '3E', '3D', '2C'],
	'2C': ['2F', '2G', '3H', '3G', '3F', '2E'],
	'2D': ['2H', '2I', '3J', '3I', '3H', '2G'],
	'3A': ['3B', '3C', '4C', '4B', '4A', '3A'],
	'3B': ['3D', '3E', '4E', '4D', '4C', '3C'],
	'3C': ['3F', '3G', '4G', '4F', '4E', '3E'],
	'3D': ['3H', '3I', '4I', '4H', '4G', '3G'],
	'3E': ['3J', '3K', '4K', '4J', '4I', '3I'],
	'4A': ['4C', '4D', '5C', '5B', '5A', '4B'],
	'4B': ['4E', '4F', '5E', '5D', '5C', '4D'],
	'4C': ['4G', '4H', '5G', '5F', '5E', '4F'],
	'4D': ['4I', '4J', '5I', '5H', '5G', '4H'],
	'5A': ['5C', '5D', '6C', '6B', '6A', '5B'],
	'5B': ['5E', '5F', '6E', '6D', '6C', '5D'],
	'5C': ['5G', '5H', '6G', '6F', '6E', '5F'],
}

// Derive the three adjacency maps from a board's hand-authored parts. Shared by
// both variants (see BOARDS below). Vertices are pre-populated so a lookup for
// any listed vertex returns an array, never undefined.
function deriveAdjacentHexes(
	hexes: readonly Hex[],
	vertices: readonly Vertex[],
	adjVerts: Record<Hex, readonly Vertex[]>
): Record<Vertex, readonly Hex[]> {
	const out: Record<Vertex, Hex[]> = Object.fromEntries(
		vertices.map((v) => [v, [] as Hex[]])
	)
	for (const h of hexes) for (const v of adjVerts[h]) out[v].push(h)
	return out
}

function deriveNeighborVertices(
	vertices: readonly Vertex[],
	edges: readonly Edge[]
): Record<Vertex, readonly Vertex[]> {
	const out: Record<Vertex, Vertex[]> = Object.fromEntries(
		vertices.map((v) => [v, [] as Vertex[]])
	)
	for (const e of edges) {
		const [a, b] = edgeEndpoints(e)
		out[a].push(b)
		out[b].push(a)
	}
	return out
}

function deriveAdjacentEdges(
	vertices: readonly Vertex[],
	edges: readonly Edge[]
): Record<Vertex, readonly Edge[]> {
	const out: Record<Vertex, Edge[]> = Object.fromEntries(
		vertices.map((v) => [v, [] as Edge[]])
	)
	for (const e of edges) {
		const [a, b] = edgeEndpoints(e)
		out[a].push(e)
		out[b].push(e)
	}
	return out
}

// Standard-board derived adjacency, kept as top-level exports for standard-only
// consumers and the check scripts. Variant-aware code uses boardFor(variant).
export const adjacentHexes: Record<Vertex, readonly Hex[]> =
	deriveAdjacentHexes(HEXES, VERTICES, adjacentVertices)
export const neighborVertices: Record<Vertex, readonly Vertex[]> =
	deriveNeighborVertices(VERTICES, EDGES)
export const adjacentEdges: Record<Vertex, readonly Edge[]> =
	deriveAdjacentEdges(VERTICES, EDGES)

// --- Helpers ---------------------------------------------------------------

export function edgeEndpoints(e: Edge): [Vertex, Vertex] {
	const [a, b] = e.split(' - ') as [Vertex, Vertex]
	return [a, b]
}

export function edgeBetween(
	a: Vertex,
	b: Vertex,
	edges: readonly Edge[] = EDGES
): Edge | undefined {
	const [x, y] = a < b ? [a, b] : [b, a]
	const id = `${x} - ${y}`
	return edges.includes(id) ? id : undefined
}

// --- Board bundles (per variant) -------------------------------------------

// All static, variant-specific board data in one object. Resolve the right one
// with boardFor(state.variant); rule/render code should never reach for the
// top-level standard constants once it knows the game's variant.
export type Board = {
	hexes: readonly Hex[]
	vertices: readonly Vertex[]
	edges: readonly Edge[]
	hexRows: readonly (readonly Hex[])[]
	adjacentVertices: Record<Hex, readonly Vertex[]>
	adjacentHexes: Record<Vertex, readonly Hex[]>
	neighborVertices: Record<Vertex, readonly Vertex[]>
	adjacentEdges: Record<Vertex, readonly Edge[]>
	coastalEdges: readonly Edge[]
	portSlots: readonly Edge[]
	resourceCounts: Record<Resource, number>
	numbers: readonly HexNumber[]
	// Fixed high/low token order for the 'spiral' number layout. Same multiset
	// as `numbers`; laid along a spiral path instead of shuffled.
	spiralNumberSequence: readonly HexNumber[]
	portKinds: readonly PortKind[]
	// Board natural dimensions in units of hex circumradius s, for layout.
	// Standard is 5√3 × 8; expanded (7 hex rows) is 6√3 × 11.
	naturalWidthUnits: number
	naturalHeightUnits: number
}

function buildBoard(parts: {
	hexes: readonly Hex[]
	vertices: readonly Vertex[]
	edges: readonly Edge[]
	hexRows: readonly (readonly Hex[])[]
	adjacentVertices: Record<Hex, readonly Vertex[]>
	coastalEdges: readonly Edge[]
	portSlots: readonly Edge[]
	resourceCounts: Record<Resource, number>
	numbers: readonly HexNumber[]
	spiralNumberSequence: readonly HexNumber[]
	portKinds: readonly PortKind[]
	naturalWidthUnits: number
	naturalHeightUnits: number
}): Board {
	return {
		...parts,
		adjacentHexes: deriveAdjacentHexes(
			parts.hexes,
			parts.vertices,
			parts.adjacentVertices
		),
		neighborVertices: deriveNeighborVertices(parts.vertices, parts.edges),
		adjacentEdges: deriveAdjacentEdges(parts.vertices, parts.edges),
	}
}

const STANDARD_HEX_ROWS: readonly (readonly Hex[])[] = [
	['1A', '1B', '1C'],
	['2A', '2B', '2C', '2D'],
	['3A', '3B', '3C', '3D', '3E'],
	['4A', '4B', '4C', '4D'],
	['5A', '5B', '5C'],
]

const STANDARD_BOARD: Board = buildBoard({
	hexes: HEXES,
	vertices: VERTICES,
	edges: EDGES,
	hexRows: STANDARD_HEX_ROWS,
	adjacentVertices,
	coastalEdges: COASTAL_EDGES,
	portSlots: PORT_SLOTS,
	resourceCounts: STANDARD_RESOURCE_COUNTS,
	numbers: STANDARD_NUMBERS,
	spiralNumberSequence: STANDARD_SPIRAL_SEQUENCE,
	portKinds: STANDARD_PORT_KINDS,
	naturalWidthUnits: 5 * Math.sqrt(3),
	naturalHeightUnits: 8,
})

const EXPANDED_BOARD: Board = buildBoard({
	hexes: EXPANDED_HEXES,
	vertices: EXPANDED_VERTICES,
	edges: EXPANDED_EDGES,
	hexRows: EXPANDED_HEX_ROWS,
	adjacentVertices: EXPANDED_adjacentVertices,
	coastalEdges: EXPANDED_COASTAL_EDGES,
	portSlots: EXPANDED_PORT_SLOTS,
	resourceCounts: EXPANDED_RESOURCE_COUNTS,
	numbers: EXPANDED_NUMBERS,
	spiralNumberSequence: EXPANDED_SPIRAL_SEQUENCE,
	portKinds: EXPANDED_PORT_KINDS,
	naturalWidthUnits: 6 * Math.sqrt(3),
	naturalHeightUnits: 11,
})

export const BOARDS: Record<Variant, Board> = {
	standard: STANDARD_BOARD,
	expanded: EXPANDED_BOARD,
}

export function boardFor(variant: Variant): Board {
	return BOARDS[variant]
}

// To verify the hand-authored adjacencies after edits, run
// `npx tsx dev/check-catan-board.ts`.
