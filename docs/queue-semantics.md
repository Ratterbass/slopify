# Queue operations

Each occurrence in a web or server-speaker queue has an `_entryId`. Track IDs
may repeat; queue edits that operate on a specific occurrence use `_entryId`,
not a list position. The active player owns the queue; account session
messages publish its latest snapshot to the other devices. Commands are routed
over the existing authenticated `/api/ws` channel to that active player.

## Ordering and playback

- **Add to queue** appends to the end of the current queue in selection order.
  On an empty queue it creates a
  paused queue and does not start audio.
- **Play next** inserts after the current entry and after earlier Play next
  entries. Entries are marked `_origin: "play_next"`; that marker is removed
  when the entry starts. With shuffle enabled, these entries remain in their
  selected order and play before the shuffled context resumes.
- **Move to next** moves an existing occurrence to the same boundary. If it is
  already immediately next, it is unchanged.
- **Play now** starts the selected occurrence and retains earlier entries as
  queue history and later entries as upcoming items.
- **Remove** uses the occurrence ID. Removing the playing entry advances to
  the next entry; if none follows, playback stops and the queue is cleared so
  old history is not mistaken for upcoming tracks.
- Repeat one continues to replay the current entry. Repeat all resumes its
  existing wrap behavior after the Play next entries and normal upcoming queue.
- Duplicate tracks are allowed. The speaker rejects additions that exceed the
  5,000-entry queue limit.

Undo for a just-added batch removes those exact occurrence IDs. Undo for a
removed row restores its occurrence at the prior position, clamped to the
current queue length. These are queue edits; they do not reverse audio already
heard.

## Web controls

Track, album, and playlist menus provide **Add to queue** and **Play next**;
queue entries provide **Play now**, **Play next**, and **Remove**. Queue rows
can also be double-clicked (or double-tapped) to play immediately. On touch
screens, swipe right on a library track to append it; swipe left on a queue row
to remove it and right to move it next. Swipe labels appear only while a row is
actively being swiped. Android and iOS queue rows also support horizontal
remove/play-next actions while vertical drags scroll the list. Queue tracks in library lists show a small accent
colored **In queue** badge. The play bar's share control opens a share for the
currently playing track. Share defaults are configured per user under
**Settings › Sharing**; see [configuration](configuration.md#sharing-defaults-and-limits).

## Realtime commands

The authenticated WebSocket `command` envelope supports `playNext` and
`enqueue` with `trackIds` and optional `entryIds`, plus `moveToNext` and
`playEntry` with `entryId`, `removeEntry` with `entryId`, `removeEntries` with
`entryIds`, and `restoreEntry` with a slim `entry` and target `index`. The
active player reports a queue snapshot, including occurrence IDs and origin
markers, through the existing queue message. Older index-based `queueRemove`,
`queueMove`, and `skipTo` commands remain supported for compatibility.

The server serializes commands for its speaker player and broadcasts resulting
snapshots. Browser and native playback serialize mutations in the active
client's player implementation; the server does not independently mutate a
browser/native audio queue while that client is offline. Native apps send
mirrored queue moves using the occurrence ID from the remote queue snapshot and
the playing position from the remote now-playing report, then adopt the
reconciled snapshot. They do not use their stale local queue index to decide if
a remote move is valid. Queue-row swipe actions are available on web, Android
and iOS.

## Manual device checks

- iOS Safari and installed PWA: horizontal row actions, left-edge back-swipe,
  vertical scroll, haptics, and the play-bar share button.
- Android Chrome and Android native: swipe thresholds, vibration, vertical queue
  scrolling, drag-handle reorder, and queue state updates from another device.
- Desktop: mouse context menus, Enter on a focused queue row, double-click to
  play, and Undo after add/remove.

Android and iOS also keep an unshuffled order by occurrence ID. Turning shuffle
on leaves the current occurrence first, then ordered Play next occurrences,
then shuffled regular upcoming occurrences, with prior entries retained as
history. Removing, moving, or clearing queued rows updates that saved order, so
turning shuffle off cannot resurrect removed rows or confuse duplicate tracks.

Command senders include a request ID. The server replies with `accepted` when it
forwards the command, `unavailable` when the target is missing or disconnected,
and `denied` when device policy blocks it. `accepted` confirms delivery only;
the target may still reject or fail while applying the action. Queue clients
continue to adopt the resulting snapshot as the source of truth. Target-side
execution acknowledgements and optimistic rollback for queue-limit or execution
errors remain future work.
