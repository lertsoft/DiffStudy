#!/usr/bin/env node
/**
 * Reproducible DiffStudy WebM Demo Recorder (zero external deps: Node + Chrome CDP).
 *
 * 1. Creates a clean temporary git repository with realistic commits & branches.
 * 2. Launches the DiffStudy Go API server (serving src/web/ directly) on an ephemeral port,
 *    with a throwaway HOME so no real config, provider or library shows up.
 * 3. Drives scripted interactive flows in headless Chrome via CDP, capturing frames.
 * 4. Encodes frames into compact VP9/VP8 .webm clips using Chrome's built-in MediaRecorder.
 * 5. Writes clips to src/web/guide/demos/*.webm.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const demosDir = join(repoRoot, 'src', 'web', 'guide', 'demos');
const goSourceDir = join(repoRoot, 'go-source');

const WIDTH = 1120;
const HEIGHT = 680;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('Google Chrome / Chromium not found. Set CHROME_PATH.');
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolvePort(addr.port));
    });
    srv.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createTempRepo() {
  // The folder name is the project name the UI and library show.
  const dir = join(mkdtempSync(join(tmpdir(), 'diffstudy-demo-')), 'acme-worker-service');
  mkdirSync(dir);
  const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });

  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'demo@diffstudy.dev']);
  git(['config', 'user.name', 'DiffStudy Demo']);

  mkdirSync(join(dir, 'src', 'auth'), { recursive: true });
  mkdirSync(join(dir, 'src', 'jobs'), { recursive: true });

  writeFileSync(join(dir, 'src', 'auth', 'session.ts'), [
    'export interface SessionStore { findByToken(token: string): Promise<any>; }',
    '',
    'export async function authenticateRequest(req: Request, store: SessionStore) {',
    '  const token = req.headers.get("x-session-token");',
    '  if (!token) return null;',
    '  return store.findByToken(token);',
    '}',
    '',
  ].join('\n'));

  writeFileSync(join(dir, 'src', 'jobs', 'retryWorker.ts'), [
    'export type JobStatus = "pending" | "running" | "retrying" | "completed" | "failed";',
    '',
    'export async function runJobAttempt(job: any, runner: any) {',
    '  job.status = "running";',
    '  await runner.execute(job);',
    '  job.status = "completed";',
    '}',
    '',
  ].join('\n'));

  git(['add', '.']);
  git(['commit', '-m', 'chore: initial session & worker setup']);

  // Second commit on main
  writeFileSync(join(dir, 'README.md'), '# Acme Worker Service\n\nBackground jobs + auth middleware.\n');
  git(['add', 'README.md']);
  git(['commit', '-m', 'docs: add service overview']);

  // Feature branch with retry improvements
  git(['checkout', '-b', 'feature/retry-backoff']);
  writeFileSync(join(dir, 'src', 'jobs', 'retryWorker.ts'), [
    'export type JobStatus = "pending" | "running" | "retrying" | "completed" | "failed";',
    '',
    'export async function runJobAttempt(job: any, runner: any, db: any) {',
    '  if (job.status !== "pending" && job.status !== "retrying") return;',
    '  job.status = "running";',
    '  await db.save(job);',
    '  try {',
    '    await runner.execute(job);',
    '    job.status = "completed";',
    '    await db.save(job);',
    '  } catch {',
    '    job.retries += 1;',
    '    job.status = job.retries < job.maxRetries ? "retrying" : "failed";',
    '    await db.save(job);',
    '  }',
    '}',
    '',
  ].join('\n'));
  git(['add', '.']);
  git(['commit', '-m', 'feat(jobs): persist retry transitions']);

  // Stay on the feature branch, as a reviewer would: the Branch picker then
  // defaults to main...feature/retry-backoff, a real pull request.

  // Local uncommitted edits (matching our demo theme)
  writeFileSync(join(dir, 'src', 'auth', 'session.ts'), [
    'export interface SessionStore { findByToken(token: string): Promise<any>; }',
    '',
    'export async function authenticateRequest(req: Request, store: SessionStore) {',
    '  const authHeader = req.headers.get("authorization") || "";',
    '  const bearerToken = authHeader.replace(/^Bearer\\s+/i, "").trim();',
    '  const queryToken = new URL(req.url).searchParams.get("token");',
    '  const rawToken = bearerToken || queryToken;',
    '  if (!rawToken) return null;',
    '  const session = await store.findByToken(rawToken);',
    '  if (!session || session.revoked) return null;',
    '  return session.expiresAt > Date.now() ? session : null;',
    '}',
    '',
  ].join('\n'));

  return dir;
}

class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message}`));
        else res(msg.result);
      }
    });
  }
  send(method, params = {}) {
    return new Promise((res, rej) => {
      const id = ++this.id;
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'JS eval error');
    }
    return r.result?.value;
  }
  async close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchChrome(debugPort) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'diffstudy-chrome-'));
  const chrome = spawn(findChrome(), [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu-sandbox',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${WIDTH},${HEIGHT}`,
    'about:blank',
  ], { stdio: 'ignore' });

  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page');
        if (page?.webSocketDebuggerUrl) {
          const ws = new WebSocket(page.webSocketDebuggerUrl);
          await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }); });
          const cdp = new CDPClient(ws);
          await cdp.send('Page.enable');
          await cdp.send('Runtime.enable');
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: WIDTH,
            height: HEIGHT,
            deviceScaleFactor: 1,
            mobile: false,
          });
          return { chrome, userDataDir, cdp };
        }
      }
    } catch {}
    await sleep(150);
  }
  chrome.kill();
  throw new Error('Timed out waiting for headless Chrome CDP');
}

async function captureFrame(cdp, frames, holdFrames = 1) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 86 });
  for (let i = 0; i < holdFrames; i++) {
    frames.push(data);
  }
}

async function encodeFramesToWebm(cdp, frames, fps = 5) {
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await sleep(150);

  // Inject frames in small chunks to avoid massive single-expression eval limits
  await cdp.eval(`window.__frames = [];`);
  const chunkSize = 8;
  for (let i = 0; i < frames.length; i += chunkSize) {
    const chunk = frames.slice(i, i + chunkSize);
    await cdp.eval(`window.__frames.push(...${JSON.stringify(chunk)});`);
  }

  const base64Webm = await cdp.eval(`(async () => {
    const width = ${WIDTH};
    const height = ${HEIGHT};
    const fps = ${fps};
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(fps);
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9'
      : 'video/webm;codecs=vp8';
    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 900000 });
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
    const done = new Promise((resolve) => { recorder.onstop = resolve; });

    const loadImg = (b64) => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = 'data:image/jpeg;base64,' + b64;
    });

    const imgs = [];
    for (const f of window.__frames) {
      imgs.push(await loadImg(f));
    }

    recorder.start();
    const frameMs = Math.round(1000 / fps);
    for (const img of imgs) {
      ctx.drawImage(img, 0, 0, width, height);
      await new Promise((r) => setTimeout(r, frameMs));
    }
    recorder.stop();
    await done;

    const blob = new Blob(chunks, { type: mime });
    const ab = await blob.arrayBuffer();
    const bytes = new Uint8Array(ab);
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    window.__frames = [];
    return btoa(bin);
  })()`);

  return Buffer.from(base64Webm, 'base64');
}

async function waitForApp(cdp, url) {
  await cdp.send('Page.navigate', { url });
  for (let i = 0; i < 40; i++) {
    const ready = await cdp.eval(`Boolean(document.querySelector('#routeRail') && window.DiffStudyApp && window.DiffStudyGuide)`);
    if (ready) break;
    await sleep(120);
  }
  await sleep(350);
}

// Selectors follow src/web/index.html and src/web/js/*.js. A missing element
// fails the recording, so a UI change cannot silently leave a step out.
const click = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) throw new Error('Demo selector matched nothing: ' + ${JSON.stringify(selector)});
  el.click();
})()`;
const startDemo = `window.DiffStudyApp.startDemo()`;

async function addOverlayBadge(cdp, text) {
  await cdp.eval(`(() => {
    let el = document.getElementById('__demoCaption');
    if (!el) {
      el = document.createElement('div');
      el.id = '__demoCaption';
      Object.assign(el.style, {
        position: 'fixed',
        left: '50%',
        bottom: '16px',
        transform: 'translateX(-50%)',
        padding: '8px 16px',
        borderRadius: '999px',
        background: 'rgba(13,17,23,0.92)',
        border: '1px solid #58a6ff',
        color: '#e6edf3',
        fontFamily: 'Inter, -apple-system, sans-serif',
        fontSize: '13px',
        fontWeight: '600',
        boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
        zIndex: '99999',
        pointerEvents: 'none',
      });
      document.body.appendChild(el);
    }
    el.textContent = ${JSON.stringify(text)};
  })()`);
}

async function recordBrowseCompare(cdp, baseUrl) {
  const frames = [];
  await waitForApp(cdp, baseUrl);
  await addOverlayBadge(cdp, '1. Local — your uncommitted changes as a route of stations');
  await captureFrame(cdp, frames, 7);

  // Commit view: its picker lists recent commits.
  await cdp.eval(click('[data-view="commit"]'));
  await sleep(450);
  await addOverlayBadge(cdp, '2. Commit — pick one to read what it changed');
  await captureFrame(cdp, frames, 6);
  await cdp.eval(click('#pickerPop .commit-list button.commit'));
  await sleep(450);
  await captureFrame(cdp, frames, 5);

  // Compare view: base and target radios, then Compare.
  await cdp.eval(click('[data-view="compare"]'));
  await sleep(450);
  await addOverlayBadge(cdp, '3. Compare — choose a base and a target commit');
  await captureFrame(cdp, frames, 5);
  await cdp.eval(click('#pickerPop .picker-foot .pri-btn'));
  await sleep(450);
  await addOverlayBadge(cdp, '4. Comparing two commits, read in route order');
  await captureFrame(cdp, frames, 7);

  // Branch view: PR-style base...head.
  await cdp.eval(click('[data-view="branch"]'));
  await sleep(450);
  await addOverlayBadge(cdp, '5. Branch — what head added since it split from base, like a PR');
  await captureFrame(cdp, frames, 6);
  await cdp.eval(click('#pickerPop .branch-form .pri-btn'));
  await sleep(450);
  await captureFrame(cdp, frames, 7);

  const webm = await encodeFramesToWebm(cdp, frames, 5);
  writeFileSync(join(demosDir, 'demo-browse-compare.webm'), webm);
  console.log(`  wrote demo-browse-compare.webm (${Math.round(webm.length / 1024)} KB)`);
}

// Wait for every pending answer in the study sheet to settle, so a frame never
// stops on "Thinking…".
async function waitFor(cdp, expression, what, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.eval(expression)) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function waitForAnswers(cdp, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.eval(`!document.querySelector('#studyScroll .msg-loading')`)) return;
    await sleep(100);
  }
  throw new Error('Demo answer did not settle in time');
}

// Like a user: open the study sheet if it is collapsed, type, show the typed
// question for a moment, then send it.
async function ask(cdp, frames, question) {
  await cdp.eval(`(() => {
    if (document.getElementById('studyToggle').getAttribute('aria-expanded') !== 'true') document.getElementById('studyToggle').click();
  })()`);
  await sleep(250);
  await cdp.eval(`(() => {
    const input = document.getElementById('askInput');
    if (!input) throw new Error('Demo selector matched nothing: #askInput');
    input.value = ${JSON.stringify(question)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await captureFrame(cdp, frames, 3);
  await cdp.eval(`document.getElementById('askForm').requestSubmit()`);
}

async function recordAskAndRouting(cdp, baseUrl) {
  const frames = [];
  await waitForApp(cdp, baseUrl);
  await cdp.eval(startDemo);
  await sleep(400);
  await addOverlayBadge(cdp, '1. Demo PR loaded — prepared answers, no model runs');
  await captureFrame(cdp, frames, 6);

  // Move to the next station; the ask box follows it.
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'j', text: 'j' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'j' });
  await sleep(300);
  await addOverlayBadge(cdp, '2. Ask about the station you are reading');
  await captureFrame(cdp, frames, 5);
  await ask(cdp, frames, 'What does this file change?');
  await waitForAnswers(cdp);
  await sleep(250);
  await captureFrame(cdp, frames, 7);

  await addOverlayBadge(cdp, '3. Plain English: "Is this safe?" routes to the Security check');
  await ask(cdp, frames, 'Is this safe?');
  await waitForAnswers(cdp);
  await sleep(250);
  await captureFrame(cdp, frames, 9);

  const webm = await encodeFramesToWebm(cdp, frames, 5);
  writeFileSync(join(demosDir, 'demo-ask-and-routing.webm'), webm);
  console.log(`  wrote demo-ask-and-routing.webm (${Math.round(webm.length / 1024)} KB)`);
}

const closeViewer = `document.getElementById('viewerDialog')?.close()`;

async function recordSkillsArtifacts(cdp, baseUrl) {
  const frames = [];
  await waitForApp(cdp, baseUrl);
  await cdp.eval(startDemo);
  await sleep(400);

  await addOverlayBadge(cdp, '1. Understand — an explanation, then Go deeper');
  await cdp.eval(click('#btnUnderstand'));
  await sleep(450);
  await captureFrame(cdp, frames, 7);

  // A study guide opens in the result viewer.
  await addOverlayBadge(cdp, '2. Study guide — a walkthrough with diagrams and a short quiz');
  await cdp.eval(`window.DiffStudyApp.runSkill('explain-diff')`);
  await sleep(600);
  await captureFrame(cdp, frames, 7);

  // Scroll inside the sandboxed result frame with a real wheel event.
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 560, y: 360, deltaX: 0, deltaY: 520 });
  await sleep(350);
  await captureFrame(cdp, frames, 7);

  await cdp.eval(closeViewer);
  await sleep(250);
  await addOverlayBadge(cdp, '3. Visual diagram — one mechanism drawn as an interactive figure');
  await cdp.eval(`window.DiffStudyApp.runSkill('anatomy')`);
  await sleep(650);
  await captureFrame(cdp, frames, 10);
  await cdp.eval(closeViewer);
  await sleep(250);
  await addOverlayBadge(cdp, '4. Both are kept in the Library, by file name');
  await cdp.eval(click('#libraryBtn'));
  await sleep(450);
  await captureFrame(cdp, frames, 7);

  const webm = await encodeFramesToWebm(cdp, frames, 5);
  writeFileSync(join(demosDir, 'demo-skills-artifacts.webm'), webm);
  console.log(`  wrote demo-skills-artifacts.webm (${Math.round(webm.length / 1024)} KB)`);
}

async function recordPremergeCheck(cdp, baseUrl) {
  const frames = [];
  await waitForApp(cdp, baseUrl);
  await cdp.eval(startDemo);
  await sleep(400);
  await addOverlayBadge(cdp, '1. Suggestions from a local scan: which checks this diff needs');
  await captureFrame(cdp, frames, 6);

  // The Check streams: every part starts at once, and each one shows up
  // (with its findings on the route) as soon as it finishes.
  const doneRows = (n) => `document.querySelectorAll('#thread .check-row details').length >= ${n}`;
  await cdp.eval(click('#btnCheck'));
  await waitFor(cdp, `document.querySelectorAll('#thread .check-row').length === 3`, 'the Check parts');
  // The thread scrolls the new Check into view; capture once it is there.
  await waitFor(cdp, `(() => {
    const rows = document.querySelector('#thread > li:last-child .check-rows')?.getBoundingClientRect();
    const panel = document.querySelector('#studyScroll').getBoundingClientRect();
    return rows && rows.top >= panel.top && rows.bottom <= panel.bottom;
  })()`, 'the Check to scroll into view');
  await addOverlayBadge(cdp, '2. Check — code review plus the audits this diff needs, side by side');
  await captureFrame(cdp, frames, 5);

  await waitFor(cdp, doneRows(1), 'the first Check part');
  await addOverlayBadge(cdp, '3. Each part shows up as soon as it finishes');
  await captureFrame(cdp, frames, 5);

  await waitFor(cdp, doneRows(2), 'the second Check part');
  await captureFrame(cdp, frames, 4);

  await waitFor(cdp, `${doneRows(3)} && !document.querySelector('#btnCheck').disabled`, 'the Check verdict');
  await addOverlayBadge(cdp, '4. One verdict: the most severe part wins');
  await captureFrame(cdp, frames, 6);

  // Each part of the report is a disclosure row.
  await cdp.eval(`document.querySelectorAll('#thread .check-row details')[1]?.setAttribute('open', '')`);
  await sleep(300);
  await addOverlayBadge(cdp, '5. Security check findings, with file:line evidence');
  await captureFrame(cdp, frames, 6);

  await cdp.eval(`document.querySelectorAll('#thread .check-row details')[2]?.setAttribute('open', '')`);
  await sleep(300);
  await addOverlayBadge(cdp, '6. State & workflow check: the race, step by step');
  await captureFrame(cdp, frames, 6);

  await cdp.eval(`window.DiffStudyApp.runSkill('socratic-tutor')`);
  await sleep(400);
  await addOverlayBadge(cdp, '7. Quiz me — one question at a time until you know the change');
  await captureFrame(cdp, frames, 8);

  const webm = await encodeFramesToWebm(cdp, frames, 5);
  writeFileSync(join(demosDir, 'demo-premerge-check.webm'), webm);
  console.log(`  wrote demo-premerge-check.webm (${Math.round(webm.length / 1024)} KB)`);
}

async function recordCliTuiDemo(cdp) {
  const frames = [];
  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; background: #090d12; color: #e6edf3; font-family: 'JetBrains Mono', ui-monospace, Menlo, monospace; display: flex; align-items: center; justify-content: center; height: 100vh; }
  .term { width: 1040px; height: 610px; background: #0d1117; border: 1px solid #30363d; border-radius: 12px; box-shadow: 0 24px 60px rgba(0,0,0,0.6); overflow: hidden; display: flex; flex-direction: column; }
  .bar { height: 36px; background: #161b22; border-bottom: 1px solid #30363d; display: flex; align-items: center; padding: 0 14px; gap: 8px; font-size: 12px; color: #8b949e; }
  .dot { width: 11px; height: 11px; border-radius: 50%; }
  .r { background: #f85149; } .y { background: #d29922; } .g { background: #3fb950; }
  .title { margin-left: 8px; }
  .out { flex: 1; padding: 18px 22px; font-size: 14px; line-height: 1.55; white-space: pre-wrap; overflow: hidden; }
  .c { color: #58a6ff; } .g2 { color: #3fb950; } .y2 { color: #d29922; } .m { color: #8b949e; } .p { color: #d2a8ff; } .b { font-weight: 700; }
  .box { border: 1px solid #30363d; border-radius: 6px; padding: 10px 14px; margin: 10px 0; background: #11161f; }
</style>
</head>
<body>
  <div class="term">
    <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span><span class="title">zsh — diffstudy (~acme-worker-service)</span></div>
    <div class="out" id="out"></div>
  </div>
</body>
</html>`;

  await cdp.send('Page.navigate', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html) });
  await sleep(250);

  // Each scene is real CLI output on the demo repository (see createTempRepo),
  // trimmed to fit the frame. Re-capture it when the output format changes.
  const scenes = [
    `<span class="g2">$</span> <span class="b">diffstudy suggest</span>\n` +
    `Suggested for local changes:\n\n` +
    `🛡️ <span class="b">Security check</span>: Touches authentication, request parsing and secrets\n` +
    `  <span class="m">Evidence: src/auth/session.ts, src/auth/session.ts:4, src/auth/session.ts:5</span>\n` +
    `  <span class="m">Run: diffstudy security-check</span>\n` +
    `  <span class="m">For your AI app: diffstudy brief security-check</span>`,

    `<span class="g2">$</span> <span class="b">diffstudy check --save</span>\n` +
    `<span class="c">Checking local changes: Code review, Security check</span>\n` +
    `<span class="m">  Skipping State &amp; workflow check: no state or workflow logic detected (--all runs it anyway)</span>\n` +
    `  <span class="g2">✓</span> Code review <span class="m">1/2</span>\n` +
    `  <span class="g2">✓</span> Security check <span class="m">2/2</span>\n` +
    `<div class="box"><span class="b">**Verdict:** Needs changes. Stop accepting tokens in the query string.</span>\n\n` +
    `<span class="b">## 📋 Code review</span>\n` +
    `<span class="y2">**[High]**</span> <span class="c">src/auth/session.ts:6</span> reads the session token from the ?token= query string.\n\n` +
    `<span class="b">## 🛡️ Security check</span>\n` +
    `<span class="y2">**[High] Session token accepted in the URL**</span> (<span class="c">src/auth/session.ts:6</span>). Fix: accept only\n` +
    `the Authorization header.</div>` +
    `Saved to library: ~/.diffstudy/artifacts/2026-12-03-check-acme-worker-service-local-changes.md\n` +
    `<span class="m">Open it: diffstudy library --open latest</span>\n` +
    `<span class="m">ollama/qwen2.5-coder · 9.4s</span>`,

    `<span class="g2">$</span> <span class="b">diffstudy study</span>\n` +
    `Saved to library: ~/.diffstudy/artifacts/2026-12-03-study-guide-acme-worker-service-local-changes.html\n` +
    `<span class="m">Open it: diffstudy library --open latest</span>\n\n` +
    `<span class="g2">$</span> <span class="b">diffstudy diagram --theme dark</span>\n` +
    `Saved to library: ~/.diffstudy/artifacts/2026-12-03-diagram-acme-worker-service-local-changes.html\n` +
    `<span class="m">Open it: diffstudy library --open latest</span>\n\n` +
    `<span class="g2">$</span> <span class="b">diffstudy library</span>\n` +
    `Date              Label           Project              File\n` +
    `2026-12-03 18:07  Visual diagram  acme-worker-service  2026-12-03-diagram-acme-worker-service-local-changes.html\n` +
    `2026-12-03 18:07  Study guide     acme-worker-service  2026-12-03-study-guide-acme-worker-service-local-changes.html\n` +
    `2026-12-03 18:06  Check           acme-worker-service  2026-12-03-check-acme-worker-service-local-changes.md`,

    `<span class="g2">$</span> <span class="b">diffstudy harness install --mcp</span>\n` +
    `<span class="c">🧩 Installing the diffstudy skill</span>\n\n` +
    `  <span class="g2">installed</span> Codex, Antigravity, Pi, OpenCode &amp; other Agent Skills apps: ~/.agents/skills/diffstudy\n` +
    `  <span class="g2">linked   </span> Claude Code: ~/.claude/skills/diffstudy <span class="m">→ ~/.agents/skills/diffstudy</span>\n\n` +
    `<span class="c">🔌 Registering the MCP server: /usr/local/bin/diffstudy serve --mcp</span>\n\n` +
    `  <span class="g2">registered</span> Claude Code\n` +
    `  <span class="g2">registered</span> Cursor <span class="m">~/.cursor/mcp.json</span>\n\n` +
    `  Restart apps that were open so they pick up the new server.\n\n` +
    `<span class="p">Try it: ask your agent to "use diffstudy to explain my changes" or "is this branch safe to merge?".</span>`,
  ];

  for (const scene of scenes) {
    await cdp.eval(`document.getElementById('out').innerHTML = ${JSON.stringify(scene)};`);
    await sleep(150);
    await captureFrame(cdp, frames, 9);
  }

  const webm = await encodeFramesToWebm(cdp, frames, 5);
  writeFileSync(join(demosDir, 'demo-cli-tui.webm'), webm);
  console.log(`  wrote demo-cli-tui.webm (${Math.round(webm.length / 1024)} KB)`);
}

async function main() {
  mkdirSync(demosDir, { recursive: true });
  const tempRepo = createTempRepo();
  const port = await getFreePort();
  const debugPort = await getFreePort();

  // A throwaway home: no saved provider, harness cache or library leaks into the clips.
  const tempHome = mkdtempSync(join(tmpdir(), 'diffstudy-demo-home-'));

  // Build temp Go binary so server starts cleanly & fast
  const binPath = join(tmpdir(), `diffstudy-recorder-${Date.now()}`);
  console.log('Building temporary Go server for deterministic demo capture...');
  execFileSync('go', ['build', '-o', binPath, './cmd/diffstudy'], { cwd: goSourceDir, stdio: 'inherit' });

  // `serve --api` serves the same UI as `web` without opening a browser.
  // DIFFSTUDY_WEB_DIR serves src/web from disk, so the clips show the latest files.
  const server = spawn(binPath, ['serve', '--api', '--port', String(port)], {
    cwd: tempRepo,
    env: {
      ...process.env,
      HOME: tempHome,
      DIFFSTUDY_HOME: join(tempHome, '.diffstudy'),
      DIFFSTUDY_WEB_DIR: join(repoRoot, 'src', 'web'),
      DIFFSTUDY_ARTIFACTS_DIR: '',
      OPENAI_API_KEY: '',
      ANTHROPIC_API_KEY: '',
      GOOGLE_AI_API_KEY: '',
    },
    stdio: 'ignore',
  });

  const baseUrl = `http://127.0.0.1:${port}/`;
  let serverReady = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(baseUrl, { headers: { Accept: 'application/json' } });
      if (r.ok) { serverReady = true; break; }
    } catch {}
    await sleep(150);
  }
  if (!serverReady) {
    throw new Error(`DiffStudy server did not start on ${baseUrl}`);
  }

  const { chrome, userDataDir, cdp } = await launchChrome(debugPort);

  try {
    console.log('Recording DiffStudy WebM demos...');
    await recordBrowseCompare(cdp, baseUrl);
    await recordAskAndRouting(cdp, baseUrl);
    await recordSkillsArtifacts(cdp, baseUrl);
    await recordPremergeCheck(cdp, baseUrl);
    await recordCliTuiDemo(cdp);
    console.log('All demos recorded successfully!');
  } catch (err) {
    console.error('Recording failed:', err);
    throw err;
  } finally {
    await cdp.close();
    chrome.kill('SIGKILL');
    server.kill('SIGKILL');
    await sleep(300);
    for (const p of [userDataDir, dirname(tempRepo), tempHome, binPath]) {
      try {
        rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
      } catch {}
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
