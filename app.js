import { VERSION, CUES, OUTCOMES, STORAGE_KEY, LocalStore, emptyData, validateData, newSession,
  ReadingClock, recoveryDuration, recoverSession, completeSession, recommend, statistics, ordered } from './core.js';

const $ = selector => document.querySelector(selector);
const main = $('#main');
const dialog = $('#dialog');
const storageError = $('#storage-error');
const supportedBrowser = !!navigator.locks && typeof globalThis.crypto?.randomUUID === 'function';
const owner = supportedBrowser ? crypto.randomUUID() : null;
// The lock and data share origin-wide scope, including installations at different paths.
const lockName = STORAGE_KEY;
const vibrationAvailable = typeof navigator.vibrate === 'function';
const screenWakeAvailable = typeof navigator.wakeLock?.request === 'function';
const Audio = window.AudioContext || window.webkitAudioContext;
const usesSound = cue => cue === 'sound' || cue === 'both';
const usesVibration = cue => cue === 'vibration' || cue === 'both';
const modeNames = { start: 'Two-minute start', train: 'Train', free: 'Just read' };
const outcomeNames = { comfortable: 'Comfortable', challenging: 'Challenging but engaged', lost: 'Lost the thread', external: 'Stopped for another reason' };
const HISTORY_BATCH_SIZE = 30;
const MAX_CONFIRMED_MINUTES = 10080;
const READ_DEFAULTS = { trainTarget: null, confidenceEnabled: true, targetCue: false };
let db = emptyData();
let store;
let clock = null;
let view = 'read';
let historyLimit = HISTORY_BATCH_SIZE;
let mode = 'start';
let readDraft = { ...READ_DEFAULTS };
let locked = false;
let acquiring = false;
let releaseLock;
let corrupt = false;
let storageFailed = false;
let needsRecovery = false;
let lastPersist = 0;
let audio = null;
const audioNodes = new Set();
let dialogReturnFocus;
let importSequence = 0;
let screenWakeLock = null;
let screenWakeRequest = null;
let numberFormatter;
let dateTimeFormatter;
let offlineStatusCheck = 0;
let repairingOffline = false;
let registeringOffline = false;

const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const minutes = ms => numberFormatter.format(ms / 60000);
const timestamp = time => dateTimeFormatter.format(new Date(time));
const readDescription = session => `${minutes(session.activeMs)} min · ${modeNames[session.mode]} · ${timestamp(session.finishedAt)}`;
const rec = () => recommend(db.settings.initialTarget, db.sessions, db.targetChanges).target;
function timerText(ms) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`;
}
function announce(message) {
  document.querySelectorAll('#notice, #dialog-notice').forEach(box => {
    box.textContent = message; box.hidden = !message;
  });
}
function showError(message) {
  document.querySelectorAll('#storage-error, #dialog-storage-error').forEach(box => {
    box.innerHTML = `<p>${escape(message)}</p><div class="row"><button type="button" data-action="retry-storage">Retry storage</button><button type="button" data-action="export">Export current data</button>${corrupt ? '<button type="button" class="danger" data-action="clear">Reset local data…</button>' : ''}</div>`;
    box.hidden = false;
  });
}
function clearError() {
  document.querySelectorAll('#storage-error, #dialog-storage-error').forEach(box => { box.hidden = true; });
  storageFailed = false;
}

function persist(next = db) {
  if (!locked || corrupt) return false;
  try {
    store.save(next);
    // A running/paused clock must reference db.active. Retain the caller's model;
    // the normalized storage snapshot must not become a second live session.
    db = next;
    lastPersist = performance.now();
    clearError();
    return true;
  } catch {
    storageFailed = true;
    if (clock?.session.state === 'running') clock.pause(performance.now(), Date.now());
    releaseScreenWakeLock();
    showError(view === 'settings' && !dialog.open
      ? 'Local storage could not be written. Changes are not saved. Keep this page open and choose Retry storage to save your settings. Exports do not include unsaved setting changes.'
      : 'Local storage could not be written. This read is paused if it was running. Changes are not saved. Keep this page open and retry storage, then submit any unsaved form changes again. Exports do not include unsaved form answers.');
    return false;
  }
}

function wantsScreenWakeLock() {
  return locked && !storageFailed && !needsRecovery && clock?.session === db.active &&
    db.active?.state === 'running' && db.settings.keepScreenAwake && document.visibilityState === 'visible';
}

function screenWakeStatus() {
  if (!screenWakeAvailable) return 'Keeping the screen awake is unavailable in this browser.';
  if (screenWakeLock && !screenWakeLock.released) return 'Screen staying awake.';
  if (screenWakeRequest) return 'Requesting to keep the screen awake…';
  return 'Screen may sleep. Your browser can refuse or release the screen wake lock.';
}

function updateScreenWakeStatus() {
  const status = $('#screen-wake-status');
  if (status) status.textContent = screenWakeStatus();
}

function releaseScreenWakeLock() {
  // Invalidating the pending request also covers a grant arriving after Pause/Finish.
  screenWakeRequest = null;
  const sentinel = screenWakeLock;
  screenWakeLock = null;
  if (sentinel) sentinel.release().catch(() => {});
  updateScreenWakeStatus();
}

async function syncScreenWakeLock() {
  if (!wantsScreenWakeLock()) { releaseScreenWakeLock(); return; }
  if (!screenWakeAvailable || screenWakeLock && !screenWakeLock.released || screenWakeRequest) return;
  const request = {};
  const session = db.active;
  screenWakeRequest = request;
  updateScreenWakeStatus();
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    if (screenWakeRequest !== request || db.active !== session || !wantsScreenWakeLock()) {
      await sentinel.release();
      return;
    }
    screenWakeRequest = null;
    screenWakeLock = sentinel;
    sentinel.addEventListener('release', () => {
      if (screenWakeLock !== sentinel) return;
      screenWakeLock = null;
      // Respect a browser/device release; only a later Resume or foreground return retries.
      updateScreenWakeStatus();
    }, { once: true });
    updateScreenWakeStatus();
  } catch {
    if (screenWakeRequest !== request) return;
    screenWakeRequest = null;
    updateScreenWakeStatus();
  }
}

function cueSelect(id, value) {
  return `<label class="field"><span>Reading cue</span><select id="${id}" name="cue">
    <option value="off" ${value === 'off' ? 'selected' : ''}>Off</option>
    <option value="vibration" ${!vibrationAvailable ? 'disabled' : ''} ${value === 'vibration' ? 'selected' : ''}>Subtle vibration</option>
    <option value="sound" ${!Audio ? 'disabled' : ''} ${value === 'sound' ? 'selected' : ''}>Brief sound</option>
    <option value="both" ${!Audio || !vibrationAvailable ? 'disabled' : ''} ${value === 'both' ? 'selected' : ''}>Sound and vibration</option>
  </select></label><p class="help">${vibrationAvailable ? 'Vibration is requested only where the browser supports it. Hardware and device settings may suppress it.' : 'Vibration is unavailable in this browser. The cue defaults to Off; sound is never substituted.'}</p>
  ${Audio ? '' : '<p class="help">Sound is unavailable in this browser.</p>'}
  <button type="button" data-action="preview" data-select="${id}">Preview confidence cue</button>
  <p class="help">One short pulse, tone, or both means “You've got this.” Preview does not start a read. Sound plays only if you explicitly select it.</p>`;
}

