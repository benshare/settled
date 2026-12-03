-- Declined game requests a player who was in on the game hasn't looked at yet.
-- A row means unseen: the request stays under the player's Pending list until
-- they open it, then drops to History. Only the proposer and invitees who had
-- already accepted get a row; everyone else (the decliner, invitees still
-- undecided) sees the dead request go straight to History.
--
-- Same shape as unseen_game_results: written by a trigger on the first
-- decline, so no edge deploy; storing unseen means requests already dead when
-- this ships read as seen. See .claude/specs/unseen-results-and-pins.md.

create table public.unseen_declined_requests (
    user_id uuid not null references public.profiles(id) on delete cascade,
    request_id uuid not null references public.game_requests(id) on delete cascade,
    created_at timestamptz not null default now(),
    primary key (user_id, request_id)
);

alter table public.unseen_declined_requests enable row level security;

create policy "unseen_declined_requests_select_self" on public.unseen_declined_requests
    for select to authenticated
    using (auth.uid() = user_id);

create policy "unseen_declined_requests_delete_self" on public.unseen_declined_requests
    for delete to authenticated
    using (auth.uid() = user_id);

create or replace function public.game_requests_mark_decline_unseen()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    -- Joined through profiles: a deleted account's id can survive in
    -- proposer/invited and would violate the FK.
    insert into public.unseen_declined_requests (user_id, request_id)
    select p.id, new.id
    from public.profiles p
    where p.id = new.proposer
       or p.id in (
           select (e ->> 'user')::uuid
           from jsonb_array_elements(new.invited) e
           where e ->> 'status' = 'accepted'
       )
    on conflict do nothing;
    return new;
end;
$$;

-- Fires only on the live -> dead flip (the first decline).
create trigger game_requests_mark_decline_unseen
    after update of invited on public.game_requests
    for each row
    when (
        jsonb_path_exists(new.invited, '$[*] ? (@.status == "rejected")')
        and not jsonb_path_exists(old.invited, '$[*] ? (@.status == "rejected")')
    )
    execute function public.game_requests_mark_decline_unseen();
