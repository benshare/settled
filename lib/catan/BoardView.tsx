import { useState } from 'react'
import { type LayoutChangeEvent, View } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, {
	useAnimatedStyle,
	useSharedValue,
	withTiming,
} from 'react-native-reanimated'
import Svg, { G } from 'react-native-svg'
import {
	boardFor,
	edgeEndpoints,
	type Edge,
	type Hex,
	type Vertex,
} from './board'
import { forgerTokenHex, type LiquidationTarget } from './bonus'
import { BuildLayer, type BoardTool, type BuildSelection } from './BuildLayer'
import { EdgePiece } from './EdgePiece'
import { FenceTokenPiece } from './FenceTokenPiece'
import { ForgerMoveLayer } from './ForgerMoveLayer'
import { ForgerTokenPiece } from './ForgerTokenPiece'
import { HexTile } from './HexTile'
import { LiquidateLayer } from './LiquidateLayer'
import {
	computeBoardLayout,
	computePortLayout,
	computeVertexPositions,
} from './layout'
import { seatColor } from './palette'
import { type PlacementDraftEntry } from './placement'
import { PlacementLayer, type PlacementSelection } from './PlacementLayer'
import { PortBadge } from './PortBadge'
import { RobberLayer } from './RobberLayer'
import { RobberPiece } from './RobberPiece'
import { edgeStateOf, vertexStateOf, type GameState } from './types'
import {
	HauntSpotMarker,
	SetupOrdinalBadge,
	sharedCornerXs,
	VertexPiece,
} from './VertexPiece'

// Interaction bundles everything the placement overlay needs. Omit to render
// a purely visual board (as during other phases or for spectators).
export type BoardInteraction = {
	meIdx: number
	// The turn being drafted locally — settlement, its road, and a second pair
	// for the seat that places both back-to-back. Nothing here has been sent.
	draft: readonly PlacementDraftEntry[]
	pairsExpected: 1 | 2
	// Whether this seat picks which settlement counts as its second, and which
	// one it has nominated — null until it does, which is what blocks Confirm.
	canNominate: boolean
	nominated: Vertex | null
	onSelect: (s: PlacementSelection) => void
}

export type BuildInteraction = {
	meIdx: number
	tool: BoardTool | null
	onSelect: (selection: BuildSelection) => void
	// The spot awaiting confirmation, previewed as a solid piece on the board.
	pending?: BuildSelection | null
	// Multi-select highlight for the haunt_spot tool (vertices tapped so far).
	selected?: Vertex[]
}

export type RobberInteraction = {
	meIdx: number
	// A hex picked but not yet sent (2+ victims to choose from); the piece is
	// drawn there so the steal targets read against it.
	draftHex?: Hex | null
	onMoveRobber: (hex: Hex) => void
	onSteal: (victim: number) => void
}

// The forger's compulsory start-of-turn token move. `from` is where the token
// stands now; the layer pulses its neighbours. Mutually exclusive with
// `robber` by phase (`roll` vs `move_robber`).
export type ForgerMoveInteraction = {
	meIdx: number
	from: Hex
	onMove: (hex: Hex) => void
}

// The accountant's liquidate tool: their own cashable pieces pulse. Mutually
// exclusive with `build` — both hang off the same build-bar tool.
export type LiquidateInteraction = {
	meIdx: number
	pending: LiquidationTarget | null
	onSelect: (target: LiquidationTarget) => void
}

const MIN_SCALE = 1
const MAX_SCALE = 4