function renderSetup() {
  return `<p class="eyebrow">Make room for a few pages</p><h1>A little time to read.</h1>
    <p class="intro muted">Use any physical book or ebook reader. This app keeps time while you read elsewhere.</p>
    <form id="setup-form"><section class="panel"><h2>Start with two minutes</h2>
    <p>Two minutes meets the starting commitment. A single optional cue means “You've got this.” Keep reading until you choose to finish.</p>
    <p class="help">Two minutes is a design choice, not a measured threshold.</p>${cueSelect('setup-cue', vibrationAvailable ? 'vibration' : 'off')}
    <p class="help">For cues, keep this page visible and the screen unlocked. Background or locked-screen cues may be missed. The screen can sleep by default; keeping it awake is optional in Settings.</p></section>
    <section class="panel"><h2>For when you want to train</h2>
    <label class="field"><span>Initial training target</span><select name="initialTarget">
    ${[10,20,30,45,60].map(n => `<option value="${n}">${n} minutes</option>`).join('')}<option value="10">Not sure — start at 10 minutes</option></select></label>
    <p class="help">An honest starting point, adjustable later. You can always choose an untargeted read.</p></section>
    <button class="primary wide" type="submit">Use these settings</button></form>
    <p class="footer-note">Only stored on this device. No account, book entry, or questionnaire.</p>`;
}

function renderRead() {
  const target = rec();
  return `<p class="eyebrow">One read at a time</p><h1>Open your book.</h1>
    <p class="intro muted">Choose how to begin. Put your device down and read.</p>
    <form id="start-form"><fieldset class="modes"><legend>Choose a mode</legend>
    ${[['start','Two-minute start','Start with two minutes. Continue as long as you like.'],
      ['train','Train',`Recommended: ${target} minutes. Choose a target before you begin.`],
      ['free','Just read','An open-ended timer. No prescribed duration.']].map(([key,name,description]) =>
      `<label class="mode"><input type="radio" name="mode" value="${key}" ${mode === key ? 'checked' : ''}><span><strong>${name}</strong><small>${description}</small></span></label>`).join('')}</fieldset>
    <section id="train-controls" class="panel" ${mode !== 'train' ? 'hidden' : ''}>
    <label class="field"><span>Your target for this read</span><div class="row"><input name="target" id="session-target" type="number" min="2" max="60" step="1" value="${readDraft.trainTarget ?? target}" ${mode !== 'train' ? 'disabled' : ''} required><span>minutes</span></div></label>
    <p class="help">Recommendation: ${target} minutes. An override is kept separately. Reaching your target never ends the read.</p>
    <label class="check"><input id="target-cue" name="targetCue" type="checkbox"><span>Optional target cue — two short pulses, tones, or both</span></label>
    <p class="help" id="collision-note" hidden>At a two-minute target, only the confidence cue is used. Turn it off if you prefer the target cue.</p></section>
    <div class="panel"><p id="commitment">${mode === 'start' ? 'Two minutes counts. There is no longer target.' : mode === 'train' ? 'Read toward your chosen target; finish when you choose.' : 'Read for as long as you choose.'}</p>
    ${db.settings.cue !== 'off' ? `<label class="check"><input type="checkbox" name="confidence" id="confidence" ${readDraft.confidenceEnabled ? 'checked' : ''}><span>Confidence cue at two active minutes — “You've got this.”</span></label>
      <p class="help">Keep this page visible and the screen unlocked for cues. Browser or device settings may suppress them. Timing continues without a cue. Keeping the screen awake is optional in Settings.</p>` : '<p class="help">Cues are off. Choose sound, vibration, or both in Settings.</p>'}</div>
    <button type="submit" class="primary wide">Start reading</button></form>`;
}

function renderActive() {
  const s = db.active;
  return `<p class="eyebrow">${modeNames[s.mode]}${s.state === 'paused' ? ' · Paused' : ''}</p>
    <h1 class="visually-title">${s.state === 'paused' ? 'Take your time.' : 'Time to read.'}</h1>
    <div class="timer" id="timer" role="timer" aria-label="Elapsed active reading time" aria-live="off">${timerText(s.activeMs)}</div>
    <p class="muted">Active reading time${s.mode === 'train' ? ` · Target ${s.targetMinutes} min` : ''}</p>
    <p class="help">${s.mode === 'start' ? 'Two minutes meets your commitment. Continue if you like.' : s.mode === 'train' ? 'Finish whenever you choose, including beyond the target.' : 'No target. Finish when you choose.'}</p>
    <div class="reading-controls"><button type="button" class="primary" data-action="finish">Finish</button>
    <button type="button" data-action="${s.state === 'paused' ? 'resume' : 'pause'}" ${storageFailed ? 'disabled' : ''}>${s.state === 'paused' ? 'Resume' : 'Pause'}</button></div>
    ${db.settings.keepScreenAwake && s.state === 'running' ? `<p class="help" id="screen-wake-status" role="status">${screenWakeStatus()}</p>` : ''}
    ${s.state === 'paused' ? '<p class="help">Paused time does not count. This read is marked interrupted.</p><button type="button" class="quiet" data-action="discard">Discard read…</button>' : ''}
    ${s.uncertain ? '<p class="help">Duration needs confirmation before saving. This read is excluded from training changes and longest engaged records.</p>' : ''}`;
}

function feedbackFields(session, confirmingDuration = false) {
  return `<fieldset class="feedback"><legend>How was your engagement? <span class="muted">Optional</span></legend>
    ${OUTCOMES.map(outcome => `<label><input type="radio" name="outcome" value="${outcome}" ${session.outcome === outcome ? 'checked' : ''}>${outcomeNames[outcome]}</label>`).join('')}</fieldset>
    <div class="estimate" ${session.outcome === 'lost' ? '' : 'hidden'}><label class="field"><span>Roughly how many active minutes were you still following the text? <span class="muted">Optional</span></span>
    <input type="number" name="estimate" min="0" max="${session.activeMs / 60000}" step="any" value="${session.engagedMinutes ?? ''}"></label>
    <p class="help">${confirmingDuration ? 'Keep your estimate within the confirmed active time above.'
      : `Between 0 and ${Math.floor(session.activeMs / 600) / 100} minutes.`} Leave blank if you do not know. Stopping when you lose the thread is appropriate.</p></div>`;
}

function milestoneMessage(session) {
  if (session.mode === 'start' && session.activeMs >= 120000) return 'Your two-minute starting commitment is met.';
  if (session.mode === 'train' && session.activeMs >= session.targetMinutes * 60000) return 'Your chosen target is reached.';
  return '';
}

