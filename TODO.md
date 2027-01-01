# TODO

Work on these first, in order:

1. [Fetch fresh app-shell assets during updates](#fetch-fresh-app-shell-assets-during-updates) so returning readers get the current release.
2. [Bring reading actions closer on small screens](#bring-reading-actions-closer-on-small-screens) so new readers can start with two minutes without working through extra setup.
3. [Explain the next Train recommendation](#explain-the-next-train-recommendation) so readers can see how their feedback affected the target.

## Fetch Fresh App-Shell Assets During Updates

- Revalidate each shell asset during service-worker installation. GitHub Pages
  serves the assets with a ten-minute HTTP cache lifetime. In a v31-to-v33
  replay, the new worker activated with old code. When only `core.js` stayed
  cached, the new UI offered **Sound and vibration** but the old validator
  silently rejected it.
- Keep updates waiting while the current app is open and preserve the previous
  shell if any required asset fails to load. Test an upgrade with old shell
  assets still fresh in the HTTP cache. Disable that cache for the offline
  reopen and verify both the changed stylesheet and a feature that needs the
  updated `app.js` and `core.js`.

## Check the Shell Before Reporting Offline Readiness

- Check the active worker's required cached assets before Settings reports
  that the app is ready to reopen offline. With `core.js` missing, Settings
  still reports readiness and the next offline launch shows an empty main area.
- Offer repair when the reader is online. Verify that removing a required asset
  changes the readiness message and that repair restores an offline launch.

## Retry Offline Setup After a Failed First Visit

- Offer **Retry offline setup** in Settings when the first service-worker
  registration fails. A temporary HTTP 503 for `sw.js` leaves the app usable
  online, but reconnecting leaves the shell unavailable until reload.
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
  outcome and the rule that applied. For Two-minute start and Just read, use a
  simple save confirmation.
- When an interruption or uncertain timing makes the read ineligible for Train
  changes, explain this before asking for a **Lost the thread** estimate. Keep
  feedback and the estimate optional for readers who want them in their history.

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

## Make the Current Navigation View Easy to See

- Mark the current Read, Progress, or Settings view with a visible underline or
  border. The existing tint has only 1.07:1 contrast against the page and loses
  its distinction in Chrome's forced-colors mode.
- Keep `aria-current` and the separate keyboard focus indicator. Verify that
  the active marker remains visible in forced colors and meets the [WCAG 2.2
  non-text contrast requirement](https://www.w3.org/TR/WCAG22/#non-text-contrast)
  of at least 3:1 against adjacent colors.

## Let Readers Hide the Live Timer

- Offer **Hide timer** and **Show timer** during a read for readers who want to
  leave the screen visible without watching the digits. Keep **Finish**,
  **Pause**, **Resume**, and timing warnings accessible.
- Apply the choice to the current read only. Verify that showing the timer
  restores the current elapsed time and keeps keyboard focus predictable.

## Bring Reading Actions Closer on Small Screens

- Bring the primary action forward in first-run setup and on Read. Make the
  default 10-minute Train target clear and keep longer cue and training
  explanations available on demand.
- Reduce repeated copy before **Start reading** and tighten vertical spacing
  around **Finish** and **Pause** in short reading viewports. Starting at
  390 × 844 already requires scrolling, and **Finish** falls below the fold
  at 320 × 280.
- Check narrow portrait at enlarged text and short landscape. Keep touch targets
  generous and cue limitations visible before the read. Verify that a new reader
  can find **Start reading** without prompting or scrolling past setup decisions.

## Keep Finish Duration and Milestone Messages Consistent

- Show minutes and seconds near a commitment or target so 1:59 does not read
  as “2 minutes of reading” before the two-minute commitment is met.
- Label uncertain time as an estimate and wait for duration confirmation before
  reporting a milestone. Correcting a sleep-affected 10-minute Train read to
  five minutes currently leaves “Your chosen target is reached” on screen.
- Verify both cases and keep duration storage and training rules unchanged.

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
