# Wake an Orca chat when WD work finishes

This optional listener sends a message to an idle Orca chat when a report arrives in its inbox. One listener covers every chat on the machine. It needs Bun, the `orca` CLI on its PATH and the same WD client configuration as the chats. WD itself needs no change.

1. Give each chat its own inbox. Add this to `~/.zshenv`, or to the startup file your agents' shell reads:

   ```sh
   if [ -n "$ORCA_AGENT_SESSION_ID" ]; then export WD_CALLER="${WD_CALLER:-orca-$ORCA_AGENT_SESSION_ID}"; fi
   ```

2. On the machine that runs Orca, start the listener from this checkout and leave it running:

   ```sh
   bun contrib/orca/wake.ts
   ```

3. Submit from a chat as usual, then end the turn. The chat gets a message with the report numbers, and reads and acknowledges them with the commands in it.

`wd submit` warns that nothing is listening when the listener is not running, and for the first few seconds of a new chat.

## What to expect

- A chat is told only when its turn has ended, also when a background task of it still runs. Reports that arrive while it works, or while it waits for you, are sent together afterwards. If a turn starts just before the message, Orca queues the message.
- The message holds report numbers, not job output. The listener never acknowledges a report.
- Each report is announced once while the listener runs. A restart announces whatever is still unacknowledged again. When Orca says a message was not taken, it is sent again. When the outcome is unknown, it is not, and the report stays in `wd reports`.
- A closed chat gets nothing. Read its inbox with `wd reports --caller orca-<session id>`.

## Limits

- Chats only. Agents in Orca terminals are not told.
- Only chats on the Orca host the listener runs on. Chats on a paired server need a listener there.
- Jobs submitted before step 1 report to the inbox they were submitted with.
