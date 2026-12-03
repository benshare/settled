-- The viewer's unfinished games holding a chat message from someone else newer
-- than their read cursor — the Games list's unread-chat icon. One call instead
-- of a thread fetch per game. Security invoker, so the existing RLS on
-- games / game_messages / game_chat_reads is the whole access rule.
create or replace function public.unread_chat_games()
returns setof uuid
language sql
stable
security invoker
set search_path = public
as $$
	select g.id
	from games g
	left join game_chat_reads r
		on r.game_id = g.id and r.user_id = (select auth.uid())
	where (select auth.uid()) = any (g.participants)
		and g.status in ('placement', 'active')
		and exists (
			select 1 from game_messages m
			where m.game_id = g.id
				and m.sender <> (select auth.uid())
				and m.created_at > coalesce(r.last_read_at, '-infinity')
		)
$$;

grant execute on function public.unread_chat_games() to authenticated;
