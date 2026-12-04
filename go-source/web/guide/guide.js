/**
 * DiffStudy Guide (Read mode), the tour, and the demo's answers.
 * Classic script: it runs before the app module and exposes window.DiffStudyGuide.
 * Demo answers use exactly the REST shapes in docs/specs/api.md.
 */
(function initDiffStudyGuide() {
  const state = {
    sectionId: 'overview',
    query: '',
    fixture: null,
    tourIndex: -1,
    guideOpener: null,
    tourOpener: null,
  };

  const SKILLS = {
    'explain-diff': { label: 'Study guide', command: 'study' },
    anatomy: { label: 'Visual diagram', command: 'diagram' },
    'socratic-tutor': { label: 'Quiz me', command: 'quiz' },
    'security-audit': { label: 'Security check', command: 'security-check' },
    'audit-state-machines': { label: 'State & workflow check', command: 'state-check' },
  };

  const data = () => window.DIFFSTUDY_GUIDE_DATA || { sections: [], tourSteps: [] };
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

  /** Same drawing as the app's `external` icon in js/dom.js. */
  function externalIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    for (const [key, value] of Object.entries({
      viewBox: '0 0 16 16', width: '14', height: '14', fill: 'none', stroke: 'currentColor',
      'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      class: 'icon', 'aria-hidden': 'true', focusable: 'false',
    })) svg.setAttribute(key, value);
    for (const d of ['M9 3h4v4', 'M13 3L7.5 8.5', 'M11 9.5V13H3V5h3.5']) {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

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
    nav.append(el('ul', {}, sections.map((s) => el('li', {}, el('button', {
      type: 'button',
      class: 'guide-nav-item',
      'aria-current': s.id === state.sectionId ? 'page' : null,
      onclick: () => {
        state.sectionId = s.id;
        renderNav();
        renderStage();
        $('#guideStage').focus({ preventScroll: true });
      },
    }, s.title)))));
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

  function renderStage() {
    const stage = $('#guideStage');
    stage.replaceChildren();
    const sections = filtered();
    if (!sections.length) {
      stage.append(el('div', { class: 'guide-empty' },
        el('p', {}, 'Nothing in the Guide matches \u201c', state.query, '\u201d.'),
        el('p', {}, 'Try check, branch, quiz, library or MCP.')));
      return;
    }
    const s = sections.find((x) => x.id === state.sectionId) || sections[0];
    stage.append(el('h3', { class: 'guide-title' }, s.title), el('p', { class: 'guide-summary' }, rich(s.summary)));

    if ((s.tryActions || []).length) {
      stage.append(el('div', { class: 'guide-try' }, s.tryActions.map((a) => el('button', {
        type: 'button',
        class: a.primary ? 'pri-btn' : 'sec-btn',
        onclick: () => void runTryAction(a.action),
      }, a.label))));
    }
    if (s.visual) {
      stage.append(el('figure', { class: 'guide-figure' },
        el('img', { src: s.visual.src, alt: s.visual.alt, loading: 'lazy', decoding: 'async' }),
        s.visual.caption ? el('figcaption', {}, rich(s.visual.caption)) : null,
        el('a', { class: 'guide-figure-open', href: s.visual.src, target: '_blank', rel: 'noopener' }, 'Open the diagram full size', externalIcon())));
    }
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
    const dialog = $('#guideDialog');
    if (sectionId && (data().sections || []).some((s) => s.id === sectionId)) state.sectionId = sectionId;
    renderNav();
    renderStage();
    if (!dialog.open) {
      const active = document.activeElement;
      state.guideOpener = active && active !== document.body ? active : null;
      for (const other of document.querySelectorAll('dialog[open]')) other.close();
      dialog.showModal();
    }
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
    const app = window.DiffStudyApp;
    if (!app) return;
    await app.startDemo();
    const run = {
      'demo-explain': () => app.understand(),
      'demo-check': () => app.check(),
      'demo-study': () => app.runSkill('explain-diff'),
      'demo-diagram': () => app.runSkill('anatomy'),
      'demo-quiz': () => app.runSkill('socratic-tutor'),
      'demo-state': () => app.runSkill('audit-state-machines'),
      'demo-security': () => app.ask('Is this safe?'),
    }[action];
    if (run) await run();
  }

  // ---------- Tour ----------

  function visible(node) {
    if (!node) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      && box.bottom > 0 && box.top < window.innerHeight && box.right > 0 && box.left < window.innerWidth;
  }

  function stepTarget(step) {
    const main = document.querySelector(step.selector);
    if (visible(main)) return main;
    const fallback = step.fallback ? document.querySelector(step.fallback) : null;
    return visible(fallback) ? fallback : null;
  }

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
    const dialog = $('#tourDialog');
    if (!dialog.open) {
      const active = document.activeElement;
      state.tourOpener = active && active !== document.body ? active : null;
      for (const other of document.querySelectorAll('dialog[open]')) other.close();
      dialog.showModal();
    }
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
      try { localStorage.setItem('diffstudy.tour.v2', 'seen'); } catch { /* storage blocked */ }
      if (state.tourOpener && state.tourOpener.isConnected) state.tourOpener.focus({ preventScroll: true });
      state.tourOpener = null;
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
    state.fixture = await res.json();
    return state.fixture;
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
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function artifactFor(fixture, skillId) {
    const entry = (fixture.artifacts || []).find((a) => a.skillId === skillId);
    return entry ? { name: entry.name, path: entry.path, url: entry.url, label: entry.label } : undefined;
  }

  function skillResult(fixture, skillId, extra) {
    const r = fixture.responses;
    const label = SKILLS[skillId].label;
    const base = { llmAvailable: true, skillId, label, cached: false, provenance: fixture.provenance, ...extra };
    if (skillId === 'explain-diff' || skillId === 'anatomy') {
      const artifact = artifactFor(fixture, skillId);
      return { ...base, content: `${label} saved to the Library.`, artifact };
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
  async function streamCheck(check, onEvent, start = {}) {
    const emit = typeof onEvent === 'function' ? onEvent : () => {};
    const sections = check.sections;
    const plan = { run: check.plan.run.filter((id) => id !== 'review'), skipped: check.plan.skipped || [] };
    await wait(250);
    emit({ event: 'start', ...start, plan, parts: sections.map(({ id, label, icon }) => ({ id, label, icon })) });
    const order = ['review', 'audit-state-machines', 'security-audit']
      .map((id) => sections.find((section) => section.id === id))
      .filter(Boolean);
    for (const section of sections) if (!order.includes(section)) order.push(section);
    for (const [index, section] of order.entries()) {
      await wait(index === 0 ? 700 : 650);
      emit({ event: 'section', section, done: index + 1, total: order.length });
    }
  }

  async function handleDemoRequest(path, params, onEvent) {
    const fixture = await loadFixture();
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
        await wait(500);
        return ok({ llmAvailable: true, content: r.explain.content, cached: false, provenance: fixture.provenance, followUps: r.explain.followUps });
      case '/summary':
        await wait(300);
        return ok({ llmAvailable: true, skillId: 'summary', label: 'Summary', content: r.summary, cached: false, provenance: fixture.provenance });
      case '/review':
        await wait(500);
        return ok({ llmAvailable: true, skillId: 'review', label: 'Code review', content: r.review.content, verdict: r.review.verdict, cached: false, provenance: fixture.provenance });
      case '/check':
        await streamCheck(r.check, onEvent);
        return ok({ llmAvailable: true, ...r.check, provenance: fixture.provenance });
      case '/run': {
        const id = resolveSkill(p.skill);
        if (!id) return fail(`Unknown skill '${p.skill}'.`, 'Use study, diagram, quiz, security-check or state-check.', 'unknown-skill');
        await wait(id === 'socratic-tutor' ? 400 : 700);
        return ok(skillResult(fixture, id));
      }
      case '/ask': {
        await wait(500);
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
          await streamCheck(r.check, onEvent, { route: routeInfo });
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
    $('#guideDemoBtn').addEventListener('click', () => void runTryAction('demo-diff'));
    $('#guideTourBtn').addEventListener('click', startTour);
    dialog.addEventListener('close', () => {
      if (location.hash.startsWith('#guide')) history.replaceState(history.state, '', location.pathname === '/guide' ? `/${location.search}` : location.pathname + location.search);
      else if (location.pathname === '/guide') history.replaceState(history.state, '', `/${location.search}`);
      if (state.guideOpener && state.guideOpener.isConnected) state.guideOpener.focus({ preventScroll: true });
      state.guideOpener = null;
    });
    bindTour();
  }

  window.DiffStudyGuide = { open, close, startTour, endTour, loadFixture, handleDemoRequest };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
