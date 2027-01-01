# Wake a T3 coordinator when WD work finishes

This optional client uses the existing WD report stream. It runs on the machine with the signed-in T3 CLI. It needs Bun, the same WD client configuration as the submitter and a recent T3 CLI with `thread show --json` and `thread send`. It installs no service and makes no coordinator changes.

1. In the receiving T3 thread, get the value of `T3CODE_THREAD_ID`. Use the exact ID of a coordinator you are authorized to wake. Do not infer a recipient from a project, a title or job output.
2. In a separate terminal that stays open after the turn ends, run the command below from this checkout. Keep one WD coordinator URL per recipient and run the listener on one machine only.

   ```sh
   T3CODE_THREAD_ID='thread:example' bun contrib/t3/wake.ts
   ```

3. Give the thread its own inbox by setting `WD_CALLER` in its shell. The value is the `t3-...` name at the end of the printed state directory. To set it for every thread, add this to `~/.zshenv`, or to the startup file your agents' shell reads:

   ```sh
   if [ -n "$T3CODE_THREAD_ID" ]; then
     export WD_CALLER="${WD_CALLER:-t3-$(printf %s "$T3CODE_THREAD_ID" | shasum -a 256 | cut -c1-32)}"
   fi
   ```

   A thread without a listener then gets a warning from `wd submit`, and its reports wait in that inbox. An explicit `--caller` still wins. Use the inbox for this thread only. A submission with `listening: true` confirms a subscriber or webhook exists, not that T3 accepted a message. Existing jobs keep their original inbox. The `t3Threads` array in the client configuration is no longer read.
4. The thread gets report numbers for finished jobs and completed interactive turns. It should read `wd reports --caller CALLER`, act within its assignment and run `wd ack --caller CALLER ID` after handling each report. A foreground `wd reports --wait --caller CALLER` still works. Reading does not consume the report. An acknowledgment racing the last inbox check can produce a stale notice, so always re-read the inbox.

A failed inbox read or T3 state check leaves the WD stream connected. The listener tries again on the next event or a later keepalive. State checks have a 45-second deadline. A send has a 15-second deadline and an uncertain result requires receipt reconciliation. Diagnostics identify the failed step without printing CLI output or report bodies.

Stop with Ctrl-C. Restart the same command to resume pending delivery. The listener never acknowledges reports. Missed messages and interrupted turns remain recoverable with `wd reports`.

Only a complete `done` command result with explicit exit code zero and no error, reason, limit, verdict or unfamiliar fields waits up to 45 seconds, counted from the first one the listener sees or from its own creation time, whichever is earlier. Results that arrive within that window go to the thread in one message. The deadline is never moved: a busy thread, a restart or later results do not delay it again, and an overdue result is sent as soon as the thread is idle. Agent replies, failures, stopped or lost jobs, errors, reasons, usage limits, verdicts and anything unrecognised are sent at once with whatever is waiting. During the window the listener makes no T3 calls. While the thread is busy, on hold or a check failed, a keepalive repeats the check at most every 25 seconds, so a deferred report can reach an idle thread up to about 30 seconds late. A new report always triggers a check. Results that arrive while a check runs share one follow-up check.

A routine expiry (a successful, empty `done` report with reason `ttl`) waits in the WD inbox until another notification is due. The listener includes it in that batch. A pending turn result still triggers delivery even if the thread has since expired. You can read and acknowledge deferred reports at any time with the commands above.

## Delivery boundaries

Completed threads and threads waiting solely on one or more awaited pull request monitors qualify when T3 reports no active run or pending request. Any queued message visible in the CLI also blocks delivery. Each monitor must match a distinct watched pull request on that thread. The listener leaves all watches running. Other waits, running turns, interruptions, archived, settled, snoozed and visibly retired or held threads are skipped. To pause this listener explicitly, create a file named `hold` in its printed state directory. Remove it to resume. Stop the listener before retiring a route. A replacement thread has a different caller. The client cannot see external assignment changes or holds outside T3 and that file.

T3's CLI can interpret a message as an answer to a question. The listener checks the same eligible run twice before sending. The CLI has no atomic send-if-idle operation. A different client starting a run between the last check and delivery is a remaining race. Stop the listener before interacting with a thread where that race is unacceptable.

The local state directory contains receipt metadata only. One atomic claim covers the pending batch for an eligible run. Two local listeners share that claim. A later completion waits for the recipient's next idle run. Notifications are at most once per report. Interrupting the receiving turn does not schedule another wake.

An unconfirmed receipt can mean a send is still in flight. It defers further notices until resolved. Let any active send finish, stop all listeners for this thread and compare the named batch with the thread history and WD inbox. If the message arrived, preserve the receipt and set its JSON field `"sent": true`. If you confirmed it never arrived, move only that last unconfirmed file out of the state directory. Then restart. Never remove earlier receipts or infer failed delivery from an unacknowledged report. If delivery remains uncertain, keep the receipt and use the foreground fallback.