function renderFeedback() {
  const s = db.active;
  const seconds = Math.floor(s.activeMs / 1000);
  const duration = `${Math.floor(seconds / 60)} min ${seconds % 60} sec`;
  const summary = s.uncertain ? '' : (milestoneMessage(s) || 'This reading time can be saved.');
  return `<p class="eyebrow">Read finished</p><h1>${s.uncertain ? 'Confirm reading time.' : `${duration} of reading.`}</h1>
    <p class="muted">${summary ? `${summary} ` : ''}The timer is stopped.</p>
    ${s.interruptions ? '<p class="help">Interrupted read. Active segments are added for total time, not called continuous reading.</p>' : ''}
    <form id="feedback-form">${s.uncertain ? `<fieldset class="panel confirmed-duration"><legend>Estimated active time</legend>
      <p>Timing was interrupted or the device clock changed. Check or correct this estimate before saving. This read will remain marked uncertain and interrupted.</p>
      <div class="row">
        <label class="field"><span>Minutes</span><input name="confirmedMinutes" type="number" inputmode="numeric" min="0" max="${MAX_CONFIRMED_MINUTES}" step="1" value="${Math.floor(seconds / 60)}" required></label>
        <label class="field"><span>Seconds</span><input name="confirmedSeconds" type="number" inputmode="numeric" min="0" max="59" step="1" value="${seconds % 60}" required></label>
      </div></fieldset>` : ''}
    ${feedbackFields(s, s.uncertain)}<div class="actions"><button type="submit" class="primary">Save read</button><button type="submit" name="skip" value="yes" formnovalidate>Save without feedback</button></div></form>
    <p class="help">Your report describes engagement, not measured comprehension.</p><button class="quiet" type="button" data-action="discard">Discard read…</button>`;
}

function renderRecovery() {
  const s = db.active;
  const suggestion = (Math.round(s.activeMs / 6000) / 10).toFixed(1);
  return `<h1>Welcome back.</h1>
    <p>We saved about ${minutes(s.activeMs)} minutes of reading.</p>
    <form id="recovery-form"><label class="field"><span>Minutes read</span><input type="number" name="duration" inputmode="decimal" min="0" max="10080" step="any" value="${suggestion}" aria-describedby="recovery-help" required></label>
    <p class="help" id="recovery-help">Adjust if needed.</p>
    <button type="submit" class="primary wide">Continue reading</button></form>
    <button type="button" class="quiet" data-action="discard">Discard this session…</button>`;
}

function recordMarkers(s) {
  return [s.interruptions ? `∥ Interrupted (${s.interruptions})` : '', s.uncertain ? 'Uncertain duration' : ''].filter(Boolean).join(' · ');
}

function renderHistoryRecord(s) {
  const description = escape(readDescription(s));
  return `<li data-order="${s.order}" tabindex="-1"><div class="record-title"><strong>${minutes(s.activeMs)} min · ${modeNames[s.mode]}</strong><span>${timestamp(s.finishedAt)}</span></div>
    <p>${outcomeNames[s.outcome] || 'No feedback'}${recordMarkers(s) ? ` · ${recordMarkers(s)}` : ''}</p>
    ${s.targetMinutes !== null ? `<p>Chosen target ${s.targetMinutes} min · Prescribed ${s.prescribedTarget} min</p>` : ''}
    ${s.engagedMinutes !== null ? `<p>Following the text: about ${s.engagedMinutes} active minutes, self-reported</p>` : ''}
    <details><summary>Cue record</summary><p>Confidence deadline: ${s.confidence.passed ? 'passed' : 'not reached'}. Delivery: ${s.confidence.attempted ? 'attempted' : 'not attempted'}. ${s.targetCue ? `Target delivery: ${s.targetSignal.attempted ? 'attempted' : 'not attempted'}.` : ''} A request does not confirm that a cue was felt or heard.</p></details>
    <div class="actions"><button type="button" data-action="edit" aria-label="Edit feedback for ${description}">Edit feedback</button><button type="button" data-action="delete" aria-label="Delete read: ${description}">Delete…</button></div></li>`;
}

function renderProgress() {
  const stats = statistics(db.sessions);
  const chronological = ordered(db.sessions);
  const shown = chronological.slice(-30);
  const history = chronological.slice(-historyLimit).reverse();
  const max = Math.max(1, ...shown.map(s => s.activeMs));
  const continuation = stats.continuation;
  return `<p class="eyebrow">From your actual reads</p><h1>A little perspective.</h1>
    <div class="metrics"><div class="metric"><strong>${rec()} min</strong><span>Training recommendation</span></div>
    <div class="metric"><strong>${minutes(stats.weekMs)} min</strong><span>${stats.weekCount} ${stats.weekCount === 1 ? 'read' : 'reads'} this week · Monday onward</span></div>
    <div class="metric"><strong>${stats.comfortableMs ? `${minutes(stats.comfortableMs)} min` : '—'}</strong><span>Longest uninterrupted · Comfortable</span></div>
    <div class="metric"><strong>${stats.challengingMs ? `${minutes(stats.challengingMs)} min` : '—'}</strong><span>Longest uninterrupted · Challenging but engaged</span></div></div>
    <p class="help">An unpaused timer observes an uninterrupted interval, not uninterrupted attention. Longest engaged records use your feedback and exclude interrupted, uncertain, and unrated reads.</p>
    ${continuation.denominator >= 2 ? `<section class="panel"><h2>Observed continuation</h2><p>${continuation.numerator} of ${continuation.denominator} completed reads with at least two active minutes reached twelve active minutes${continuation.denominator >= 5 ? ` (${Math.round(100 * continuation.numerator / continuation.denominator)}%)` : ''}.</p><p class="help">Includes reads where a cue was off, unsupported, or missed. This does not show a cue's effectiveness or what caused you to continue.</p></section>` : ''}
    <section class="panel"><h2>Reading duration, in order</h2>${shown.length ? `<p class="help">${chronological.length > 30 ? 'Latest 30 reads. ' : ''}Bars show active time. Stripes and ∥ mark interruptions.</p>
      <ol class="chart" aria-hidden="true">${shown.map(s => `<li><div class="chart-label"><span>${timestamp(s.finishedAt)}</span><span>${minutes(s.activeMs)} min ${s.interruptions || s.uncertain ? '∥' : ''}</span></div><div class="bar ${s.outcome || 'unrated'} ${s.interruptions || s.uncertain ? 'interrupted' : ''}" style="width:${100 * s.activeMs / max}%"></div><div class="chart-label">${outcomeNames[s.outcome] || 'No feedback'}${recordMarkers(s) ? ` · ${recordMarkers(s)}` : ''}</div></li>`).join('')}</ol><p class="help">The readable history below contains every chart entry.</p>` : '<p class="muted">After your first saved read, its duration and your optional engagement report will appear here.</p>'}</section>
    <h2>History</h2>${chronological.length ? `<p id="history-status" class="help" role="status">Showing ${history.length} of ${chronological.length} saved reads.</p>
    <ol id="reading-history" class="history">${history.map(renderHistoryRecord).join('')}</ol>
    ${history.length < chronological.length ? '<button type="button" data-action="earlier-reads" aria-controls="reading-history">Show earlier reads</button>' : ''}` : '<p class="muted">No reads saved yet. Start with two minutes or simply read.</p>'}
    <details><summary>How training changes</summary><p>Two consecutive uninterrupted Comfortable reads reaching the same chosen target add two minutes, up to 60. Challenging but engaged holds that target. Early stops hold it and reset the count.</p>
    <p>Lost the thread uses an optional estimate rounded down, between two minutes and the chosen target. Without an estimate, the chosen target drops by two minutes, with a two-minute minimum.</p>
    <p>Interrupted or uncertain reads, other stopping reasons, skipped feedback, and untargeted modes leave the recommendation unchanged and break the success count. Overrides start a separate count. Rest days do not change anything.</p><p>This is a product heuristic, not an attention-span measurement.</p></details>`;
}

function renderSettings() {
  const target = rec();
  return `<p class="eyebrow">Make it work for you</p><h1>Settings.</h1>
    <p class="help">Changes save automatically. For a training target, leave the field or press Enter.</p>
    <form id="cue-form" class="panel"><h2>One quiet confidence cue</h2>${cueSelect('settings-cue', db.settings.cue)}
    <p class="help">Cues need this page visible and the screen unlocked. Sound, vibration, silent mode, and Do Not Disturb depend on your browser and device. A target cue is separate, default-off, and selected before a Train read.</p></form>
    <form id="screen-form" class="panel"><h2>Screen</h2>
    <label class="check"><input type="checkbox" id="keep-screen-awake" name="keepScreenAwake" ${db.settings.keepScreenAwake ? 'checked' : ''} ${!screenWakeAvailable ? 'disabled' : ''} aria-describedby="screen-wake-help"><span>Keep screen awake while reading</span></label>
    <p class="help" id="screen-wake-help">${screenWakeAvailable ? 'Off by default. Prevents automatic screen sleep only while this page is visible and a read is running. Uses more battery. You can still lock the screen manually; your browser or device may refuse or release the wake lock.' : 'Keeping the screen awake is unavailable in this browser. Reads and cues still work without it; use your device’s screen timeout setting if needed.'}</p>
    </form>
    <form id="target-form" class="panel"><h2>Training target</h2><p>Current recommendation: <span id="settings-recommendation">${target}</span> minutes.</p><label class="field"><span>Set a new recommendation</span><div class="row"><input type="number" name="target" min="2" max="60" step="1" value="${target}" required aria-describedby="settings-target-help"><span>minutes</span></div></label>
    <p class="help" id="settings-target-help">Choose a whole number from 2 to 60. A manual change is saved in order with your reads and resets the Comfortable count. You can keep reading beyond 60 minutes.</p></form>
    <section class="panel"><h2>Your local data</h2><p>No sync, telemetry, or external transmission. Browser data can be cleared or evicted. Keep an export if your history matters to you.</p>
    <div class="actions"><button type="button" data-action="export">Export JSON</button><label class="file-label">Import JSON…<input class="file-input" type="file" id="import-file" accept="application/json,.json"></label></div>
    <p class="help">Versioned exports include settings, history, manual target changes, and any pending read. Import replaces local data after confirmation.</p>
    <button type="button" class="danger" data-action="clear">Clear all local data…</button></section>
    <section class="panel"><h2>Offline and installation</h2><p id="offline-status" role="status" tabindex="-1">${'serviceWorker' in navigator ? 'Checking offline access…' : 'Offline installation is unavailable in this browser.'}</p>
    <button type="button" data-action="repair-offline" hidden>Repair offline access</button>
    <button type="button" data-action="retry-offline-setup" hidden>Retry offline setup</button>
    <p class="help">Use your browser's Install app or Add to Home screen option if available. Updates wait until all app tabs close; they never reload a read or pending feedback.</p></section>`;
}

