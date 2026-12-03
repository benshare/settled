import { Fragment } from 'react'
import { Circle, G, Text as SvgText } from 'react-native-svg'
import { edgeEndpoints, type Edge, type Vertex } from './board'
import { EdgePiece } from './EdgePiece'
import {
	pieceStroke,
	seatColor,
	tokenFace,
	tokenTextCool,
} from './palette'
import {
	applyPlacementDraft,
	validRoadEdges,
	validSettlementVertices,
	type PlacementDraftEntry,
} from './placement'
import { PulsingDot, PulsingRing } from './PulsingDot'
import type { GameState } from './types'
import { SetupOrdinalBadge, VertexPiece } from './VertexPiece'

// One board tap: a settlement spot, a road edge, or — once a two-pair draft is
// complete — one of the tapper's own two drafted settlements, swapping their
// placement order.
export type PlacementSelection =
	{ kind: 'settlement'; vertex: Vertex } | { kind: 'road'; edge: Edge }

// Overlay inside BoardSvg's transformed group. Shows valid-spot dots + hit
// targets during the current user's initial-placement turn, plus ghost previews
// of everything chosen so far. Does nothing if the game isn't in the
// initial-placement phase.
//
// A placement turn is a whole turn: the draft accumulates a settlement, its
// road, and — for the seat that places both back-to-back — a second pair, with
// nothing sent until the player confirms. Each piece's valid spots are computed
// against the draft applied, so the second settlement respects the first's
// distance footprint and its road attaches to it rather than to the first.
//
// With both pairs down, each of that seat's settlements shows its current place
// in the order (2 pays starting resources), and tapping either swaps the two —
// see `.claude/specs/inline-last-settlement.md`.
export function PlacementLayer({
	state,
	meIdx,
	layoutS,
	vertexPositions,
	draft,
	pairsExpected,
	canNominate,
	nominated,
	onSelect,
}: {
	state: GameState
	meIdx: number
	layoutS: number
	vertexPositions: Record<Vertex, { x: number; y: number }>
	draft: readonly PlacementDraftEntry[]
	pairsExpected: 1 | 2
	// Whether this seat chooses which of its two settlements counts as the
	// second — false for everyone but the back-to-back seat, and for an
	// aristocrat in it (which collects on both, so there is nothing to pick).
	canNominate: boolean
	// The settlement counted as placed second (defaults to draft order).
	nominated: Vertex | null
	onSelect: (s: PlacementSelection) => void
}) {
	if (state.phase.kind !== 'initial_placement') return null
	const color = seatColor(state, meIdx)

	const drafted = applyPlacementDraft(state, meIdx, draft)
	const open = draft[draft.length - 1]
	const stage: 'settlement' | 'road' | 'ready' =
		open && open.edge === undefined
			? 'road'
			: draft.length < pairsExpected
				? 'settlement'
				: 'ready'

	// Once the back-to-back seat has both pairs down, the swappable badges stand
	// in for the ordinals.
	const showOrdinals = !(stage === 'ready' && canNominate)
	const phaseRound = state.phase.round

	return (
		<G>
			{draft.map((entry, i) => (
				<Fragment key={entry.vertex}>
					<G opacity={0.5}>
						<VertexPiece
							cx={vertexPositions[entry.vertex].x}
							cy={vertexPositions[entry.vertex].y}
							size={layoutS}
							building="settlement"
							color={color}
						/>
					</G>
					{showOrdinals && (
						<SetupOrdinalBadge
							cx={vertexPositions[entry.vertex].x}
							cy={vertexPositions[entry.vertex].y}
							size={layoutS}
							ordinal={
								pairsExpected === 2
									? ((i + 1) as 1 | 2)
									: phaseRound
							}
						/>
					)}
					{entry.edge !== undefined && (
						<RoadGhost
							edge={entry.edge}
							layoutS={layoutS}
							color={color}
							vertexPositions={vertexPositions}
						/>
					)}
				</Fragment>
			))}

			{stage === 'ready' &&
				canNominate &&
				draft.map((entry) => (
					<NominationTarget
						key={`pick-${entry.vertex}`}
						cx={vertexPositions[entry.vertex].x}
						cy={vertexPositions[entry.vertex].y}
						layoutS={layoutS}
						ordinal={nominated === entry.vertex ? 2 : 1}
						onPress={() =>
							onSelect({
								kind: 'settlement',
								vertex: entry.vertex,
							})
						}
					/>
				))}

			{stage === 'settlement' &&
				validSettlementVertices(drafted, meIdx).map((v) => {
					const p = vertexPositions[v]
					return (
						<Fragment key={v}>
							<PulsingDot
								cx={p.x}
								cy={p.y}
								r={layoutS * 0.22}
								color={color}
							/>
							<Circle
								cx={p.x}
								cy={p.y}
								r={layoutS * 0.45}
								fill="transparent"
								onPress={() =>
									onSelect({ kind: 'settlement', vertex: v })
								}
							/>
						</Fragment>
					)
				})}

			{stage === 'road' &&
				validRoadEdges(drafted, meIdx).map((e) => {
					const [va, vb] = edgeEndpoints(e)
					const pa = vertexPositions[va]
					const pb = vertexPositions[vb]
					const mx = (pa.x + pb.x) / 2
					const my = (pa.y + pb.y) / 2
					return (
						<Fragment key={e}>
							<PulsingDot
								cx={mx}
								cy={my}
								r={layoutS * 0.2}
								color={color}
							/>
							<Circle
								cx={mx}
								cy={my}
								r={layoutS * 0.42}
								fill="transparent"
								onPress={() =>
									onSelect({ kind: 'road', edge: e })
								}
							/>
						</Fragment>
					)
				})}
		</G>
	)
}

