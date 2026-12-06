/**
 * DiffStudy Guide (Read mode), first-time welcome, interactive hands-on tutorials,
 * quick tour, media lightbox, and the demo's answers.
 * Exposes the Guide to the app after loading the shared shell helpers.
 * Demo answers use exactly the REST shapes in docs/specs/api.md.
 */
import { closeDialogs, showDialog } from '../js/shell.js';
import { emitEvent } from '../js/dom.js';

(function initDiffStudyGuide() {
  const ONBOARD_KEY = 'diffstudy.onboarded.v1';
  const TUTORIALS_KEY = 'diffstudy.tutorials.v1';

  const state = {
    sectionId: 'overview',
    query: '',
    fixture: null,
    tourIndex: -1,
    pendingStart: null,
    tutorial: null, // { track, index, stepDone, graduated, timer }
  };

  const SKILLS = {
    'explain-diff': { label: 'Study guide', command: 'study' },
    'visualize-diff': { label: 'Visual diagram', command: 'diagram' },
    'socratic-tutor': { label: 'Quiz me', command: 'quiz' },
    'security-audit': { label: 'Security check', command: 'security-check' },
    'audit-state-machines': { label: 'State & workflow check', command: 'state-check' },
  };

  const data = () => window.DIFFSTUDY_GUIDE_DATA || { sections: [], tourSteps: [], tutorials: [], demos: [], screenshots: [] };
  const $ = (selector, root) => (root || document).querySelector(selector);

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else if (key === 'class') node.className = value;
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  /** Same drawing as the app's inline icons (16x16 stroke 1.6). */
  function svgIcon(paths, size = 14) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    for (const [key, value] of Object.entries({
      viewBox: '0 0 16 16', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor',
      'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      class: 'icon', 'aria-hidden': 'true', focusable: 'false',
    })) svg.setAttribute(key, value);
    for (const d of paths) {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  const checkIcon = () => svgIcon(['M3 8.5l3 3 7-7']);
  const zoomIcon = () => svgIcon(['M9 3h4v4', 'M13 3L8.5 7.5', 'M7 13H3V9', 'M3 13l4.5-4.5']);
  const playIcon = () => svgIcon(['M5 3.5l8 4.5-8 4.5z']);

  /** `code` and **bold** only; text never becomes HTML. */
  function rich(text) {
    const out = [];
    const pattern = /`([^`]+)`|\*\*([^*]+)\*\*/g;
    let last = 0;
    let match;
    const source = String(text || '');
    while ((match = pattern.exec(source))) {
      if (match.index > last) out.push(source.slice(last, match.index));
      out.push(match[1] !== undefined ? el('code', {}, match[1]) : el('strong', {}, match[2]));
      last = match.index + match[0].length;
    }
    if (last < source.length) out.push(source.slice(last));
    return out;
  }

  function storageGet(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  function storageSet(key, value) {
    try { localStorage.setItem(key, value); } catch { /* storage blocked */ }
  }

  function storageRemove(key) {
    try { localStorage.removeItem(key); } catch { /* storage blocked */ }
  }

  // ---------- First-time welcome ----------

  function isFirstVisit() {
    return !storageGet(ONBOARD_KEY);
  }

  function markOnboarded() {
    storageSet(ONBOARD_KEY, '1');
  }

  function openWelcome() {
    const dialog = $('#welcomeDialog');
    if (!dialog || dialog.open) return;
    stopTutorial();
    closeDialogs();
    showDialog(dialog, { focus: '#welcomeTutorialBtn' });
  }

  function maybeShowWelcome() {
    if (!isFirstVisit()) return;
    openWelcome();
  }

  function bindWelcome() {
    const dialog = $('#welcomeDialog');
    if (!dialog) return;
    const finish = () => {
      markOnboarded();
      if (dialog.open) dialog.close();
    };
    $('#welcomeTutorialBtn')?.addEventListener('click', () => {
      finish();
      void startTutorial();
    });
    $('#welcomeGuideBtn')?.addEventListener('click', () => {
      finish();
      open('demos');
    });
    $('#welcomeSkipBtn')?.addEventListener('click', finish);
    $('#welcomeCloseBtn')?.addEventListener('click', finish);
    dialog.addEventListener('close', markOnboarded);
  }

  // ---------- Lightbox ----------

  function openLightbox(src, alt, caption, title = 'Visual') {
    const dialog = $('#guideLightbox');
    if (!dialog) return;
    $('#lightboxTitle').textContent = title;
    const media = $('#lightboxMedia');
    media.replaceChildren(el('img', { src, alt: alt || '' }));
    const cap = $('#lightboxCaption');
    cap.replaceChildren(...rich(caption || alt || ''));
    cap.hidden = !caption && !alt;
    $('#lightboxOpenTab').href = src;
    showDialog(dialog, { focus: '[data-close]' });
  }

  // ---------- Completed tutorials persistence ----------

  function completedTracks() {
    try {
      const parsed = JSON.parse(storageGet(TUTORIALS_KEY) || '[]');
      return new Set(Array.isArray(parsed) ? parsed : []);
    } catch {
      return new Set();
    }
  }

  function markTrackCompleted(trackId) {
    const set = completedTracks();
    set.add(trackId);
    storageSet(TUTORIALS_KEY, JSON.stringify([...set]));
  }

  function resetTutorials() {
    storageRemove(TUTORIALS_KEY);
    if ($('#guideDialog')?.open) {
      renderNav();
      renderStage();
    }
  }

  // ---------- Guide ----------

  function filtered() {
    const q = state.query.trim().toLowerCase();
    const sections = data().sections || [];
    if (!q) return sections;
    return sections.filter((s) => [
      s.title, s.summary, ...(s.keywords || []),
      ...(s.highlights || []).map((x) => `${x.title} ${x.body}`),
      ...(s.triggers || []).map((x) => `${x.surface} ${x.how}`),
      ...(s.commands || []).map((x) => `${x.label} ${x.code}`),
    ].join(' ').toLowerCase().includes(q));
  }

  function renderNav() {
    const nav = $('#guideNav');
    const sections = filtered();
    nav.replaceChildren();
    if (!sections.length) {
      nav.append(el('p', { class: 'guide-empty' }, 'No topic matches.'));
      return;
    }
    if (!sections.some((s) => s.id === state.sectionId)) state.sectionId = sections[0].id;
    const doneCount = completedTracks().size;
    const totalTracks = (data().tutorials || []).length;
    nav.append(el('ul', {}, sections.map((s) => {
      const badge = s.kind === 'tutorials' && totalTracks
        ? el('span', { class: 'guide-nav-badge' }, `${doneCount}/${totalTracks}`)
        : null;
      return el('li', {}, el('button', {
        type: 'button',
        class: 'guide-nav-item',
        'aria-current': s.id === state.sectionId ? 'page' : null,
        onclick: () => {
          state.sectionId = s.id;
          renderNav();
          renderStage();
          $('#guideStage').focus({ preventScroll: true });
        },
      }, el('span', {}, s.title), badge));
    })));
  }

  function copyRow(cmd) {
    const button = el('button', { type: 'button', class: 'small-btn' }, 'Copy');
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(cmd.code);
        button.textContent = 'Copied';
      } catch {
        button.textContent = 'Select it';
      }
      setTimeout(() => { button.textContent = 'Copy'; }, 1400);
    });
    return el('li', { class: 'guide-cmd' },
      el('span', { class: 'guide-cmd-label' }, cmd.label),
      el('code', {}, cmd.code),
      button);
  }

  function renderVisualFigure(visual, label = 'Diagram') {
    const open = () => openLightbox(visual.src, visual.alt, visual.caption, label);
    return el('figure', { class: 'guide-figure' },
      el('button', {
        type: 'button',
        class: 'guide-media-btn',
        'aria-label': `Inspect ${label.toLowerCase()} full size`,
        onclick: open,
      },
      el('img', { src: visual.src, alt: visual.alt, loading: 'lazy', decoding: 'async' }),
      el('span', { class: 'guide-zoom-tag', 'aria-hidden': 'true' }, zoomIcon(), 'Inspect')),
      visual.caption ? el('figcaption', {}, rich(visual.caption)) : null);
  }

  function renderVideoFigure(video, title) {
    return el('figure', { class: 'guide-video' },
      title ? el('div', { class: 'guide-video-head' }, playIcon(), el('strong', {}, title)) : null,
      el('video', {
        src: video.src || video.video,
        poster: video.poster || null,
        controls: true,
        muted: true,
        playsinline: true,
        preload: 'metadata',
      }),
      video.caption ? el('figcaption', {}, rich(video.caption)) : null);
  }

  function renderScreenshots(shots) {
    if (!shots || !shots.length) return null;
    const gridClass = shots.length > 1 ? 'guide-shots is-grid' : 'guide-shots';
    return el('div', { class: gridClass }, shots.map((shot) => el('figure', { class: 'guide-shot' },
      el('button', {
        type: 'button',
        class: 'guide-media-btn',
        'aria-label': 'Inspect screenshot full size',
        onclick: () => openLightbox(shot.src, shot.alt, shot.caption, 'Screenshot'),
      },
      el('img', { src: shot.src, alt: shot.alt, loading: 'lazy', decoding: 'async' }),
      el('span', { class: 'guide-zoom-tag', 'aria-hidden': 'true' }, zoomIcon(), 'Inspect')),
      shot.caption ? el('figcaption', {}, rich(shot.caption)) : null)));
  }

  function renderTutorialsStage(stage) {
    const tracks = data().tutorials || [];
    const done = completedTracks();

    stage.append(el('div', { class: 'guide-try' },
      el('button', {
        type: 'button',
        class: 'pri-btn',
        onclick: () => {
          const next = tracks.find((t) => !done.has(t.id)) || tracks[0];
          if (next) void startTutorial(next.id);
        },
      }, done.size > 0 && done.size < tracks.length ? 'Continue next tutorial' : 'Start from Track 1'),
      el('button', { type: 'button', class: 'sec-btn', onclick: startTour }, 'Quick 8-step tour'),
      done.size > 0 ? el('button', { type: 'button', class: 'sec-btn', onclick: resetTutorials }, 'Reset progress') : null));

    stage.append(el('ol', { class: 'tutorial-list' }, tracks.map((track, idx) => {
      const isDone = done.has(track.id);
      const bulletClass = track.goal === 'c' ? 'tutorial-bul is-c' : 'tutorial-bul is-u';
      return el('li', { class: `tutorial-item${isDone ? ' is-done' : ''}` },
        el('div', { class: 'tutorial-item-head' },
          el('span', { class: bulletClass, 'aria-hidden': 'true' }, String(idx + 1).padStart(2, '0')),
          el('div', { class: 'tutorial-item-meta' },
            el('h4', {}, track.title),
            el('span', { class: 'tutorial-duration' }, `${track.steps.length} steps · ${track.duration}`)),
          isDone ? el('span', { class: 'tutorial-done-pill' }, checkIcon(), 'Completed') : null,
          el('button', {
            type: 'button',
            class: isDone ? 'sec-btn' : 'pri-btn',
            onclick: () => void startTutorial(track.id),
          }, isDone ? 'Replay' : 'Start')),
        el('p', { class: 'tutorial-summary' }, rich(track.summary)),
        el('ol', { class: 'tutorial-steps-preview' }, track.steps.map((step) => el('li', {}, step.title))));
    })));
  }

  function renderGalleryStage(stage) {
    const demos = data().demos || [];
    const shots = data().screenshots || [];

    if (demos.length) {
      stage.append(el('h4', { class: 'guide-sub' }, 'Recorded walkthroughs'));
      stage.append(el('div', { class: 'guide-demos-list' }, demos.map((demo) => renderVideoFigure(demo, demo.title))));
    }
    if (shots.length) {
      stage.append(el('h4', { class: 'guide-sub' }, 'Workspace screenshots'));
      stage.append(renderScreenshots(shots));
    }
  }

  function renderStage() {
    const stage = $('#guideStage');
    stage.replaceChildren();
    const sections = filtered();
    if (!sections.length) {
      stage.append(el('div', { class: 'guide-empty' },
        el('p', {}, 'Nothing in the Guide matches \u201c', state.query, '\u201d.'),
        el('p', {}, 'Try tutorials, demos, check, branch, quiz, library or MCP.')));
      return;
    }
    const s = sections.find((x) => x.id === state.sectionId) || sections[0];
    stage.append(el('h3', { class: 'guide-title' }, s.title), el('p', { class: 'guide-summary' }, rich(s.summary)));

    if (s.kind === 'tutorials') {
      renderTutorialsStage(stage);
      stage.scrollTop = 0;
      return;
    }
    if (s.kind === 'gallery') {
      renderGalleryStage(stage);
      stage.scrollTop = 0;
      return;
    }

    if ((s.tryActions || []).length) {
      stage.append(el('div', { class: 'guide-try' }, s.tryActions.map((a) => el('button', {
        type: 'button',
        class: a.primary ? 'pri-btn' : 'sec-btn',
        onclick: () => void runTryAction(a.action),
      }, a.label))));
    }
    if (s.visual) stage.append(renderVisualFigure(s.visual, 'Diagram'));
    for (const extra of s.visuals || []) stage.append(renderVisualFigure(extra, 'Diagram'));
    if (s.video) stage.append(renderVideoFigure(s.video));
    if ((s.screenshots || []).length) stage.append(renderScreenshots(s.screenshots));
    if ((s.highlights || []).length) {
      stage.append(el('dl', { class: 'guide-points' }, s.highlights.map((x) => el('div', {},
        el('dt', {}, rich(x.title)),
        el('dd', {}, rich(x.body))))));
    }
    if ((s.triggers || []).length) {
      stage.append(el('h4', { class: 'guide-sub' }, 'Where to find it'),
        el('table', { class: 'guide-table' }, el('tbody', {}, s.triggers.map((t) => el('tr', {},
          el('th', { scope: 'row' }, t.surface),
          el('td', {}, rich(t.how)))))));
    }
    if ((s.commands || []).length) {
      stage.append(el('h4', { class: 'guide-sub' }, 'Commands'), el('ul', { class: 'guide-cmds' }, s.commands.map(copyRow)));
    }
    stage.scrollTop = 0;
  }

  function open(sectionId) {
    stopTutorial();
    const dialog = $('#guideDialog');
    if (sectionId && (data().sections || []).some((s) => s.id === sectionId)) {
      state.sectionId = sectionId;
      if (!filtered().some((s) => s.id === sectionId)) {
        state.query = '';
        $('#guideSearch').value = '';
      }
    }
    renderNav();
    renderStage();
    if (!dialog.open) closeDialogs();
    showDialog(dialog, { focus: '.guide-nav-item[aria-current="page"]' });
    const current = $('.guide-nav-item[aria-current="page"]', dialog);
    (current || $('#guideSearch')).focus();
  }

  function close() {
    const dialog = $('#guideDialog');
    if (dialog.open) dialog.close();
  }

  async function runTryAction(action) {
    close();
    if (action === 'start-tour') {
      startTour();
      return;
    }
    if (action === 'start-tutorial') {
      await startTutorial();
      return;
    }
    if (action && action.startsWith('tutorial:')) {
      await startTutorial(action.slice('tutorial:'.length));
      return;
    }
    const app = window.DiffStudyApp;
    if (!app) return;
    const run = {
      'demo-explain': () => app.understand(),
      'demo-check': () => app.check(),
      'demo-study': () => app.runSkill('explain-diff'),
      'demo-diagram': () => app.runSkill('visualize-diff'),
      'demo-quiz': () => app.runSkill('socratic-tutor'),
      'demo-state': () => app.runSkill('audit-state-machines'),
      'demo-security': () => app.ask('Is this safe?'),
    }[action];
    await prepareDemo(app, false, () => run?.());
  }

  // ---------- Interactive Tutorials (non-blocking hands-on coach) ----------

  function visible(node) {
    if (!node) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      && box.bottom > 0 && box.top < window.innerHeight && box.right > 0 && box.left < window.innerWidth;
  }

  function stepTarget(step) {
    if (!step) return null;
    const main = step.selector ? document.querySelector(step.selector) : null;
    if (visible(main)) return main;
    const fallback = step.fallback ? document.querySelector(step.fallback) : null;
    return visible(fallback) ? fallback : null;
  }

  function placeCoachFrame() {
    const t = state.tutorial;
    const frame = $('#coachFrame');
    if (!frame) return;
    if (!t || t.graduated) {
      frame.hidden = true;
      return;
    }
    const step = t.track.steps[t.index];
    const target = stepTarget(step);
    if (!target) {
      frame.hidden = true;
      return;
    }
    const box = target.getBoundingClientRect();
    const pad = 4;
    frame.hidden = false;
    frame.dataset.goal = t.track.goal || 'u';
    Object.assign(frame.style, {
      top: `${Math.max(2, box.top - pad)}px`,
      left: `${Math.max(2, box.left - pad)}px`,
      width: `${Math.min(window.innerWidth - 4, box.width + pad * 2)}px`,
      height: `${Math.min(window.innerHeight - 4, box.height + pad * 2)}px`,
    });
  }

  function runTutorialAction(doAction) {
    const app = window.DiffStudyApp;
    if (!app?.isDemo()) {
      stopTutorial();
      return;
    }
    const map = {
      'goto-station-1': () => app.goToStation(1),
      'goto-station-0': () => app.goToStation(0),
      'mark-read': () => app.markReadAndAdvance(),
      understand: () => app.understand(),
      diagram: () => app.runSkill('visualize-diff'),
      'jump-signal': () => {
        app.openStudy();
        const details = $('#suggestions details');
        if (details) details.open = true;
        $('button.ev', details || $('#suggestions'))?.click();
      },
      check: () => app.check(),
      'open-check-row': async () => {
        const tutorial = state.tutorial;
        const index = tutorial.index;
        const securityRow = () => $('#thread [data-row="security-audit"] details');
        if (!securityRow()) await app.check();
        if (state.tutorial !== tutorial || tutorial.index !== index || !app.isDemo()) return;
        const details = securityRow();
        if (!details) return;
        if (details.open) emitEvent('check-row-open', { row: 'security-audit' });
        else details.open = true;
        details.scrollIntoView({ block: 'nearest' });
      },
      'ask-safe': () => app.ask('Is this safe?'),
      quiz: () => app.runSkill('socratic-tutor'),
      library: () => app.openLibrary(),
    };
    void map[doAction]?.();
  }

  function renderCoach() {
    const t = state.tutorial;
    const hud = $('#coachHud');
    if (!hud) return;
    if (!t) {
      hud.hidden = true;
      $('#coachFrame').hidden = true;
      return;
    }
    hud.hidden = false;
    hud.dataset.goal = t.track.goal || 'u';
    const total = t.track.steps.length;

    if (t.graduated) {
      $('#coachTrack').textContent = t.track.title;
      $('#coachCount').textContent = 'Completed';
      $('#coachBarFill').style.width = '100%';
      $('#coachTitle').textContent = 'Track complete';
      const p = $('#coachText');
      p.replaceChildren(...rich(`You finished **${t.track.title}**. Reopen **Guide** in the top bar anytime to replay a tutorial or watch demos.`));
      $('#coachHint').hidden = true;
      const doneEl = $('#coachDone');
      doneEl.hidden = false;
      doneEl.replaceChildren(checkIcon(), ' Progress saved in this browser.');

      const tracks = data().tutorials || [];
      const done = completedTracks();
      const next = tracks.find((tr) => !done.has(tr.id));
      const actions = $('#coachActions');
      actions.replaceChildren(
        next
          ? el('button', { type: 'button', class: 'pri-btn', onclick: () => void startTutorial(next.id) }, `Next: ${next.title}`)
          : el('button', { type: 'button', class: 'pri-btn', onclick: () => { stopTutorial(); window.DiffStudyApp?.exitDemo(); } }, 'Exit demo to my repo'),
        el('button', { type: 'button', class: 'sec-btn', onclick: () => { stopTutorial(); open('tutorials'); } }, 'All tutorials'),
        next ? el('button', { type: 'button', class: 'sec-btn', onclick: () => { stopTutorial(); window.DiffStudyApp?.exitDemo(); } }, 'Exit demo') : null,
      );
      placeCoachFrame();
      return;
    }

    const step = t.track.steps[t.index];
    $('#coachTrack').textContent = t.track.title;
    $('#coachCount').textContent = `Step ${t.index + 1} of ${total}`;
    $('#coachBarFill').style.width = `${((t.index + (t.stepDone ? 1 : 0.2)) / total) * 100}%`;
    $('#coachTitle').textContent = step.title;
    const textEl = $('#coachText');
    textEl.replaceChildren(...rich(step.body));
    const hintEl = $('#coachHint');
    if (step.hint) {
      hintEl.hidden = false;
      hintEl.replaceChildren(...rich(step.hint));
    } else {
      hintEl.hidden = true;
    }
    const doneEl = $('#coachDone');
    if (t.stepDone) {
      doneEl.hidden = false;
      doneEl.replaceChildren(checkIcon(), ' Nice — step completed.');
    } else {
      doneEl.hidden = true;
    }

    const isLast = t.index === total - 1;
    const actions = $('#coachActions');
    actions.replaceChildren(
      !t.stepDone && step.doAction
        ? el('button', { type: 'button', class: 'pri-btn', onclick: () => runTutorialAction(step.doAction) }, step.actionLabel || 'Do it for me')
        : null,
      t.stepDone || !step.completeEvent
        ? el('button', { type: 'button', class: 'pri-btn', onclick: advanceTutorial }, isLast ? 'Finish track' : 'Next step')
        : el('button', { type: 'button', class: 'sec-btn', onclick: advanceTutorial }, isLast ? 'Finish' : 'Skip'),
      el('button', { type: 'button', class: 'sec-btn', onclick: () => { stopTutorial(); open('tutorials'); } }, 'Tracks'),
    );

    const target = stepTarget(step);
    if (target) target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    placeCoachFrame();
  }

  function advanceTutorial() {
    const t = state.tutorial;
    if (!t) return;
    clearTimeout(t.timer);
    t.timer = 0;
    if (t.index + 1 >= t.track.steps.length) {
      t.graduated = true;
      markTrackCompleted(t.track.id);
      renderCoach();
      return;
    }
    t.index += 1;
    t.stepDone = false;
    if (t.track.steps[t.index].id === 'start-quiz' && window.DiffStudyApp?.quizActive()) {
      completeStep(t);
    } else renderCoach();
  }

  function scheduleAdvance(t, delay) {
    if (!t || !t.stepDone || t.graduated || t.timer || $('dialog[open]')) return;
    t.timer = setTimeout(() => {
      t.timer = 0;
      if (state.tutorial === t && window.DiffStudyApp?.isDemo() && !$('dialog[open]')) advanceTutorial();
    }, delay);
  }

  function completeStep(t) {
    t.stepDone = true;
    renderCoach();
    scheduleAdvance(t, 950);
  }

  function handleTutorialEvent(event) {
    if (!window.DiffStudyApp?.isDemo()) {
      if (state.tutorial || event.detail?.type === 'view-change') stopTutorial();
      return;
    }
    const t = state.tutorial;
    if (!t || t.graduated || t.stepDone) return;
    const step = t.track.steps[t.index];
    const detail = event.detail || {};
    if (detail.type !== step.completeEvent) return;
    if (detail.type === 'station-read' && detail.read !== true) return;
    if (detail.type === 'check-row-open' && !['security-audit', 'audit-state-machines'].includes(detail.row)) return;
    completeStep(t);
  }

  async function prepareDemo(app, tutorial, onReady) {
    stopTutorial();
    closeDialogs();
    const start = new AbortController();
    state.pendingStart = start;
    try {
      const ready = await app.startDemo({ signal: start.signal, tutorial });
      if (ready && !start.signal.aborted && app.isDemo()) return await onReady();
    } finally {
      if (state.pendingStart === start) state.pendingStart = null;
    }
  }

  async function startTutorial(trackId) {
    markOnboarded();
    const tracks = data().tutorials || [];
    const done = completedTracks();
    const track = (trackId && tracks.find((tr) => tr.id === trackId))
      || tracks.find((tr) => !done.has(tr.id))
      || tracks[0];
    const app = window.DiffStudyApp;
    if (!track || !app) return;
    await prepareDemo(app, true, () => {
      state.tutorial = { track, index: 0, stepDone: false, graduated: false, timer: 0 };
      renderCoach();
    });
  }

  function stopTutorial() {
    state.pendingStart?.abort();
    state.pendingStart = null;
    if (!state.tutorial) return;
    clearTimeout(state.tutorial.timer);
    state.tutorial = null;
    renderCoach();
  }

  function bindTutorial() {
    window.addEventListener('diffstudy:event', handleTutorialEvent);
    $('#coachCloseBtn')?.addEventListener('click', stopTutorial);
    window.addEventListener('resize', placeCoachFrame);
    window.addEventListener('scroll', placeCoachFrame, true);
    $('#thread')?.addEventListener('toggle', (event) => {
      const target = event.target;
      const row = target.tagName === 'DETAILS' && target.open && target.closest('.check-row');
      if (row) emitEvent('check-row-open', { row: row.dataset.row });
    }, true);
    document.addEventListener('close', (event) => {
      if (event.target.tagName === 'DIALOG') scheduleAdvance(state.tutorial, 350);
    }, true);
  }

  // ---------- Quick Tour (modal spotlight) ----------

  function placeTour(target) {
    const ring = $('#tourRing');
    const card = $('#tourCard');
    const margin = 12;
    $('#tourDialog').classList.toggle('has-target', Boolean(target));
    if (target) {
      const box = target.getBoundingClientRect();
      const pad = 4;
      Object.assign(ring.style, {
        display: 'block',
        top: `${Math.max(2, box.top - pad)}px`,
        left: `${Math.max(2, box.left - pad)}px`,
        width: `${Math.min(window.innerWidth - 4, box.width + pad * 2)}px`,
        height: `${Math.min(window.innerHeight - 4, box.height + pad * 2)}px`,
      });
    } else {
      ring.style.display = 'none';
    }
    const cw = card.offsetWidth;
    const ch = card.offsetHeight;
    let top = (window.innerHeight - ch) / 2;
    let left = (window.innerWidth - cw) / 2;
    if (target) {
      const box = target.getBoundingClientRect();
      const roomRight = window.innerWidth - box.right;
      if (box.bottom + margin + ch < window.innerHeight - margin) {
        top = box.bottom + margin;
        left = box.left;
      } else if (box.top - margin - ch > margin) {
        top = box.top - margin - ch;
        left = box.left;
      } else if (roomRight > cw + margin * 2) {
        left = box.right + margin;
        top = box.top;
      } else if (box.left > cw + margin * 2) {
        left = box.left - margin - cw;
        top = box.top;
      }
    }
    card.style.left = `${Math.round(Math.max(margin, Math.min(left, window.innerWidth - cw - margin)))}px`;
    card.style.top = `${Math.round(Math.max(margin, Math.min(top, window.innerHeight - ch - margin)))}px`;
  }

  function showStep(index) {
    const steps = data().tourSteps || [];
    if (index < 0 || index >= steps.length) {
      endTour();
      return;
    }
    state.tourIndex = index;
    const step = steps[index];
    const target = stepTarget(step);
    if (target) target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    $('#tourTitle').textContent = step.title;
    $('#tourText').textContent = step.body;
    $('#tourCount').textContent = `${index + 1} of ${steps.length}`;
    $('#tourPrev').hidden = index === 0;
    $('#tourNext').textContent = index === steps.length - 1 ? 'Done' : 'Next';
    placeTour(target);
    $('#tourNext').focus();
  }

  function startTour() {
    close();
    stopTutorial();
    markOnboarded();
    const dialog = $('#tourDialog');
    if (!dialog.open) closeDialogs();
    showDialog(dialog, { focus: '#tourNext' });
    showStep(0);
  }

  function endTour() {
    const dialog = $('#tourDialog');
    if (dialog.open) dialog.close();
  }

  function bindTour() {
    const dialog = $('#tourDialog');
    $('#tourNext').addEventListener('click', () => showStep(state.tourIndex + 1));
    $('#tourPrev').addEventListener('click', () => showStep(state.tourIndex - 1));
    $('#tourClose').addEventListener('click', endTour);
    dialog.addEventListener('close', () => {
      state.tourIndex = -1;
      storageSet('diffstudy.tour.v2', 'seen');
    });
    window.addEventListener('resize', () => {
      if (dialog.open && state.tourIndex >= 0) placeTour(stepTarget(data().tourSteps[state.tourIndex]));
    });
  }

  // ---------- Demo answers (REST contract shapes) ----------

  async function loadFixture() {
    if (state.fixture) return state.fixture;
    const res = await fetch('/guide/demo-fixture.json', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('The demo could not be loaded.');
    const fixture = await res.json();
    if (!fixture?.diff?.target || !Array.isArray(fixture.diff.files) || !fixture.responses) {
      throw new Error('The demo fixture is missing its workspace data.');
    }
    state.fixture = fixture;
    return fixture;
  }

  function resolveSkill(input) {
    const value = String(input || '').trim().replace(/^\//, '').toLowerCase();
    for (const [id, skill] of Object.entries(SKILLS)) {
      if (value === id || value === skill.command || value === skill.label.toLowerCase()) return id;
    }
    return null;
  }

  const ok = (payload) => ({ success: true, data: payload });
  const fail = (error, hint, code) => ({ success: false, error, ...(hint ? { hint } : {}), ...(code ? { code } : {}) });
  function wait(ms, signal) {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (ready) => {
        signal?.removeEventListener('abort', cancel);
        resolve(ready);
      };
      const timer = setTimeout(() => finish(true), ms);
      const cancel = () => {
        clearTimeout(timer);
        finish(false);
      };
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  const demoEnded = () => fail('The demo session ended.', undefined, 'demo-ended');

  function artifactFor(fixture, skillId) {
    const entry = (fixture.artifacts || []).find((a) => a.skillId === skillId);
    return entry ? { name: entry.name, path: entry.path, url: entry.url, label: entry.label } : undefined;
  }

  function skillResult(fixture, skillId, extra) {
    const r = fixture.responses;
    const label = SKILLS[skillId].label;
    const base = { llmAvailable: true, skillId, label, cached: false, provenance: fixture.provenance, ...extra };
    if (skillId === 'explain-diff' || skillId === 'visualize-diff') {
      const artifact = artifactFor(fixture, skillId);
      return { ...base, content: `${label} saved to the Library.`, html: Boolean(artifact), artifact };
    }
    if (skillId === 'socratic-tutor') return { ...base, content: r.quiz[0], quiz: true };
    return { ...base, content: r.skills[skillId] };
  }

  function briefFor(fixture, skillName) {
    const id = skillName === 'check' ? 'check' : resolveSkill(skillName) || 'explain-diff';
    const title = id === 'check' ? 'Check' : SKILLS[id].label;
    const command = id === 'check' ? 'check' : SKILLS[id].command;
    const files = fixture.diff.files.map((f) => `- ${f.newFile} (+${f.additions} \u2212${f.deletions})`).join('\n');
    return {
      skillId: id,
      title,
      command: `diffstudy brief ${command} --base main --head feature/session-guard`,
      text: `# ${title} brief (demo)\n\nThis is the demo PR, so this brief is a short stand-in. In a real repository the brief carries the skill instructions and the diff, budgeted to 1,500 lines, for your AI app to build the result with its own model.\n\nFiles in the demo PR:\n${files}\n`,
      omittedFiles: [{ file: 'bun.lock', additions: 4, deletions: 4, reason: 'lockfile' }],
    };
  }

  function route(fixture, question) {
    const text = String(question || '').toLowerCase();
    for (const rule of fixture.responses.ask.routes) {
      if (new RegExp(rule.pattern, 'i').test(text)) return rule;
    }
    return null;
  }

  // Plays a Check the way the server streams one: the parts, then each part
  // as it finishes (review first, the security check last), then the reply.
  async function streamCheck(check, onEvent, signal, start = {}) {
    const emit = typeof onEvent === 'function' ? onEvent : () => {};
    const sections = check.sections;
    const plan = { run: check.plan.run.filter((id) => id !== 'review'), skipped: check.plan.skipped || [] };
    if (!await wait(250, signal) || signal?.aborted) return false;
    emit({ event: 'start', ...start, plan, parts: sections.map(({ id, label, icon }) => ({ id, label, icon })) });
    const order = ['review', 'audit-state-machines', 'security-audit']
      .map((id) => sections.find((section) => section.id === id))
      .filter(Boolean);
    for (const section of sections) if (!order.includes(section)) order.push(section);
    for (const [index, section] of order.entries()) {
      if (!await wait(index === 0 ? 700 : 650, signal) || signal?.aborted) return false;
      emit({ event: 'section', section, done: index + 1, total: order.length });
    }
    return !signal?.aborted;
  }

  async function handleDemoRequest(path, params, onEvent, signal) {
    const fixture = await loadFixture();
    if (signal?.aborted) return demoEnded();
    const r = fixture.responses;
    const p = params || {};
    switch (path) {
      case '/diff':
        return ok(fixture.diff);
      case '/skills/suggest':
        return ok(fixture.suggest);
      case '/skills/cached':
        return ok({ diffHash: fixture.suggest.diffHash, results: [] });
      case '/artifacts':
        return ok(fixture.artifacts);
      case '/brief':
        return ok(briefFor(fixture, p.skill));
      case '/explain':
        if (!await wait(500, signal) || signal?.aborted) return demoEnded();
        return ok({ llmAvailable: true, content: r.explain.content, cached: false, provenance: fixture.provenance, followUps: r.explain.followUps });
      case '/summary':
        if (!await wait(300, signal) || signal?.aborted) return demoEnded();
        return ok({ llmAvailable: true, skillId: 'summary', label: 'Summary', content: r.summary, cached: false, provenance: fixture.provenance });
      case '/review':
        if (!await wait(500, signal) || signal?.aborted) return demoEnded();
        return ok({ llmAvailable: true, skillId: 'review', label: 'Code review', content: r.review.content, verdict: r.review.verdict, cached: false, provenance: fixture.provenance });
      case '/check':
        if (!await streamCheck(r.check, onEvent, signal)) return demoEnded();
        return ok({ llmAvailable: true, ...r.check, provenance: fixture.provenance });
      case '/run': {
        const id = resolveSkill(p.skill);
        if (!id) return fail(`Unknown skill '${p.skill}'.`, 'Use study, diagram, quiz, security-check or state-check.', 'unknown-skill');
        if (!await wait(id === 'socratic-tutor' ? 400 : 700, signal) || signal?.aborted) return demoEnded();
        return ok(skillResult(fixture, id));
      }
      case '/ask': {
        if (!await wait(500, signal) || signal?.aborted) return demoEnded();
        const explicit = p.skill ? resolveSkill(p.skill) : null;
        if (explicit === 'socratic-tutor') {
          const turn = Math.min(Math.ceil((p.history || []).length / 2), r.quiz.length - 1);
          return ok({
            llmAvailable: true,
            route: { kind: 'skill', skillId: 'socratic-tutor', label: 'Quiz me', matched: null },
            skillId: 'socratic-tutor', label: 'Quiz me', cached: false,
            content: r.quiz[turn], provenance: fixture.provenance, quiz: true,
          });
        }
        const hit = p.route === false ? null : route(fixture, String(p.question || '').split('\n\n(I am reading')[0]);
        if (hit && hit.kind === 'check') {
          const routeInfo = { kind: 'check', label: 'Check', matched: hit.matched };
          if (!await streamCheck(r.check, onEvent, signal, { route: routeInfo })) return demoEnded();
          return ok({
            llmAvailable: true,
            route: { kind: 'check', label: 'Check', matched: hit.matched },
            content: r.check.verdict,
            provenance: fixture.provenance,
            check: { plan: r.check.plan, verdict: r.check.verdict, verdictLevel: r.check.verdictLevel, incomplete: r.check.incomplete, sections: r.check.sections },
          });
        }
        if (hit) {
          const result = skillResult(fixture, hit.skillId);
          return ok({ ...result, route: { kind: 'skill', skillId: hit.skillId, label: hit.label, matched: hit.matched } });
        }
        const reading = String(p.question || '').match(/\(I am reading (.+?)\.\)/);
        const byFile = reading && r.ask.byFile[reading[1]];
        return ok({ llmAvailable: true, route: null, content: byFile || r.ask.generic, provenance: fixture.provenance });
      }
      default:
        return fail('The demo does not answer this request.', 'Exit the demo to use your own repository.');
    }
  }

  // ---------- Wiring ----------

  function bind() {
    const dialog = $('#guideDialog');
    if (!dialog) return;
    $('#guideSearch').addEventListener('input', (event) => {
      state.query = event.target.value;
      renderNav();
      renderStage();
    });
    $('#guideTutorialBtn')?.addEventListener('click', () => void startTutorial());
    $('#guideDemoBtn').addEventListener('click', () => void runTryAction('demo-diff'));
    $('#guideTourBtn').addEventListener('click', startTour);
    dialog.addEventListener('close', () => {
      if (location.hash.startsWith('#guide')) history.replaceState(history.state, '', location.pathname === '/guide' ? `/${location.search}` : location.pathname + location.search);
      else if (location.pathname === '/guide') history.replaceState(history.state, '', `/${location.search}`);
    });
    bindWelcome();
    bindTutorial();
    bindTour();
  }

  window.DiffStudyGuide = {
    open,
    close,
    openWelcome,
    maybeShowWelcome,
    isFirstVisit,
    startTutorial,
    stopTutorial,
    startTour,
    endTour,
    loadFixture,
    handleDemoRequest,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