function render(focus = true) {
  // Keep the page alert when the feedback form is replaced.
  if (main.contains(storageError)) main.before(storageError);
  if (view !== 'progress') historyLimit = HISTORY_BATCH_SIZE;
  // Reuse formatters within a view, but pick up default locale/time-zone changes on render.
  numberFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  dateTimeFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const reading = !!db.active && !needsRecovery && ['running', 'paused'].includes(db.active.state);
  document.body.classList.toggle('reading', reading);
  $('#navigation').hidden = !!db.active || !db.settings.setup || !locked || corrupt;
  $('#navigation').querySelectorAll('button').forEach(button => {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (!locked) main.innerHTML = `<h1>${supportedBrowser ? 'Open in another tab.' : 'A supported browser is needed.'}</h1><p>${supportedBrowser ? 'Only one tab can manage reading at a time. Close the other Reading Endurance tab, then try again.' : 'This browser cannot coordinate local reads safely across tabs. Use a current browser on HTTPS or localhost.'}</p><button type="button" data-action="retry-lock">Try again</button>`;
  else if (corrupt) main.innerHTML = '<h1>Local data needs attention.</h1><p>Saved data could not be read. Nothing has been overwritten. Export the original data before resetting it, or retry storage.</p>';
  else if (needsRecovery) main.innerHTML = renderRecovery();
  else if (db.active?.state === 'awaiting-feedback') {
    main.innerHTML = renderFeedback();
    const form = $('#feedback-form');
    form.append(storageError);
    if (db.active.uncertain) syncConfirmedDuration(form);
  }
  else if (reading) main.innerHTML = renderActive();
  else if (!db.settings.setup) main.innerHTML = renderSetup();
  else main.innerHTML = view === 'progress' ? renderProgress() : view === 'settings' ? renderSettings() : renderRead();
  if (focus) { main.focus({ preventScroll: true }); window.scrollTo(0, 0); }
  if (view === 'settings') updateOfflineStatus();
  syncTargetCue();
  if (!wantsScreenWakeLock()) releaseScreenWakeLock();
}

function renderReadingInPlace(action = main.contains(document.activeElement) ? document.activeElement.dataset.action : null) {
  const { scrollX, scrollY } = window;
  render(false);
  window.scrollTo(scrollX, scrollY);
  if (action) {
    const control = main.querySelector(`[data-action="${action}"]`);
    // A storage failure disables Resume; keep Finish reachable instead.
    const available = control && !control.disabled ? control : main.querySelector('[data-action="finish"]');
    available?.focus({ preventScroll: true });
    available?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }
}

function syncTargetCue() {
  const input = $('#session-target');
  if (!input) return;
  const collision = Number(input.value) === 2 && !!$('#confidence')?.checked;
  $('#collision-note').hidden = !collision;
  const targetCue = $('#target-cue');
  if (collision) readDraft.targetCue = false;
  targetCue.disabled = db.settings.cue === 'off' || collision;
  targetCue.checked = !targetCue.disabled && readDraft.targetCue;
}

function confirmedActiveMs(form) {
  if (!form.dataset.durationEdited) return db.active.activeMs;
  const { confirmedMinutes, confirmedSeconds } = form.elements;
  return confirmedMinutes.valueAsNumber * 60000 + confirmedSeconds.valueAsNumber * 1000;
}

function syncConfirmedDuration(form) {
  const { confirmedMinutes, confirmedSeconds, estimate } = form.elements;
  const activeMs = confirmedActiveMs(form);
  confirmedSeconds.setCustomValidity(activeMs > MAX_CONFIRMED_MINUTES * 60000
    ? 'Enter a time of 10,080 minutes or less.' : '');
  if (!confirmedMinutes.validity.valid || !confirmedSeconds.validity.valid) return;
  estimate.max = activeMs / 60000;
}

function markConfirmationEdit(input) {
  if (input.name !== 'confirmedMinutes' && input.name !== 'confirmedSeconds') return;
  input.form.dataset.durationEdited = 'true';
  syncConfirmedDuration(input.form);
}

function markRecoveryEdit(input) {
  if (input.form?.id !== 'recovery-form' || input.name !== 'duration') return;
  input.dataset.edited = 'true';
  input.setCustomValidity('');
}

async function prepareAudio() {
  if (!Audio) return false;
  try {
    audio ||= new Audio();
    if (audio.state === 'suspended') await audio.resume();
    return audio.state === 'running';
  } catch { return false; }
}

function deliverCue(type, selected) {
  if (document.visibilityState !== 'visible') return false;
  let vibrated = false;
  if (usesVibration(selected) && vibrationAvailable) {
    try { vibrated = navigator.vibrate(type === 'target' ? [200, 100, 200] : 200); } catch { /* sound can still play */ }
  }
  if (!usesSound(selected) || audio?.state !== 'running') return vibrated;
  try {
    const tone = offset => {
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.frequency.value = 620;
      gain.gain.setValueAtTime(0, audio.currentTime + offset);
      gain.gain.linearRampToValueAtTime(.045, audio.currentTime + offset + .015);
      gain.gain.linearRampToValueAtTime(0, audio.currentTime + offset + .12);
      oscillator.connect(gain).connect(audio.destination);
      const nodes = { oscillator, gain };
      audioNodes.add(nodes);
      oscillator.start(audio.currentTime + offset);
      oscillator.stop(audio.currentTime + offset + .13);
      oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); audioNodes.delete(nodes); };
    };
    tone(0);
    if (type === 'target') tone(.23);
    return true;
  } catch { return vibrated; }
}

