-- Caravaner bonus (set 4): pieces co-located on another player's piece, kept
-- off the base vertices/edges maps so only the caravaner's own reads see them.
-- Two jsonb columns on game_states, keyed vertex/edge → { player, building?,
-- placedTurn }. Null/empty for games without a caravaner. RLS on game_states
-- already governs row access; new columns need no new policy.

alter table public.game_states
    add column caravan_vertices jsonb null,
    add column caravan_edges jsonb null;
