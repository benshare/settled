# Chat reactions and replies

Tapping (or long-pressing) a chat bubble opens a small menu with two options,
**React** and **Reply**. Builds on `.claude/specs/game-chat.md`.

## Behaviour

- **Tap** (any confirmed message, own or others'): the bubble lifts over a dim,
  iMessage style, with its send time just beneath it and a rounded pill above
  it — a smiley (react) on the left, a reply arrow on the right — aligned to the
  bubble's side, dropping below the bubble only when there's no room above.
  Unconfirmed sends (sending / failed) have no menu.
- **React** opens a bottom-sheet emoji picker (`lib/modules/EmojiPicker.tsx`):
  category tabs over a grid, recent picks first (remembered per device). A user may hold any number of
  _different_ emojis on one message; picking one they already hold removes it
  (the picker rings those).
- **Reactions display** as chips tucked under the bubble, one per emoji in the
  order first added, each with a count; the viewer's own are highlighted, and a
  tap toggles theirs. A trailing smiley chip opens the picker. No unread count
  for a reaction. Adding one pushes the message's author (`chat_reaction`,
  gated on the `chatReaction` pref, skipped if they're reading the thread or
  already had that reaction from that user); removing one never does.
- **Reply** pins a "Replying to <name>" bar above the composer (cancel ×) and
  focuses the input. The sent reply renders iMessage style: a faded, smaller copy
  of the original on _its_ sender's side, a rail hooking down into the reply's
  bubble, then the reply. Tapping the quote scrolls to the original and briefly
  outlines it. The original gets an "N Replies" link that jumps to the latest
  reply. Threads are flat — a reply to a reply quotes its direct parent only.
- A reply whose parent is older than the loaded 100 messages fetches that parent
  on demand; until it lands (or if it's gone) the quote reads "Earlier message".

## Data

Migration `20261203202118_chat_reactions_replies.sql`:

- `game_messages.reply_to uuid null` → `game_messages(id) on delete set null`.
- `game_messages.reactions jsonb not null default '[]'`: `[{ e, u }]` pairs in
  add order, one per (emoji, user). **On the row rather than a table** so a
  change is an `UPDATE` on `game_messages` — realtime-filterable by `game_id` and
  RLS-checked. A reactions table would need `DELETE` events, which realtime can't
  filter.
- `set_chat_reaction(message, user, emoji, on)`: one atomic `UPDATE` (concurrent
  reactors re-read the committed row), service-role only.

## Server (`game-service`)

- `send_message` takes an optional `reply_to`, which must be a message in the
  same game.
- `react_message { game_id, message_id, emoji, on }`: same access rule as sending
  (participant or admitted spectator, `loadChatGame`); `emoji` must be exactly
  one RGI emoji (`/^\p{RGI_Emoji}$/v`, ≤ 16 UTF-16 units). Move-neutral, like
  `send_message`.

## Client

`chatContext` reads the two columns (normalizing rows that lack them), listens
for `UPDATE` as well as `INSERT`, and exposes `toggleReaction` (optimistic: an
overlay of in-flight toggles folded over the rows, dropped when the request
answers — on success after a refetch, on failure as the revert) and
`findMessage` (thread first, then fetched older parents). `send` takes the reply
target; the outbox carries it so a retry keeps it.

## Rollout

The client selects the new columns, so **the migration must be applied before
this ships** (`npm run migrate`, then `npm run types`), and the edge function
redeployed (`npm run edge`) for replies and reactions to be accepted.