function stopCue() {
  // No pending resume/play promises are created at a cue deadline.
  try { if (vibrationAvailable) navigator.vibrate(0); } catch { /* suppressed by browser */ }
  // Suspension alone freezes queued audio; stop/disconnect it so a later Resume cannot replay it.
  for (const { oscillator, gain } of audioNodes) {
    try { oscillator.stop(); oscillator.disconnect(); gain.disconnect(); } catch { /* already ended */ }
  }
  audioNodes.clear();
  if (audio?.state === 'running') audio.suspend().catch(() => {});
}

function openDialog(html) {
  dialogReturnFocus = document.activeElement;
  // Content outside this native dialog is inert, including the page's live regions.
  dialog.innerHTML = `${html}<div id="dialog-notice" role="status" class="notice" hidden></div><div id="dialog-storage-error" role="alert" class="notice error" hidden></div>`;
  dialog.showModal();
}
dialog.addEventListener('close', () => {
  if (dialogReturnFocus?.isConnected) dialogReturnFocus.focus();
  else main.focus({ preventScroll: true });
});
function confirmAction(title, explanation, label, action) {
  openDialog(`<h2 id="dialog-title">${escape(title)}</h2><p>${escape(explanation)}</p><form id="confirm-form"><div class="actions"><button type="button" data-action="close-dialog" autofocus>Cancel</button><button type="submit" class="danger">${escape(label)}</button></div></form>`);
  $('#confirm-form').addEventListener('submit', async event => {
    event.preventDefault();
    event.submitter.disabled = true;
    const result = await action();
    if (result !== false) dialog.close();
    else if (event.submitter.isConnected) event.submitter.disabled = false;
  });
}

