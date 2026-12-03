-- Chat reactions and replies. See .claude/specs/chat-reactions-replies.md.
--
-- `reply_to`: the message this one answers (iMessage-style inline reply). Set
-- null if the parent is ever deleted, so a reply never disappears with it.
--
-- `reactions`: an array of { e: emoji, u: user id } pairs in the order they
-- were added, one per (emoji, user). Kept on the row rather than in its own
-- table so a change arrives as an UPDATE on game_messages — filterable by
-- game_id and RLS-checked — where a reactions table would need DELETE events,
-- which realtime can't filter.
alter table public.game_messages
	add column reply_to uuid references public.game_messages(id) on delete set null,
	add column reactions jsonb not null default '[]'::jsonb;

-- Add or remove one (emoji, user) pair in a single UPDATE, so two people
-- reacting at once can't lose each other's write (the second UPDATE re-reads
-- the row the first committed). Service role only: game-service authorizes
-- the caller (participant or spectator) before calling it.
create or replace function public.set_chat_reaction(
	p_message_id uuid,
	p_user_id uuid,
	p_emoji text,
	p_on boolean
)
returns jsonb
language sql
volatile
security definer
set search_path = public
as $$
	update game_messages m
	set reactions = case
		when p_on then
			case
				when m.reactions @> jsonb_build_array(
					jsonb_build_object('e', p_emoji, 'u', p_user_id)
				) then m.reactions
				else m.reactions || jsonb_build_array(
					jsonb_build_object('e', p_emoji, 'u', p_user_id)
				)
			end
		else coalesce(
			(
				select jsonb_agg(x order by ord)
				from jsonb_array_elements(m.reactions) with ordinality as t(x, ord)
				where not (x->>'e' = p_emoji and x->>'u' = p_user_id::text)
			),
			'[]'::jsonb
		)
	end
	where m.id = p_message_id
	returning m.reactions
$$;

revoke all on function public.set_chat_reaction(uuid, uuid, text, boolean)
	from public, anon, authenticated;
grant execute on function public.set_chat_reaction(uuid, uuid, text, boolean)
	to service_role;