export function BoardView({
	state,
	viewerIdx,
	interaction,
	build,
	liquidate,
	robber,
	forgerMove,
	setupOrdinals,
}: {
	state: GameState
	// The seat watching the board (-1 for a spectator). Purely for information
	// only that seat may see — today, a haunt player's own secret spots.
	viewerIdx?: number
	interaction?: BoardInteraction
	build?: BuildInteraction
	liquidate?: LiquidateInteraction
	robber?: RobberInteraction
	forgerMove?: ForgerMoveInteraction
	// I / II labels for setup settlements; pass only during initial placement.
	setupOrdinals?: Partial<Record<Vertex, 1 | 2>>
}) {
	const [box, setBox] = useState<{ w: number; h: number } | null>(null)

	const scale = useSharedValue(1)
	const savedScale = useSharedValue(1)
	const translateX = useSharedValue(0)
	const translateY = useSharedValue(0)
	const savedTranslateX = useSharedValue(0)
	const savedTranslateY = useSharedValue(0)

	const onLayout = (e: LayoutChangeEvent) => {
		const { width, height } = e.nativeEvent.layout
		setBox({ w: width, h: height })
	}

	// Zoom is anchored at the board's centre; a two-finger pan repositions it,
	// clamped so the scaled board can't be dragged past the container edges.
	// Pinch and pan both require two pointers, leaving single-finger taps to
	// flow through to the placement / build / robber interaction layers.
	const pinch = Gesture.Pinch()
		.onUpdate((e) => {
			scale.value = Math.min(
				Math.max(savedScale.value * e.scale, MIN_SCALE),
				MAX_SCALE
			)
		})
		.onEnd(() => {
			savedScale.value = scale.value
			if (scale.value <= MIN_SCALE) {
				translateX.value = withTiming(0)
				translateY.value = withTiming(0)
				savedTranslateX.value = 0
				savedTranslateY.value = 0
			}
		})

	const pan = Gesture.Pan()
		.minPointers(2)
		.onUpdate((e) => {
			const maxX = ((box?.w ?? 0) * (scale.value - 1)) / 2
			const maxY = ((box?.h ?? 0) * (scale.value - 1)) / 2
			translateX.value = Math.min(
				Math.max(savedTranslateX.value + e.translationX, -maxX),
				maxX
			)
			translateY.value = Math.min(
				Math.max(savedTranslateY.value + e.translationY, -maxY),
				maxY
			)
		})
		.onEnd(() => {
			savedTranslateX.value = translateX.value
			savedTranslateY.value = translateY.value
		})

	const gesture = Gesture.Simultaneous(pinch, pan)

	const animatedStyle = useAnimatedStyle(() => ({
		transform: [
			{ translateX: translateX.value },
			{ translateY: translateY.value },
			{ scale: scale.value },
		],
	}))

	return (
		<View style={{ flex: 1, width: '100%' }}>
			<View style={{ flex: 1, overflow: 'hidden' }} onLayout={onLayout}>
				{box && box.w > 0 && box.h > 0 && (
					<GestureDetector gesture={gesture}>
						<Animated.View style={[{ flex: 1 }, animatedStyle]}>
							<BoardSvg
								state={state}
								viewerIdx={viewerIdx}
								boxW={box.w}
								boxH={box.h}
								interaction={interaction}
								build={build}
								liquidate={liquidate}
								robber={robber}
								forgerMove={forgerMove}
								setupOrdinals={setupOrdinals}
							/>
						</Animated.View>
					</GestureDetector>
				)}
			</View>
		</View>
	)
}