function exportData() {
  try {
    const content = corrupt ? store.storage.getItem(STORAGE_KEY) : JSON.stringify(db, null, 2);
    const url = URL.createObjectURL(new Blob([content ?? ''], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `reading-endurance-${corrupt ? 'original-data' : `v${VERSION}`}.json`;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch { announce('Data could not be exported because storage is inaccessible. Keep this page open and retry storage.'); }
}

async function startRead(form) {
  if (!locked || storageFailed || needsRecovery) return;
  if (db.active) {
    confirmAction('Replace the current read?', 'The current read or pending feedback will be discarded. Only one read can be active.', 'Discard and replace', () => {
      const next = structuredClone(db); next.active = null;
      if (!persist(next)) return false;
      clock = null; return startRead(form);
    });
    return;
  }
  const selectedMode = new FormData(form).get('mode');
  const chosen = Number(form.elements.target.value);
  if (selectedMode === 'train' && (!Number.isInteger(chosen) || chosen < 2 || chosen > 60)) return;
  const selectedCue = db.settings.cue;
  // Call resume synchronously within the Start user gesture, before any asynchronous work.
  const audioReady = usesSound(selectedCue) ? prepareAudio() : Promise.resolve(true);
  const submit = form.querySelector('[type=submit]');
  if (submit.disabled) return;
  submit.disabled = true;
  const ready = await audioReady;
  if (!locked || db.active || !form.isConnected) return;
  const cue = ready ? selectedCue : selectedCue === 'both' ? 'vibration' : 'off';
  if (!ready) announce(cue === 'vibration' ? 'Sound is unavailable for this read. Vibration can still work.'
    : 'Sound is unavailable for this read. Timing will work without a cue.');
  const next = structuredClone(db);
  next.active = newSession({ id: crypto.randomUUID(), owner, mode: selectedMode,
    target: chosen, prescribed: rec(), cue,
    confidenceEnabled: !!form.elements.confidence?.checked,
    targetCue: !!form.elements.targetCue?.checked, wall: Date.now() });
  if (!persist(next)) { submit.disabled = false; return; }
  readDraft = { ...READ_DEFAULTS };
  clock = new ReadingClock(db.active, performance.now(), Date.now());
  if (ready) announce('');
  render();
  syncScreenWakeLock();
}

function saveFeedback(form, skip, editedOrder) {
  // Skipping feedback bypasses an irrelevant estimate, but duration confirmation stays required.
  const { confirmedMinutes, confirmedSeconds } = form.elements;
  if (confirmedMinutes && !(confirmedMinutes.reportValidity() && confirmedSeconds.reportValidity())) return;
  const formData = new FormData(form);
  const outcome = skip ? null : (formData.get('outcome') || null);
  const estimateText = formData.get('estimate');
  const estimate = outcome === 'lost' && estimateText !== '' ? Number(estimateText) : null;
  try {
    let next;
    if (editedOrder !== undefined) {
      next = structuredClone(db);
      const record = next.sessions.find(s => s.order === editedOrder);
      if (!record) return;
      record.outcome = outcome; record.engagedMinutes = estimate;
      validateData(next);
    } else {
      const data = db.active?.uncertain ? structuredClone(db) : db;
      if (data.active?.uncertain) {
        data.active.activeMs = confirmedActiveMs(form);
        data.active.interruptions = Math.max(1, data.active.interruptions);
        data.active.confidence.passed ||= data.active.activeMs >= 120000;
        data.active.targetSignal.passed ||= data.active.targetMinutes !== null && data.active.activeMs >= data.active.targetMinutes * 60000;
      }
      next = completeSession(data, outcome, estimate);
    }
    if (!next) return;
    if (!persist(next)) {
      if (form.id === 'feedback-form') {
        form.dataset.retrySave = skip ? 'skip' : 'save';
        const retry = form.querySelector('[data-action="retry-storage"]');
        retry.focus({ preventScroll: true });
        retry.scrollIntoView({ block: 'center', behavior: 'instant' });
      }
      return;
    }
    clock = null;
    if (editedOrder !== undefined) dialog.close(); else view = 'read';
    render();
    const saved = editedOrder === undefined ? next.sessions.at(-1) : null;
    const milestone = saved?.uncertain ? milestoneMessage(saved) : '';
    announce(`${editedOrder !== undefined ? 'Feedback updated' : 'Read saved'}. ${milestone ? `${milestone} ` : ''}Training recommendation: ${rec()} minutes.`);
  } catch (error) { announce(error.message); }
}

function continueRecoveredRead(form) {
  if (!locked || corrupt || !needsRecovery || !form.isConnected ||
    !['running', 'paused'].includes(db.active?.state) || !form.reportValidity()) return;
  const input = form.elements.duration;
  let activeMs;
  try {
    activeMs = recoveryDuration(db.active.activeMs, input.dataset.edited ? input.value : null);
  } catch (error) {
    input.setCustomValidity(error.message);
    input.reportValidity();
    return;
  }
  const mono = performance.now();
  const wall = Date.now();
  const next = structuredClone(db);
  next.active = recoverSession(db.active, activeMs, owner, wall);
  // Stage the established paused -> running transition without changing accepted state.
  new ReadingClock(next.active, mono, wall).resume(mono, wall);
  if (!persist(next)) return;
  // The live baseline begins after the write: neither waiting nor write time is reading.
  clock = new ReadingClock(db.active, performance.now(), Date.now());
  needsRecovery = false;
  announce('');
  render();
  syncScreenWakeLock();
}

function saveSettings(retry = false) {
  if (!locked || corrupt || db.active || view !== 'settings') return false;
  const cue = $('#settings-cue');
  const screen = $('#keep-screen-awake');
  const target = $('#target-form input');
  if (!cue || !screen || !target || !CUES.includes(cue.value)) return false;
  const wasInvalid = target.hasAttribute('aria-invalid');
  const validTarget = target.checkValidity();
  if (validTarget) target.removeAttribute('aria-invalid');
  else target.setAttribute('aria-invalid', 'true');
  const invalidMessage = 'Enter a whole number from 2 to 60 minutes. The training target has not changed.';
  // Retain the last accepted edit even if clock changes affect chronological replay.
  const targetChanged = validTarget && Number(target.value) !== Number(target.defaultValue);
  const screenChanged = !screen.disabled && screen.checked !== db.settings.keepScreenAwake;
  if (cue.value === db.settings.cue && !screenChanged && !targetChanged && !storageFailed && !retry) {
    if (!validTarget) announce(invalidMessage);
    else if (wasInvalid) announce('Training target unchanged.');
    return validTarget;
  }
  const next = structuredClone(db);
  next.settings.cue = cue.value;
  if (!screen.disabled) next.settings.keepScreenAwake = screen.checked;
  if (targetChanged) next.targetChanges.push({ kind: 'target', id: crypto.randomUUID(),
    at: Date.now(), order: next.nextOrder++, target: Number(target.value) });
  if (!persist(next)) return false;
  if (targetChanged) {
    target.defaultValue = target.value;
    $('#settings-recommendation').textContent = rec();
  }
  announce(validTarget ? 'Settings saved.' : invalidMessage);
  return validTarget;
}

document.addEventListener('submit', event => {
  const form = event.target;
  if (!['setup-form', 'start-form', 'cue-form', 'screen-form', 'target-form', 'feedback-form', 'recovery-form', 'edit-form'].includes(form.id)) return;
  event.preventDefault();
  if (!locked || corrupt) return;
  if (['cue-form', 'screen-form', 'target-form'].includes(form.id)) { saveSettings(); return; }
  const values = new FormData(form);
  if (form.id === 'setup-form') {
    const next = structuredClone(db);
    next.settings.cue = values.get('cue');
    if (!CUES.includes(next.settings.cue)) return;
    next.settings.setup = true; next.settings.initialTarget = Number(values.get('initialTarget'));
    if (persist(next)) { render(); announce('Ready when you are.'); }
  } else if (form.id === 'start-form') startRead(form);
  else if (form.id === 'feedback-form' || form.id === 'edit-form')
    saveFeedback(form, event.submitter?.name === 'skip', form.id === 'edit-form' ? Number(form.dataset.order) : undefined);
  else if (form.id === 'recovery-form') continueRecoveredRead(form);
});

document.addEventListener('change', async event => {
  markRecoveryEdit(event.target);
  if (['cue-form', 'screen-form', 'target-form'].includes(event.target.form?.id)) { saveSettings(); return; }
  if (event.target.name === 'mode') {
    mode = event.target.value;
    $('#train-controls').hidden = mode !== 'train';
    $('#session-target').disabled = mode !== 'train';
    $('#commitment').textContent = mode === 'start' ? 'Two minutes counts. There is no longer target.'
      : mode === 'train' ? 'Read toward your chosen target; finish when you choose.' : 'Read for as long as you choose.';
    readDraft.targetCue = false;
  }
  if (event.target.id === 'confidence') readDraft.confidenceEnabled = event.target.checked;
  if (event.target.id === 'target-cue') readDraft.targetCue = event.target.checked;
  if (event.target.name === 'outcome') {
    const estimate = event.target.closest('form').querySelector('.estimate');
    estimate.hidden = event.target.value !== 'lost';
    estimate.querySelector('input').disabled = estimate.hidden;
  }
  syncTargetCue();
  markConfirmationEdit(event.target);
  const input = event.target;
  if (input.id !== 'import-file') return;
  const sequence = ++importSequence;
  const isCurrentImport = () => sequence === importSequence && input.isConnected &&
    locked && !corrupt && !db.active && view === 'settings';
  const file = input.files[0];
  input.value = '';
  if (!file || !isCurrentImport()) return;
  try {
    if (file.size > 20000000) throw new Error('This file is too large. Choose a Reading Endurance export smaller than 20 MB.');
    const contents = await file.text();
    if (!isCurrentImport()) return;
    const imported = validateData(JSON.parse(contents));
    confirmAction('Replace local data?', `Import ${imported.sessions.length} saved reads, settings, and any pending read. Your current local data will be replaced. Export it first if you want to keep it.`, 'Replace local data', () => {
      if (!isCurrentImport()) return;
      if (!persist(imported)) return false;
      clock = null; needsRecovery = !!db.active && db.active.state !== 'awaiting-feedback';
      readDraft = { ...READ_DEFAULTS };
      view = 'read'; normalizeCue(); render(); announce('Data imported.');
    });
  } catch (error) {
    if (isCurrentImport()) announce(error.message || 'The JSON file could not be read. Existing data has been kept.');
  }
});

document.addEventListener('input', event => {
  markRecoveryEdit(event.target);
  if (event.target.id === 'session-target') syncTargetCue();
  markConfirmationEdit(event.target);
});

document.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  const action = button.dataset.action;
  if (button.dataset.view && !db.active && locked && !corrupt) {
    const target = $('#session-target');
    if (target && target.value !== target.defaultValue) {
      const minutes = target.valueAsNumber;
      readDraft.trainTarget = Number.isInteger(minutes) && minutes >= 2 && minutes <= 60 ? minutes : null;
    }
    view = button.dataset.view; announce(''); render(); return;
  }
  if (action === 'close-dialog') { dialog.close(); return; }
  if (action === 'retry-lock') { acquire(); return; }
  if (action === 'repair-offline' && locked && !db.active) { updateOfflineStatus(true); return; }
  if (action === 'retry-offline-setup' && locked && !db.active && !button.hidden && navigator.onLine) {
    registerOfflineWorker(button); return;
  }
  if (action === 'retry-storage') {
    const feedbackForm = button.closest('#feedback-form');
    if (corrupt) load();
    else if (view === 'settings' && !db.active && !dialog.open) {
      if (saveSettings(true)) {
        main.focus({ preventScroll: true }); announce('Settings saved.');
      } else if ($('#target-form input[aria-invalid]')) $('#target-form input').focus();
    }
    else if (persist()) {
      // Preserve unsaved form values. A failed form transaction must be submitted again.
      if (!needsRecovery && db.active && ['running', 'paused'].includes(db.active.state)) render();
      if (dialog.open && dialog.contains(button)) dialog.querySelector('[data-action="close-dialog"]').focus();
      if (feedbackForm) feedbackForm.querySelector(feedbackForm.dataset.retrySave === 'skip' ? '[name="skip"]' : '.primary').focus();
      announce('Local storage is working. Retry saving any unsaved changes.');
    } else if (feedbackForm) feedbackForm.querySelector('[data-action="retry-storage"]').focus();
    return;
  }
  if (action === 'export') { exportData(); return; }
  if (!locked) return;
  if (action === 'earlier-reads' && view === 'progress' && !db.active && !corrupt) {
    const list = $('#reading-history');
    const visible = list.children.length;
    const chronological = ordered(db.sessions);
    const end = chronological.length - visible;
    const batch = chronological.slice(Math.max(0, end - HISTORY_BATCH_SIZE), end).reverse();
    if (!batch.length) return;
    const { scrollX, scrollY } = window;
    // Append rather than rerender so existing rows, open details, and scroll survive.
    list.insertAdjacentHTML('beforeend', batch.map(renderHistoryRecord).join(''));
    historyLimit = list.children.length;
    $('#history-status').textContent = `Showing ${historyLimit} of ${chronological.length} saved reads.`;
    if (historyLimit === chronological.length) button.hidden = true;
    list.children[visible].focus({ preventScroll: true });
    window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
    return;
  }
  if (action === 'preview') {
    const selected = $(`#${button.dataset.select}`).value;
    if (selected === 'off') { announce('Cue is Off. Choose a reading cue to preview.'); return; }
    const ready = !usesSound(selected) || await prepareAudio();
    if (db.active || !button.isConnected || $(`#${button.dataset.select}`).value !== selected) return;
    if (!ready && selected === 'sound') { announce('Sound could not be enabled. Check your browser and device settings.'); return; }
    const requested = deliverCue('confidence', ready ? selected : 'vibration');
    if (!ready && requested) { announce('Vibration preview requested. Sound could not be enabled.'); return; }
    announce(requested ? 'Preview requested. Your browser and device may suppress it.' : 'Preview could not be requested. The app still works with cues off.');
  } else if (action === 'pause' && clock) {
    clock.pause(performance.now(), Date.now()); stopCue();
    if (persist()) renderReadingInPlace('resume');
    else render();
  } else if (action === 'resume' && clock && !storageFailed) {
    const pendingClock = clock;
    if (usesSound(db.active.cue)) await prepareAudio();
    if (!locked || clock !== pendingClock || db.active?.state !== 'paused') return;
    clock.resume(performance.now(), Date.now());
    if (persist()) { renderReadingInPlace('pause'); syncScreenWakeLock(); }
    else render();
  } else if (action === 'finish' && clock) {
    clock.finish(performance.now(), Date.now()); stopCue(); persist(); render();
  } else if (action === 'discard') {
    confirmAction(needsRecovery ? 'Discard this session?' : 'Discard this read?',
      needsRecovery ? 'The reading time for this session will be deleted. Your other saved reads will stay.' : 'This read and its pending feedback will not be saved.',
      needsRecovery ? 'Discard session' : 'Discard read', () => {
      const next = structuredClone(db); next.active = null;
      if (!persist(next)) return false;
      clock = null; needsRecovery = false; stopCue(); render(); announce('Read discarded.');
    });
  } else if (action === 'edit') {
    const order = Number(button.closest('li').dataset.order);
    const record = db.sessions.find(s => s.order === order);
    if (!record) return;
    openDialog(`<h2 id="dialog-title">Edit feedback</h2><p>${minutes(record.activeMs)} active minutes · ${timestamp(record.finishedAt)}</p>
      <form id="edit-form" data-order="${record.order}">${feedbackFields(record)}<div class="actions"><button type="button" data-action="close-dialog">Cancel</button><button type="submit" class="primary">Save feedback</button><button type="submit" name="skip" value="yes" formnovalidate>Remove feedback</button></div></form>`);
  } else if (action === 'delete') {
    const order = Number(button.closest('li').dataset.order);
    const record = db.sessions.find(s => s.order === order);
    if (!record) return;
    confirmAction('Delete this read?', `${readDescription(record)}. The read will be removed and training will be recalculated from the remaining history.`, 'Delete read', () => {
      const next = structuredClone(db); next.sessions = next.sessions.filter(s => s.id !== record.id);
      if (!persist(next)) return false;
      render(); announce('Read deleted.');
    });
  } else if (action === 'clear') {
    confirmAction('Clear all local data?', 'All local reads, settings, pending feedback, and manual target changes will be removed. Export first if you want to keep them.', 'Clear all data', () => {
      if (!locked) return false;
      // An explicit reset is the only write allowed over unreadable data.
      try {
        const fresh = emptyData();
        store.save(fresh);
        db = fresh; corrupt = false; clearError(); clock = null; needsRecovery = false; mode = 'start'; view = 'read';
        readDraft = { ...READ_DEFAULTS };
        stopCue(); render(); announce('Local data cleared.');
      } catch { showError('Storage is inaccessible. Local data could not be cleared.'); return false; }
    });
  }
});

function tick({ resumed = false, allowCue = true } = {}) {
  if (!locked || storageFailed || !clock || db.active?.state !== 'running') return;
  const wasUncertain = db.active.uncertain;
  const oldPassed = `${db.active.confidence.passed}:${db.active.targetSignal.passed}`;
  const due = clock.sample(performance.now(), Date.now(), { visible: document.visibilityState === 'visible', resumed, allowCue });
  if (!wasUncertain && db.active.uncertain) announce('Duration needs confirmation before saving. This read is excluded from training changes and longest engaged records.');
  const crossed = oldPassed !== `${db.active.confidence.passed}:${db.active.targetSignal.passed}`;
  // Record attempts before delivery. A failed write suppresses delivery and pauses the read.
  const needsWrite = crossed || performance.now() - lastPersist >= 5000 || wasUncertain !== db.active.uncertain;
  if (needsWrite && !persist()) {
    // No delivery was attempted if storage prevented it. The deadline remains passed.
    due.forEach(type => { db.active[type === 'confidence' ? 'confidence' : 'targetSignal'].attempted = false; });
    renderReadingInPlace(); return;
  }
  let expiredCue = false;
  if (allowCue && !resumed) due.forEach(type => {
    // A successful synchronous write can outlast the cue's delivery window.
    if (!clock.isCuePunctual(type, performance.now(), Date.now())) {
      db.active[type === 'confidence' ? 'confidence' : 'targetSignal'].attempted = false;
      expiredCue = true;
      return;
    }
    deliverCue(type, db.active.cue);
  });
  if (expiredCue && !persist()) renderReadingInPlace();
  if ($('#timer')) $('#timer').textContent = timerText(db.active.activeMs);
  if (!wasUncertain && db.active.uncertain) renderReadingInPlace();
}
setInterval(() => tick(), 250);

function checkpointLifecycle() {
  tick({ resumed: true, allowCue: false });
  if (locked && db.active && !needsRecovery && !storageFailed && !persist() && db.active.state === 'paused')
    renderReadingInPlace();
}

document.addEventListener('visibilitychange', () => {
  checkpointLifecycle();
  if (document.visibilityState !== 'visible') stopCue();
  // Do not resume audio on return: no delayed cue can be queued by autoplay handling.
  syncScreenWakeLock();
});
document.addEventListener('freeze', () => { checkpointLifecycle(); stopCue(); releaseScreenWakeLock(); });
document.addEventListener('resume', () => { tick({ resumed: true, allowCue: false }); syncScreenWakeLock(); });
window.addEventListener('pagehide', () => {
  checkpointLifecycle();
  if (dialog.open) dialog.close();
  stopCue(); releaseScreenWakeLock(); clock = null; locked = false; releaseLock?.(); releaseLock = null;
});
window.addEventListener('pageshow', event => { if (event.persisted) acquire(); });

function normalizeCue() {
  if ((usesVibration(db.settings.cue) && !vibrationAvailable) || (usesSound(db.settings.cue) && !Audio)) {
    const next = structuredClone(db); next.settings.cue = 'off';
    if (persist(next)) announce('The selected cue is unavailable in this browser and has been set to Off.');
  }
}
function load() {
  try {
    store = new LocalStore(window.localStorage);
    db = store.load();
    readDraft = { ...READ_DEFAULTS };
    corrupt = false; clearError(); normalizeCue();
    needsRecovery = !!db.active && db.active.state !== 'awaiting-feedback';
    clock = null; render();
  } catch {
    corrupt = true;
    showError('Local storage is blocked or contains unreadable data. Nothing has been overwritten. Retry, export the original data, or explicitly reset it.');
    render();
  }
}
function acquire() {
  if (locked || acquiring) return;
  if (!supportedBrowser) { render(); return; }
  acquiring = true;
  navigator.locks.request(lockName, { ifAvailable: true }, async lock => {
    acquiring = false;
    if (!lock) { locked = false; render(); return; }
    locked = true;
    load();
    await new Promise(resolve => { releaseLock = resolve; });
  }).catch(() => { acquiring = false; locked = false; render(); });
}

function requestShellStatus(worker, action) {
  const channel = new MessageChannel();
  let timeout;
  return new Promise((resolve, reject) => {
    timeout = setTimeout(() => resolve(null), 10000);
    channel.port1.onmessage = event => resolve(event.data);
    try { worker.postMessage(action, [channel.port2]); } catch (error) { reject(error); }
  }).finally(() => { clearTimeout(timeout); channel.port1.close(); });
}

async function updateOfflineStatus(repair = false) {
  const status = $('#offline-status');
  if (!status || !('serviceWorker' in navigator)) return;
  const button = $('[data-action="repair-offline"]');
  const retrySetup = $('[data-action="retry-offline-setup"]');
  if (repairingOffline) {
    status.textContent = 'Repairing offline access…';
    button.hidden = true;
    retrySetup.hidden = true;
    return;
  }
  if (repair && (button.hidden || !navigator.onLine)) return;
  const check = ++offlineStatusCheck;
  const current = () => status.isConnected && check === offlineStatusCheck;
  if (repair) {
    repairingOffline = true;
    status.textContent = 'Repairing offline access…';
    status.focus({ preventScroll: true });
    button.hidden = true;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration('./');
    let repairFailed = false;
    if (repair && registration?.active && !registration.waiting && !registration.installing) {
      try {
        // A newer release must get its own cache via the normal update path.
        await registration.update();
        const installing = registration.installing;
        if (installing) await new Promise(resolve => {
          const settle = () => {
            if (!['installed', 'activated', 'redundant'].includes(installing.state)) return;
            installing.removeEventListener('statechange', settle);
            resolve();
          };
          installing.addEventListener('statechange', settle);
          settle();
        });
        if (!registration.waiting && !registration.installing) {
          repairFailed = installing?.state === 'redundant' ||
            await requestShellStatus(registration.active, 'repair-shell') !== true;
        }
      } catch { repairFailed = true; }
    }
    const ready = registration?.active ? await requestShellStatus(registration.active, 'check-shell') : null;
    if (!current()) return;
    const update = registration?.waiting ? ' An update is ready. It will take effect after all app tabs close.'
      : registration?.active && registration.installing ? ' The browser is preparing the app shell.' : '';
    const settingUp = registeringOffline || !!registration?.installing;
    const canRetrySetup = !registration?.active && !registration?.waiting && !settingUp;
    const guidance = navigator.onLine ? '' : ' Connect to the internet to repair offline access.';
    const message = ready === true ? 'Offline app shell is ready. Your data stays in local storage.'
      : repairFailed ? 'Offline access could not be repaired. Try again when you have a connection.'
      : ready === false ? `Offline app shell is missing files.${guidance}`
      : registration?.active ? 'Offline app shell could not be checked.'
      : settingUp ? 'Setting up offline access…'
      : !canRetrySetup ? 'Offline app shell is not ready yet.'
      : navigator.onLine ? 'Offline setup could not finish. Try again while connected.'
      : 'Offline setup is incomplete. Connect to the internet to retry.';
    status.textContent = message + update;
    button.hidden = !navigator.onLine || !!update || (ready !== false && !repairFailed);
    retrySetup.hidden = !navigator.onLine || !canRetrySetup;
    if (!retrySetup.hidden && document.activeElement === status) retrySetup.focus({ preventScroll: true });
  } catch {
    if (current()) {
      status.textContent = 'Offline app shell could not be checked.';
      button.hidden = true;
      retrySetup.hidden = true;
    }
  } finally {
    if (repair) {
      repairingOffline = false;
      if (!current()) updateOfflineStatus();
      else if (!button.hidden && document.activeElement === status) button.focus({ preventScroll: true });
    }
  }
}
const refreshOfflineStatus = () => updateOfflineStatus();
function watchOfflineInstall(event) {
  event.currentTarget.installing?.addEventListener('statechange', refreshOfflineStatus);
}
async function registerOfflineWorker(retryButton) {
  if (registeringOffline) return;
  registeringOffline = true;
  if (retryButton) {
    ++offlineStatusCheck;
    const status = $('#offline-status');
    status.textContent = 'Setting up offline access…';
    status.focus({ preventScroll: true });
    retryButton.hidden = true;
  }
  try {
    const registration = await navigator.serviceWorker.register('./sw.js');
    registration.addEventListener('updatefound', watchOfflineInstall);
    registration.installing?.addEventListener('statechange', refreshOfflineStatus);
  } catch {
    if (!retryButton) announce('Offline app shell could not be installed. Reading and local history still work while this page is available.');
  } finally {
    registeringOffline = false;
    updateOfflineStatus();
  }
}
if ('serviceWorker' in navigator) {
  window.addEventListener('online', refreshOfflineStatus);
  window.addEventListener('offline', refreshOfflineStatus);
  registerOfflineWorker();
}
acquire();