// One of the two drafted settlements, badged with its current place in the
// placement order; tapping either swaps the two numbers.
function NominationTarget({
	cx,
	cy,
	layoutS,
	ordinal,
	onPress,
}: {
	cx: number
	cy: number
	layoutS: number
	ordinal: number
	onPress: () => void
}) {
	// Monochrome rather than seat-colored, so it reads at any seat color.
	const stroke = pieceStroke
	const badgeR = layoutS * 0.26
	const badgeX = cx + layoutS * 0.36
	const badgeY = cy - layoutS * 0.36
	return (
		<>
			<PulsingRing
				cx={cx}
				cy={cy}
				r={layoutS * 0.32}
				color={stroke}
				width={layoutS * 0.07}
			/>
			<Circle
				cx={badgeX}
				cy={badgeY}
				r={badgeR}
				fill={tokenFace}
				stroke={stroke}
				strokeWidth={Math.max(1, layoutS * 0.035)}
			/>
			<SvgText
				x={badgeX}
				y={badgeY + badgeR * 0.1}
				fill={tokenTextCool}
				fontSize={badgeR * 1.1}
				fontWeight="800"
				textAnchor="middle"
				alignmentBaseline="middle"
			>
				{ordinal}
			</SvgText>
			{/* Piece and badge are separate targets so neither is a dead spot. */}
			<Circle
				cx={cx}
				cy={cy}
				r={layoutS * 0.45}
				fill="transparent"
				onPress={onPress}
			/>
			<Circle
				cx={badgeX}
				cy={badgeY}
				r={badgeR * 1.2}
				fill="transparent"
				onPress={onPress}
			/>
		</>
	)
}

function RoadGhost({
	edge,
	layoutS,
	color,
	vertexPositions,
}: {
	edge: Edge
	layoutS: number
	color: string
	vertexPositions: Record<Vertex, { x: number; y: number }>
}) {
	const [va, vb] = edgeEndpoints(edge)
	const pa = vertexPositions[va]
	const pb = vertexPositions[vb]
	return (
		<G opacity={0.5}>
			<EdgePiece
				x1={pa.x}
				y1={pa.y}
				x2={pb.x}
				y2={pb.y}
				size={layoutS}
				color={color}
			/>
		</G>
	)
}
