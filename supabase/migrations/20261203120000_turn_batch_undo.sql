-- Lets undoing an end turn also take back the queued moves flushed with it.
-- Holds the pre-batch columns of the batch(es) the current seat flushed this
-- main phase, or null. Written by `batch`, consumed (folded into
-- `end_turn_undo`) by `end_turn`, cleared by any other move. See
-- `.claude/specs/end-turn-undo.md` ("Taking back the turn's moves too").
alter table public.game_states
    add column if not exists turn_batch_undo jsonb null;
