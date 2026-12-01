import type { Bonus } from './index'

export const BONUS_POOL: readonly Bonus[] = [
	{
		id: 'specialist',
		title: 'Specialist',
		description:
			'Start of game: declare a resource. Port trades with it as the input cost one fewer.',
		clarifications: [],
		icon: 'briefcase-outline',
		set: '1',
	},
	{
		id: 'merchant',
		title: 'Merchant',
		description:
			'You may trade with the bank at 3:1 instead of 4:1. When you use a port, you may also pay N extra of the input resource to receive N extra resources of your choice.',
		clarifications: [],
		icon: 'cart-outline',
		set: '3',
	},
	{
		id: 'gambler',
		title: 'Gambler',
		description:
			'Any time you roll, you may reroll once. Only the second result counts.',
		clarifications: [],
		icon: 'dice-outline',
		set: '1',
	},
	{
		id: 'veteran',
		title: 'Veteran',
		description:
			'During your turn, discard a used Knight to gain two resources of your choice.',
		clarifications: ['Discarded Knights still count toward Largest Army.'],
		icon: 'shield-outline',
		set: '1',
	},
	{
		id: 'scout',
		title: 'Scout',
		description:
			'When buying a development card, draw two and keep one. The other goes to the bottom of the deck.',
		clarifications: [
			'You may pay Wheat in place of the Sheep, or Sheep in place of the Wheat. Ore cannot be substituted.',
		],
		icon: 'eye-outline',
		set: '2',
	},
	{
		id: 'plutocrat',
		title: 'Plutocrat',
		description:
			'When a roll gives you two or more of a resource, get 50% more of it.',
		clarifications: ['The bonus is rounded down.'],
		icon: 'cash-outline',
		set: '3',
	},
	{
		id: 'accountant',
		title: 'Accountant',
		description:
			'During your turn, you may liquidate your roads and buildings back into their resources.',
		clarifications: [
			"You can't liquidate something the same turn it was built.",
			"You can't liquidate a road if it would disconnect your pieces.",
		],
		icon: 'calculator-outline',
		set: '2',
	},
	{
		id: 'hoarder',
		title: 'Hoarder',
		description: 'You never lose cards when a 7 is rolled.',
		clarifications: [],
		icon: 'archive-outline',
		set: '1',
	},
	{
		id: 'explorer',
		title: 'Explorer',
		description: 'Start of game: place three roads for free.',
		clarifications: [],
		icon: 'map-outline',
		set: '2',
	},
	{
		id: 'ritualist',
		title: 'Ritualist',
		description:
			'Start of turn: discard two or three cards to choose your roll. No one else collects from it.',
		clarifications: ["Two cards before you've built a city, three after."],
		icon: 'flame-outline',
		set: '2',
	},
	{
		id: 'fencer',
		title: 'Fencer',
		description:
			'You can build fences (1 Wood), placed like roads. No one else can build on them.',
		clarifications: ['A fence can be upgraded into a road for 1 Brick.'],
		icon: 'lock-closed-outline',
		set: '3',
	},
	{
		id: 'underdog',
		title: 'Underdog',
		description: '1- and 2-pip hexes produce double the resources for you.',
		clarifications: [],
		icon: 'ribbon-outline',
		set: '1',
	},
	{
		id: 'nomad',
		title: 'Nomad',
		description:
			'For you, the desert produces a random resource whenever a 7 is rolled.',
		clarifications: [
			'Your settlements and cities on the desert collect from it like any other hex.',
		],
		icon: 'compass-outline',
		set: '1',
	},
	{
		id: 'populist',
		title: 'Populist',
		description:
			'Your settlements on fewer than five total pips are worth an extra point.',
		clarifications: [],
		icon: 'people-outline',
		set: '2',
	},
	{
		id: 'fortune_teller',
		title: 'Fortune Teller',
		description:
			'When you roll doubles or a 7, roll again. Only you collect from the extra roll.',
		clarifications: [],
		icon: 'sparkles-outline',
		set: '2',
	},
	{
		id: 'shepherd',
		title: 'Shepherd',
		description:
			'Start of turn: with four or more Sheep, discard one to choose two resources, received after rolling.',
		clarifications: ["Sheep don't count toward your 7-card hand limit."],
		icon: 'paw-outline',
		set: '2',
	},
	{
		id: 'smith',
		title: 'Smith',
		description:
			'You may substitute Brick for Ore and vice versa for buildings and ports.',
		clarifications: [],
		icon: 'hammer-outline',
		set: '3',
	},
	{
		id: 'carpenter',
		title: 'Carpenter',
		description:
			'Once per turn, you may spend four Wood to gain a victory point.',
		clarifications: [],
		icon: 'construct-outline',
		set: '1',
	},
	{
		id: 'metropolitan',
		title: 'Metropolitan',
		description:
			'You can upgrade cities into Super Cities, worth three points and collecting three from each adjacent hex.',
		clarifications: [
			'When buying a city or Super City, you may pay Ore in place of any of the Wheat.',
		],
		icon: 'business-outline',
		set: '2',
	},
	{
		id: 'investor',
		title: 'Investor',
		description:
			'During your turn, set aside three of one resource for an investment token, up to six tokens. Each token pays one of that resource after you roll.',
		clarifications: ['Activates once you have 3 points.'],
		icon: 'trending-up-outline',
		set: '3',
	},
	{
		id: 'curio_collector',
		title: 'Curio Collector',
		description:
			'When you collect from a 2 or 12, gain three resources of your choice for each one.',
		clarifications: [
			'Your picks arrive at the start of your next turn, after you roll.',
		],
		icon: 'albums-outline',
		set: '2',
	},
	{
		id: 'thrill_seeker',
		title: 'Thrill Seeker',
		description: 'You need one fewer point to win.',
		clarifications: [],
		icon: 'rocket-outline',
		set: '1',
	},
	{
		id: 'bricklayer',
		title: 'Bricklayer',
		description: 'You may pay four Brick for any building.',
		clarifications: [],
		icon: 'cube-outline',
		set: '1',
	},
	{
		id: 'aristocrat',
		title: 'Aristocrat',
		description:
			'Receive starting resources from both starting settlements.',
		clarifications: [],
		icon: 'medal-outline',
		set: '1',
	},
	{
		id: 'magician',
		title: 'Magician',
		description:
			'After any roll, you may discard N + 1 cards to collect as if a number N away had been rolled.',
		clarifications: [],
		icon: 'color-wand-outline',
		set: '3',
	},
	{
		id: 'forger',
		title: 'Forger',
		description:
			'Each turn, move your forger token to an adjacent hex before rolling. When its hex is rolled, copy whatever the player who gained the most from it collected. The cards reach you at the start of your next turn.',
		clarifications: [
			'The token starts on the desert.',
			'You still copy if the robber is blocking that hex.',
			'If your own roll triggers the copy, the cards arrive this turn, after you roll.',
		],
		icon: 'copy-outline',
		set: '2',
	},
	{
		id: 'haunt',
		title: 'Haunt',
		description:
			'Start of game: secretly pick two buildable spots. If one becomes unbuildable, you get a ghost settlement there.',
		clarifications: [
			'Ghosts collect resources as normal but are worth no points.',
			"Ghosts don't stop anyone building on or next to them.",
		],
		icon: 'moon-outline',
		set: '3',
	},
	{
		id: 'zealot',
		title: 'Zealot',
		description:
			'Start of game: pick even or odd. Hexes of that parity produce double for you; the others produce nothing.',
		clarifications: [
			'Parity is the hex’s number — even is 2, 4, 6, 8, 10, and 12.',
		],
		icon: 'contrast-outline',
		set: '4',
	},
	{
		id: 'monk',
		title: 'Monk',
		description:
			"If you don't build on your turn, every resource you produce until your next turn is copied aside. At the start of that turn you keep half, rounded up, and discard the rest.",
		clarifications: [
			'Only production is copied — not trades or steals.',
			'Your own next roll is the last thing copied before you choose.',
		],
		icon: 'book-outline',
		set: '4',
	},
	{
		id: 'caravaner',
		title: 'Caravaner',
		description:
			"You may build on top of another player's pieces — a settlement where theirs stands, a road where theirs runs — wherever you'd otherwise have access.",
		clarifications: [
			'Their settlements still break up your longest road.',
			'Upgrading your own pieces to cities is unrestricted.',
		],
		icon: 'trail-sign-outline',
		set: '4',
	},
	{
		id: 'mad_scientist',
		title: 'Mad Scientist',
		description:
			'If you start your turn — just after rolling — holding three or more of every resource, you win the game.',
		clarifications: [
			'The 7-card discard still applies; surviving it is the whole challenge.',
		],
		icon: 'flask-outline',
		set: '4',
	},
	{
		id: 'slot_jockey',
		title: 'Slot Jockey',
		description:
			'Each time a 7 is rolled, your counter rises by one. At three, build anything you like for free and reset the counter.',
		clarifications: [
			'Any 7 at the table counts, on anyone’s turn.',
			'The free build may be a development card, and comes the moment the 7 resolves.',
		],
		icon: 'ticket-outline',
		set: '4',
	},
	{
		id: 'high_priest',
		title: 'High Priest',
		description:
			'While you control no city, discard ten cards to turn one of your settlements into an Obelisk: it collects like a city and is worth five points.',
		clarifications: [
			'You can still build cities afterward.',
			'One Obelisk per game.',
		],
		icon: 'prism-outline',
		set: '4',
	},
]

export function bonusById(id: string): Bonus | undefined {
	return BONUS_POOL.find((b) => b.id === id)
}
