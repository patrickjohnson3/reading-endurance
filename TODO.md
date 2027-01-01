# TODO

## Fetch Fresh App-Shell Assets During Updates

- Fetch shell assets during service-worker installation without reusing fresh
  responses from the browser's HTTP cache. A new worker can currently install
  with an old stylesheet and serve it when the app reopens offline.
- Keep updates waiting while the current app is open and preserve the previous
  shell if any required asset fails to load. Verify an offline reopen after
  upgrading from a release whose old stylesheet is still fresh in the HTTP cache.
  Disable the HTTP cache for the offline reopen to verify the new worker's copy.

## Retry Offline Setup After a Failed First Visit

- Offer **Retry offline setup** in Settings when the first service-worker
  registration fails. Reconnecting currently leaves the shell unavailable
  until the page is reloaded.
- Verify that retry after reconnecting reports when the shell is ready and
  allows an offline reopen without requiring a reload to start setup again.

## Restore Sound for Future Reading Cues

- Offer **Enable sound** during a running read when the reader selected sound,
  the audio context is suspended after returning to the app, and a future cue
  is still eligible. Use the reader's gesture to restore audio without pausing
  the read or changing its recorded duration or interruptions.
- Keep missed cues silent. Verify that the next eligible foreground cue sounds
  once, denied audio leaves the read usable, and a late audio response after
  Finish or backgrounding produces no cue.

## Explain the Next Train Recommendation

- After saving a Train read, show the next recommended target and briefly
  explain why it changed or stayed the same. For example, explain when two
  Comfortable reads at the same target led to a two-minute increase.
- Use the existing recommendation replay so the explanation follows the same
  rules after overrides, feedback edits, and deletions. Describe the reported
  outcome and the rule that applied. Keep feedback optional.

## Reuse the Last Chosen Train Target

- When the last saved Train read used a different target from the current
  recommendation, offer a shortcut beside the target field to reuse that
  duration. Keep the current recommendation as the default.
- Fill the override for this read when the reader chooses the shortcut. Keep
  **Start reading** as a separate action.

## Preserve Cue Choices Before Starting a Read

- Keep the confidence and target cue selections for the pending read when
  visiting Settings or Progress. Returning to Read currently restores the
  checkbox defaults and can request a cue the reader turned off.
- Verify that turning confidence off and the Train target cue on survives
  navigation. Keep the existing defaults for a new read. A global cue setting
  of **Off** still prevents cue requests.

## Return to the Previous View With Back

- Make idle Read, Settings, and Progress navigation work with browser Back.
  Back from Settings currently leaves the app and can lose an unstarted Train
  target draft.
- Verify that Back from Settings returns to Read with its draft. Keep active
  reads and pending feedback governed by the existing session state when
  navigating history. Check Back in an installed Android window as well.

## Let Readers Hide the Live Timer

- Offer **Hide timer** and **Show timer** during a read for readers who want to
  leave the screen visible without watching the digits. Keep **Finish**,
  **Pause**, **Resume**, and timing warnings accessible.
- Apply the choice to the current read only. Verify that showing the timer
  restores the current elapsed time and keeps keyboard focus predictable.

## Bring Reading Actions Closer on Small Screens

- Reduce repeated copy before **Start reading** and tighten vertical spacing
  around **Finish** and **Pause** in short reading viewports. Starting at
  390 × 844 already requires scrolling, and **Finish** falls below the fold
  at 320 × 280.
- Check narrow portrait at enlarged text and short landscape. Keep touch targets
  generous and cue limitations visible before the read.

## Preserve Keyboard Focus When Retrying a Failed Save

- Put the storage error and **Retry storage** near the feedback form's save
  controls. On a short phone viewport a failed tap on **Save read** can appear
  to do nothing because the error is entirely above the visible area.
- Keep focus on **Retry storage** if it fails again. When storage recovers,
  return focus to **Save read** so the reader can submit the preserved answers.
  Check both outcomes with the keyboard in a short viewport.

## Keep the Reader's Place After Changing History

- Saving an edit or confirming a deletion currently sends focus to the top of
  Progress. After saving, keep the same history batch loaded and return focus to
  **Edit feedback** on the updated read. After deletion, focus a neighboring read,
  or the History heading if no reads remain.
- Verify both actions on an earlier read loaded with **Show earlier reads**.
  Keep Cancel and Escape returning focus to the original button.

## Make Action Status Messages Announce Reliably

- Keep an empty status region exposed to assistive technology before the user
  acts. The page and dialog regions currently appear with their text already
  populated, which can cause the first message to be missed.
- Check cue previews, save results, and invalid Settings targets with a screen
  reader. Keep the ticking timer silent.

## Expose Consequences of Destructive Confirmations

- Give destructive confirmation dialogs an accessible description using their
  existing consequence text. The dialog title is currently exposed on entry,
  while the consequence is available separately in reading order.
- Verify the description with **Clear all local data**. Keep Cancel as the
  initial focus and preserve Escape and focus restoration.