function BoardSvg({
	state,
	viewerIdx,
	boxW,
	boxH,
	interaction,
	build,
	liquidate,
	robber,
	forgerMove,
	setupOrdinals,
}: {
	state: GameState
	viewerIdx?: number
	boxW: number
	boxH: number
	interaction?: BoardInteraction
	build?: BuildInteraction
	liquidate?: LiquidateInteraction
	robber?: RobberInteraction
	forgerMove?: ForgerMoveInteraction
	setupOrdinals?: Partial<Record<Vertex, 1 | 2>>
}) {
	// Ports sit ~1s outside the hex grid on each edge, so the true bounding
	// box is (naturalW + 2)s × (naturalH + 2)s rather than the bare grid.
	// Budget that extension so port badges don't clip at the Svg viewport
	// edges. Natural dims are variant-specific (standard 5√3 × 8, expanded
	// 6√3 × 11).
	const board = boardFor(state.variant)
	const PAD = 8
	const availW = Math.max(0, boxW - PAD * 2)
	const availH = Math.max(0, boxH - PAD * 2)
	const s = Math.min(
		availW / (board.naturalWidthUnits + 2),
		availH / (board.naturalHeightUnits + 2)
	)
	const layout = computeBoardLayout(
		state.variant,
		board.naturalWidthUnits * s,
		board.naturalHeightUnits * s
	)
	const vertexPositions = computeVertexPositions(layout)
	const ghostCorners = new Set(state.players.flatMap((p) => p.ghosts ?? []))
	// Caravaner co-located pieces live off the base maps; a corner/edge that has
	// one gets the companion piece drawn offset beside the real one.
	const caravanCorners = new Set(
		Object.keys(state.caravanVertices ?? {}) as Vertex[]
	)
	const portVisuals = computePortLayout(layout, state.ports ?? [])
	const offsetX = (boxW - layout.width) / 2
	const offsetY = (boxH - layout.height) / 2

	return (
		<Svg width={boxW} height={boxH}>
			<G x={offsetX} y={offsetY}>
				{layout.hexes.map((h) => (
					<HexTile
						key={h.id}
						layout={h}
						size={layout.s}
						data={state.hexes[h.id]}
					/>
				))}
				{portVisuals.map((pv) => (
					<PortBadge key={pv.port.edge} visual={pv} size={layout.s} />
				))}
				{Object.entries(state.edges).map(([eid, es]) => {
					if (!es || !es.occupied) return null
					const [va, vb] = edgeEndpoints(eid as Edge)
					const pa = vertexPositions[va]
					const pb = vertexPositions[vb]
					return (
						<EdgePiece
							key={eid}
							x1={pa.x}
							y1={pa.y}
							x2={pb.x}
							y2={pb.y}
							size={layout.s}
							color={seatColor(state, es.player)}
						/>
					)
				})}
				{Object.entries(state.fenceTokens ?? {}).map(
					([eid, player]) => {
						if (player === undefined) return null
						if (edgeStateOf(state, eid as Edge).occupied)
							return null
						const [va, vb] = edgeEndpoints(eid as Edge)
						const pa = vertexPositions[va]
						const pb = vertexPositions[vb]
						return (
							<FenceTokenPiece
								key={`fence-${eid}`}
								x1={pa.x}
								y1={pa.y}
								x2={pb.x}
								y2={pb.y}
								size={layout.s}
								color={seatColor(state, player)}
							/>
						)
					}
				)}
				{/* Caravaner's co-located roads: the same edge as another
				    player's road, shifted perpendicular so both are visible. */}
				{Object.entries(state.caravanEdges ?? {}).map(([eid, ce]) => {
					if (!ce) return null
					const [va, vb] = edgeEndpoints(eid as Edge)
					const pa = vertexPositions[va]
					const pb = vertexPositions[vb]
					const len = Math.hypot(pb.x - pa.x, pb.y - pa.y) || 1
					// Unit perpendicular to the edge.
					const nx = -(pb.y - pa.y) / len
					const ny = (pb.x - pa.x) / len
					const off = layout.s * 0.24
					return (
						<EdgePiece
							key={`caravan-${eid}`}
							x1={pa.x + nx * off}
							y1={pa.y + ny * off}
							x2={pb.x + nx * off}
							y2={pb.y + ny * off}
							size={layout.s}
							color={seatColor(state, ce.player)}
						/>
					)
				})}
				{Object.entries(state.vertices).map(([vid, vs]) => {
					if (!vs || !vs.occupied) return null
					const pos = vertexPositions[vid as Vertex]
					const shared =
						ghostCorners.has(vid as Vertex) ||
						caravanCorners.has(vid as Vertex)
					return (
						<VertexPiece
							key={vid}
							cx={
								shared
									? sharedCornerXs(
											pos.x,
											layout.s,
											vs.building
										).buildingX
									: pos.x
							}
							cy={pos.y}
							size={layout.s}
							building={vs.building}
							color={seatColor(state, vs.player)}
						/>
					)
				})}
				{/* Caravaner's co-located settlements/cities: drawn offset beside
				    the real building that shares the corner. */}
				{Object.entries(state.caravanVertices ?? {}).map(
					([vid, cv]) => {
						if (!cv) return null
						const pos = vertexPositions[vid as Vertex]
						if (!pos) return null
						const vs = vertexStateOf(state, vid as Vertex)
						return (
							<VertexPiece
								key={`caravan-${vid}`}
								cx={
									vs.occupied
										? sharedCornerXs(
												pos.x,
												layout.s,
												cv.building
											).ghostX
										: pos.x
								}
								cy={pos.y}
								size={layout.s}
								building={cv.building}
								color={seatColor(state, cv.player)}
							/>
						)
					}
				)}
				{state.players.flatMap((p, i) =>
					(p.ghosts ?? []).map((v) => {
						const pos = vertexPositions[v]
						if (!pos) return null
						const vs = vertexStateOf(state, v)
						return (
							<VertexPiece
								key={`ghost-${i}-${v}`}
								cx={
									vs.occupied
										? sharedCornerXs(
												pos.x,
												layout.s,
												vs.building
											).ghostX
										: pos.x
								}
								cy={pos.y}
								size={layout.s}
								building="ghost"
								color={seatColor(state, i)}
							/>
						)
					})
				)}
				{setupOrdinals &&
					Object.entries(setupOrdinals).map(([vid, ordinal]) => {
						if (!ordinal) return null
						const vs = vertexStateOf(state, vid as Vertex)
						if (!vs.occupied) return null
						const pos = vertexPositions[vid as Vertex]
						return (
							<SetupOrdinalBadge
								key={`ordinal-${vid}`}
								cx={pos.x}
								cy={pos.y}
								size={layout.s}
								ordinal={ordinal}
							/>
						)
					})}
				{viewerIdx !== undefined &&
					viewerIdx >= 0 &&
					(state.players[viewerIdx]?.hauntSpots ?? []).map((v) => {
						if (vertexStateOf(state, v).occupied) return null
						const pos = vertexPositions[v]
						if (!pos) return null
						return (
							<HauntSpotMarker
								key={`haunt-${v}`}
								cx={pos.x}
								cy={pos.y}
								size={layout.s}
								color={seatColor(state, viewerIdx)}
							/>
						)
					})}
				{(() => {
					const robberAt = robber?.draftHex ?? state.robber
					const robberHex = layout.hexes.find(
						(h) => h.id === robberAt
					)
					if (!robberHex) return null
					return (
						<RobberPiece
							cx={robberHex.cx}
							cy={robberHex.cy}
							size={layout.s}
						/>
					)
				})()}
				{state.players.map((p, i) => {
					if (p.bonus !== 'forger') return null
					const tokenHex = forgerTokenHex(p, state.robber)
					const hex = layout.hexes.find((h) => h.id === tokenHex)
					if (!hex) return null
					return (
						<ForgerTokenPiece
							key={`forger-${i}`}
							cx={hex.cx}
							cy={hex.cy}
							size={layout.s}
							color={seatColor(state, i)}
						/>
					)
				})}
				{interaction && (
					<PlacementLayer
						state={state}
						meIdx={interaction.meIdx}
						layoutS={layout.s}
						vertexPositions={vertexPositions}
						draft={interaction.draft}
						pairsExpected={interaction.pairsExpected}
						canNominate={interaction.canNominate}
						nominated={interaction.nominated}
						onSelect={interaction.onSelect}
					/>
				)}
				{build && (
					<BuildLayer
						state={state}
						meIdx={build.meIdx}
						layoutS={layout.s}
						vertexPositions={vertexPositions}
						tool={build.tool}
						onSelect={build.onSelect}
						pending={build.pending}
						selected={build.selected}
					/>
				)}
				{liquidate && (
					<LiquidateLayer
						state={state}
						meIdx={liquidate.meIdx}
						layoutS={layout.s}
						vertexPositions={vertexPositions}
						pending={liquidate.pending}
						onSelect={liquidate.onSelect}
					/>
				)}
				{forgerMove && (
					<ForgerMoveLayer
						state={state}
						meIdx={forgerMove.meIdx}
						from={forgerMove.from}
						layoutS={layout.s}
						hexLayouts={layout.hexes}
						onMove={forgerMove.onMove}
					/>
				)}
				{robber && (
					<RobberLayer
						state={state}
						meIdx={robber.meIdx}
						layoutS={layout.s}
						hexLayouts={layout.hexes}
						vertexPositions={vertexPositions}
						draftHex={robber.draftHex}
						onMoveRobber={robber.onMoveRobber}
						onSteal={robber.onSteal}
					/>
				)}
			</G>
		</Svg>
	)
}
