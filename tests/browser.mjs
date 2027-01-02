// Dependency-free Chromium UI checks via the Chrome DevTools Protocol (Node 22+).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, writeFile, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, extname } from 'node:path';
import { once } from 'node:events';
import { isolatedEnvironment } from './environment.mjs';

const root = resolve(import.meta.dirname, '..');
const workerSource = await readFile(join(root, 'sw.js'), 'utf8');
const cacheDeclaration = workerSource.match(/^const CACHE = `\$\{CACHE_PREFIX\}([^`]+)`;$/m);
assert.ok(cacheDeclaration, 'The worker must declare a scoped cache suffix for the upgrade fixture');
const cacheSuffix = cacheDeclaration[1];
const upgradedCacheSuffix = `${cacheSuffix}-test-update`;
const upgradedWorkerSource = workerSource.replace(cacheDeclaration[0], 'const CACHE = `${CACHE_PREFIX}' + upgradedCacheSuffix + '`;');
assert.notEqual(upgradedWorkerSource, workerSource, 'The upgrade fixture must change the worker');
let browserRoot;
let profile;
let screenshots;
let server;
let origin;
let alternateOrigin;
let chrome;
let cdp;
let shellRelease = null;
let serverOffline = false;
let unavailableShellAsset = null;
const SECOND_INSTALLATION_PATH = '/other-installation/';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };

class CDP {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.sequence = 0;
    this.pending = new Map();
    this.errors = [];
    this.downloads = [];
    this.loads = new Map();
    this.socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.method?.startsWith('Browser.download')) this.downloads.push(message);
      if (message.method === 'Page.loadEventFired') this.loads.set(message.sessionId, (this.loads.get(message.sessionId) || 0) + 1);
      if (message.method === 'Runtime.exceptionThrown') this.errors.push(message.params.exceptionDetails);
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timeout);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
    });
  }
  async ready() { if (this.socket.readyState !== 1) await once(this.socket, 'open'); }
  send(method, params = {}, sessionId) {
    const id = ++this.sequence;
    return new Promise((resolveCommand, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
      this.pending.set(id, { resolve: resolveCommand, reject, timeout });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));
async function until(fn, label) {
  for (let i = 0; i < 70; i++) { if (await fn()) return; await delay(100); }
  throw new Error(`Timed out: ${label}`);
}
const injection = (unsupported, wakeMode) => `
  (() => {
    const NativeDate = Date;
    const priorClock = JSON.parse(sessionStorage.getItem('reading-test-clock') || 'null');
    const epoch = priorClock?.epoch ?? Date.now();
    let elapsed = priorClock?.elapsed ?? 0; let clockShift = priorClock?.clockShift ?? 0;
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [epoch + elapsed + clockShift])); }
      static now() { return epoch + elapsed + clockShift; }
    };
    Object.defineProperty(performance, 'now', { value: () => elapsed });
    const saveClock = () => sessionStorage.setItem('reading-test-clock', JSON.stringify({epoch,elapsed,clockShift}));
    window.testClock = { advance: ms => { elapsed += ms; saveClock(); }, shift: ms => { clockShift += ms; saveClock(); } };
    // Observe the app's real interval without changing when Chrome runs it.
    const setInterval = window.setInterval.bind(window);
    window.intervalSamples = 0;
    window.setInterval = (callback, delay, ...args) => setInterval(function (...params) {
      callback.apply(this, params);
      window.intervalSamples++;
    }, delay, ...args);
    window.cueCalls = [];
    window.audioCalls = { contexts: 0, tones: 0, resumes: 0, cancellations: 0 };
    window.audioActivation = [];
    window.testAudioDelay = 0;
    window.pendingAudio = new Set();
    const NativeAudio = window.AudioContext;
    if (NativeAudio) window.AudioContext = class extends NativeAudio {
      constructor(...args) {
        super(...args);
        audioCalls.contexts++;
        audioActivation.push(navigator.userActivation.isActive);
      }
      createOscillator() {
        audioCalls.tones++; const oscillator = super.createOscillator();
        const offset = testAudioDelay; const originalStart = oscillator.start; const originalStop = oscillator.stop;
        oscillator.start = function(when) { originalStart.call(this,(when ?? 0) + offset); pendingAudio.add(this); };
        oscillator.stop = function(when) {
          originalStop.call(this,when === undefined ? undefined : when + offset);
          if (when === undefined) { audioCalls.cancellations++; pendingAudio.delete(this); }
        };
        oscillator.addEventListener('ended', () => pendingAudio.delete(oscillator));
        return oscillator;
      }
      resume() {
        audioCalls.resumes++;
        audioActivation.push(navigator.userActivation.isActive);
        return super.resume();
      }
    };
    Object.defineProperty(navigator, 'vibrate', { value: ${unsupported ? 'undefined' : "pattern => { if (pattern !== 0) cueCalls.push(pattern); return true; }"} });
    let visible = true;
    Object.defineProperty(document, 'visibilityState', { get: () => visible ? 'visible' : 'hidden' });
    window.testVisible = value => { visible = value; document.dispatchEvent(new Event('visibilitychange')); };
    ${wakeMode ? `
    window.wakeRequests = []; window.wakeSentinels = []; window.wakePending = [];
    window.wakeResult = 'granted';
    Object.defineProperty(navigator, 'wakeLock', { value: ${wakeMode === 'unsupported' ? 'undefined' : `{
      request: type => {
        wakeRequests.push(type);
        if (wakeResult === 'throw') throw new Error('wake request failed');
        if (wakeResult === 'denied') return Promise.reject(new DOMException('denied', 'NotAllowedError'));
        const sentinel = new EventTarget(); sentinel.released = false; sentinel.type = type;
        sentinel.release = async () => {
          if (sentinel.released) return;
          sentinel.released = true; sentinel.dispatchEvent(new Event('release'));
        };
        wakeSentinels.push(sentinel);
        return wakeResult === 'pending' ? new Promise(resolve => wakePending.push(() => resolve(sentinel))) : Promise.resolve(sentinel);
      }
    }`} });` : ''}
  })();`;
async function page(contextId, unsupported = false, url = origin, wakeMode = null) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = async (method, params) => {
    const previousLoads = cdp.loads.get(sessionId) || 0;
    const result = await cdp.send(method, params, sessionId);
    if (method === 'Page.reload') await until(() => (cdp.loads.get(sessionId) || 0) > previousLoads, 'page reload completes');
    return result;
  };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: injection(unsupported, wakeMode) });
  const evaluate = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.text + ' ' + JSON.stringify(exceptionDetails.exception));
    return result.value;
  };
  const click = async selector => {
    const box = await evaluate(`(async () => {
      const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.getClientRects().length);
      if (!e) throw Error('Missing visible control');
      e.scrollIntoView({block:'center',behavior:'instant'});
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const r = e.getBoundingClientRect(); const x = r.x+r.width/2; const y = r.y+r.height/2;
      const hit = document.elementFromPoint(x,y);
      if (hit !== e && !e.contains(hit)) throw Error('Control covered: '+hit?.outerHTML.slice(0,160));
      return {x,y};
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...box });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
  };
  const has = selector => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
  const wait = selector => until(() => evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(e => e.getClientRects().length)`), selector);
  const text = () => evaluate('document.body.innerText');
  const set = (selector, value) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  const press = async key => {
    const windowsVirtualKeyCode = { Tab: 9, Enter: 13, Escape: 27 }[key];
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode });
  };
  const data = () => evaluate(`JSON.parse(localStorage.getItem('reading-endurance-v1'))`);
  const advance = async ms => {
    const samples = await evaluate(`testClock.advance(${ms}); window.intervalSamples`);
    await until(() => evaluate(`window.intervalSamples > ${samples}`), 'timer callback after advancing the clock');
  };
  const navigate = async () => { await send('Page.navigate', { url }); await wait('#main h1'); };
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await navigate();
  return { targetId, sessionId, send, evaluate, click, has, wait, text, set, press, data, advance, navigate };
}
const context = async () => (await cdp.send('Target.createBrowserContext')).browserContextId;
const close = p => cdp.send('Target.closeTarget', { targetId: p.targetId });
async function tabTo(p, selector) {
  for (let i = 0; i < 30; i++) {
    if (await p.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`)) return;
    await p.press('Tab');
  }
  throw new Error(`Control not reachable by Tab: ${selector}`);
}
async function statusRegion(reader, selector) {
  const { root } = await reader.send('DOM.getDocument');
  const { nodeId } = await reader.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  const { nodes: [region] } = await reader.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
  assert.equal(region.ignored, false, `${selector} must be exposed even before it has a message`);
  assert.equal(region.role.value, 'status');
  assert.equal(region.properties.find(property => property.name === 'live')?.value.value, 'polite');
  return region.nodeId;
}
const test = async (name, fn) => { await fn(); console.log(`PASS ${name}`); };
let p;
try {
  // Leave room for Chrome's nested Unix socket paths inside the validation root.
  browserRoot = await mkdtemp(join(tmpdir(), 're-browser-'));
  const browserEnv = await isolatedEnvironment(browserRoot);
  profile = join(browserRoot, 'profile');
  await mkdir(profile, { mode: 0o700 });
  screenshots = process.env.SCREENSHOT_DIR || join(browserRoot, 'screenshots');
  await mkdir(screenshots, { recursive: true });
  server = createServer(async (request, response) => {
    if (serverOffline) { request.socket.destroy(); return; }
    try {
      // Chrome uses this server as its proxy too. Never forward another origin.
      const url = new URL(request.url, origin);
      if (url.origin !== origin && url.origin !== alternateOrigin) {
        response.writeHead(403); response.end('Outside test origins'); return;
      }
      const pathname = url.pathname;
      const path = pathname.startsWith(SECOND_INSTALLATION_PATH) ? pathname.slice(SECOND_INSTALLATION_PATH.length - 1) : pathname;
      const file = resolve(root, `.${path.endsWith('/') ? path + 'index.html' : path}`);
      if (!file.startsWith(root + '/')) throw new Error('outside root');
      if (path === unavailableShellAsset || (shellRelease === 'broken' && path === '/icons/icon-512.png')) {
        response.writeHead(503); response.end(); return;
      }
      let contents = await readFile(file);
      const upgrading = shellRelease === 'broken' || shellRelease === 'updated';
      if (path === '/sw.js' && upgrading) contents = Buffer.from(upgradedWorkerSource);
      if (path === '/style.css' && upgrading) contents = Buffer.from(`${contents}\n:root { --reading-test-shell: upgraded; }\n`);
      // The prior shell predates the combined cue in both the UI and validator.
      if (shellRelease === 'prior' && path === '/app.js')
        contents = Buffer.from(contents.toString().replace(/<option value="both"[^\n]*<\/option>/, ''));
      if (shellRelease === 'prior' && path === '/core.js')
        contents = Buffer.from(contents.toString().replace(/^(export const CUES = .*), 'both'(\];)$/m, '$1$2'));
      const cacheControl = shellRelease && ['/style.css', '/app.js', '/core.js'].includes(path) ? 'max-age=600' : 'no-cache';
      response.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': cacheControl });
      response.end(contents);
    } catch { response.writeHead(404); response.end('Not found'); }
  });
  server.on('connect', (_request, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  alternateOrigin = origin.replace('127.0.0.1', 'reading-endurance.test');
  chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic',
    '--disable-features=MediaRouter,OptimizationHints,AutofillServerCommunication',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--password-store=basic',
    `--proxy-server=${origin}`, '--proxy-bypass-list=<-loopback>',
    `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', 'about:blank'
  ], { env: browserEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  const endpoint = await new Promise((resolveEndpoint, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Chrome did not start: ${stderr}`)), 15000);
    chrome.stderr.on('data', chunk => {
      stderr += chunk;
      const found = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (found) { clearTimeout(timeout); resolveEndpoint(found[1]); }
    });
    chrome.once('error', error => { clearTimeout(timeout); reject(error); });
    chrome.once('exit', code => {
      clearTimeout(timeout);
      const hint = stderr.includes('Socket path too long')
        ? 'Chrome needs a shorter temporary path. Try TMPDIR=/tmp node tests/validate.mjs test:ui.\n'
        : '';
      reject(new Error(`${hint}Chrome exited ${code}: ${stderr}`));
    });
  });
  cdp = new CDP(endpoint);
  await cdp.ready();
  console.log(`Browser: ${(await cdp.send('Browser.getVersion')).product}`);
  for (const [name, executable, message] of [
    ['missing Chrome executable', join(profile, 'missing-chrome'), /ENOENT/],
    ['Chrome exits before DevTools startup', process.execPath, /Chrome exited/]
  ]) {
    await test(`startup cleanup: ${name}`, async () => {
      const temporaryRoot = await mkdtemp(join(profile, 'startup-failure-'));
      const child = spawn(process.execPath, [import.meta.filename], {
        env: { ...process.env, TMPDIR: temporaryRoot, TMP: temporaryRoot, TEMP: temporaryRoot, CHROME_BIN: executable },
        stdio: ['ignore', 'ignore', 'pipe'], timeout: 20000
      });
      let errorOutput = '';
      child.stderr.on('data', chunk => { errorOutput += chunk; });
      const [code, signal] = await once(child, 'close');
      assert.equal(signal, null, 'Failed startup must exit without timing out');
      assert.notEqual(code, 0, 'The child must encounter the intended startup failure');
      assert.match(errorOutput, message);
      assert.deepEqual(await readdir(temporaryRoot), [], 'Failed startup must remove its temporary browser state');
    });
  }
  await test('browser networking cannot reach unrelated HTTP or HTTPS services', async () => {
    let connections = 0;
    const peer = createServer((_request, response) => {
      response.writeHead(200, { 'Access-Control-Allow-Origin': '*' }); response.end('unrelated service');
    });
    peer.on('connection', () => { connections++; });
    peer.on('clientError', (_error, socket) => socket.destroy());
    peer.listen(0, '127.0.0.1'); await once(peer, 'listening');
    let reader;
    try {
      reader = await page(await context());
      for (const protocol of ['http', 'https']) {
        const url = `${protocol}://127.0.0.1:${peer.address().port}/probe`;
        await reader.evaluate(`fetch(${JSON.stringify(url)}).then(r => r.text()).catch(() => null)`);
        assert.equal(connections, 0, `${protocol} must not connect to services outside the test origins`);
      }
    } finally {
      if (reader) await close(reader);
      await new Promise(resolveClose => peer.close(resolveClose));
    }
  });
  const contextId = await context();
  p = await page(contextId);
  await test('setup and preview from a gesture do not start a read', async () => {
    await p.wait('#setup-form');
    await p.click('#setup-form summary');
    await p.click('[data-action=preview]');
    assert.equal(await p.evaluate('cueCalls.length'), 1);
    assert.equal((await p.data())?.active ?? null, null);
    await p.click('#setup-form [type=submit]');
    await p.wait('#start-form');
    assert.equal((await p.data()).settings.initialTarget, 10);
  });
  await test('page status is exposed before preview, invalid target and save messages', async () => {
    const reader = await page(await context());
    const message = () => reader.evaluate('document.querySelector("#notice").textContent');
    try {
      await reader.wait('#setup-form');
      assert.equal(await message(), '');
      const region = await statusRegion(reader, '#notice');
      assert.equal(await reader.evaluate('document.querySelector("#notice").getBoundingClientRect().height'), 0);
      await reader.click('#setup-form summary'); await reader.click('[data-action=preview]');
      assert.match(await message(), /Preview requested/);
      assert.equal(await statusRegion(reader, '#notice'), region);

      await reader.click('#setup-form [type=submit]'); await reader.click('[data-view=settings]');
      assert.equal(await message(), '');
      assert.equal(await statusRegion(reader, '#notice'), region);
      await reader.click('#target-form input'); await reader.set('#target-form input', '61');
      assert.match(await message(), /Enter a whole number from 2 to 60/);
      assert.equal(await reader.evaluate('document.activeElement.matches("#target-form input[aria-invalid=true]")'), true);

      await reader.click('[data-view=read]'); await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.advance(1000); await reader.advance(1000);
      assert.equal(await reader.evaluate('document.querySelector("#timer").textContent'), '00:02');
      assert.equal(await reader.evaluate('document.querySelector("#timer").getAttribute("aria-live")'), 'off');
      assert.equal(await message(), '');
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]');
      assert.match(await message(), /Read saved/);
      assert.equal(await statusRegion(reader, '#notice'), region);
    } finally { await close(reader); }
  });
  await test('frequent hidden clock samples retain five locked minutes and never replay cues', async () => {
    const reader = await page(await context());
    try {
      await reader.evaluate('navigator.serviceWorker.ready'); await reader.send('Page.reload'); await reader.wait('#setup-form');
      assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true, 'Exercise the cached shell');
      await reader.set('#setup-cue', 'vibration'); await reader.click('#setup-form [type=submit]');
      for (const awakeMs of [0, 100]) {
        await reader.click('[name=mode][value=train]'); await reader.set('#session-target', '5');
        await reader.click('#target-cue'); await reader.click('#start-form [type=submit]'); await reader.advance(30000);
        const id = (await reader.data()).active.id;
        await reader.evaluate(`testVisible(false);
          for (let second = 0; second < 300; second++) {
            testClock.advance(${awakeMs}); testClock.shift(${1000 - awakeMs});
            // Lifecycle samples drive the same tick path without waiting for real background timers.
            document.dispatchEvent(new Event('resume'));
          }
          testVisible(true);`);
        assert.equal(await reader.evaluate('document.querySelector("#timer").textContent'), '05:30');
        const running = (await reader.data()).active;
        assert.equal(running.id, id); assert.equal(running.state, 'running');
        assert.equal(running.activeMs, 330000); assert.equal(running.uncertain, true);
        assert.deepEqual(running.confidence, { passed: true, attempted: false, suppressed: true });
        assert.deepEqual(running.targetSignal, { passed: true, attempted: false, suppressed: true });
        await reader.evaluate(`document.dispatchEvent(new Event('resume')); testVisible(true);`);
        assert.equal((await reader.data()).active.activeMs, 330000, 'Unlock events must not count the hidden interval twice');
        await reader.advance(1000); await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
        assert.equal((await reader.data()).active.activeMs, 331000, 'Foreground reading continues from the recovered live total');
        await reader.click('#feedback-form [value=comfortable]'); await reader.click('#feedback-form .primary'); await reader.wait('#start-form');
        const saved = (await reader.data()).sessions.at(-1);
        assert.equal(saved.activeMs, 331000); assert.equal(saved.uncertain, true); assert.equal(saved.interruptions, 1);
        assert.match(await reader.text(), /Recommended: 10 minutes/, 'Ambiguous sleep time must not alter training');
        assert.equal(await reader.evaluate('cueCalls.length'), 0);
      }
    } finally { await close(reader); }
  });
  await test('recovery rounds only its display, preserves untouched time and honors explicit edits', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.evaluate('navigator.serviceWorker.ready');
      for (const [savedMs, display, edits, expectedMs] of [
        [578038.4, '9.6', [], 578038.4],
        [578038.4, '9.6', ['9.6'], 576000],
        [578038.4, '9.6', ['8', '9.6'], 576000],
        [2400, '0.0', [], 2400],
        [9000, '0.2', [], 9000],
        [604797600, '10080.0', [], 604797600],
        [60000, '1.0', ['1.23456789'], 74074.0734]
      ]) {
        await reader.click('#start-form [type=submit]'); await reader.advance(savedMs);
        const before = (await reader.data()).active;
        await reader.send('Network.enable');
        await reader.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
        await reader.send('Page.reload'); await reader.wait('#recovery-form');
        assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true, 'Recovery must work from the offline cached shell');
        assert.equal(await reader.evaluate('document.querySelector("#recovery-form input").value'), display);
        assert.match(await reader.text(), /Welcome back\./);
        assert.doesNotMatch(await reader.evaluate('document.querySelector("#main").textContent'), /checkpoint|uncertain|training|cue|left open|pick up/i);
        for (const entered of edits) {
          await reader.evaluate(`(() => {
            const input = document.querySelector('#recovery-form input');
            input.value = ${JSON.stringify(entered)};
            input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
          })()`);
        }
        await reader.click('#recovery-form [type=submit]'); await reader.wait('[data-action=pause]');
        const recovered = (await reader.data()).active;
        assert.equal(recovered.state, 'running', 'Continue must resume without a second click');
        assert.equal(recovered.id, before.id);
        assert.ok(Math.abs(recovered.activeMs - expectedMs) < 0.000001);
        if (!edits.length) assert.equal(recovered.activeMs, savedMs, 'The rounded display must never replace untouched milliseconds');
        assert.equal(recovered.uncertain, true);
        assert.equal(recovered.interruptions, Math.max(1, before.interruptions));
        assert.equal(recovered.confidence.suppressed, true);
        assert.equal(recovered.targetSignal.suppressed, true);
        await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
        assert.ok(Math.abs((await reader.data()).sessions.at(-1).activeMs - expectedMs) < 0.000001);
      }
    } finally { await close(reader); }
  });
  await test('recovery retries preserve edits and start fresh after writes and a second interruption', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'vibration'); await reader.click('#setup-form [type=submit]');
      await reader.click('[name=mode][value=train]'); await reader.click('#start-form [type=submit]');
      await reader.advance(600000); await reader.click('[data-action=finish]');
      await reader.click('[value=comfortable]'); await reader.click('#feedback-form .primary'); await reader.wait('#start-form');
      await reader.set('#session-target', '8'); await reader.click('#start-form [type=submit]');
      await reader.advance(119000); await reader.advance(1000); await reader.advance(458038.4);
      const checkpoint = await reader.data();
      assert.equal(checkpoint.active.confidence.attempted, true);
      await reader.send('Page.reload'); await reader.wait('#recovery-form');
      await reader.advance(120000);
      assert.deepEqual(await reader.data(), checkpoint, 'Waiting on recovery must not add reading time');
      await reader.set('#recovery-form input', '8.25');
      await reader.evaluate(`window.recoveryOriginalSet = Storage.prototype.setItem; window.recoveryWrite = 'fail';
        Storage.prototype.setItem = function(key, value) {
          if (key === 'reading-endurance-v1' && recoveryWrite !== 'normal') {
            testClock.advance(15000);
            if (recoveryWrite === 'fail') throw new Error('quota');
            recoveryWrite = 'normal';
          }
          return recoveryOriginalSet.call(this, key, value);
        };`);
      await reader.click('#recovery-form [type=submit]');
      assert.equal(await reader.has('#recovery-form'), true);
      assert.equal(await reader.has('[data-action=pause]'), false);
      assert.deepEqual(await reader.data(), checkpoint, 'A failed resume must retain the recoverable checkpoint');
      await reader.advance(180000);
      await reader.evaluate("recoveryWrite = 'normal'"); await reader.click('[data-action=retry-storage]');
      assert.equal(await reader.evaluate('document.querySelector("#recovery-form input").value'), '8.25', 'Retry must retain the explicit edit');
      assert.deepEqual(await reader.data(), checkpoint, 'Retry must not accept an unsubmitted correction');
      await reader.advance(120000);
      await reader.evaluate("recoveryWrite = 'slow'; window.oldRecoveryForm = document.querySelector('#recovery-form');");
      await reader.click('#recovery-form [type=submit]'); await reader.wait('[data-action=pause]');
      assert.equal((await reader.data()).active.activeMs, 495000, 'Failed attempts, recovery-screen time and successful write time are excluded');
      assert.equal((await reader.data()).active.state, 'running');
      assert.equal(await reader.evaluate('document.querySelector("#notice").textContent'), '', 'Retry instructions must not remain on the reading surface');
      await reader.evaluate('oldRecoveryForm.requestSubmit(); oldRecoveryForm.requestSubmit();');
      await reader.advance(30000);
      assert.equal((await reader.data()).active.activeMs, 525000, 'Repeated recovery cannot reset the live baseline');
      await reader.evaluate('Storage.prototype.setItem = recoveryOriginalSet');
      const { identifier } = await reader.send('Page.addScriptToEvaluateOnNewDocument', { source: 'testClock.shift(3600000)' });
      try { await reader.send('Page.reload'); await reader.wait('#recovery-form'); }
      finally { await reader.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }); }
      await reader.advance(60000);
      assert.equal((await reader.data()).active.activeMs, 525000);
      assert.equal(await reader.evaluate('document.querySelector("#recovery-form input").value'), '8.8');
      await reader.evaluate(`(() => { const button = document.querySelector('#recovery-form [type=submit]'); button.click(); button.click(); })()`);
      await reader.wait('[data-action=pause]'); await reader.advance(90000);
      await reader.evaluate(`(() => { const button = document.querySelector('[data-action=finish]'); button.click(); button.click(); })()`);
      await reader.wait('#feedback-form'); await reader.advance(60000);
      assert.equal((await reader.data()).active.activeMs, 615000, 'Second recovery counts earned time exactly once and Finish freezes it');
      await reader.click('#feedback-form [value=comfortable]');
      await reader.evaluate(`(() => { const button = document.querySelector('#feedback-form .primary'); button.click(); button.click(); })()`);
      await reader.wait('#start-form');
      const saved = await reader.data(); const recovered = saved.sessions.at(-1);
      assert.equal(saved.sessions.length, 2, 'Repeated completion must save the recovered read only once');
      assert.equal(recovered.id, checkpoint.active.id); assert.equal(recovered.activeMs, 615000);
      assert.equal(recovered.uncertain, true); assert.equal(recovered.interruptions, 1);
      assert.equal(recovered.prescribedTarget, 10); assert.equal(recovered.targetMinutes, 8);
      assert.deepEqual(recovered.confidence, { passed: true, attempted: true, suppressed: true });
      assert.deepEqual(recovered.targetSignal, { passed: true, attempted: false, suppressed: true });
      assert.equal(await reader.evaluate('cueCalls.length'), 0, 'Recovery must preserve provenance without replaying cues');
      await reader.click('[name=mode][value=train]'); await reader.click('#start-form [type=submit]');
      await reader.advance(600000); await reader.click('[data-action=finish]');
      await reader.click('[value=comfortable]'); await reader.click('#feedback-form .primary'); await reader.wait('#start-form');
      assert.match(await reader.text(), /Recommended: 10 minutes/, 'Recovery must break the consecutive-success count without changing the recommendation');
    } finally { await close(reader); }
  });
  await test('recovery enforces finite minute bounds even when the rounded suggestion appears in range', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.advance(60000);
      await reader.send('Page.reload'); await reader.wait('#recovery-form');
      const pending = await reader.data();
      for (const value of ['', 'NaN', 'Infinity', '1e309', '-0.001', '10080.0001']) {
        await reader.set('#recovery-form input', value); await reader.click('#recovery-form [type=submit]');
        await reader.evaluate(`document.querySelector('#recovery-form').dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));`);
        assert.equal(await reader.has('#recovery-form'), true);
        assert.equal(await reader.evaluate('document.querySelector("#recovery-form input").validity.valid'), false);
        assert.deepEqual(await reader.data(), pending, 'Invalid input must not replace the checkpoint');
      }
      await reader.set('#recovery-form input', '0'); await reader.click('#recovery-form [type=submit]');
      assert.equal((await reader.data()).active.activeMs, 0);
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
      await reader.click('#start-form [type=submit]'); await reader.advance(604802400);
      await reader.send('Page.reload'); await reader.wait('#recovery-form');
      assert.equal(await reader.evaluate('document.querySelector("#recovery-form input").value'), '10080.0');
      const oversized = await reader.data();
      await reader.click('#recovery-form [type=submit]');
      assert.deepEqual(await reader.data(), oversized, 'Display rounding must not silently accept an out-of-range source');
      assert.equal(await reader.evaluate('document.querySelector("#recovery-form input").validity.customError'), true);
      await reader.set('#recovery-form input', '10080.0'); await reader.click('#recovery-form [type=submit]');
      assert.equal((await reader.data()).active.activeMs, 604800000, 'Explicitly entering the upper boundary is valid');
    } finally { await close(reader); }
  });
  await test('recovery discard confirms once, restores focus on cancel and remains recoverable after failed writes', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.advance(30000);
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
      await reader.click('#start-form [type=submit]'); await reader.advance(60000);
      await reader.send('Page.reload'); await reader.wait('#recovery-form');
      const pending = await reader.data();
      await reader.click('[data-action=discard]'); await reader.wait('#confirm-form');
      assert.match(await reader.evaluate('document.querySelector("#dialog").textContent'), /reading time for this session will be deleted.*other saved reads will stay/s);
      assert.equal(await reader.evaluate('document.activeElement.textContent'), 'Cancel');
      await reader.press('Escape');
      await until(() => reader.evaluate('document.activeElement.matches("[data-action=discard]")'), 'cancel restores discard focus');
      assert.deepEqual(await reader.data(), pending);
      await reader.click('[data-action=discard]'); await reader.click('[data-action=close-dialog]');
      assert.deepEqual(await reader.data(), pending);
      await reader.click('[data-action=discard]');
      await reader.evaluate(`window.discardOriginalSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key === 'reading-endurance-v1') throw new Error('quota');
          return discardOriginalSet.call(this, key, value);
        };`);
      await reader.click('#confirm-form [type=submit]');
      assert.deepEqual(await reader.data(), pending);
      assert.equal(await reader.evaluate('document.querySelector("#dialog").open'), true);
      assert.equal(await reader.evaluate('document.querySelector("#dialog-storage-error").hidden'), false);
      await reader.evaluate('Storage.prototype.setItem = discardOriginalSet');
      await reader.click('#dialog [data-action=retry-storage]');
      assert.deepEqual(await reader.data(), pending);
      await reader.evaluate(`(() => { const button = document.querySelector('#confirm-form [type=submit]'); button.click(); button.click(); })()`);
      await reader.wait('#start-form');
      const saved = await reader.data();
      assert.equal(saved.active, null); assert.deepEqual(saved.sessions, pending.sessions);
      assert.equal(await reader.evaluate('document.querySelector("#dialog").open'), false);
    } finally { await close(reader); }
  });
  await test('recovery reflows at enlarged phone sizes and supports labeled decimal keyboard editing', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.advance(578038.4);
      await reader.send('Page.reload'); await reader.wait('#recovery-form');
      const { nodes } = await reader.send('Accessibility.getFullAXTree');
      assert.ok(nodes.some(node => node.role?.value === 'spinbutton' && node.name?.value === 'Minutes read'));
      assert.equal(await reader.evaluate('document.querySelector("#recovery-form input").inputMode'), 'decimal');
      for (const [width, height, scale, name] of [[320, 568, 100, 'portrait'], [320, 568, 200, 'enlarged'], [568, 320, 200, 'landscape'], [1280, 800, 200, 'desktop'], [320, 280, 200, 'keyboard-height']]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        await reader.evaluate(`document.documentElement.style.fontSize = '${scale}%'`);
        assert.equal(await reader.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, name);
        await reader.evaluate('document.querySelector("#main").focus()');
        for (const selector of ['#recovery-form input', '#recovery-form [type=submit]', '[data-action=discard]']) {
          await reader.press('Tab');
          assert.equal(await reader.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`), true, 'Recovery focus order is minutes, Continue, discard');
          assert.ok(await reader.evaluate('getComputedStyle(document.activeElement).outlineWidth !== "0px"'), 'Keyboard focus must remain visible');
          assert.ok(await reader.evaluate('document.activeElement.getBoundingClientRect().height >= 48'), 'Recovery controls retain touch target size');
        }
        const { cssContentSize } = await reader.send('Page.getLayoutMetrics');
        const shot = await reader.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 } });
        await writeFile(join(screenshots, `recovery-${name}.png`), Buffer.from(shot.data, 'base64'));
      }
      await reader.click('#recovery-form input');
      await reader.evaluate('document.querySelector("#recovery-form input").select()');
      await reader.send('Input.insertText', { text: '9.6' });
      await reader.press('Enter'); await reader.wait('[data-action=pause]');
      assert.equal((await reader.data()).active.activeMs, 576000, 'Typing the displayed suggestion explicitly must use the typed value');
    } finally { await close(reader); }
  });
  await test('preview and timed vibration cues request longer brief pulses', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'vibration'); await reader.click('#setup-form summary');
      await reader.click('[data-action=preview]');
      assert.equal(await reader.data(), null, 'Preview must not start or persist a read');
      await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
      await reader.click('input[name=mode][value=train]'); await reader.set('#session-target', '3');
      await reader.click('#target-cue');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.advance(119000); await reader.advance(1000);
      await reader.advance(59000); await reader.advance(1000);
      const expected = [200, 200, [200, 100, 200]];
      assert.deepEqual(await reader.evaluate('cueCalls'), expected,
        'Preview and confidence use one 200 ms pulse; target uses two with a 100 ms gap');
      assert.equal((await reader.data()).active.state, 'running', 'Reaching the target must not stop reading');
      await reader.advance(1000);
      assert.deepEqual(await reader.evaluate('cueCalls'), expected, 'Longer pulses must not introduce recurring cues');
      assert.equal(await reader.evaluate('audioCalls.contexts'), 0, 'Vibration must not substitute sound');
    } finally { await close(reader); }
  });
  await test('combined reading cue requests both channels in preview and at both deadlines', async () => {
    const reader = await page(await context());
    try {
      await reader.wait('#setup-form');
      assert.equal(await reader.evaluate('document.querySelector("#setup-cue option[value=both]:enabled").text'), 'Sound and vibration');
      await reader.set('#setup-cue', 'both');
      await reader.evaluate('document.querySelector("#setup-form").requestSubmit()');
      await reader.wait('#start-form');
      assert.equal((await reader.data()).settings.cue, 'both');
      await reader.evaluate('document.querySelector(\'input[name=mode][value=train]\').click()');
      await reader.set('#session-target', '3');
      await reader.evaluate('document.querySelector("#target-cue").click()');
      assert.equal(await reader.evaluate('navigator.userActivation.hasBeenActive'), false);
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      assert.equal((await reader.data()).active.cue, 'both');
      assert.deepEqual(await reader.evaluate('[cueCalls, audioCalls.tones]'), [[], 0], 'Selecting or starting must not emit a cue');
      await reader.advance(119000); await reader.advance(1000);
      assert.deepEqual(await reader.evaluate('[cueCalls, audioCalls.tones]'), [[200], 1]);
      await reader.click('[data-action=pause]'); await reader.click('[data-action=resume]'); await reader.wait('[data-action=pause]');
      await reader.advance(59000); await reader.advance(1000);
      assert.deepEqual(await reader.evaluate('[cueCalls, audioCalls.tones]'), [[200, [200, 100, 200]], 3]);
      await reader.advance(1000);
      assert.deepEqual(await reader.evaluate('[cueCalls, audioCalls.tones]'), [[200, [200, 100, 200]], 3], 'Neither cue repeats');
      assert.equal(await reader.evaluate('audioActivation.every(Boolean)'), true, 'Sound prepares in a user gesture');
      const { active } = await reader.data();
      assert.equal(active.confidence.attempted, true); assert.equal(active.targetSignal.attempted, true);
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]');
      await reader.click('[data-view=settings]');
      await reader.set('#settings-cue', 'off'); await reader.set('#settings-cue', 'both');
      assert.equal((await reader.data()).settings.cue, 'both', 'Settings must auto-save the combined cue');
      await reader.send('Page.reload'); await reader.wait('#start-form'); await reader.click('[data-view=settings]');
      assert.equal(await reader.evaluate('document.querySelector("#settings-cue").selectedOptions[0].text'), 'Sound and vibration');
      assert.equal((await reader.data()).sessions[0].cue, 'both');
      await tabTo(reader, '#settings-cue');
      assert.ok(await reader.evaluate('document.activeElement.matches(":focus-visible")'));
      for (const [width, height] of [[320, 640], [844, 390], [1280, 900]]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        assert.ok(await reader.evaluate('document.documentElement.scrollWidth <= innerWidth && document.activeElement.getBoundingClientRect().height >= 48'));
      }
      await reader.click('#cue-form [data-action=preview]');
      await until(() => reader.evaluate('audioCalls.tones === 1'), 'combined preview tone');
      assert.deepEqual(await reader.evaluate('cueCalls'), [200]);
      assert.equal((await reader.data()).active, null, 'Preview never starts a read');
    } finally { await close(reader); }
  });
  await test('combined cues still use vibration when sound cannot start', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'both');
      await reader.evaluate(`Object.defineProperty(AudioContext.prototype, 'state', { get: () => 'suspended' });
        AudioContext.prototype.resume = () => Promise.reject(new Error('Sound unavailable'));`);
      await reader.click('#setup-form summary');
      await reader.click('[data-action=preview]');
      await until(() => reader.evaluate('cueCalls.length === 1'), 'vibration preview when audio fails');
      assert.match(await reader.text(), /Sound could not be enabled/);
      await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      const started = await reader.data();
      assert.equal(started.settings.cue, 'both');
      assert.equal(started.active.cue, 'vibration');
      await reader.advance(119000); await reader.advance(1000);
      assert.deepEqual(await reader.evaluate('[cueCalls, audioCalls.tones]'), [[200, 200], 0]);
    } finally { await close(reader); }
  });
  await test('Progress preserves localized history without per-record formatter setup', async () => {
    const fixture = JSON.parse(await readFile(join(root, 'tests/fixtures/reading-endurance-v1.json'), 'utf8'));
    const data = { ...fixture, active: null, targetChanges: [], nextOrder: 101,
      settings: { ...fixture.settings, cue: 'off' },
      sessions: Array.from({ length: 100 }, (_, i) => {
        const session = structuredClone(fixture.sessions[i % fixture.sessions.length]);
        const finishedAt = 1700000000000 + i * 86400000;
        return { ...session, id: `localized-${i}`, order: i + 1,
          startedAt: finishedAt - (session.finishedAt - session.startedAt), finishedAt };
      }) };
    for (const [locale, timezoneId] of [['en-US', 'America/New_York'], ['de-DE', 'Europe/Berlin']]) {
      const reader = await page(await context());
      try {
        await reader.send('Emulation.setLocaleOverride', { locale });
        await reader.send('Emulation.setTimezoneOverride', { timezoneId });
        await reader.send('Page.addScriptToEvaluateOnNewDocument', { source: `
          window.formatSetups = 0;
          for (const name of ['NumberFormat', 'DateTimeFormat']) {
            Intl[name] = new Proxy(Intl[name], { construct(target, args) {
              formatSetups++; return Reflect.construct(target, args);
            } });
          }
          // Locale-string calls perform setup too, even though their internal
          // Intl construction does not go through the JavaScript constructors.
          for (const type of [Date, Number]) {
            const original = type.prototype.toLocaleString;
            type.prototype.toLocaleString = function(...args) {
              formatSetups++; return original.apply(this, args);
            };
          }` });
        await reader.evaluate(`localStorage.setItem('reading-endurance-v1', ${JSON.stringify(JSON.stringify(data))})`);
        await reader.send('Page.reload'); await reader.wait('#start-form');
        for (const zone of [timezoneId, 'UTC']) {
          await reader.send('Emulation.setTimezoneOverride', { timezoneId: zone });
          const expected = await reader.evaluate(`Object.fromEntries(JSON.parse(localStorage.getItem('reading-endurance-v1')).sessions.map(s =>
            [s.order, { duration: (s.activeMs / 60000).toLocaleString(undefined, { maximumFractionDigits: 1 }),
              timestamp: new Date(s.finishedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) }]))`);
          await reader.evaluate('formatSetups = 0');
          await reader.click('[data-view=progress]');
          const setups = await reader.evaluate('formatSetups');
          const rows = await reader.evaluate(`[...document.querySelectorAll('.history li')].map(row => ({
            order: Number(row.dataset.order),
            title: row.querySelector('.record-title strong').textContent,
            timestamp: row.querySelector('.record-title span').textContent,
            edit: row.querySelector('[data-action=edit]').getAttribute('aria-label'),
            remove: row.querySelector('[data-action=delete]').getAttribute('aria-label')
          }))`);
          assert.ok(rows.length > 0);
          for (const row of rows) {
            assert.ok(row.title.startsWith(`${expected[row.order].duration} min`), locale);
            assert.equal(row.timestamp, expected[row.order].timestamp, locale);
            assert.ok(row.edit.includes(row.title) && row.edit.includes(row.timestamp), 'Edit must retain the localized read identity');
            assert.ok(row.remove.includes(row.title) && row.remove.includes(row.timestamp), 'Delete must retain the localized read identity');
          }
          assert.ok(setups <= 8, `Progress must reuse locale formatters instead of setting them up per record (${setups} setups)`);
        }
      } finally { await close(reader); }
    }
  });
  await test('Settings auto-save committed changes without losing focus or creating duplicate target events', async () => {
    const reader = await page(await context(), false, origin, 'fake');
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('[data-view=settings]'); await tabTo(reader, '#settings-cue');
      await reader.set('#settings-cue', 'vibration');
      assert.equal((await reader.data()).settings.cue, 'vibration', 'Changing the cue must persist without Save');
      assert.equal(await reader.evaluate('document.activeElement.id'), 'settings-cue');
      await reader.click('#keep-screen-awake');
      assert.equal((await reader.data()).settings.keepScreenAwake, true);
      assert.equal(await reader.evaluate('document.activeElement.id'), 'keep-screen-awake');
      assert.deepEqual(await reader.evaluate('wakeRequests'), [], 'Saving the preference must not wake an idle screen');
      await reader.click('#target-form input');
      await reader.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
      await reader.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
      await reader.send('Input.insertText', { text: '20' });
      assert.equal((await reader.data()).targetChanges.length, 0, 'Typing must not save intermediate targets');
      await reader.press('Enter');
      const saved = await reader.data();
      assert.equal(saved.targetChanges.length, 1, 'Enter and change must not duplicate the manual event');
      assert.equal(saved.targetChanges[0].target, 20);
      assert.equal(saved.targetChanges[0].order, 1); assert.equal(saved.nextOrder, 2);
      assert.equal(await reader.evaluate('document.activeElement.matches("#target-form input")'), true);
      assert.match(await reader.text(), /Current recommendation: 20 minutes/);
      await reader.set('#target-form input', '20');
      assert.deepEqual(await reader.data(), saved, 'An unchanged target must not reset training success counts');
      for (const invalid of ['', '1', '61', '2.5']) {
        await reader.set('#target-form input', invalid);
        assert.deepEqual(await reader.data(), saved, 'Invalid targets must leave accepted data unchanged');
        assert.equal(await reader.evaluate('document.querySelector("#target-form input").getAttribute("aria-invalid")'), 'true');
        assert.match(await reader.text(), /whole number from 2 to 60/);
      }
      await reader.set('#settings-cue', 'off');
      assert.equal((await reader.data()).settings.cue, 'off', 'An invalid target must not block valid preference changes');
      assert.equal((await reader.data()).targetChanges.length, 1);
      await reader.set('#settings-cue', 'vibration');
      await reader.click('#target-form input');
      await reader.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
      await reader.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
      await reader.send('Input.insertText', { text: '30' });
      assert.equal((await reader.data()).targetChanges.length, 1);
      await reader.press('Tab');
      assert.equal((await reader.data()).targetChanges.length, 2, 'Leaving the field must commit a valid target');
      assert.equal((await reader.data()).targetChanges[1].target, 30);
      assert.equal(await reader.evaluate('document.querySelector("#target-form input").hasAttribute("aria-invalid")'), false);
      assert.equal(await reader.has('#cue-form [type=submit], #screen-form [type=submit], #target-form [type=submit]'), false);
      for (const [width, height] of [[390,844], [844,390], [320,640], [1280,900]]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        await reader.evaluate('scrollTo(0, 0)');
        assert.equal(await reader.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Settings must reflow without horizontal scrolling');
        assert.ok(await reader.evaluate('document.querySelector("#settings-cue").getBoundingClientRect().height >= 48'));
        const { cssContentSize } = await reader.send('Page.getLayoutMetrics');
        const shot = await reader.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 } });
        await writeFile(join(screenshots, `settings-${width}x${height}.png`), Buffer.from(shot.data, 'base64'));
      }
      await reader.evaluate('navigator.serviceWorker.ready'); await reader.send('Page.reload'); await reader.wait('#start-form');
      assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true);
      await reader.send('Network.enable');
      await reader.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
      await reader.send('Page.reload'); await reader.wait('#start-form'); await reader.click('[data-view=settings]');
      assert.equal(await reader.evaluate('document.querySelector("#settings-cue").value'), 'vibration');
      assert.equal(await reader.evaluate('document.querySelector("#keep-screen-awake").checked'), true);
      assert.equal(await reader.evaluate('document.querySelector("#target-form input").value'), '30');
      await reader.evaluate('testClock.shift(-86400000)');
      await reader.click('#target-form input');
      await reader.set('#target-form input', '45');
      assert.match(await reader.text(), /Current recommendation: 30 minutes/, 'Replay must retain chronological target ordering');
      await reader.press('Enter'); await reader.set('#target-form input', '45');
      assert.equal((await reader.data()).targetChanges.length, 3, 'A saved edit must not duplicate when replay differs from it');
    } finally { await close(reader); }
  });
  await test('Settings write failures preserve drafts and Retry storage saves them', async () => {
    const reader = await page(await context(), false, origin, 'fake');
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('[data-view=settings]');
      const accepted = await reader.data();
      await reader.evaluate(`window.originalSet = Storage.prototype.setItem; Storage.prototype.setItem = function(key, value) {
        if (key === 'reading-endurance-v1') throw new Error('quota');
        return originalSet.call(this, key, value);
      };`);
      await reader.set('#settings-cue', 'sound'); await reader.click('#keep-screen-awake');
      await reader.set('#target-form input', '20');
      assert.deepEqual(await reader.data(), accepted);
      assert.equal(await reader.evaluate('document.querySelector("#settings-cue").value'), 'sound');
      assert.equal(await reader.evaluate('document.querySelector("#keep-screen-awake").checked'), true);
      assert.equal(await reader.evaluate('document.querySelector("#target-form input").value'), '20');
      assert.match(await reader.text(), /Current recommendation: 10 minutes/);
      assert.match(await reader.evaluate('document.querySelector("#storage-error").textContent'), /Retry storage.*settings/);
      assert.equal(await reader.evaluate('audioCalls.contexts'), 0, 'Choosing sound must not play or preview automatically');
      await reader.evaluate('Storage.prototype.setItem = originalSet');
      await reader.click('[data-action=retry-storage]');
      const saved = await reader.data();
      assert.equal(saved.settings.cue, 'sound'); assert.equal(saved.settings.keepScreenAwake, true);
      assert.equal(saved.targetChanges.length, 1); assert.equal(saved.targetChanges[0].target, 20);
      assert.match(await reader.evaluate('document.querySelector("#notice").textContent'), /Settings saved/);
      assert.equal(await reader.evaluate('document.querySelector("#storage-error").hidden'), true);
      await reader.click('[data-view=read]'); assert.match(await reader.text(), /Recommended: 20 minutes/);
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      assert.equal((await reader.data()).active.cue, 'sound');
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]');
      await reader.click('[data-view=settings]');
      await reader.evaluate(`Storage.prototype.setItem = function(key, value) {
        if (key === 'reading-endurance-v1') throw new Error('quota');
        return originalSet.call(this, key, value);
      };`);
      await reader.click('#keep-screen-awake'); await reader.set('#target-form input', '30');
      await reader.evaluate('Storage.prototype.setItem = originalSet');
      await reader.set('#settings-cue', 'vibration');
      assert.equal((await reader.data()).settings.keepScreenAwake, false, 'A later successful change must save earlier pending settings too');
      assert.equal((await reader.data()).targetChanges.at(-1).target, 30);
      assert.equal(await reader.evaluate('document.querySelector("#storage-error").hidden'), true);
      const beforeClear = await reader.data();
      await reader.click('[data-action=clear]');
      await reader.evaluate(`window.failedWrites = 0; Storage.prototype.setItem = function(key, value) {
        if (key === 'reading-endurance-v1') { failedWrites++; throw new Error('quota'); }
        return originalSet.call(this, key, value);
      };`);
      await reader.click('#confirm-form [type=submit]'); await reader.press('Escape');
      const failedBeforeRetry = await reader.evaluate('failedWrites');
      await reader.click('[data-action=retry-storage]');
      assert.equal(await reader.evaluate('failedWrites'), failedBeforeRetry + 1, 'Retry must test storage even when settings are unchanged');
      assert.deepEqual(await reader.data(), beforeClear, 'Retry must not repeat a canceled destructive action');
      await reader.evaluate('Storage.prototype.setItem = originalSet'); await reader.click('[data-action=retry-storage]');
      assert.equal(await reader.evaluate('document.querySelector("#storage-error").hidden'), true);
    } finally { await close(reader); }
  });
  await test('changing the auto-saved cue cancels a pending sound preview', async () => {
    const reader = await page(await context(), true);
    try {
      await reader.set('#setup-cue', 'sound'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]');
      await reader.click('[data-view=settings]');
      const before = await reader.evaluate('audioCalls.tones');
      await reader.evaluate(`const originalResume = AudioContext.prototype.resume;
        AudioContext.prototype.resume = function() {
          return originalResume.call(this).then(() => new Promise(resolve => { window.releasePreviewAudio = resolve; }));
        };`);
      await reader.click('[data-action=preview]');
      await until(() => reader.evaluate('typeof releasePreviewAudio === "function"'), 'native audio resumes while preview remains pending');
      await reader.set('#settings-cue', 'off');
      await reader.evaluate('releasePreviewAudio(); new Promise(resolve => setTimeout(resolve, 0))');
      assert.equal(await reader.evaluate('audioCalls.tones'), before, 'A changed cue must cancel the old pending preview');
      assert.equal((await reader.data()).settings.cue, 'off');
      assert.equal((await reader.data()).active, null, 'Preview must never start a read');
    } finally { await close(reader); }
  });
  await test('screen wake preference persists and follows running, paused and visible reading', async () => {
    const reader = await page(await context(), false, origin, 'fake');
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      assert.deepEqual(await reader.evaluate('wakeRequests'), [], 'Default reads must let the screen sleep normally');
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]');
      await reader.click('[data-view=settings]'); await reader.wait('#screen-form');
      assert.equal(await reader.evaluate('document.querySelector("#keep-screen-awake").checked'), false);
      for (const [width, height] of [[390,844], [844,390], [320,300], [1280,900]]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        assert.equal(await reader.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
        assert.ok(await reader.evaluate('document.querySelector("#keep-screen-awake").closest("label").getBoundingClientRect().height >= 44'));
      }
      await tabTo(reader, '#keep-screen-awake');
      assert.equal(await reader.evaluate('document.activeElement.matches(":focus-visible")'), true);
      const ax = await reader.send('Accessibility.getFullAXTree');
      assert.ok(ax.nodes.some(node => node.role?.value === 'checkbox' && node.name?.value === 'Keep screen awake while reading'));
      await reader.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
      await reader.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
      assert.equal((await reader.data()).settings.keepScreenAwake, true);
      assert.deepEqual(await reader.evaluate('wakeRequests'), [], 'Enabling the setting must not wake an idle screen');
      await reader.send('Page.reload'); await reader.wait('#start-form');
      await reader.click('[data-view=settings]');
      assert.equal(await reader.evaluate('document.querySelector("#keep-screen-awake").checked'), true);
      await reader.click('[data-view=read]'); await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await until(() => reader.evaluate('wakeSentinels.length === 1'), 'Start requests a screen lock');
      assert.deepEqual(await reader.evaluate('wakeRequests'), ['screen']);
      assert.match(await reader.evaluate('document.querySelector("#screen-wake-status").textContent'), /Screen staying awake/);
      await reader.advance(5000);
      await reader.click('[data-action=pause]');
      assert.equal(await reader.evaluate('wakeSentinels[0].released'), true);
      await reader.click('[data-action=resume]');
      await until(() => reader.evaluate('wakeSentinels.length === 2'), 'Resume requests a new screen lock');
      await reader.evaluate('testVisible(false)');
      assert.equal(await reader.evaluate('wakeSentinels[1].released'), true);
      await reader.advance(1000);
      assert.equal(await reader.evaluate('wakeRequests.length'), 2, 'Hidden reads must not request locks');
      await reader.evaluate('testVisible(true)');
      await until(() => reader.evaluate('wakeSentinels.length === 3'), 'Returning to the foreground reacquires');
      await reader.evaluate('wakeSentinels[2].release()');
      assert.match(await reader.evaluate('document.querySelector("#screen-wake-status").textContent'), /Screen may sleep/);
      await reader.advance(1000);
      assert.equal(await reader.evaluate('wakeRequests.length'), 3, 'A browser release must not cause a retry loop');
      await reader.click('[data-action=pause]'); await reader.click('[data-action=resume]');
      await until(() => reader.evaluate('wakeSentinels.length === 4'), 'A later Resume may request again');
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      assert.equal(await reader.evaluate('wakeSentinels[3].released'), true);
      assert.equal((await reader.data()).active.activeMs, 7000, 'Wake locks must not change active-time arithmetic');
      await reader.click('#feedback-form [name=skip]'); await reader.click('[data-view=settings]');
      await reader.click('#keep-screen-awake');
      await reader.click('[data-view=read]'); await reader.click('#start-form [type=submit]');
      assert.equal(await reader.evaluate('wakeRequests.length'), 4, 'Turning the preference off must stop subsequent requests');
    } finally { await close(reader); }
  });
  await test('timer-warning renders do not retry a device-released screen lock', async () => {
    const reader = await page(await context(), false, origin, 'fake');
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('[data-view=settings]'); await reader.click('#keep-screen-awake');
      await reader.click('[data-view=read]'); await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.evaluate('wakeSentinels[0].release()');
      await reader.evaluate('testClock.shift(60000)'); await reader.advance(5000);
      await until(() => reader.evaluate('document.querySelector("#main").textContent.includes("Duration needs confirmation")'), 'timer warning redraw');
      assert.equal(await reader.evaluate('wakeRequests.length'), 1, 'A timer warning must respect the device release');
      assert.match(await reader.evaluate('document.querySelector("#screen-wake-status").textContent'), /Screen may sleep/);
    } finally { await close(reader); }
  });
  await test('pending screen locks cannot survive pause, Finish, backgrounding or recovery', async () => {
    const reader = await page(await context(), false, origin, 'fake');
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('[data-view=settings]'); await reader.click('#keep-screen-awake');
      await reader.click('[data-view=read]'); await reader.evaluate('wakeResult = "pending"');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await until(() => reader.evaluate('wakePending.length === 1'), 'screen request is pending');
      await reader.click('[data-action=pause]'); await reader.evaluate('wakeResult = "granted"'); await reader.click('[data-action=resume]');
      await reader.evaluate('wakePending.shift()(); Promise.resolve()');
      await until(() => reader.evaluate('wakeSentinels[0].released'), 'stale grant is released');
      assert.equal(await reader.evaluate('wakeSentinels[1].released'), false, 'A stale grant must not release the newer lock');
      await reader.click('[data-action=pause]'); await reader.evaluate('wakeResult = "pending"'); await reader.click('[data-action=resume]');
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      await reader.evaluate('wakePending.shift()(); Promise.resolve()');
      assert.equal(await reader.evaluate('wakeSentinels[2].released'), true, 'A grant after Finish must release immediately');
      await reader.click('#feedback-form [name=skip]'); await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.evaluate('testVisible(false); wakePending.shift()(); Promise.resolve()');
      assert.equal(await reader.evaluate('wakeSentinels[3].released'), true, 'A hidden grant must be released');
      await reader.evaluate('wakeResult = "granted"; testVisible(true)');
      assert.equal(await reader.evaluate('wakeSentinels[4].released'), false);
      await reader.evaluate('document.dispatchEvent(new Event("freeze"))');
      assert.equal(await reader.evaluate('wakeSentinels[4].released'), true);
      await reader.evaluate('document.dispatchEvent(new Event("resume"))');
      assert.equal(await reader.evaluate('wakeSentinels[5].released'), false);
      await reader.send('Page.reload'); await reader.wait('#recovery-form');
      assert.deepEqual(await reader.evaluate('wakeRequests'), [], 'Recovery must not acquire before Continue reading');
      await reader.click('#recovery-form [type=submit]');
      await reader.wait('[data-action=pause]');
      assert.equal(await reader.evaluate('wakeSentinels[0].released'), false);
      await reader.evaluate(`(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key === 'reading-endurance-v1') throw new Error('quota');
          return original.call(this, key, value);
        };
      })()`); await reader.advance(5000);
      await reader.wait('[data-action=resume]');
      assert.equal(await reader.evaluate('wakeSentinels[0].released'), true, 'A write failure pauses reading and releases the screen');
    } finally { await close(reader); }
  });
  await test('unsupported or rejected screen wake requests leave timing and saving usable', async () => {
    for (const mode of ['unsupported', 'denied', 'throw']) {
      const reader = await page(await context(), false, origin, mode === 'unsupported' ? mode : 'fake');
      try {
        await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]'); await reader.click('[data-view=settings]');
        if (mode === 'unsupported') {
          assert.equal(await reader.evaluate('document.querySelector("#keep-screen-awake").disabled'), true);
          assert.match(await reader.text(), /unavailable in this browser/);
          // An imported preference can be on in a browser without the API.
          await reader.evaluate('const d = JSON.parse(localStorage.getItem("reading-endurance-v1")); d.settings.keepScreenAwake = true; localStorage.setItem("reading-endurance-v1",JSON.stringify(d))');
          await reader.send('Page.reload'); await reader.wait('#start-form');
        } else {
          await reader.click('#keep-screen-awake'); await reader.click('[data-view=read]');
          await reader.evaluate(`wakeResult = ${JSON.stringify(mode)}`);
        }
        await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
        const status = await reader.evaluate('document.querySelector("#screen-wake-status").textContent');
        assert.match(status, mode === 'unsupported' ? /unavailable/ : /Screen may sleep/);
        assert.equal(await reader.evaluate('document.querySelector("#screen-wake-status").getAttribute("role")'), 'status');
        await reader.advance(30000); await reader.advance(5000);
        assert.equal(await reader.evaluate('wakeRequests.length'), mode === 'unsupported' ? 0 : 1, 'Unavailable locks must not retry on each checkpoint');
        await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
        const saved = (await reader.data()).sessions.at(-1);
        assert.equal(saved.activeMs, 35000); assert.equal(saved.interruptions, 0); assert.equal(saved.uncertain, false);
      } finally { await close(reader); }
    }
  });
  await test('portrait layout and keyboard focus', async () => {
    assert.equal(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    const shot = await p.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(screenshots, 'read-portrait.png'), Buffer.from(shot.data, 'base64'));
    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    assert.notEqual(await p.evaluate('document.activeElement.tagName'), 'BODY');
    const accessibility = await p.send('Accessibility.getFullAXTree');
    const buttons = accessibility.nodes.filter(n => n.role?.value === 'button' && !n.ignored);
    assert.ok(buttons.length >= 4);
    assert.ok(buttons.every(n => n.name?.value), 'Every visible button has an accessible name');
    await p.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    assert.equal(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    const desktop = await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    await writeFile(join(screenshots, 'read-desktop.png'), Buffer.from(desktop.data, 'base64'));
    await p.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
    assert.equal(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  });
  await test('the first read and short reading controls are reachable without scrolling', async () => {
    const reader = await page(await context());
    const setup = '#setup-form [type=submit]';
    const start = '#start-form [type=submit]';
    const buttonInView = selector => reader.evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(selector)});
      const { x, y, width, height, bottom } = button.getBoundingClientRect();
      return { scroll: scrollY, top: y, height, bottom, viewport: visualViewport.height,
        hit: button.contains(document.elementFromPoint(x + width / 2, y + height / 2)) };
    })()`);
    const checkButton = async (selector, name, minHeight = 48) => {
      const bounds = await buttonInView(selector);
      assert.ok(bounds.scroll === 0 && bounds.top >= 0 && bounds.height >= minHeight && bounds.bottom <= bounds.viewport && bounds.hit,
        `${name} must be usable at the top of the page: ${JSON.stringify(bounds)}`);
    };
    try {
      await reader.wait('#setup-form');
      await checkButton(setup, 'Setup action');
      assert.match(await reader.text(), /Keep this page visible and the screen unlocked for cues/);
      assert.equal(await reader.evaluate('document.querySelector("#setup-form [name=initialTarget]").selectedOptions[0].textContent'), '10 minutes (default)');
      await tabTo(reader, setup); await reader.press('Tab');
      assert.equal(await reader.evaluate('document.activeElement.matches("#setup-form summary:focus-visible")'), true);
      await reader.press('Enter'); await reader.wait('#setup-form [data-action=preview]');
      assert.equal(await reader.data(), null, 'Opening optional help does not save setup or start a read');
      await reader.press('Enter'); await tabTo(reader, setup); await reader.press('Enter'); await reader.wait('#start-form');
      await checkButton(start, 'Start reading');
      assert.match(await reader.text(), /Keep this page visible and the screen unlocked for cues/);
      await reader.click('input[name=mode][value=train]');
      await reader.evaluate('scrollTo(0, 0)');
      await checkButton(start, 'Start reading in Train');
      assert.equal(await reader.evaluate('document.querySelector("#session-target").value'), '10');
      await reader.click('#start-form summary');
      assert.match(await reader.text(), /The timer keeps going until you choose to finish/);
      await reader.click('input[name=mode][value=start]');
      await reader.click(start); await reader.wait('#timer');
      for (const [width, height] of [[320, 280], [568, 320]]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
        await reader.evaluate('scrollTo(0, 0)');
        await checkButton('[data-action=finish]', `Finish at ${width}×${height}`, 64);
        await checkButton('[data-action=pause]', `Pause at ${width}×${height}`, 64);
      }
    } finally { await close(reader); }
  });
  await test('navigation labels remain clickable at 320px with 200% text', async () => {
    await p.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
    await p.send('Page.setFontSizes', { fontSizes: { standard: 32 } });
    try {
      assert.equal(await p.evaluate('getComputedStyle(document.body).fontSize'), '32px');
      for (const view of ['progress', 'settings', 'read']) {
        const point = await p.evaluate(`(() => {
          const button = document.querySelector('[data-view=${view}]');
          button.scrollIntoView({block:'center',behavior:'instant'});
          const text = button.firstChild;
          const range = document.createRange();
          range.setStart(text, text.length - 1); range.setEnd(text, text.length);
          const rect = range.getBoundingClientRect();
          return {x:rect.x + rect.width / 2, y:rect.y + rect.height / 2};
        })()`);
        await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
        await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
        assert.equal(await p.evaluate('document.querySelector("nav [aria-current]").dataset.view'), view,
          `Clicking the ${view} label must select its own view`);
      }
      const shot = await p.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(screenshots, 'navigation-large-text.png'), Buffer.from(shot.data, 'base64'));
    } finally {
      await p.send('Page.setFontSizes', { fontSizes: { standard: 16 } });
      await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    }
  });
  await test('enlarged text reflows setup, reading controls, feedback and progress', async () => {
    const large = await page(await context());
    await large.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
    const fits = async () => {
      const overflow = await large.evaluate(`(() => {
        const width = document.documentElement.clientWidth;
        const failures = [];
        if (document.documentElement.scrollWidth > width + 1) failures.push('page');
        for (const e of document.querySelectorAll('.brand span, #main h1, #main h2, #timer, .metric strong, .metric span, #main button')) {
          if (!e.getClientRects().length) continue;
          const range = document.createRange(); range.selectNodeContents(e);
          const r = range.getBoundingClientRect();
          const bounds = e.closest('.metric')?.getBoundingClientRect();
          if (r.left < -1 || r.right > width + 1 || (bounds && (r.left < bounds.left || r.right > bounds.right))) failures.push(e.textContent.trim());
        }
        if (document.querySelector('.skip').getBoundingClientRect().bottom > 0) failures.push('unfocused skip link');
        return failures;
      })()`);
      assert.deepEqual(overflow, [], 'Text and controls must fit the viewport and their metric cards');
    };
    try {
      for (const font of [24, 32]) {
        await large.send('Page.setFontSizes', { fontSizes: { standard: font } });
        await fits();
      }
      await large.evaluate('document.querySelector(".skip").focus()');
      assert.equal(await large.evaluate('document.querySelector(".skip").getBoundingClientRect().top >= 0'), true);
      await large.evaluate('document.querySelector("#main").focus()');
      await large.set('#setup-cue', 'off');
      await large.click('#setup-form [type=submit]'); await large.wait('#start-form'); await fits();
      await large.click('input[name=mode][value=train]'); await fits();
      await large.click('input[name=mode][value=start]');
      await large.click('#start-form [type=submit]'); await large.wait('#timer'); await fits();
      await large.advance(121000);
      await large.click('[data-action=pause]'); await large.wait('[data-action=resume]'); await fits();
      await large.click('[data-action=resume]'); await large.wait('[data-action=pause]'); await fits();
      await large.click('[data-action=finish]'); await large.wait('#feedback-form'); await fits();
      await large.click('input[value=comfortable]'); await large.click('#feedback-form .primary'); await large.wait('#start-form');
      await large.click('[data-view=progress]'); await fits();
      const shot = await large.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(screenshots, 'progress-large-text.png'), Buffer.from(shot.data, 'base64'));
      await large.click('[data-view=settings]'); await fits();
    } finally { await close(large); }
  });
  await test('pause and resume retain visible controls and keyboard focus in a short viewport', async () => {
    const small = await page(await context());
    try {
      await small.set('#setup-cue', 'off'); await small.click('#setup-form [type=submit]'); await small.wait('#start-form');
      await small.click('#start-form [type=submit]'); await small.wait('#timer'); await small.advance(30000);
      await small.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 280, deviceScaleFactor: 1, mobile: true });
      await small.send('Page.setFontSizes', { fontSizes: { standard: 32 } });
      await small.evaluate('document.querySelector("[data-action=pause]").scrollIntoView({block:"center"})');
      const scroll = await small.evaluate('scrollY');
      assert.ok(scroll > 0, 'The controls must initially require scrolling');
      await small.click('[data-action=pause]'); await small.wait('[data-action=resume]');
      assert.ok(Math.abs(await small.evaluate('scrollY') - scroll) <= 1, 'Pause must preserve the reading viewport');
      assert.equal(await small.evaluate('document.activeElement.dataset.action'), 'resume');
      assert.equal(await small.evaluate('document.querySelector("[data-action=resume]").getBoundingClientRect().bottom <= visualViewport.height'), true);
      const paused = await small.data();
      await small.advance(60000);
      assert.deepEqual(await small.data(), paused, 'Paused callbacks must leave the durable checkpoint unchanged');
      await small.send('Page.bringToFront');
      await small.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
      await small.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await small.wait('[data-action=pause]');
      assert.ok(Math.abs(await small.evaluate('scrollY') - scroll) <= 1, 'Resume must preserve the reading viewport');
      assert.equal(await small.evaluate('document.activeElement.dataset.action'), 'pause');
      await small.advance(15000); await small.click('[data-action=finish]'); await small.wait('#feedback-form');
      assert.equal(await small.evaluate('scrollY'), 0, 'Finish still navigates to the feedback screen');
      assert.equal((await small.data()).active.activeMs, 45000, 'Paused time must remain excluded');
    } finally { await close(small); }
  });
  await test('failed visibility and freeze checkpoints show the paused reading controls', async () => {
    for (const event of ['visibilitychange', 'freeze']) {
      const reader = await page(await context());
      try {
        await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
        await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(30000);
        await tabTo(reader, '[data-action=pause]');
        const before = await reader.data();
        await reader.evaluate(`window.originalSet = Storage.prototype.setItem;
          Storage.prototype.setItem = function(key, value) {
            if (key === 'reading-endurance-v1') throw new Error('quota');
            return originalSet.call(this, key, value);
          };`);
        await reader.evaluate(event === 'visibilitychange' ? 'testVisible(false)' : 'document.dispatchEvent(new Event("freeze"))');
        await reader.wait('#storage-error');
        assert.equal(await reader.has('[data-action=pause]'), false, event + ' must remove the stale Pause control');
        assert.equal(await reader.evaluate('document.querySelector("[data-action=resume]").disabled'), true);
        assert.equal(await reader.evaluate('document.activeElement.dataset.action'), 'finish');
        await reader.advance(300000); await reader.evaluate('testVisible(true)');
        assert.deepEqual(await reader.data(), before, 'A failed checkpoint must leave the durable state alone');
        await reader.evaluate('Storage.prototype.setItem = originalSet'); await reader.click('[data-action=retry-storage]');
        const retried = await reader.data();
        assert.equal(retried.active.state, 'paused');
        assert.equal(retried.active.activeMs, 30000);
        assert.equal(retried.active.interruptions, 1);
        await reader.click('[data-action=resume]'); await reader.wait('[data-action=pause]');
        await reader.advance(1000); await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
        assert.equal((await reader.data()).active.activeMs, 31000, 'Only time before the failure and after Resume may count');
      } finally { await close(reader); }
    }
  });
  await test('timer warnings retain keyboard controls and announce uncertainty once', async () => {
    for (const [failure, action, width, height] of [
      [false, 'finish', 320, 300], [false, 'pause', 844, 390], [false, 'skip', 390, 844],
      [true, 'finish', 320, 300], [true, 'pause', 1280, 900]
    ]) {
      const reader = await page(await context());
      try {
        await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
        await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(1000);
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        await reader.send('Page.bringToFront');
        const selector = action === 'skip' ? '.skip' : `[data-action=${action}]`;
        await tabTo(reader, selector);
        await reader.evaluate(`window.statusMessages = [];
          new MutationObserver(() => { const text = document.querySelector('#notice').textContent; if (text) statusMessages.push(text); })
            .observe(document.querySelector('#notice'), { childList: true });`);
        if (failure) {
          await reader.evaluate(`window.originalSet = Storage.prototype.setItem; Storage.prototype.setItem = function(key, value) {
            if (key === 'reading-endurance-v1') throw new Error('quota'); return originalSet.call(this, key, value);
          };`);
          await reader.advance(5000);
        } else {
          await reader.evaluate('testClock.shift(60000)'); await reader.advance(1000);
          assert.equal((await reader.data()).active.uncertain, true);
        }
        const expected = failure ? '[data-action=finish]' : selector;
        assert.equal(await reader.evaluate(`document.activeElement.matches(${JSON.stringify(expected)})`), true,
          `${failure ? 'Checkpoint failure' : 'Clock uncertainty'} must retain an available control when ${action} was focused`);
        assert.equal(await reader.evaluate('document.activeElement.matches(":focus-visible")'), true);
        const bounds = await reader.evaluate(`(() => { const r = document.activeElement.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: visualViewport.height, scroll: scrollY }; })()`);
        assert.ok(bounds.top >= 0 && bounds.bottom <= bounds.height,
          `The restored ${action} control must be visible after ${failure ? 'storage failure' : 'clock uncertainty'}: ${JSON.stringify(bounds)}`);
        assert.equal(await reader.evaluate('document.querySelector("#timer").getAttribute("aria-live")'), 'off');
        if (!failure) {
          assert.match(await reader.evaluate('document.querySelector("#notice").textContent'), /duration.*confirm|confirm.*duration/i);
          const { nodes } = await reader.send('Accessibility.getFullAXTree');
          assert.ok(nodes.some(n => !n.ignored && n.role?.value === 'status' && n.properties?.some(property => property.name === 'live' && property.value.value === 'polite')));
          await reader.advance(1000);
          assert.equal(await reader.evaluate('statusMessages.length'), 1, 'Further timer ticks must not repeat the uncertainty message');
        } else {
          assert.equal(await reader.evaluate('document.querySelector("[data-action=resume]").disabled'), true);
        }
        if (action === 'skip') continue;
        const shot = await reader.send('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(screenshots, `reading-${failure ? 'storage' : 'clock'}-${action}.png`), Buffer.from(shot.data, 'base64'));
        await reader.press('Enter');
        if (!failure && action === 'pause') {
          await reader.wait('[data-action=resume]');
          assert.equal(await reader.evaluate('document.activeElement.dataset.action'), 'resume');
          await tabTo(reader, '[data-action=finish]'); await reader.press('Enter');
        }
        await reader.wait('#feedback-form');
        assert.equal(await reader.evaluate('document.activeElement.id'), 'main');
        if (failure) {
          await reader.evaluate('Storage.prototype.setItem = originalSet');
          await reader.click('#feedback-form [name=skip]');
          assert.equal((await reader.data()).sessions[0].activeMs, 6000);
          assert.equal((await reader.data()).sessions[0].interruptions, 1);
        }
      } finally { await close(reader); }
    }
  });
  await test('reported safe areas protect reading content, the skip link and dialogs', async () => {
    const inset = await page(await context());
    const setArea = async (width, height, insets) => {
      await inset.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
      await inset.send('Emulation.setSafeAreaInsetsOverride', { insets });
    };
    const inside = async (selector, insets, vertical = true) => {
      const rect = await inset.evaluate(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`);
      const viewport = await inset.evaluate('({width:document.documentElement.clientWidth,height:visualViewport.height})');
      assert.ok(rect.left >= insets.left && rect.right <= viewport.width - insets.right + 1, `${selector} must stay inside horizontal safe bounds`);
      if (vertical) assert.ok(rect.top >= insets.top && rect.bottom <= viewport.height - insets.bottom + 1, `${selector} must stay inside vertical safe bounds`);
    };
    const portrait = { top: 40, right: 0, bottom: 24, left: 0 };
    const landscape = { top: 0, right: 0, bottom: 24, left: 48 };
    try {
      await setArea(390, 844, portrait);
      await inside('.brand', portrait);
      await inset.evaluate('document.querySelector(".skip").focus()'); await inside('.skip', portrait);
      await inset.evaluate('document.querySelector("#main").focus()');
      await inset.set('#setup-cue', 'off'); await inset.click('#setup-form [type=submit]'); await inset.wait('#start-form');
      await setArea(640, 360, landscape); await inset.evaluate('scrollTo(0,0)');
      await inside('#main h1', landscape);
      await inset.click('#start-form [type=submit]'); await inset.wait('#timer');
      await inside('.reading-controls', landscape, false);
      const rotated = { ...landscape, right: 48, left: 0 };
      await setArea(640, 360, rotated); await inside('.reading-controls', rotated, false);
      await inset.advance(30000); await inset.click('[data-action=finish]'); await inset.wait('#feedback-form');
      await inset.click('#feedback-form [name=skip]'); await inset.wait('#start-form');
      await inset.click('[data-view=settings]'); await inset.click('[data-action=clear]'); await inset.wait('#confirm-form');
      await inside('dialog[open]', rotated);
      await setArea(320, 300, portrait);
      await inside('dialog[open]', portrait);
      await inset.click('[data-action=close-dialog]');
      assert.equal((await inset.data()).sessions.length, 1, 'Cancelling must retain the saved read');
    } finally { await close(inset); }
  });
  await test('an unused invalid Train field cannot block Two-minute start', async () => {
    await p.click('input[name=mode][value=train]'); await p.set('#session-target', '');
    await p.click('input[name=mode][value=start]');
    assert.equal(await p.evaluate('document.querySelector("#start-form").checkValidity()'), true);
  });
  await test('a Train target override survives navigation until the read starts', async () => {
    const reader = await page(await context());
    try {
      await reader.wait('#setup-form'); await reader.set('#setup-cue', 'off');
      await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
      await reader.click('input[name=mode][value=train]');
      const target = () => reader.evaluate('document.querySelector("#session-target").value');
      assert.equal(await target(), '10');
      await reader.click('#session-target');
      await reader.evaluate('document.activeElement.select()');
      await reader.send('Input.insertText', { text: '23' });
      await reader.click('[data-view=settings]'); await reader.wait('#target-form');
      assert.equal(await reader.evaluate('document.querySelector("#target-form input").value'), '10');
      assert.deepEqual((await reader.data()).targetChanges, [], 'A per-read override must not change the recommendation');
      await reader.click('[data-view=read]'); await reader.wait('#session-target');
      assert.equal(await target(), '23', 'Returning from Settings must preserve the chosen target');
      await reader.click('[data-view=settings]'); await reader.set('#target-form input', '30');
      await reader.click('[data-view=read]'); await reader.wait('#session-target');
      assert.match(await reader.text(), /Recommended: 30 minutes/);
      assert.equal(await target(), '23', 'A new recommendation must not overwrite a prepared read');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      const { active } = await reader.data();
      assert.equal(active.targetMinutes, 23);
      assert.equal(active.prescribedTarget, 30);
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      await reader.click('#feedback-form [name=skip]'); await reader.wait('#session-target');
      assert.equal(await target(), '30', 'The next read must start from the recommendation');
      await reader.set('#session-target', '61');
      await reader.click('[data-view=settings]'); await reader.set('#target-form input', '35');
      await reader.click('[data-view=read]'); await reader.wait('#session-target');
      assert.equal(await target(), '35', 'An invalid draft must not override the recommendation');
    } finally { await close(reader); }
  });
  await test('per-read cue choices survive navigation and yield to the global Off setting', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'vibration'); await reader.click('#setup-form [type=submit]');
      await reader.wait('#start-form'); await reader.click('input[name=mode][value=train]');
      await reader.set('#session-target', '3');
      const choices = () => reader.evaluate(`[
        document.querySelector('#confidence')?.checked ?? null,
        document.querySelector('#target-cue').checked,
        document.querySelector('#target-cue').disabled
      ]`);
      await reader.click('#confidence'); await reader.click('#target-cue');
      for (const view of ['progress', 'settings']) {
        await reader.click(`[data-view=${view}]`); await reader.click('[data-view=read]');
        assert.deepEqual(await choices(), [false, true, false], `Keep both choices when returning from ${view}`);
      }
      await reader.click('[data-view=settings]'); await reader.set('#settings-cue', 'off');
      await reader.click('[data-view=read]');
      assert.deepEqual(await choices(), [null, false, true], 'Off makes both per-read cues unavailable');
      await reader.click('[data-view=settings]'); await reader.set('#settings-cue', 'vibration');
      await reader.click('[data-view=read]');
      assert.deepEqual(await choices(), [false, true, false], 'Re-enabling cues restores choices for this prepared read');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.advance(119000); await reader.advance(1000);
      assert.deepEqual(await reader.evaluate('cueCalls'), [], 'The reader opted out of confidence');
      await reader.advance(59000); await reader.advance(1000);
      assert.deepEqual(await reader.evaluate('cueCalls'), [[200, 100, 200]], 'The reader opted into the target cue');
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
      assert.deepEqual(await choices(), [true, false, false], 'A new read starts with the original cue defaults');

      await reader.set('#session-target', '3'); await reader.click('#target-cue');
      await reader.set('#session-target', '2');
      assert.deepEqual(await choices(), [true, false, true], 'Confidence still takes precedence at two minutes');
      await reader.set('#session-target', '3'); await reader.click('#target-cue');
      await reader.click('[data-view=settings]'); await reader.set('#settings-cue', 'off');
      await reader.click('[data-view=read]');
      await reader.evaluate('cueCalls.length = 0');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.advance(119000); await reader.advance(1000);
      await reader.advance(59000); await reader.advance(1000);
      const { active } = await reader.data();
      assert.equal(active.cue, 'off');
      assert.equal(active.confidence.passed, true); assert.equal(active.targetSignal.passed, true);
      assert.deepEqual(await reader.evaluate('[cueCalls, audioCalls.tones]'), [[], 0], 'Off prevents requests at both deadlines');
    } finally { await close(reader); }
  });
  await test('two-minute start continues, cues once, freezes at Finish and saves neutrally', async () => {
    const reader = await page(await context());
    try {
      await reader.wait('#setup-form'); await reader.set('#setup-cue', 'vibration');
      await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      assert.equal(await reader.evaluate('document.querySelector("#navigation").hidden'), true);
      await reader.advance(119000);
      assert.equal(await reader.evaluate('cueCalls.length'), 0, 'No cue before two active minutes');
      await reader.advance(1000);
      assert.equal(await reader.evaluate('cueCalls.length'), 1, 'The read requests one confidence cue');
      assert.equal((await reader.data()).active.state, 'running');
      await reader.advance(5000);
      assert.equal(await reader.evaluate('cueCalls.length'), 1, 'Continuing must not repeat the cue');
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      const frozen = (await reader.data()).active.activeMs;
      await reader.advance(120000);
      assert.equal((await reader.data()).active.activeMs, frozen);
      await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
      const { sessions } = await reader.data();
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].outcome, null);
      assert.equal(sessions[0].activeMs, 125000);
    } finally { await close(reader); }
  });
  await test('Finish shows whole seconds and reports a milestone at its actual deadline', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      for (const [mode, duration, heading, milestone, reached] of [
        ['start', 119999.5, '1 min 59 sec of reading.', /Your two-minute starting commitment is met/, false],
        ['start', 120000, '2 min 0 sec of reading.', /Your two-minute starting commitment is met/, true],
        ['train', 599999.5, '9 min 59 sec of reading.', /Your chosen target is reached/, false],
        ['train', 600000, '10 min 0 sec of reading.', /Your chosen target is reached/, true],
      ]) {
        await reader.click(`input[name=mode][value=${mode}]`);
        await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(duration);
        await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
        assert.equal(await reader.evaluate('document.querySelector("#main h1").textContent'), heading);
        assert.equal(milestone.test(await reader.text()), reached);
        await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
        assert.equal((await reader.data()).sessions.at(-1).activeMs, duration);
      }
    } finally { await close(reader); }
  });
  await test('independent Train journey reaches targets, advances recommendations and replays edits/deletion', async () => {
    const reader = await page(await context());
    try {
      await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
      // This journey creates its own unrated read instead of inheriting another test's history.
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(125000);
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
      for (let i = 0; i < 2; i++) {
        await reader.click('input[name=mode][value=train]'); await reader.set('#session-target', '2');
        assert.equal(await reader.evaluate('document.querySelector("#target-cue").disabled'), true);
        await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
        await reader.advance(119000); await reader.advance(1000);
        assert.equal((await reader.data()).active.state, 'running');
        assert.equal((await reader.data()).active.targetSignal.attempted, false);
        await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
        await reader.click('input[value=comfortable]'); await reader.click('#feedback-form .primary'); await reader.wait('#start-form');
      }
      assert.match(await reader.text(), /Recommended: 4 minutes/);
      const trains = (await reader.data()).sessions.filter(s => s.mode === 'train');
      assert.equal(trains.length, 2);
      assert.equal(trains[0].prescribedTarget, 10);
      assert.equal(trains[0].targetMinutes, 2);
      await reader.click('[data-view=progress]');
      assert.equal(await reader.evaluate('document.querySelector(".metric strong").textContent'), '4 min');
      assert.match(await reader.text(), /0 of 3 completed reads/);
      assert.doesNotMatch(await reader.text(), /0%/);
      await reader.click('.history [data-action=edit]');
      await reader.click('#edit-form input[value=challenging]'); await reader.click('#edit-form .primary');
      assert.equal(await reader.evaluate('document.querySelector(".metric strong").textContent'), '2 min');
      await reader.click('.history [data-action=delete]'); await reader.click('#confirm-form [type=submit]');
      assert.equal((await reader.data()).sessions.length, 2);
      const shot = await reader.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      await writeFile(join(screenshots, 'progress-portrait.png'), Buffer.from(shot.data, 'base64'));
    } finally { await close(reader); }
  });
  await test('Progress loads bounded history with full totals, stable order, focus and editing', async () => {
    const reader = await page(await context());
    try {
      await reader.send('Emulation.setLocaleOverride', { locale: 'en-US' });
      await reader.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
      await reader.evaluate('testClock.shift(Date.parse("2026-01-07T12:00:00Z") - Date.now())');
      const fixture = JSON.parse(await readFile(join(root, 'tests/fixtures/reading-endurance-v1.json'), 'utf8'));
      const chronological = Array.from({ length: 65 }, (_, i) => {
        const session = structuredClone(fixture.sessions[i % fixture.sessions.length]);
        const finishedAt = Date.parse('2026-01-05T12:00:00Z') + i * 1800000;
        return { ...session, id: i === 25 ? 'history-25"<&' : `history-${i}`, order: i + 1,
          activeMs: i === 0 ? 3600000 : session.activeMs,
          startedAt: finishedAt - (i === 0 ? 3600000 : session.finishedAt - session.startedAt), finishedAt };
      });
      // Two immediate untargeted reads share a timestamp; saved order breaks the tie.
      for (const i of [30, 31]) Object.assign(chronological[i], {
        mode: 'free', activeMs: 0, startedAt: chronological[30].finishedAt, finishedAt: chronological[30].finishedAt,
        prescribedTarget: null, targetMinutes: null, cue: 'off', confidenceEnabled: false, targetCue: false,
        confidence: { passed: false, attempted: false, suppressed: false },
        targetSignal: { passed: false, attempted: false, suppressed: false }, outcome: null, engagedMinutes: null
      });
      // Recent Train reads leave the recommendation unchanged; older feedback must still drive it.
      for (const session of chronological.slice(-30)) {
        if (session.mode === 'train') { session.outcome = 'external'; session.engagedMinutes = null; }
      }
      const data = { ...fixture, active: null, targetChanges: [], nextOrder: 66,
        settings: { ...fixture.settings, cue: 'off', keepScreenAwake: false }, sessions: [...chronological].reverse() };
      const expectedOrders = chronological.map(s => s.order).reverse();
      const totalMs = chronological.reduce((sum, s) => sum + s.activeMs, 0);
      await reader.evaluate(`localStorage.setItem('reading-endurance-v1', ${JSON.stringify(JSON.stringify(data))})`);
      await reader.send('Page.reload'); await reader.wait('#start-form');
      await reader.click('[data-view=progress]');
      const orders = () => reader.evaluate(`[...document.querySelectorAll('.history > li')].map(row => Number(row.dataset.order))`);
      assert.deepEqual(await orders(), expectedOrders.slice(0, 30), 'Initial history must be limited to the latest 30, newest first');
      assert.equal(await reader.evaluate('document.querySelectorAll(".chart > li").length'), 30);
      const expectedMinutes = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(totalMs / 60000);
      const metrics = await reader.evaluate('[...document.querySelectorAll(".metric")].map(e => e.innerText)');
      assert.ok(metrics[0].startsWith('7 min'));
      assert.ok(metrics[1].startsWith(`${expectedMinutes} min`) && metrics[1].includes('65 reads this week'));
      assert.ok(metrics[2].startsWith('60 min'), 'The oldest, initially hidden engaged record must still count');
      assert.ok(metrics[3].startsWith('20 min'));
      const eligible = chronological.filter(s => s.activeMs >= 120000);
      assert.ok((await reader.text()).includes(`${eligible.filter(s => s.activeMs >= 720000).length} of ${eligible.length} completed reads`), 'Continuation must include hidden reads');
      assert.equal(await reader.evaluate('document.querySelector("#history-status").getAttribute("role")'), 'status');
      for (const [width, height] of [[320,300], [844,390], [1280,900], [390,844]]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        await reader.evaluate(`document.documentElement.style.fontSize = ${JSON.stringify(width === 320 ? '200%' : '')}`);
        assert.equal(await reader.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
        assert.ok(await reader.evaluate('document.querySelector("[data-action=earlier-reads]").getBoundingClientRect().height >= 44'));
        if (width === 390 || width === 844) {
          await reader.evaluate('document.querySelector("[data-action=earlier-reads]").scrollIntoView({block:"center"})');
          const shot = await reader.send('Page.captureScreenshot', { format: 'png' });
          await writeFile(join(screenshots, `history-load-${width}.png`), Buffer.from(shot.data, 'base64'));
        }
      }
      const ax = await reader.send('Accessibility.getFullAXTree');
      assert.ok(ax.nodes.some(node => !node.ignored && node.role?.value === 'button' && node.name?.value === 'Show earlier reads'));
      await reader.click('.history > li:first-child summary');
      await reader.send('Page.bringToFront');
      await reader.evaluate('document.querySelector(".history").lastElementChild.querySelector("[data-action=delete]").focus()');
      await reader.press('Tab');
      assert.equal(await reader.evaluate('document.activeElement.dataset.action'), 'earlier-reads');
      assert.equal(await reader.evaluate('document.activeElement.matches(":focus-visible")'), true);
      const scroll = await reader.evaluate('({x:scrollX,y:scrollY})');
      await reader.press('Enter');
      assert.deepEqual(await orders(), expectedOrders.slice(0, 60), 'Loading must append exactly the next batch, including timestamp ties');
      assert.equal(await reader.evaluate('Number(document.activeElement.dataset.order)'), expectedOrders[30]);
      assert.equal(await reader.evaluate('document.activeElement.matches(":focus-visible")'), true);
      assert.deepEqual(await reader.evaluate('({x:scrollX,y:scrollY})'), scroll, 'Loading must retain the reading position');
      assert.equal(await reader.evaluate('document.querySelector(".history > li:first-child details").open'), true, 'Existing row state must survive loading');
      assert.match(await reader.evaluate('document.querySelector("#history-status").textContent'), /Showing 60 of 65/);
      assert.deepEqual(await reader.data(), data, 'Loading history must not change saved data');
      assert.deepEqual(await reader.evaluate('[...document.querySelectorAll(".metric")].map(e => e.innerText)'), metrics);
      await reader.press('Tab');
      assert.equal(await reader.evaluate('document.activeElement.tagName'), 'SUMMARY');
      assert.equal(await reader.evaluate('Number(document.activeElement.closest("li").dataset.order)'), expectedOrders[30], 'Keyboard navigation must continue within the first newly loaded read');
      await reader.click('.history li[data-order="7"] [data-action=edit]'); await reader.wait('#edit-form');
      await reader.click('#edit-form [value=comfortable]'); await reader.click('#edit-form [type=submit]');
      assert.deepEqual(await orders(), expectedOrders.slice(0, 60), 'Saving an older read must retain the expanded range');
      assert.equal((await reader.data()).sessions.find(s => s.id === 'history-6').outcome, 'comfortable');
      await reader.click('.history li[data-order="6"] [data-action=delete]'); await reader.click('#confirm-form [type=submit]');
      const remainingOrders = expectedOrders.filter(order => order !== 6);
      assert.deepEqual(await orders(), remainingOrders.slice(0, 60));
      await reader.click('[data-action=earlier-reads]');
      assert.deepEqual(await orders(), remainingOrders, 'The short final batch must expose every remaining saved read exactly once');
      assert.equal(await reader.evaluate('!!document.querySelector("[data-action=earlier-reads]")?.getClientRects().length'), false);
      assert.match(await reader.evaluate('document.querySelector("#history-status").textContent'), /Showing 64 of 64/);
      await reader.click('[data-view=read]'); await reader.click('[data-view=progress]');
      assert.deepEqual(await orders(), remainingOrders.slice(0, 30), 'A new visit starts with a bounded list again');
      const saved = await reader.data();
      for (const count of [30, 0]) {
        const short = { ...saved, sessions: saved.sessions.slice(0, count) };
        await reader.evaluate(`localStorage.setItem('reading-endurance-v1', ${JSON.stringify(JSON.stringify(short))})`);
        await reader.send('Page.reload'); await reader.wait('#start-form'); await reader.click('[data-view=progress]');
        assert.equal((await orders()).length, count);
        assert.equal(await reader.has('[data-action=earlier-reads]'), false, 'A complete or empty list needs no load control');
      }
    } finally { await close(reader); }
  });
  await test('history actions preserve imported IDs across HTML parsing', async () => {
    const reader = await page(await context());
    try {
      await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
      const fixture = JSON.parse(await readFile(join(root, 'tests/fixtures/reading-endurance-v1.json'), 'utf8'));
      const ids = ['read\nid', 'read\rid', 'read\ufffdid', 'read\0id'];
      const sessions = ids.map((id, i) => ({ ...fixture.sessions[0], id, order: i + 1,
        activeMs: (i + 1) * 60000, outcome: 'comfortable', engagedMinutes: null }));
      const data = { ...(await reader.data()), sessions, nextOrder: sessions.length + 1 };
      await reader.click('[data-view=settings]');
      await reader.evaluate(`(() => {
        const input = document.querySelector('#import-file');
        const transfer = new DataTransfer();
        transfer.items.add(new File([${JSON.stringify(JSON.stringify(data))}], 'reading.json'));
        input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await reader.wait('#confirm-form'); await reader.click('#confirm-form [type=submit]'); await reader.wait('#start-form');
      await reader.click('[data-view=progress]');
      for (const i of [3, 1]) {
        const row = '.history li:nth-child(' + (i === 3 ? 1 : 2) + ')';
        const duration = i + 1;
        assert.match(await reader.evaluate('document.querySelector(' + JSON.stringify(row + ' strong') + ').textContent'), new RegExp('^' + duration + ' min'));
        await reader.click(row + ' [data-action=edit]'); await reader.wait('#edit-form');
        assert.match(await reader.evaluate('document.querySelector("#dialog > p").textContent'), new RegExp('^' + duration + ' active minutes'));
        await reader.click('#edit-form [value=challenging]'); await reader.click('#edit-form [type=submit]');
        await until(() => reader.evaluate('document.querySelector("#notice").textContent.startsWith("Feedback updated")'), 'edit save status');
        sessions[i] = { ...sessions[i], outcome: 'challenging' };
        assert.deepEqual((await reader.data()).sessions, sessions, 'Only the selected imported ID may be edited');
        await reader.click(row + ' [data-action=delete]'); await reader.wait('#confirm-form');
        assert.match(await reader.evaluate('document.querySelector("#dialog > p").textContent'), new RegExp('^' + duration + ' min'));
        await reader.click('#confirm-form [type=submit]');
        await until(() => reader.evaluate('document.querySelector("#notice").textContent === "Read deleted."'), 'delete confirmation status');
        sessions.splice(i, 1);
        assert.deepEqual((await reader.data()).sessions, sessions, 'Only the selected imported ID may be deleted');
      }
    } finally { await close(reader); }
  });
  await test('history action names and deletion identify the selected read', async () => {
    const history = await page(await context());
    try {
      await history.set('#setup-cue', 'off'); await history.click('#setup-form [type=submit]');
      for (const [mode, activeMs] of [['start', 60000], ['free', 180000]]) {
        await history.click(`[name=mode][value=${mode}]`); await history.click('#start-form [type=submit]');
        await history.advance(activeMs); await history.click('[data-action=finish]');
        await history.click('#feedback-form [name=skip]'); await history.wait('#start-form');
      }
      const saved = await history.data();
      await history.click('[data-view=progress]');
      const rows = await history.evaluate(`[...document.querySelectorAll('.history li')].map(row => ({
        order: Number(row.dataset.order),
        title: row.querySelector('.record-title strong').textContent,
        timestamp: row.querySelector('.record-title span').textContent
      }))`);
      const { nodes } = await history.send('Accessibility.getFullAXTree');
      const names = nodes.filter(n => !n.ignored && n.role?.value === 'button').map(n => n.name?.value);
      for (const row of rows) {
        for (const action of ['Edit feedback', 'Delete']) {
          assert.ok(names.some(name => name.startsWith(action) && name.includes(row.title) && name.includes(row.timestamp)),
            `${action} must identify the duration, mode and date shown for ${row.title}`);
        }
      }
      const selected = rows[1];
      const deleteSelector = `.history li[data-order="${selected.order}"] [data-action=delete]`;
      await history.send('Page.bringToFront'); await tabTo(history, deleteSelector); await history.press('Enter');
      assert.equal(await history.evaluate('document.activeElement.dataset.action'), 'close-dialog', 'Deletion must still initially focus Cancel');
      const modal = await history.send('Accessibility.getFullAXTree');
      const contextText = modal.nodes.filter(n => !n.ignored && n.role?.value === 'StaticText').map(n => n.name?.value).join(' ');
      assert.ok(contextText.includes(selected.title) && contextText.includes(selected.timestamp), 'The active modal must expose the selected read without relying on inert history');
      for (const [width, height] of [[320, 640], [844, 390], [1280, 900], [390, 844]]) {
        await history.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        assert.equal(await history.evaluate(`(() => { const d = document.querySelector('#dialog'); const r = d.getBoundingClientRect(); return d.scrollWidth <= d.clientWidth && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })()`), true);
      }
      const shot = await history.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(screenshots, 'delete-read-context.png'), Buffer.from(shot.data, 'base64'));
      await history.press('Escape');
      assert.equal(await history.evaluate('Number(document.activeElement.closest("li").dataset.order)'), selected.order);
      assert.deepEqual(await history.data(), saved, 'Cancellation must preserve all records');
      await history.press('Enter'); await history.press('Tab'); await history.press('Enter');
      await until(async () => (await history.data()).sessions.length === 1, 'selected record deletion');
      assert.equal((await history.data()).sessions[0].id, saved.sessions[1].id, 'Confirmation must delete the identified read only');
    } finally { await close(history); }
  });
  await test('pause arithmetic, large landscape controls and finishing while paused', async () => {
    await p.click('[data-view=read]'); await p.click('input[name=mode][value=free]');
    await p.click('#start-form [type=submit]'); await p.wait('#timer'); await p.advance(30000);
    await p.click('[data-action=pause]'); await p.advance(120000);
    assert.equal((await p.data()).active.activeMs, 30000);
    assert.equal((await p.data()).active.interruptions, 1);
    await p.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: true });
    assert.equal(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    assert.equal(await p.evaluate('document.querySelector("[data-action=finish]").getBoundingClientRect().height >= 48'), true);
    const shot = await p.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(screenshots, 'paused-landscape.png'), Buffer.from(shot.data, 'base64'));
    await p.click('[data-action=finish]'); await p.wait('#feedback-form');
    await p.click('input[value=external]'); await p.click('#feedback-form .primary'); await p.wait('#start-form');
    assert.equal((await p.data()).sessions.at(-1).activeMs, 30000);
    await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  });
  await test('multi-tab exclusion and explicit reload recovery never counts crash downtime', async () => {
    await p.click('#start-form [type=submit]'); await p.wait('#timer'); await p.advance(60000);
    const other = await page(contextId);
    assert.match(await other.text(), /Open in another tab/);
    await close(other);
    // Shift only the next document, after the outgoing page can checkpoint its last active minute.
    const { identifier } = await p.send('Page.addScriptToEvaluateOnNewDocument', { source: 'testClock.shift(10800000)' });
    try {
      await p.send('Page.reload'); await p.wait('#recovery-form');
    } finally { await p.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }); }
    assert.equal(await p.evaluate('Date.now() - JSON.parse(localStorage.getItem("reading-endurance-v1")).active.checkpointAt'), 10800000,
      'Recovery must exercise a checkpoint three hours older than the new document');
    assert.equal((await p.data()).active.activeMs, 60000);
    assert.equal(await p.evaluate('document.querySelector("#recovery-form input").value'), '1.0', 'Closed time must not inflate the recovery default');
    await p.set('#recovery-form input', '1.5'); await p.click('#recovery-form [type=submit]');
    await p.wait('[data-action=pause]');
    assert.equal((await p.data()).active.activeMs, 90000);
    assert.equal((await p.data()).active.uncertain, true);
    await p.advance(29000); await p.advance(1000);
    assert.equal(await p.evaluate('cueCalls.length'), 0);
    await p.click('[data-action=finish]'); await p.wait('#feedback-form');
    await p.click('#feedback-form [name=skip]'); await p.wait('#start-form');
    const recovered = (await p.data()).sessions.at(-1);
    assert.equal(recovered.activeMs, 120000);
    assert.equal(recovered.uncertain, true);
    assert.equal(recovered.interruptions, 1);
  });
  await test('installations at different paths share ownership and preserve pending state through handoff', async () => {
    const shared = await context();
    let primary = await page(shared);
    let secondary;
    try {
      await primary.set('#setup-cue', 'off'); await primary.click('#setup-form [type=submit]');
      await primary.click('#start-form [type=submit]'); await primary.wait('#timer'); await primary.advance(60000);
      await primary.click('[data-action=pause]'); await primary.wait('[data-action=resume]');
      const pending = await primary.data();
      secondary = await page(shared, false, origin + SECOND_INSTALLATION_PATH);
      assert.match(await secondary.text(), /Open in another tab/);
      assert.deepEqual(await secondary.data(), pending, 'Both paths must see the same store without creating another read');
      await until(() => secondary.evaluate('navigator.serviceWorker.getRegistration("./").then(r => r?.scope === location.href && r.active?.state === "activated")'), 'second installation worker activates');
      await secondary.send('Page.reload'); await secondary.wait('[data-action=retry-lock]');
      assert.equal(await secondary.evaluate('navigator.serviceWorker.controller?.scriptURL'), new URL('sw.js', origin + SECOND_INSTALLATION_PATH).href);
      await secondary.click('[data-action=retry-lock]');
      assert.match(await secondary.text(), /Open in another tab/);
      assert.deepEqual(await primary.data(), pending, 'A rejected retry must preserve the owner\'s pending read');
      await close(primary); primary = null;
      await until(() => secondary.evaluate('navigator.locks.query().then(locks => locks.held.length === 0)'), 'origin lock is released');
      await secondary.click('[data-action=retry-lock]'); await secondary.wait('#recovery-form');
      assert.deepEqual(await secondary.data(), pending, 'Handoff must load the shared checkpoint unchanged');
      assert.equal(await secondary.evaluate('document.querySelector("#recovery-form input").value'), '1.0');
      await secondary.click('#recovery-form [type=submit]'); await secondary.wait('[data-action=finish]');
      assert.equal((await secondary.data()).active.id, pending.active.id);
      await secondary.click('[data-action=finish]'); await secondary.click('#feedback-form [name=skip]'); await secondary.wait('#start-form');
      const saved = await secondary.data();
      assert.equal(saved.sessions.length, 1);
      assert.equal(saved.sessions[0].id, pending.active.id);
      assert.equal(saved.sessions[0].activeMs, 60000);
      await close(secondary); secondary = null;
      primary = await page(shared); await primary.wait('#start-form');
      assert.deepEqual(await primary.data(), saved, 'The original path must retain the read completed at the other path');
    } finally {
      if (primary) await close(primary);
      if (secondary) await close(secondary);
    }
  });
  await test('a live read catches up after screen-lock sleep, confirms duration and never replays missed cues', async () => {
    const reader = await page(await context());
    try {
      await reader.evaluate('navigator.serviceWorker.ready'); await reader.send('Page.reload'); await reader.wait('#setup-form');
      assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true, 'Exercise the cached app shell');
      await reader.set('#setup-cue', 'vibration'); await reader.click('#setup-form [type=submit]');
      for (const [beforeLock, afterLock] of [[9, 19], [1, 10]]) {
        await reader.click('input[name=mode][value=train]'); await reader.click('#target-cue');
        await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(beforeLock * 60000);
        await reader.evaluate(`testVisible(false); document.dispatchEvent(new Event('freeze'));
          testClock.shift(${(afterLock - beforeLock) * 60000}); document.dispatchEvent(new Event('resume')); testVisible(true);`);
        assert.equal(await reader.evaluate('document.querySelector("#timer").textContent'), `${afterLock}:00`);
        const running = (await reader.data()).active;
        assert.equal(running.activeMs, afterLock * 60000);
        assert.equal(running.state, 'running'); assert.equal(running.uncertain, true);
        assert.equal(running.confidence.passed, true); assert.equal(running.confidence.attempted, false);
        assert.equal(running.targetSignal.passed, true); assert.equal(running.targetSignal.attempted, false);
        await reader.evaluate(`document.dispatchEvent(new Event('resume')); testVisible(true);`);
        assert.equal((await reader.data()).active.activeMs, running.activeMs, 'Repeated resume events must not double-count sleep');
        await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
        assert.doesNotMatch(await reader.text(), /Your chosen target is reached/, 'The estimate must not earn a milestone');
        assert.equal(await reader.evaluate('document.querySelector(".confirmed-duration legend").textContent'), 'Estimated active time');
        assert.equal(await reader.evaluate('document.querySelector("[name=confirmedMinutes]").value'), String(afterLock));
        assert.equal(await reader.evaluate('document.querySelector("[name=confirmedSeconds]").value'), '0');
        await reader.advance(60000);
        assert.equal((await reader.data()).active.activeMs, running.activeMs, 'Finish must freeze the caught-up duration');
        await reader.set('[name=confirmedSeconds]', ''); await reader.click('#feedback-form [name=skip]');
        assert.equal(await reader.has('#feedback-form'), true, 'Ambiguous sleep time still requires confirmation');
        await reader.set('[name=confirmedSeconds]', '0'); await reader.click('input[value=comfortable]');
        const correctedBelowTarget = beforeLock === 1;
        if (correctedBelowTarget) {
          await reader.set('[name=confirmedMinutes]', '5');
          assert.doesNotMatch(await reader.text(), /Your chosen target is reached/);
        }
        await reader.click('#feedback-form .primary'); await reader.wait('#start-form');
        const saved = (await reader.data()).sessions.at(-1);
        assert.equal(saved.activeMs, (correctedBelowTarget ? 5 : afterLock) * 60000);
        assert.equal(saved.uncertain, true); assert.equal(saved.interruptions, 1);
        assert.equal(saved.targetSignal.passed, true, 'The observed deadline remains recorded after a correction');
        const notice = await reader.evaluate('document.querySelector("#notice").textContent');
        assert.equal(notice.includes('Your chosen target is reached.'), !correctedBelowTarget);
        assert.match(await reader.text(), /Recommended: 10 minutes/, 'Uncertain reads must not advance training');
        assert.equal(await reader.evaluate('cueCalls.length'), 0, 'Neither deadline may emit a late cue');
      }
    } finally { await close(reader); }
  });
  await test('hidden deadline does not emit a late cue on return', async () => {
    await p.click('#start-form [type=submit]'); await p.wait('#timer'); await p.advance(119000);
    await p.evaluate('testVisible(false)'); await p.advance(1000); await p.evaluate('testVisible(true)');
    assert.equal(await p.evaluate('cueCalls.length'), 0);
    assert.equal((await p.data()).active.confidence.passed, true);
    assert.equal((await p.data()).active.confidence.attempted, false);
    await p.click('[data-action=finish]'); await p.wait('#feedback-form');
    await p.click('#feedback-form [name=skip]'); await p.wait('#start-form');
  });
  await test('storage failure pauses safely and duplicate save retains one pending read', async () => {
    await p.click('#start-form [type=submit]'); await p.wait('#timer'); await p.advance(10000);
    await p.evaluate('window.originalSet = Storage.prototype.setItem; Storage.prototype.setItem = function() { throw new Error("quota"); };');
    await p.click('[data-action=pause]');
    assert.match(await p.text(), /Changes are not saved/);
    await p.evaluate('Storage.prototype.setItem = originalSet'); await p.click('[data-action=retry-storage]');
    await p.click('[data-action=finish]'); await p.wait('#feedback-form');
    const pending = await p.data();
    const before = pending.sessions.length;
    await p.evaluate('Storage.prototype.setItem = function() { throw new Error("quota"); };');
    await p.click('#feedback-form [name=skip]');
    assert.deepEqual(await p.data(), pending, 'A failed Save must retain the complete pending model');
    assert.equal(await p.has('#feedback-form'), true);
    await p.evaluate('Storage.prototype.setItem = originalSet');
    await p.evaluate('const saveButton = document.querySelector("#feedback-form [name=skip]"); saveButton.click(); saveButton.click();');
    await p.wait('#start-form'); assert.equal((await p.data()).sessions.length, before + 1);
  });
  await test('a failed Finish freezes the read until Retry saves pending feedback', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(30000);
      const checkpoint = await reader.data();
      const finishAt = await reader.evaluate(`window.originalSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key === 'reading-endurance-v1') throw new Error('quota');
          return originalSet.call(this, key, value);
        };
        testClock.advance(1000);
        Date.now()`);
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      await reader.wait('#storage-error');
      assert.deepEqual(await reader.data(), checkpoint, 'A failed Finish must leave the previous checkpoint intact');
      await reader.advance(60000);
      await reader.evaluate('Storage.prototype.setItem = originalSet'); await reader.click('[data-action=retry-storage]');
      const pending = await reader.data();
      assert.deepEqual(pending.sessions, checkpoint.sessions);
      assert.equal(pending.active.id, checkpoint.active.id);
      assert.equal(pending.active.state, 'awaiting-feedback');
      assert.equal(pending.active.activeMs, 31000, 'Retry must preserve time as of Finish');
      assert.equal(pending.active.finishedAt, finishAt);
      await reader.send('Page.reload'); await reader.wait('#feedback-form');
      assert.deepEqual(await reader.data(), pending, 'Retry must make the finished read recoverable without correction');
      await reader.evaluate('const save = document.querySelector("#feedback-form [name=skip]"); save.click(); save.click()');
      await reader.wait('#start-form');
      const saved = await reader.data();
      assert.equal(saved.active, null);
      assert.deepEqual(saved.sessions.map(({ id, activeMs, finishedAt }) => ({ id, activeMs, finishedAt })),
        [{ id: checkpoint.active.id, activeMs: 31000, finishedAt: finishAt }]);
    } finally { await close(reader); }
  });
  await test('failed feedback save keeps Retry and the original save action visible and focused', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(120000);
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      const pending = await reader.data();
      await reader.send('Page.bringToFront');
      await reader.evaluate(`window.originalSet = Storage.prototype.setItem; Storage.prototype.setItem = function(key, value) {
        if (key === 'reading-endurance-v1') throw new Error('quota');
        return originalSet.call(this, key, value);
      };`);
      await reader.click('#feedback-form [value=lost]'); await reader.set('#feedback-form [name=estimate]', '1.5');
      const retry = '#feedback-form [data-action=retry-storage]';
      const visibleFocus = selector => reader.evaluate(`(() => {
        const control = document.activeElement;
        const r = control.getBoundingClientRect();
        return control.matches(${JSON.stringify(selector)} + ':focus-visible') && getComputedStyle(control).outlineStyle !== 'none' &&
          r.top >= 0 && r.bottom <= visualViewport.height && r.left >= 0 && r.right <= visualViewport.width && r.height >= 44;
      })()`);
      const retained = () => reader.evaluate(`(() => {
        const form = document.querySelector('#feedback-form');
        return [form.querySelector('[name=outcome]:checked').value, form.elements.estimate.value];
      })()`);
      for (const [width, height, save] of [[390, 480, '#feedback-form .primary'], [844, 320, '#feedback-form [name=skip]'],
        [1280, 900, '#feedback-form .primary']]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        await tabTo(reader, save); await reader.press('Enter');
        assert.equal(await reader.evaluate(`(() => {
          const error = document.querySelector('#storage-error');
          const r = error.querySelector('p').getBoundingClientRect();
          return error.closest('#feedback-form') !== null && r.top >= 0 && r.bottom <= visualViewport.height;
        })()`), true, `The failed save message must be visible near Save at ${width}×${height}`);
        assert.equal(await visibleFocus(retry), true, 'A failed save must expose and focus Retry storage');
        if (width === 390) {
          const { nodes } = await reader.send('Accessibility.getFullAXTree');
          assert.ok(nodes.some(node => !node.ignored && node.role?.value === 'alert'));
          assert.ok(nodes.some(node => !node.ignored && node.role?.value === 'button' && node.name?.value === 'Retry storage'));
        }
        await reader.press('Enter');
        assert.equal(await visibleFocus(retry), true, 'A failed retry must retain visible keyboard focus on Retry storage');
        assert.deepEqual(await reader.data(), pending, 'Neither failed write may change the pending record');
        assert.deepEqual(await retained(), ['lost', '1.5']);
        await reader.evaluate('window.failedSet = Storage.prototype.setItem; Storage.prototype.setItem = originalSet');
        await reader.press('Enter');
        assert.equal(await visibleFocus(save), true, 'A successful retry must return visible focus to the original save action');
        assert.equal(await reader.evaluate('document.querySelector("#storage-error").hidden'), true);
        assert.deepEqual(await reader.data(), pending, 'Retry must leave the read pending until the user submits it again');
        assert.deepEqual(await retained(), ['lost', '1.5']);
        await reader.evaluate('Storage.prototype.setItem = failedSet');
      }
      await reader.evaluate('Storage.prototype.setItem = originalSet');
      await reader.press('Enter'); await reader.wait('#start-form');
      const saved = await reader.data();
      assert.equal(saved.active, null);
      assert.deepEqual(saved.sessions.map(({ id, outcome, engagedMinutes }) => ({ id, outcome, engagedMinutes })),
        [{ id: pending.active.id, outcome: 'lost', engagedMinutes: 1.5 }]);
    } finally { await close(reader); }
  });
  await test('modal storage failures expose recovery and retain unsaved feedback', async () => {
    const editorContext = await context();
    const editor = await page(editorContext);
    const failWrites = () => editor.evaluate(`window.originalSet = Storage.prototype.setItem; Storage.prototype.setItem = function(key, value) {
      if (key === 'reading-endurance-v1') throw new Error('quota');
      return originalSet.call(this, key, value);
    };`);
    const restoreWrites = () => editor.evaluate('Storage.prototype.setItem = originalSet');
    const accessibleRecovery = async () => {
      const { nodes } = await editor.send('Accessibility.getFullAXTree');
      assert.ok(nodes.some(n => !n.ignored && n.role?.value === 'alert'), 'The modal failure must expose an alert');
      assert.ok(nodes.some(n => !n.ignored && n.role?.value === 'button' && n.name?.value === 'Retry storage'), 'Recovery must be accessible while the modal is open');
    };
    try {
      await editor.set('#setup-cue', 'off'); await editor.click('#setup-form [type=submit]');
      await editor.click('#start-form [type=submit]'); await editor.advance(120000);
      await editor.click('[data-action=finish]'); await editor.click('#feedback-form [name=skip]');
      await editor.click('[data-view=progress]'); await editor.click('[data-action=edit]');
      assert.equal(await editor.evaluate('document.querySelector("#dialog-notice").textContent'), '');
      const modalStatus = await statusRegion(editor, '#dialog-notice');
      await editor.click('#edit-form [value=lost]'); await editor.set('#edit-form [name=estimate]', '1.5');
      const saved = await editor.data();
      await failWrites(); await editor.click('#edit-form .primary');
      assert.equal(await editor.evaluate('document.querySelector("#dialog").open'), true);
      assert.deepEqual(await editor.data(), saved, 'A failed edit must leave the saved record unchanged');
      await accessibleRecovery();
      const failureHelp = await editor.evaluate('document.querySelector("#dialog-storage-error").textContent');
      assert.match(failureHelp, /keep this page open/i, 'Failure help must preserve the unsaved form');
      assert.match(failureHelp, /retry storage.*submit.*again/i, 'Recovery must explain that form submission needs a separate retry');
      assert.match(failureHelp, /exports?.*not include.*unsaved form/i, 'Failure help must disclose the export boundary');
      const downloadDirectory = join(profile, 'failed-edit-download');
      await mkdir(downloadDirectory);
      await cdp.send('Browser.setDownloadBehavior', {
        behavior: 'allow', downloadPath: downloadDirectory, browserContextId: editorContext, eventsEnabled: true
      });
      await editor.click('#dialog [data-action=export]');
      const downloaded = join(downloadDirectory, 'reading-endurance-v2.json');
      await until(async () => { try { await readFile(downloaded); return true; } catch { return false; } }, 'failed-edit export download');
      assert.deepEqual(JSON.parse(await readFile(downloaded, 'utf8')), saved, 'Export must contain the existing model, not the unsaved edit');
      assert.equal(await editor.evaluate('document.querySelector("#edit-form [name=outcome]:checked").value'), 'lost');
      assert.equal(await editor.evaluate('document.querySelector("#edit-form [name=estimate]").value'), '1.5');
      await editor.send('Page.bringToFront');
      for (const [width, height] of [[320, 640], [844, 390], [1280, 900], [390, 844]]) {
        await editor.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        await editor.press('Tab'); await tabTo(editor, '#dialog [data-action=retry-storage]');
        assert.equal(await editor.evaluate(`(() => {
          const box = document.querySelector('#dialog'); const rect = document.activeElement.getBoundingClientRect();
          return box.scrollWidth <= box.clientWidth && rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
        })()`), true, `Modal recovery must be visible without horizontal overflow at ${width}×${height}`);
      }
      assert.equal(await editor.evaluate('document.activeElement.matches(":focus-visible")'), true);
      const shot = await editor.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(screenshots, 'dialog-storage-error.png'), Buffer.from(shot.data, 'base64'));
      await restoreWrites(); await editor.press('Enter');
      assert.equal(await editor.evaluate('document.querySelector("#edit-form [name=estimate]").value'), '1.5');
      assert.equal(await editor.evaluate('document.querySelector("#edit-form [name=outcome]:checked").value'), 'lost');
      assert.equal(await editor.evaluate('document.activeElement.dataset.action'), 'close-dialog', 'Retry must leave focus on an available dialog control');
      assert.equal(await statusRegion(editor, '#dialog-notice'), modalStatus);
      assert.match(await editor.evaluate('document.querySelector("#dialog-notice").textContent'), /Local storage is working/);
      await tabTo(editor, '#edit-form .primary'); await editor.press('Enter');
      await until(() => editor.evaluate('!document.querySelector("#dialog").open && document.querySelector("#notice").textContent.startsWith("Feedback updated")'), 'feedback result after closing the dialog');
      assert.equal((await editor.data()).sessions.length, 1);
      assert.equal((await editor.data()).sessions[0].engagedMinutes, 1.5);
      await editor.click('[data-view=settings]'); await editor.click('[data-action=clear]');
      await failWrites(); await editor.click('#confirm-form [type=submit]');
      await accessibleRecovery();
      await editor.press('Escape');
      assert.equal(await editor.evaluate('document.activeElement.dataset.action'), 'clear');
      assert.equal((await editor.data()).sessions.length, 1, 'Failed clearing and cancellation must retain data');
      const afterCancel = await editor.send('Accessibility.getFullAXTree');
      assert.ok(afterCancel.nodes.some(n => !n.ignored && n.role?.value === 'alert'), 'The error must remain accessible after dismissing the modal');
    } finally { await close(editor); }
  });
  await test('skipping invalid feedback is allowed; external reasons and manual target changes hold', async () => {
    await p.click('[data-view=settings]'); await p.set('#target-form input', '20');
    assert.equal((await p.data()).targetChanges.at(-1).target, 20);
    await p.click('[data-view=read]'); await p.click('input[name=mode][value=train]');
    assert.equal(await p.evaluate('document.querySelector("#session-target").value'), '20');
    assert.equal(await p.evaluate('document.querySelector("#target-cue").checked'), false);
    await p.click('#start-form [type=submit]'); await p.wait('#timer'); await p.advance(120000);
    await p.click('[data-action=finish]'); await p.wait('#feedback-form');
    await p.click('input[value=lost]'); await p.set('input[name=estimate]', '999');
    await p.click('#feedback-form [name=skip]'); await p.wait('#start-form');
    assert.equal((await p.data()).sessions.at(-1).outcome, null);
    assert.match(await p.text(), /Recommended: 20 minutes/);
    await p.click('#start-form [type=submit]'); await p.wait('#timer'); await p.advance(60000);
    await p.click('[data-action=finish]'); await p.wait('#feedback-form');
    await p.click('input[value=external]'); await p.click('#feedback-form .primary'); await p.wait('#start-form');
    assert.match(await p.text(), /Recommended: 20 minutes/);
  });
  await test('Lost the thread estimate has a visible boundary, stays constrained, and updates the target', async () => {
    await p.click('#start-form [type=submit]'); await p.wait('#timer'); await p.advance(600000);
    await p.click('[data-action=finish]'); await p.wait('#feedback-form');
    await p.click('input[value=lost]');
    assert.equal(await p.evaluate('document.querySelector("input[name=estimate]").value'), '');
    const colors = await p.evaluate(`(() => {
      const input = document.querySelector('input[name=estimate]');
      let outside = input.parentElement;
      while (getComputedStyle(outside).backgroundColor === 'rgba(0, 0, 0, 0)') outside = outside.parentElement;
      return [getComputedStyle(input).borderTopColor, getComputedStyle(outside).backgroundColor];
    })()`);
    assert.ok(colors.every(color => color.startsWith('rgb(')), 'Contrast check requires opaque sRGB colors');
    const luminance = color => {
      const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map(value => {
        const channel = Number(value) / 255;
        return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
      });
      return .2126 * r + .7152 * g + .0722 * b;
    };
    const [border, background] = colors.map(luminance);
    const ratio = (Math.max(border, background) + .05) / (Math.min(border, background) + .05);
    assert.ok(ratio >= 3, `Estimate border contrast is ${ratio.toFixed(3)}:1; WCAG 1.4.11 requires at least 3:1`);
    const shot = await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    await writeFile(join(screenshots, 'feedback-estimate.png'), Buffer.from(shot.data, 'base64'));
    await p.set('input[name=estimate]', '11');
    await p.click('#feedback-form .primary'); assert.equal(await p.has('#feedback-form'), true);
    await p.set('input[name=estimate]', '7.9'); await p.click('#feedback-form .primary'); await p.wait('#start-form');
    assert.match(await p.text(), /Recommended: 7 minutes/);
    assert.equal((await p.data()).sessions.at(-1).engagedMinutes, 7.9);
  });
  await test('Lost the thread with a blank estimate saves null and reduces the chosen target by two', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('input[name=mode][value=train]'); await reader.click('#start-form [type=submit]');
      await reader.wait('#timer'); await reader.advance(600000);
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      await reader.click('input[value=lost]');
      assert.equal(await reader.evaluate('document.querySelector("input[name=estimate]").value'), '');
      await reader.click('#feedback-form .primary'); await reader.wait('#start-form');
      const saved = await reader.data();
      assert.equal(saved.sessions.length, 1);
      assert.equal(saved.sessions[0].targetMinutes, 10);
      assert.equal(saved.sessions[0].activeMs, 600000);
      assert.equal(saved.sessions[0].outcome, 'lost');
      assert.equal(saved.sessions[0].engagedMinutes, null, 'An omitted estimate must stay distinct from zero');
      assert.match(await reader.text(), /Recommended: 8 minutes/);
    } finally { await close(reader); }
  });
  await test('clock changes require duration confirmation; stale callbacks never cue', async () => {
    await p.click('#start-form [type=submit]'); await p.wait('#timer');
    await p.advance(119000); await p.evaluate('testClock.shift(3600000)'); await p.advance(1000);
    assert.equal((await p.data()).active.uncertain, true);
    assert.equal((await p.data()).active.confidence.attempted, false);
    assert.equal((await p.data()).active.activeMs, 120000);
    await p.click('[data-action=finish]'); await p.wait('#feedback-form');
    await p.set('[name=confirmedMinutes]', ''); await p.click('#feedback-form [name=skip]');
    assert.equal(await p.has('#feedback-form'), true);
    await p.set('[name=confirmedMinutes]', '3'); await p.click('input[value=lost]'); await p.set('input[name=estimate]', '2.9');
    assert.equal(await p.evaluate('document.querySelector("#feedback-form").checkValidity()'), true);
    await p.set('[name=confirmedMinutes]', '1'); await p.set('[name=confirmedSeconds]', '48');
    const pending = await p.data();
    await p.evaluate(`window.correctionOriginalSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === 'reading-endurance-v1') throw new Error('quota');
        return correctionOriginalSet.call(this, key, value);
      };`);
    await p.click('#feedback-form [name=skip]');
    assert.deepEqual(await p.data(), pending, 'A failed corrected Save must preserve the pending duration');
    await p.evaluate('Storage.prototype.setItem = correctionOriginalSet'); await p.click('[data-action=retry-storage]');
    assert.deepEqual(await p.data(), pending, 'Retry storage must not commit an unsaved duration correction');
    assert.equal(await p.evaluate('document.querySelector("[name=confirmedMinutes]").value'), '1');
    assert.equal(await p.evaluate('document.querySelector("[name=confirmedSeconds]").value'), '48');
    await p.click('#feedback-form [name=skip]'); await p.wait('#start-form');
    assert.equal((await p.data()).sessions.at(-1).activeMs, 108000);
    assert.equal((await p.data()).sessions.at(-1).interruptions, 1);
  });
  await test('uncertain duration confirmation shows minutes and seconds and preserves untouched precision', async () => {
    const reader = await page(await context());
    try {
      await reader.evaluate('navigator.serviceWorker.ready');
      await reader.send('Page.reload'); await reader.wait('#setup-form');
      assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true, 'Exercise the cached app shell');
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.advance(577000); await reader.evaluate('testClock.shift(60000)'); await reader.advance(1038.4);
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      const { active } = await reader.data();
      assert.equal(active.uncertain, true);
      assert.equal(active.activeMs, 578038.4);
      await reader.send('Page.reload'); await reader.wait('#feedback-form');
      assert.deepEqual(await reader.evaluate('[...document.querySelectorAll("#feedback-form .panel input")].map(input => input.value)'), ['9', '38']);
      const { nodes } = await reader.send('Accessibility.getFullAXTree');
      for (const label of ['Minutes', 'Seconds']) {
        assert.ok(nodes.some(node => node.role?.value === 'spinbutton' && node.name?.value === label), label);
      }
      for (const [width, height] of [[320, 300], [568, 320], [1280, 900]]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        await reader.evaluate('document.documentElement.style.fontSize = "200%"; document.querySelector("#main").focus()');
        assert.equal(await reader.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
        for (const name of ['confirmedMinutes', 'confirmedSeconds']) {
          await reader.press('Tab');
          assert.equal(await reader.evaluate('document.activeElement.name'), name);
          assert.equal(await reader.evaluate('document.activeElement.inputMode'), 'numeric');
          assert.ok(await reader.evaluate('document.activeElement.getBoundingClientRect().height >= 48'));
          assert.ok(await reader.evaluate('getComputedStyle(document.activeElement).outlineWidth !== "0px"'));
        }
      }
      await reader.evaluate('document.documentElement.style.fontSize = ""');
      await reader.click('#feedback-form [value=lost]');
      // This estimate fits the frozen time but exceeds the whole seconds on display.
      await reader.set('[name=estimate]', '9.63397');
      await reader.click('#feedback-form .primary'); await reader.wait('#start-form');
      const saved = (await reader.data()).sessions[0];
      assert.equal(saved.activeMs, 578038.4);
      assert.equal(saved.engagedMinutes, 9.63397);
      assert.equal(saved.outcome, 'lost');
      assert.equal(saved.uncertain, true);
      assert.equal(saved.interruptions, 1);
    } finally { await close(reader); }
  });
  await test('edited confirmation uses whole seconds and enforces the duration and estimate limits', async () => {
    const reader = await page(await context());
    try {
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.advance(119000); await reader.evaluate('testClock.shift(60000)'); await reader.advance(999.9);
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      assert.deepEqual(await reader.evaluate('[...document.querySelectorAll("#feedback-form .panel input")].map(input => input.value)'), ['1', '59']);
      const pending = await reader.data();
      const valid = () => reader.evaluate('document.querySelector("#feedback-form").checkValidity()');
      for (const [minutes, seconds] of [['', '0'], ['-1', '0'], ['0.5', '0'], ['1', ''], ['1', '-1'], ['1', '0.5'], ['1', '60'], ['10081', '0'], ['10080', '1']]) {
        await reader.set('[name=confirmedMinutes]', minutes); await reader.set('[name=confirmedSeconds]', seconds);
        assert.equal(await valid(), false, `${minutes} min ${seconds} sec`);
        await reader.click('#feedback-form [name=skip]');
        assert.deepEqual(await reader.data(), pending, 'Invalid duration must remain pending even when skipping feedback');
      }
      for (const minutes of ['0', '10080']) {
        await reader.set('[name=confirmedMinutes]', minutes); await reader.set('[name=confirmedSeconds]', '0');
        assert.equal(await valid(), true, `${minutes} min 0 sec`);
      }
      await reader.set('[name=confirmedMinutes]', '1'); await reader.set('[name=confirmedSeconds]', '59');
      await reader.click('#feedback-form [value=lost]');
      await reader.set('[name=estimate]', '1.99');
      assert.equal(await valid(), false, 'The edited 1:59 is shorter than 1.99 minutes');
      await reader.set('[name=estimate]', '1.98');
      assert.equal(await valid(), true);
      await reader.click('#feedback-form .primary'); await reader.wait('#start-form');
      const saved = (await reader.data()).sessions[0];
      assert.equal(saved.activeMs, 119000, 'Editing back to the displayed value uses the entered seconds');
      assert.equal(saved.engagedMinutes, 1.98);
    } finally { await close(reader); }
  });
  await test('leaving Settings cancels a pending import', async () => {
    const reader = await page(await context());
    try {
      await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
      await reader.click('[data-view=settings]');
      const backup = JSON.stringify(await reader.data());
      await reader.evaluate(`(() => {
        const originalText = File.prototype.text;
        File.prototype.text = function() {
          return originalText.call(this).then(text => new Promise(resolve => {
            window.finishImport = () => resolve(text);
          }));
        };
        const input = document.querySelector('#import-file');
        const transfer = new DataTransfer();
        transfer.items.add(new File([${JSON.stringify(backup)}], 'reading.json'));
        input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await until(() => reader.evaluate('typeof finishImport === "function"'), 'pending import');
      await reader.click('[data-view=read]'); await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      await reader.advance(30000);
      const active = await reader.data();
      await reader.evaluate('finishImport(); new Promise(resolve => setTimeout(resolve, 0))');
      assert.equal(await reader.evaluate('document.querySelector("#dialog").open'), false, 'An old import must not interrupt the new read');
      assert.deepEqual(await reader.data(), active);
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
      assert.equal((await reader.data()).sessions[0].activeMs, 30000);
    } finally { await close(reader); }
  });
  await test('only the latest selected import can show confirmation or errors', async () => {
    for (const olderValid of [true, false]) {
      const reader = await page(await context());
      try {
        await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
        await reader.click('[data-view=settings]');
        const original = await reader.data();
        const newer = { ...original, settings: { ...original.settings, initialTarget: 40 } };
        const older = olderValid ? JSON.stringify({ ...original, settings: { ...original.settings, initialTarget: 20 } }) : '{bad';
        await reader.evaluate(`const originalText = File.prototype.text;
          File.prototype.text = function() {
            const result = originalText.call(this);
            return this.name === 'older.json' ? result.then(text => new Promise(resolve => {
              window.releaseOlderImport = () => resolve(text);
            })) : result;
          };`);
        const selectFile = (name, contents) => reader.evaluate(`(() => {
          const input = document.querySelector('#import-file'); const transfer = new DataTransfer();
          transfer.items.add(new File([${JSON.stringify(contents)}], ${JSON.stringify(name)}, {type:'application/json'}));
          input.files = transfer.files; input.dispatchEvent(new Event('change',{bubbles:true}));
        })()`);
        await selectFile('older.json', older);
        await until(() => reader.evaluate('typeof releaseOlderImport === "function"'), 'older native file read');
        await selectFile('newer.json', JSON.stringify(newer)); await reader.wait('#confirm-form');
        await reader.evaluate('window.newerConfirmation = document.querySelector("#confirm-form")');
        const notice = await reader.evaluate('document.querySelector("#dialog-notice").textContent');
        await reader.evaluate('releaseOlderImport(); new Promise(resolve => setTimeout(resolve, 0))');
        assert.equal(await reader.evaluate('document.querySelector("#confirm-form") === newerConfirmation'), true,
          'An older result must not replace the latest file confirmation');
        assert.equal(await reader.evaluate('document.querySelector("#dialog-notice").textContent'), notice,
          'An older parse error must not overwrite feedback for the latest selection');
        await reader.click('#confirm-form [type=submit]'); await reader.wait('#start-form');
        assert.deepEqual(await reader.data(), newer, 'Confirm must import the most recently selected file');
      } finally { await close(reader); }
    }
  });
  await test('versioned import replaces the complete model and preserves data on invalid input or cancel', async () => {
    await p.click('[data-view=settings]');
    const original = await p.data();
    const importFile = async contents => p.evaluate(`(() => {
      const input = document.querySelector('#import-file'); const transfer = new DataTransfer();
      transfer.items.add(new File([${JSON.stringify(contents)}], 'reading.json', {type:'application/json'}));
      input.files = transfer.files; input.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
    await importFile('{bad'); await until(() => p.evaluate('document.querySelector("#notice").textContent.includes("JSON")'), 'invalid import message');
    assert.deepEqual(await p.data(), original);
    const wall = await p.evaluate('Date.now()');
    const imported = { ...structuredClone(original), version: 1, nextOrder: 3,
      settings: { setup: true, initialTarget: 30, cue: 'off' },
      sessions: [{ ...original.sessions[0], id: 'imported-read', kind: 'session', order: 1,
        mode: 'free', startedAt: wall - 600000, finishedAt: wall - 420000, activeMs: 180000,
        interruptions: 0, uncertain: false, prescribedTarget: null, targetMinutes: null,
        cue: 'off', confidenceEnabled: false, targetCue: false, outcome: 'challenging', engagedMinutes: null,
        confidence: { passed: true, attempted: false, suppressed: false },
        targetSignal: { passed: false, attempted: false, suppressed: false } }],
      targetChanges: [{ kind: 'target', id: 'imported-target', at: wall - 300000, order: 2, target: 22 }],
      active: { id: 'imported-pending', owner: 'backup-tab', mode: 'train', state: 'paused',
        startedAt: wall - 90000, checkpointAt: wall, finishedAt: null, activeMs: 90000,
        interruptions: 1, uncertain: false, prescribedTarget: 22, targetMinutes: 20,
        cue: 'off', confidenceEnabled: false, targetCue: false,
        confidence: { passed: false, attempted: false, suppressed: false },
        targetSignal: { passed: false, attempted: false, suppressed: false } } };
    const expectedImported = { ...imported, version: 2, settings: { ...imported.settings, keepScreenAwake: false } };
    await importFile(JSON.stringify(imported)); await p.wait('#confirm-form');
    await p.click('[data-action=close-dialog]'); assert.deepEqual(await p.data(), original);
    await importFile(JSON.stringify(imported)); await p.wait('#confirm-form');
    await p.click('#confirm-form [type=submit]');
    assert.deepEqual(await p.data(), expectedImported, 'Import must replace the model and default the missing legacy preference off');
    await p.wait('#recovery-form');
    await p.send('Page.reload'); await p.wait('#recovery-form');
    assert.deepEqual(await p.data(), expectedImported, 'The complete imported model must survive reload before recovery');
    assert.equal(await p.evaluate('document.querySelector("#recovery-form input").value'), '1.5');
    await p.click('#recovery-form [type=submit]'); await p.wait('[data-action=finish]');
    await p.click('[data-action=finish]'); await p.click('#feedback-form [name=skip]'); await p.wait('#start-form');
    await p.click('[data-view=settings]');
    const downloadDirectory = join(profile, 'downloads'); await mkdir(downloadDirectory);
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDirectory, browserContextId: contextId, eventsEnabled: true });
    await p.click('[data-action=export]');
    const download = join(downloadDirectory, 'reading-endurance-v2.json');
    try {
      await until(async () => { try { await readFile(download); return true; } catch { return false; } }, 'JSON export download');
    } catch (error) {
      console.error('Download diagnostics:', await readdir(downloadDirectory), cdp.downloads);
      throw error;
    }
    assert.deepEqual(JSON.parse(await readFile(download, 'utf8')), await p.data());
    await p.click('[data-view=read]');
  });
  await test('warm-cache upgrades keep the old read open and deliver a complete new shell offline', async () => {
    const upgradeContext = await context();
    shellRelease = 'prior';
    let reader = await page(upgradeContext);
    try {
      await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]');
      const initialCache = `reading-endurance:${origin}/:${cacheSuffix}`;
      const updatedCache = `reading-endurance:${origin}/:${upgradedCacheSuffix}`;
      await until(() => reader.evaluate('navigator.serviceWorker.getRegistration().then(r => !!r?.active)'), 'service worker activation');
      await reader.send('Page.reload'); await reader.wait('#start-form');
      assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true);
      assert.ok((await reader.evaluate('caches.keys()')).includes(initialCache), 'First load must install the current worker cache');
      await reader.click('[data-view=settings]'); await reader.wait('#settings-cue');
      assert.equal(await reader.has('#settings-cue option[value=both]'), false, 'The prior shell must omit the combined cue');
      assert.equal(await reader.evaluate('import("./core.js").then(m => m.CUES.includes("both"))'), false,
        'The prior validator must reject the combined cue');
      await reader.click('[data-view=read]');
      await reader.evaluate('caches.open("unrelated-fixture").then(cache => cache.put("/foreign", new Response("keep")))');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(30000);
      shellRelease = 'broken';
      const failedState = await reader.evaluate(`(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        const result = new Promise(resolve => registration.addEventListener('updatefound', () => {
          const worker = registration.installing;
          worker.addEventListener('statechange', () => {
            if (['installed', 'redundant'].includes(worker.state)) resolve(worker.state);
          });
        }, { once: true }));
        await registration.update();
        return result;
      })()`);
      assert.equal(failedState, 'redundant', 'A required asset failure must reject installation');
      assert.equal(await reader.evaluate('navigator.serviceWorker.getRegistration().then(r => r.waiting === null)'), true);
      assert.ok((await reader.evaluate('caches.keys()')).includes(initialCache), 'A failed update must retain the previous shell');
      assert.equal(await reader.evaluate('fetch("./icons/icon-512.png").then(r => r.ok)'), true,
        'The previous worker must still serve the required asset while its network fetch fails');
      assert.equal((await reader.data()).active.state, 'running');
      shellRelease = 'updated';
      await reader.evaluate('navigator.serviceWorker.getRegistration().then(r => r.update())');
      await until(() => reader.evaluate('navigator.serviceWorker.getRegistration().then(r => !!r?.waiting)'), 'waiting update');
      assert.equal(await reader.has('#timer'), true);
      assert.equal(await reader.evaluate('getComputedStyle(document.documentElement).getPropertyValue("--reading-test-shell").trim()'), '',
        'A waiting update must not replace the active shell stylesheet');
      await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
      const frozen = (await reader.data()).active.activeMs;
      await reader.send('Network.enable'); await reader.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
      await reader.send('Page.reload'); await reader.wait('#feedback-form');
      assert.equal((await reader.data()).active.activeMs, frozen);
      await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
      await reader.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      assert.equal(await reader.evaluate('navigator.serviceWorker.getRegistration().then(r => !!r.waiting)'), true);
      await reader.click('[data-view=settings]');
      await until(() => reader.evaluate('document.querySelector("#offline-status").textContent.includes("An update is ready")'), 'Settings reports the waiting update');
      assert.equal(await reader.evaluate('document.querySelector("[data-action=repair-offline]").hidden'), true);
      await close(reader);
      reader = await page(upgradeContext);
      await reader.wait('#start-form');
      await until(() => reader.evaluate('navigator.serviceWorker.getRegistration().then(r => !r.waiting && r.active?.state === "activated")'), 'update activates after close');
      const cacheKeys = await reader.evaluate('caches.keys()');
      assert.ok(cacheKeys.includes(updatedCache));
      assert.ok(!cacheKeys.includes(initialCache));
      assert.ok(cacheKeys.includes('unrelated-fixture'), 'Unrelated caches are retained');
      const cachedUrls = await reader.evaluate(`caches.open(${JSON.stringify(updatedCache)}).then(cache => cache.keys()).then(requests => requests.map(request => request.url).sort())`);
      // These are required by the runtime entrypoints, independently of the worker's shell list.
      const requiredUrls = ['./', './index.html', './style.css', './app.js', './core.js',
        './manifest.webmanifest', './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png']
        .map(path => new URL(path, origin + '/').href).sort();
      assert.deepEqual(cachedUrls, requiredUrls, 'The activated update must cache the complete app shell');
      const saved = await reader.data();
      await reader.send('Network.enable');
      await reader.send('Network.setCacheDisabled', { cacheDisabled: true });
      serverOffline = true;
      try {
        const manifestUrl = await reader.evaluate('document.querySelector(\'link[rel="manifest"]\')?.href');
        assert.ok(cachedUrls.includes(manifestUrl), 'The page must link to a manifest in the offline shell');
        const manifest = await reader.evaluate(`fetch(${JSON.stringify(manifestUrl)}).then(response => {
          if (!response.ok) throw Error('Could not load the linked manifest offline');
          return response.json();
        })`);
        const startUrl = new URL(manifest.start_url, manifestUrl).href;
        assert.ok(cachedUrls.includes(startUrl), 'The manifest start URL must be in the offline shell');
        for (const size of [192, 512]) {
          const icon = manifest.icons.find(icon => icon.sizes === `${size}x${size}`);
          assert.ok(icon, `The manifest must declare a ${size}px icon`);
          const iconUrl = new URL(icon.src, manifestUrl).href;
          assert.ok(cachedUrls.includes(iconUrl), 'Manifest icon URLs must be in the offline shell');
          const dimensions = await reader.evaluate(`(async () => {
            const image = new Image();
            image.src = ${JSON.stringify(iconUrl)};
            await image.decode();
            return [image.naturalWidth, image.naturalHeight];
          })()`);
          assert.deepEqual(dimensions, [size, size]);
        }
        const loads = cdp.loads.get(reader.sessionId);
        const navigation = await reader.send('Page.navigate', { url: startUrl });
        assert.equal(navigation.errorText, undefined);
        await until(() => cdp.loads.get(reader.sessionId) > loads, 'offline manifest start URL loads');
        await reader.wait('#start-form');
        assert.equal(await reader.evaluate('location.href'), startUrl);
        assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true);
        assert.equal(await reader.evaluate('getComputedStyle(document.documentElement).getPropertyValue("--reading-test-shell").trim()'), 'upgraded',
          'The activated worker must deliver the changed stylesheet without network or HTTP-cache fallback');
        assert.deepEqual(await reader.data(), saved, 'Offline startup after activation must retain local reading data');
        await reader.click('[data-view=settings]'); await reader.wait('#settings-cue');
        assert.equal(await reader.has('#settings-cue option[value=both]'), true, 'The updated app must offer the combined cue');
        await reader.set('#settings-cue', 'both');
        assert.equal((await reader.data()).settings.cue, 'both', 'The updated core must validate and save the combined cue offline');
      } finally {
        serverOffline = false;
        await reader.send('Network.setCacheDisabled', { cacheDisabled: false });
      }
    } finally {
      shellRelease = null;
      await close(reader);
    }
  });
  await test('retry offline setup recovers a failed first registration without reloading', async () => {
    unavailableShellAsset = '/sw.js';
    const reader = await page(await context());
    try {
      await reader.wait('#setup-form');
      await until(() => reader.evaluate('document.querySelector("#notice").textContent.includes("could not be installed")'),
        'the initial worker request fails');
      await reader.set('#setup-cue', 'off'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(30000);
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
      const saved = await reader.data();
      assert.equal(saved.sessions.length, 1, 'Reading and saving still work before offline setup succeeds');
      await reader.click('[data-view=settings]');
      const retry = '[data-action=retry-offline-setup]';
      const status = () => reader.evaluate('document.querySelector("#offline-status").textContent');
      await reader.wait(retry);

      for (const [width, height] of [[390, 844], [844, 390], [1280, 900]]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        assert.equal(await reader.evaluate(`(() => {
          const rect = document.querySelector(${JSON.stringify(retry)}).getBoundingClientRect();
          return document.documentElement.scrollWidth <= innerWidth && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth;
        })()`), true, `Retry must fit and have a generous touch target at ${width}×${height}`);
      }
      await reader.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      const { nodes } = await reader.send('Accessibility.getFullAXTree');
      assert.ok(nodes.some(node => !node.ignored && node.role?.value === 'button' && node.name?.value === 'Retry offline setup'));

      await reader.send('Network.enable');
      const setOffline = offline => reader.send('Network.emulateNetworkConditions', {
        offline, latency: 0, downloadThroughput: offline ? 0 : -1, uploadThroughput: offline ? 0 : -1
      });
      await setOffline(true);
      await until(async () => (await status()).includes('Connect to the internet'), 'Settings asks for a connection');
      assert.equal(await reader.evaluate(`document.querySelector(${JSON.stringify(retry)}).hidden`), true);
      await setOffline(false); await reader.wait(retry);
      const loads = cdp.loads.get(reader.sessionId);
      await reader.send('Page.bringToFront'); await tabTo(reader, retry); await reader.press('Enter');
      await until(async () => (await status()).includes('Offline setup could not finish'), 'a repeated registration failure is reported');
      assert.equal(await reader.evaluate(`document.activeElement.matches(${JSON.stringify(retry)} + ':focus-visible')`), true);
      assert.equal(await reader.evaluate('navigator.serviceWorker.getRegistration().then(Boolean)'), false);

      unavailableShellAsset = null;
      await reader.press('Enter');
      await until(async () => (await status()).includes('Offline app shell is ready'), 'retry installs and verifies the shell');
      assert.equal(await reader.evaluate(`document.querySelector(${JSON.stringify(retry)}).hidden`), true);
      assert.equal(cdp.loads.get(reader.sessionId), loads, 'Retry must complete without navigating or reloading');
      assert.deepEqual(await reader.data(), saved);

      await reader.send('Network.setCacheDisabled', { cacheDisabled: true });
      serverOffline = true;
      await reader.send('Page.reload'); await reader.wait('#start-form');
      assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true);
      assert.deepEqual(await reader.data(), saved, 'Offline reopen after retry must retain reading history');
    } finally {
      unavailableShellAsset = null;
      serverOffline = false;
      await close(reader);
    }
  });
  await test('offline readiness checks the active shell and repairs a missing asset', async () => {
    const reader = await page(await context());
    try {
      await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]');
      await reader.evaluate('navigator.serviceWorker.ready');
      await reader.send('Page.reload'); await reader.wait('#start-form');
      assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true);
      await reader.click('#start-form [type=submit]'); await reader.advance(30000);
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]');
      const saved = await reader.data();
      const status = () => reader.evaluate('document.querySelector("#offline-status").textContent');
      const repair = '[data-action=repair-offline]';
      await reader.click('[data-view=settings]');
      await until(async () => (await status()).includes('Offline app shell is ready'), 'complete shell reports ready');
      const activeCache = `reading-endurance:${origin}/:${cacheSuffix}`;
      assert.equal(await reader.evaluate(`(async () => {
        const cache = await caches.open(${JSON.stringify(activeCache)});
        const copy = await cache.match('./core.js');
        await (await caches.open('unrelated-offline-copy')).put('./core.js', copy);
        return cache.delete('./core.js');
      })()`), true);
      await reader.click('[data-view=read]'); await reader.click('[data-view=settings]');
      await until(async () => (await status()).includes('missing files'), 'missing asset is reported');
      await reader.wait(repair);
      for (const [width, height] of [[390, 844], [844, 390], [1280, 900]]) {
        await reader.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 1000 });
        assert.equal(await reader.evaluate(`(() => {
          const button = document.querySelector(${JSON.stringify(repair)});
          const rect = button.getBoundingClientRect();
          return document.documentElement.scrollWidth <= innerWidth && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth;
        })()`), true, `Repair must fit and have a generous touch target at ${width}×${height}`);
      }
      await reader.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      const { nodes } = await reader.send('Accessibility.getFullAXTree');
      assert.ok(nodes.some(node => !node.ignored && node.role?.value === 'button' && node.name?.value === 'Repair offline access'));

      await reader.send('Network.enable');
      const setOffline = offline => reader.send('Network.emulateNetworkConditions', {
        offline, latency: 0, downloadThroughput: offline ? 0 : -1, uploadThroughput: offline ? 0 : -1
      });
      await setOffline(true);
      await until(async () => (await status()).includes('Connect to the internet'), 'repair asks for a connection');
      assert.equal(await reader.evaluate(`document.querySelector(${JSON.stringify(repair)}).hidden`), true);
      await setOffline(false); await reader.wait(repair);

      unavailableShellAsset = '/core.js';
      await reader.send('Page.bringToFront'); await tabTo(reader, repair); await reader.press('Enter');
      await until(async () => (await status()).includes('could not be repaired'), 'failed repair is reported');
      assert.equal(await reader.evaluate(`document.activeElement.matches(${JSON.stringify(repair)} + ':focus-visible')`), true);
      assert.deepEqual(await reader.data(), saved);
      unavailableShellAsset = null;
      await reader.press('Enter');
      await until(async () => (await status()).includes('Offline app shell is ready'), 'successful repair reports ready');
      assert.deepEqual(await reader.data(), saved);

      await reader.send('Network.setCacheDisabled', { cacheDisabled: true });
      serverOffline = true;
      await reader.send('Page.reload'); await reader.wait('#start-form');
      assert.equal(await reader.evaluate('!!navigator.serviceWorker.controller'), true);
      assert.deepEqual(await reader.data(), saved, 'Offline reopen after repair must retain reading history');
      assert.equal(await reader.evaluate('caches.has("unrelated-offline-copy")'), true);
    } finally {
      unavailableShellAsset = null;
      serverOffline = false;
      await close(reader);
    }
  });
  await test('repair stages a newer release in its own cache and leaves the old shell waiting', async () => {
    const reader = await page(await context());
    try {
      await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]');
      await reader.evaluate('navigator.serviceWorker.ready');
      await reader.send('Page.reload'); await reader.wait('#start-form');
      const initialCache = `reading-endurance:${origin}/:${cacheSuffix}`;
      assert.equal(await reader.evaluate(`caches.open(${JSON.stringify(initialCache)}).then(cache => cache.delete('./core.js'))`), true);
      await reader.click('[data-view=settings]');
      await reader.wait('[data-action=repair-offline]');
      const saved = await reader.data();
      const loads = cdp.loads.get(reader.sessionId);
      shellRelease = 'updated';
      await reader.click('[data-action=repair-offline]');
      await until(() => reader.evaluate('document.querySelector("#offline-status").textContent.includes("An update is ready")'), 'repair reports the waiting update');
      assert.match(await reader.evaluate('document.querySelector("#offline-status").textContent'), /missing files/);
      assert.equal(await reader.evaluate(`caches.open(${JSON.stringify(initialCache)}).then(cache => cache.match('./core.js').then(Boolean))`), false,
        'A new release must not refill the active shell with its assets');
      assert.equal(cdp.loads.get(reader.sessionId), loads, 'Repair must not reload the app');
      assert.deepEqual(await reader.data(), saved);
    } finally {
      shellRelease = null;
      await close(reader);
    }
  });
  await test('unsupported vibration defaults to Off with no audio substitution', async () => {
    const unsupported = await page(await context(), true);
    await unsupported.wait('#setup-form');
    assert.equal(await unsupported.evaluate('document.querySelector("#setup-cue").value'), 'off');
    assert.equal(await unsupported.evaluate('document.querySelector("#setup-cue option[value=both]").disabled'), true);
    assert.match(await unsupported.text(), /Vibration is unavailable/);
    await unsupported.click('#setup-form [type=submit]'); await unsupported.wait('#start-form');
    await unsupported.click('#start-form [type=submit]'); await unsupported.wait('#timer');
    await unsupported.advance(119000); await unsupported.advance(1000);
    assert.equal((await unsupported.data()).active.confidence.passed, true);
    assert.equal((await unsupported.data()).active.confidence.attempted, false);
    assert.equal(await unsupported.evaluate('audioCalls.contexts'), 0);
    await unsupported.click('[data-action=finish]'); await unsupported.click('#feedback-form [name=skip]');
    await unsupported.evaluate(`const data = JSON.parse(localStorage.getItem('reading-endurance-v1'));
      data.settings.cue = 'both'; localStorage.setItem('reading-endurance-v1', JSON.stringify(data));`);
    await unsupported.send('Page.reload'); await unsupported.wait('#start-form');
    assert.equal((await unsupported.data()).settings.cue, 'off', 'An unavailable combined setting must not activate sound');
    assert.equal(await unsupported.evaluate('audioCalls.contexts'), 0);
    await close(unsupported);
  });
  await test('navigation cancels Start while native audio preparation is pending', async () => {
    const reader = await page(await context(), true);
    try {
      await reader.set('#setup-cue', 'sound'); await reader.click('#setup-form [type=submit]');
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(60000);
      await reader.click('[data-action=finish]'); await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
      const saved = await reader.data();
      await reader.evaluate(`const originalResume = AudioContext.prototype.resume;
        AudioContext.prototype.resume = function() {
          return originalResume.call(this).then(() => new Promise(resolve => { window.releaseStartAudio = resolve; }));
        };`);
      await reader.click('#start-form [type=submit]');
      await until(() => reader.evaluate('typeof releaseStartAudio === "function"'), 'native resume completes while Start remains pending');
      assert.deepEqual(await reader.data(), saved, 'Start must not write until audio preparation completes');
      await reader.click('[data-view=settings]'); await reader.wait('#cue-form');
      // Resolve audio and flush the handler's promise continuations before checking storage.
      await reader.evaluate('releaseStartAudio(); new Promise(resolve => setTimeout(resolve, 0))');
      assert.deepEqual(await reader.data(), saved, 'A canceled Start must preserve history without creating another read');
      assert.equal(await reader.has('#cue-form'), true, 'Settings must remain open after canceled Start resolves');
    } finally { await close(reader); }
  });
  await test('the first Start click enables sound without a preview', async () => {
    const reader = await page(await context(), true);
    try {
      await reader.set('#setup-cue', 'sound');
      // Saving setup does not need activation. Leave the first real gesture for Start.
      await reader.evaluate('document.querySelector("#setup-form").requestSubmit()');
      await reader.wait('#start-form');
      assert.equal(await reader.evaluate('navigator.userActivation.hasBeenActive'), false);
      assert.equal(await reader.evaluate('audioCalls.contexts'), 0);
      await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
      assert.equal((await reader.data()).active.cue, 'sound');
      const prepared = await reader.evaluate('({...audioCalls, activation: audioActivation})');
      assert.equal(prepared.contexts, 1);
      assert.equal(prepared.tones, 0);
      assert.ok(prepared.activation.every(Boolean), 'Audio must be prepared inside the Start gesture');
      await reader.evaluate('testClock.advance(119000)');
      await until(() => reader.evaluate('document.querySelector("#timer").textContent === "01:59"'), 'sample before confidence deadline');
      await reader.evaluate('testClock.advance(1000)');
      await until(() => reader.evaluate('audioCalls.tones === 1'), 'confidence tone from cold Start');
      assert.equal(await reader.evaluate('audioCalls.resumes'), prepared.resumes, 'The deadline must not resume audio');
      assert.equal((await reader.data()).active.confidence.attempted, true);
    } finally { await close(reader); }
  });
  await test('sound preview, confidence and target tones stop without late playback', async () => {
    const sound = await page(await context(), true);
    await sound.wait('#setup-form'); await sound.set('#setup-cue', 'sound');
    await sound.click('#setup-form summary');
    await sound.click('[data-action=preview]');
    assert.equal(await sound.evaluate('audioCalls.tones'), 1);
    await sound.click('#setup-form [type=submit]'); await sound.wait('#start-form');
    await sound.click('#start-form [type=submit]'); await sound.wait('#timer');
    await sound.advance(119000); await sound.advance(1000);
    assert.equal(await sound.evaluate('audioCalls.tones'), 2);
    await sound.click('[data-action=pause]'); await sound.advance(60000);
    await sound.click('[data-action=finish]'); await sound.wait('#feedback-form');
    await sound.click('#feedback-form [name=skip]'); await sound.wait('#start-form');
    await sound.click('input[name=mode][value=train]'); await sound.set('#session-target', '2');
    await sound.click('#confidence'); await sound.click('#target-cue');
    // Keep real native nodes pending for the cancellation check, independent of CDP click latency.
    await sound.evaluate('testAudioDelay = 60');
    await sound.click('#start-form [type=submit]'); await sound.wait('#timer'); await sound.advance(119000);
    await sound.evaluate('testClock.advance(1000)');
    await until(() => sound.evaluate('audioCalls.tones === 4'), 'two tones for target without confidence collision');
    const beforeFinish = await sound.evaluate('({...audioCalls, pending: pendingAudio.size})');
    assert.equal(beforeFinish.pending, 2, 'Both target tones must still be queued when testing cancellation');
    await sound.click('[data-action=finish]'); await sound.wait('#feedback-form');
    assert.equal(await sound.evaluate('audioCalls.cancellations'), beforeFinish.cancellations + 2, 'Finish stops both queued target tones');
    assert.equal(await sound.evaluate('pendingAudio.size'), 0);
    await sound.evaluate('testAudioDelay = 0');
    await sound.click('#feedback-form [name=skip]'); await sound.wait('#start-form');
    await sound.click('#start-form [type=submit]'); await sound.wait('#timer'); await sound.advance(119000);
    assert.equal(await sound.evaluate('audioCalls.resumes'), beforeFinish.resumes + 1, 'The next read resumes the same native audio context');
    assert.equal(await sound.evaluate('pendingAudio.size'), 0, 'Resuming must not retain canceled target tones');
    await sound.evaluate('testVisible(false)'); await sound.advance(1000); await sound.evaluate('testVisible(true)');
    assert.equal(await sound.evaluate('audioCalls.tones'), 4);
    assert.equal(await sound.evaluate('pendingAudio.size'), 0);
    await close(sound);
  });
  await test('successful slow checkpoints cannot deliver expired confidence or target cues', async () => {
    for (const type of ['confidence', 'target']) {
      for (const writeDelay of [1501, 1500]) {
        const reader = await page(await context());
        try {
          await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
          if (type === 'target') {
            await reader.click('input[name=mode][value=train]'); await reader.set('#session-target', '3');
            await reader.click('#confidence'); await reader.click('#target-cue');
          }
          await reader.click('#start-form [type=submit]'); await reader.wait('#timer');
          const deadline = type === 'confidence' ? 120000 : 180000;
          const signal = type === 'confidence' ? 'confidence' : 'targetSignal';
          await reader.advance(deadline - 1000);
          await reader.evaluate(`window.slowCheckpoint = true;
            const originalSet = Storage.prototype.setItem;
            Storage.prototype.setItem = function(key, value) {
              const result = originalSet.call(this, key, value);
              if (key === 'reading-endurance-v1' && slowCheckpoint && JSON.parse(value).active?.${signal}.passed) {
                slowCheckpoint = false;
                testClock.advance(${writeDelay});
              }
              return result;
            };`);
          await reader.advance(1000);
          assert.equal(await reader.evaluate('slowCheckpoint'), false, 'The successful deadline write must take the controlled delay');
          const expectedAttempts = writeDelay === 1500 ? 1 : 0;
          assert.equal(await reader.evaluate('cueCalls.length'), expectedAttempts,
            `${type} delivery must expire after 1.5 seconds, including time spent writing`);
          const active = (await reader.data()).active;
          assert.equal(active[signal].passed, true);
          assert.equal(active[signal].attempted, expectedAttempts === 1, 'Persisted flags must distinguish a passed deadline from a delivery attempt');
          await reader.advance(1000);
          await reader.click('[data-action=pause]'); await reader.click('[data-action=resume]'); await reader.advance(1000);
          assert.equal(await reader.evaluate('cueCalls.length'), expectedAttempts, 'A delayed or delivered cue must not replay');
          await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
          assert.equal((await reader.data()).active.activeMs, deadline + writeDelay + 2000,
            'Suppressing stale output must retain reading time spent in persistence');
        } finally { await close(reader); }
      }
    }
  });
  await test('a failed deadline checkpoint suppresses delivery and preserves an honest attempt flag', async () => {
    const failed = await page(await context());
    await failed.wait('#setup-form'); await failed.click('#setup-form [type=submit]'); await failed.wait('#start-form');
    await failed.click('#start-form [type=submit]'); await failed.wait('#timer'); await failed.advance(119000);
    await failed.evaluate(`window.originalSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key,value) { if (key === 'reading-endurance-v1') throw Error('quota'); return originalSet.call(this,key,value); };`);
    await failed.advance(1000);
    assert.equal(await failed.evaluate('cueCalls.length'), 0);
    assert.match(await failed.text(), /Changes are not saved/);
    await failed.evaluate('Storage.prototype.setItem = originalSet'); await failed.click('[data-action=retry-storage]');
    assert.equal((await failed.data()).active.state, 'paused');
    assert.equal((await failed.data()).active.confidence.passed, true);
    assert.equal((await failed.data()).active.confidence.attempted, false);
    await failed.click('[data-action=resume]'); await failed.advance(1000);
    assert.equal(await failed.evaluate('cueCalls.length'), 0);
    await close(failed);
  });
  await test('corrupt local data is preserved until explicit reset', async () => {
    const broken = await page(await context());
    await broken.wait('#setup-form');
    await broken.evaluate('localStorage.setItem("reading-endurance-v1", "{broken")');
    await broken.send('Page.reload');
    await until(async () => (await broken.text()).includes('Local data needs attention'), 'corrupt storage UI');
    assert.equal(await broken.evaluate('localStorage.getItem("reading-endurance-v1")'), '{broken');
    await broken.click('[data-action=clear]'); await broken.click('#confirm-form [type=submit]');
    await broken.wait('#setup-form');
    assert.equal((await broken.data()).sessions.length, 0);
    await close(broken);
  });
  await test('back/forward restoration cannot clear data owned by another tab', async () => {
    const isolated = await context();
    const reader = await page(isolated);
    await reader.wait('#setup-form'); await reader.click('#setup-form [type=submit]'); await reader.wait('#start-form');
    await reader.click('#start-form [type=submit]'); await reader.wait('#timer'); await reader.advance(30000);
    await reader.click('[data-action=finish]'); await reader.wait('#feedback-form');
    await reader.click('#feedback-form [name=skip]'); await reader.wait('#start-form');
    await reader.click('[data-view=settings]'); await reader.click('[data-action=clear]');
    await reader.evaluate('window.restoredDocument = true');
    const history = await reader.send('Page.getNavigationHistory');
    const entryId = history.entries[history.currentIndex].id;
    await reader.send('Page.navigate', { url: alternateOrigin + '/style.css' });
    await until(() => reader.evaluate('location.pathname === "/style.css"'), 'navigate away');
    const writer = await page(isolated); await writer.wait('#start-form');
    await writer.click('#start-form [type=submit]'); await writer.wait('#timer');
    const expected = await writer.data();
    await reader.send('Page.navigateToHistoryEntry', { entryId });
    await reader.send('Page.bringToFront');
    await until(async () => (await reader.text()).includes('Open in another tab'), 'restored lock explanation');
    assert.equal(await reader.evaluate('window.restoredDocument'), true, 'Must restore the original document from the back/forward cache');
    // Exercise a retained confirmation, including a submit queued before ownership was lost.
    await reader.evaluate('document.querySelector("#confirm-form [type=submit]")?.click()');
    assert.deepEqual(await writer.data(), expected, 'A restored non-owner must not overwrite the writer\'s history or active read');
    assert.equal(await reader.evaluate('document.querySelector("#dialog").open'), false, 'Stale dialogs must not obstruct the lock explanation');
    await close(reader); await close(writer);
  });
  await test('insecure startup explains unavailable APIs without writing data', async () => {
    const unsupported = await page(await context(), true, alternateOrigin);
    assert.equal(await unsupported.evaluate('isSecureContext'), false);
    assert.equal(await unsupported.evaluate('typeof crypto.randomUUID'), 'undefined');
    assert.equal(await unsupported.evaluate('typeof navigator.locks'), 'undefined');
    assert.match(await unsupported.text(), /A supported browser is needed/);
    assert.match(await unsupported.text(), /HTTPS or localhost/);
    await unsupported.click('[data-action=retry-lock]');
    assert.match(await unsupported.text(), /A supported browser is needed/);
    assert.equal(await unsupported.data(), null, 'Unsupported startup and retry must not create local data');
    await close(unsupported);
  });
  assert.deepEqual(cdp.errors, [], 'No uncaught browser exceptions');
  console.log(`Screenshots: ${screenshots}`);
} catch (error) {
  console.error('Browser check failed:', error);
  throw error;
} finally {
  cdp?.socket.close();
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill('SIGTERM');
    await exited;
  }
  if (server?.listening) await new Promise(resolveClose => server.close(resolveClose));
  if (browserRoot) await rm(browserRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
