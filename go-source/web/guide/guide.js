/**
 * DiffStudy In-App Guide, Interactive Demo Mode & Onboarding Tour
 */
(function initDiffStudyGuide() {
  const state = {
    activeSectionId: 'overview',
    searchQuery: '',
    demoActive: false,
    demoFixture: null,
    demoTutorTurn: 0,
    tourIndex: -1,
    tourBackdrop: null,
    tourPopover: null,
    tourHighlightedEl: null,
  };

  function getData() {
    return window.DIFFSTUDY_GUIDE_DATA || { sections: [], tourSteps: [] };
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML;
  }

  function formatInlineMarkdown(text) {
    return escapeHtml(text)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  }

  async function ensureDemoFixture() {
    if (state.demoFixture) return state.demoFixture;
    const res = await fetch('/guide/demo-fixture.json');
    if (!res.ok) throw new Error('Could not load demo fixture');
    state.demoFixture = await res.json();
    return state.demoFixture;
  }

  async function fetchSampleArtifactHtml(skillId) {
    const fixture = await ensureDemoFixture();
    const url = fixture.artifacts && fixture.artifacts[skillId];
    if (!url) return null;
    const res = await fetch(url);
    if (!res.ok) return null;
    return await res.text();
  }

  function filteredSections() {
    const sections = getData().sections || [];
    const q = state.searchQuery.trim().toLowerCase();
    if (!q) return sections;
    return sections.filter((section) => {
      const hay = [
        section.title,
        section.summary,
        section.badge,
        ...(section.keywords || []),
        ...(section.highlights || []).map((h) => `${h.title} ${h.body}`),
        ...(section.triggers || []).map((t) => `${t.surface} ${t.how}`),
        ...(section.commands || []).map((c) => `${c.label} ${c.code}`),
      ].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function renderNav() {
    const navEl = document.getElementById('guideNav');
    if (!navEl) return;
    const sections = filteredSections();
    if (sections.length === 0) {
      navEl.innerHTML = '<div class="guide-empty-search" style="padding:16px;font-size:12px;">No matching topics</div>';
      return;
    }

    if (!sections.some((s) => s.id === state.activeSectionId)) {
      state.activeSectionId = sections[0].id;
    }

    navEl.innerHTML = sections.map((section) => `
      <button type="button"
        class="guide-nav-item${section.id === state.activeSectionId ? ' active' : ''}"
        data-guide-section="${escapeHtml(section.id)}"
        aria-current="${section.id === state.activeSectionId ? 'page' : 'false'}">
        <span class="guide-nav-icon" aria-hidden="true">${escapeHtml(section.icon)}</span>
        <span>${escapeHtml(section.title)}</span>
      </button>
    `).join('');

    navEl.querySelectorAll('[data-guide-section]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeSectionId = btn.dataset.guideSection;
        renderNav();
        renderStage();
      });
    });
  }

  function renderStage() {
    const stageEl = document.getElementById('guideStage');
    if (!stageEl) return;

    const sections = filteredSections();
    if (sections.length === 0) {
      stageEl.innerHTML = `
        <div class="guide-empty-search">
          <p>No guide sections matched "<strong>${escapeHtml(state.searchQuery)}</strong>".</p>
          <p style="margin-top:8px;font-size:12px;">Try searching for <code>check</code>, <code>anatomy</code>, <code>branch</code>, <code>tutor</code>, or <code>mcp</code>.</p>
        </div>
      `;
      return;
    }

    const section = sections.find((s) => s.id === state.activeSectionId) || sections[0];
    const tryActionsHtml = (section.tryActions || []).length > 0
      ? `<div class="guide-try-row">
          ${section.tryActions.map((act) => `
            <button type="button" class="btn ${act.primary ? 'btn-primary' : ''}" data-try-action="${escapeHtml(act.action)}">
              ${escapeHtml(act.label)}
            </button>
          `).join('')}
        </div>`
      : '';

    const visualHtml = section.visual
      ? `<figure class="guide-figure">
          <img src="${escapeHtml(section.visual.src)}" alt="${escapeHtml(section.visual.alt)}" loading="lazy" />
          ${section.visual.caption ? `<figcaption>${formatInlineMarkdown(section.visual.caption)}</figcaption>` : ''}
        </figure>`
      : '';

    const videoHtml = section.demoVideo
      ? `<div class="guide-video-card">
          <div class="guide-video-header">
            <span>🎬 ${escapeHtml(section.demoVideo.title)}</span>
            <span style="font-size:11px;color:var(--text-muted);font-weight:500;">WebM Demo</span>
          </div>
          <video class="guide-video-player" controls loop muted playsinline preload="metadata">
            <source src="${escapeHtml(section.demoVideo.src)}" type="video/webm" />
            Your browser does not support WebM video playback.
          </video>
        </div>`
      : '';

    const mediaBlock = (visualHtml || videoHtml)
      ? `<div class="guide-media-grid">${videoHtml}${visualHtml}</div>`
      : '';

    const highlightsHtml = (section.highlights || []).length > 0
      ? `<div class="guide-highlights">
          ${section.highlights.map((item) => `
            <div class="guide-card">
              <h4>${formatInlineMarkdown(item.title)}</h4>
              <p>${formatInlineMarkdown(item.body)}</p>
            </div>
          `).join('')}
        </div>`
      : '';

    const triggersHtml = (section.triggers || []).length > 0
      ? `<div class="guide-block-title">How to use it across surfaces</div>
         <table class="guide-table">
           <tbody>
             ${section.triggers.map((row) => `
               <tr>
                 <th>${escapeHtml(row.surface)}</th>
                 <td>${formatInlineMarkdown(row.how)}</td>
               </tr>
             `).join('')}
           </tbody>
         </table>`
      : '';

    const commandsHtml = (section.commands || []).length > 0
      ? `<div class="guide-block-title">Copyable Commands</div>
         <div class="guide-commands">
           ${section.commands.map((cmd, idx) => `
             <div class="guide-cmd-row">
               <div class="guide-cmd-meta">
                 <span class="guide-cmd-label">${escapeHtml(cmd.label)}</span>
                 <code class="guide-cmd-code">${escapeHtml(cmd.code)}</code>
               </div>
               <button type="button" class="btn btn-sm" data-copy-cmd="${idx}">Copy</button>
             </div>
           `).join('')}
         </div>`
      : '';

    stageEl.innerHTML = `
      <div class="guide-section-header">
        <div>
          <span class="guide-badge">${escapeHtml(section.badge || 'Guide')}</span>
          <h3>${escapeHtml(section.icon)} ${escapeHtml(section.title)}</h3>
          <p class="guide-summary">${formatInlineMarkdown(section.summary)}</p>
        </div>
      </div>
      ${tryActionsHtml}
      ${mediaBlock}
      ${highlightsHtml}
      ${triggersHtml}
      ${commandsHtml}
    `;

    stageEl.scrollTop = 0;

    stageEl.querySelectorAll('[data-try-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void runTryAction(btn.dataset.tryAction);
      });
    });

    stageEl.querySelectorAll('[data-copy-cmd]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.copyCmd);
        const cmd = section.commands && section.commands[idx];
        if (!cmd) return;
        try {
          await navigator.clipboard.writeText(cmd.code);
          btn.textContent = 'Copied ✓';
          setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
        } catch {
          btn.textContent = 'Select manually';
        }
      });
    });
  }

  function closeGuide() {
    const dialog = document.getElementById('guideDialog');
    if (dialog && dialog.open) {
      dialog.querySelectorAll('video').forEach((video) => video.pause());
      dialog.close();
    }
  }

  function openGuide(sectionId) {
    const dialog = document.getElementById('guideDialog');
    if (!dialog) return;
    if (sectionId && (getData().sections || []).some((s) => s.id === sectionId)) {
      state.activeSectionId = sectionId;
    }
    renderNav();
    renderStage();
    if (!dialog.open) {
      dialog.showModal();
    }
  }

  // ============================================
  // Interactive Demo Mode (Zero-Token Sandbox)
  // ============================================

  function setDemoBannerVisible(visible) {
    const banner = document.getElementById('demoBanner');
    if (banner) banner.hidden = !visible;
  }

  async function enterDemoMode() {
    const fixture = await ensureDemoFixture();
    state.demoActive = true;
    state.demoTutorTurn = 0;
    setDemoBannerVisible(true);

    if (window.DiffStudyApp && typeof window.DiffStudyApp.loadDemoDiff === 'function') {
      window.DiffStudyApp.loadDemoDiff(fixture);
    }
    return fixture;
  }

  function exitDemoMode() {
    if (!state.demoActive) return;
    state.demoActive = false;
    state.demoTutorTurn = 0;
    setDemoBannerVisible(false);
    if (window.DiffStudyApp && typeof window.DiffStudyApp.exitDemoDiff === 'function') {
      window.DiffStudyApp.exitDemoDiff();
    }
  }

  async function runTryAction(action) {
    closeGuide();
    if (action === 'start-tour') {
      startTour();
      return;
    }

    await enterDemoMode();

    const app = window.DiffStudyApp;
    if (!app) return;

    switch (action) {
      case 'demo-diff':
        break;
      case 'demo-explain':
        await app.triggerAction('explain');
        break;
      case 'demo-check':
        await app.triggerAction('check');
        break;
      case 'demo-study':
        await app.triggerSkill('explain-diff');
        break;
      case 'demo-anatomy':
        await app.triggerSkill('anatomy');
        break;
      case 'demo-tutor':
        await app.triggerSkill('socratic-tutor');
        break;
      case 'demo-security':
        await app.sendChat('Is this safe?');
        break;
      case 'demo-state':
        await app.triggerSkill('audit-state-machines');
        break;
    }
  }

  async function handleDemoRequest(kind, payload = {}) {
    const fixture = await ensureDemoFixture();
    const responses = fixture.responses || {};

    if (kind === 'suggest') {
      return { success: true, data: fixture.suggestions };
    }
    if (kind === 'explain') {
      return { success: true, data: { explanation: responses.explain, llmAvailable: true } };
    }
    if (kind === 'summary') {
      return { success: true, data: { summary: responses.summary, llmAvailable: true } };
    }
    if (kind === 'review') {
      const reviewSection = (responses.check?.sections || [])[0];
      return { success: true, data: { review: reviewSection?.content || responses.explain, llmAvailable: true } };
    }
    if (kind === 'check') {
      return { success: true, data: responses.check };
    }
    if (kind === 'skill') {
      const skillId = payload.skillId;
      if (skillId === 'explain-diff' || skillId === 'anatomy') {
        const html = await fetchSampleArtifactHtml(skillId);
        return {
          success: true,
          data: {
            skill: skillId,
            html,
            cached: true,
            suggestedFilename: `demo-${skillId}.html`,
          },
        };
      }
      if (skillId === 'socratic-tutor') {
        const turns = responses.tutor || [];
        const isFollowUp = Boolean(payload.message);
        const turnIndex = isFollowUp ? Math.min(state.demoTutorTurn + 1, turns.length - 1) : 0;
        state.demoTutorTurn = turnIndex;
        return {
          success: true,
          data: {
            skill: 'socratic-tutor',
            content: turns[turnIndex] || 'Great work completing the demo tutoring loop!',
            llmAvailable: true,
          },
        };
      }
      if (skillId === 'security-audit' || skillId === 'audit-state-machines') {
        return {
          success: true,
          data: {
            skill: skillId,
            content: responses[skillId] || 'Demo audit complete.',
            suggestedFilename: `demo-${skillId}.md`,
            llmAvailable: true,
          },
        };
      }
    }
    if (kind === 'ask') {
      const q = String(payload.question || '').toLowerCase();
      if (/\b(quiz|tutor|teach|drill)\s+me\b|\bhelp me master\b/.test(q)) {
        state.demoTutorTurn = 0;
        return {
          success: true,
          data: {
            skill: 'socratic-tutor',
            answer: (responses.tutor || [])[0],
            routedBy: { skill: 'socratic-tutor', label: 'Quiz me', matched: q },
            llmAvailable: true,
          },
        };
      }
      if (/\b(draw|visuali[sz]e|isometric|anatomy|diagram)\b/.test(q)) {
        const html = await fetchSampleArtifactHtml('anatomy');
        return {
          success: true,
          data: {
            skill: 'anatomy',
            html,
            suggestedFilename: 'demo-anatomy.html',
            routedBy: { skill: 'anatomy', label: 'Visual diagram', matched: q },
            llmAvailable: true,
          },
        };
      }
      if (/\b(walk me through|study guide|step-by-step|deep-dive)\b/.test(q)) {
        const html = await fetchSampleArtifactHtml('explain-diff');
        return {
          success: true,
          data: {
            skill: 'explain-diff',
            html,
            suggestedFilename: 'demo-explain-diff.html',
            routedBy: { skill: 'explain-diff', label: 'Study guide', matched: q },
            llmAvailable: true,
          },
        };
      }
      if (/\b(safe|security|secure|vulnerab|xss|csrf|token|leak)\b/.test(q)) {
        return {
          success: true,
          data: {
            skill: 'security-audit',
            answer: responses['security-audit'],
            routedBy: { skill: 'security-audit', label: 'Security check', matched: q },
            llmAvailable: true,
          },
        };
      }
      if (/\b(race|stuck|state|deadlock|retry|concurren)\b/.test(q)) {
        return {
          success: true,
          data: {
            skill: 'audit-state-machines',
            answer: responses['audit-state-machines'],
            routedBy: { skill: 'audit-state-machines', label: 'State & workflow check', matched: q },
            llmAvailable: true,
          },
        };
      }
      if (q.includes('session.ts')) {
        return { success: true, data: { answer: responses.hunkSession, llmAvailable: true } };
      }
      if (q.includes('retryworker.ts')) {
        return { success: true, data: { answer: responses.hunkRetry, llmAvailable: true } };
      }
      return { success: true, data: { answer: responses.genericAsk, llmAvailable: true } };
    }

    return { success: false, error: 'Unsupported demo action' };
  }

  // ============================================
  // 4-Step Spotlight Tour
  // ============================================

  function cleanupTour() {
    if (state.tourHighlightedEl) {
      state.tourHighlightedEl.classList.remove('tour-highlight');
      state.tourHighlightedEl = null;
    }
    if (state.tourBackdrop) {
      state.tourBackdrop.remove();
      state.tourBackdrop = null;
    }
    if (state.tourPopover) {
      state.tourPopover.remove();
      state.tourPopover = null;
    }
    state.tourIndex = -1;
    try {
      localStorage.setItem('diffstudy_tour_seen', '1');
    } catch {
      // Ignore storage failures in restricted contexts
    }
  }

  function showTourStep(index) {
    const steps = getData().tourSteps || [];
    if (index < 0 || index >= steps.length) {
      cleanupTour();
      return;
    }

    if (state.tourHighlightedEl) {
      state.tourHighlightedEl.classList.remove('tour-highlight');
      state.tourHighlightedEl = null;
    }

    state.tourIndex = index;
    const step = steps[index];
    const target = document.querySelector(step.selector);

    if (!state.tourBackdrop) {
      state.tourBackdrop = document.createElement('div');
      state.tourBackdrop.className = 'tour-backdrop';
      state.tourBackdrop.addEventListener('click', cleanupTour);
      document.body.appendChild(state.tourBackdrop);
    }

    if (!state.tourPopover) {
      state.tourPopover = document.createElement('div');
      state.tourPopover.className = 'tour-popover';
      state.tourPopover.setAttribute('role', 'dialog');
      state.tourPopover.setAttribute('aria-label', 'DiffStudy UI Tour');
      document.body.appendChild(state.tourPopover);
    }

    if (target) {
      target.classList.add('tour-highlight');
      state.tourHighlightedEl = target;
    }

    const isLast = index === steps.length - 1;
    state.tourPopover.innerHTML = `
      <h4>${escapeHtml(step.title)}</h4>
      <p>${escapeHtml(step.body)}</p>
      <div class="tour-footer">
        <span class="tour-step-count">${index + 1} / ${steps.length}</span>
        <div class="tour-actions">
          <button type="button" class="btn btn-sm" id="tourSkipBtn">Close</button>
          ${index > 0 ? '<button type="button" class="btn btn-sm" id="tourPrevBtn">Back</button>' : ''}
          <button type="button" class="btn btn-sm btn-primary" id="tourNextBtn">${isLast ? 'Done' : 'Next →'}</button>
        </div>
      </div>
    `;

    // Position popover near target, clamped inside viewport
    const popRect = state.tourPopover.getBoundingClientRect();
    let top = Math.max(72, (window.innerHeight - popRect.height) / 2);
    let left = Math.max(16, (window.innerWidth - popRect.width) / 2);
    if (target) {
      const rect = target.getBoundingClientRect();
      const belowTop = rect.bottom + 12;
      const aboveTop = rect.top - popRect.height - 12;
      if (belowTop + popRect.height < window.innerHeight - 12) {
        top = belowTop;
      } else if (aboveTop > 12) {
        top = aboveTop;
      } else {
        top = Math.max(16, Math.min(rect.top, window.innerHeight - popRect.height - 16));
      }
      left = Math.max(16, Math.min(rect.left, window.innerWidth - popRect.width - 16));
    }
    state.tourPopover.style.top = `${Math.round(top)}px`;
    state.tourPopover.style.left = `${Math.round(left)}px`;

    state.tourPopover.querySelector('#tourSkipBtn')?.addEventListener('click', cleanupTour);
    state.tourPopover.querySelector('#tourPrevBtn')?.addEventListener('click', () => showTourStep(index - 1));
    state.tourPopover.querySelector('#tourNextBtn')?.addEventListener('click', () => {
      if (isLast) cleanupTour();
      else showTourStep(index + 1);
    });
  }

  function startTour() {
    closeGuide();
    showTourStep(0);
  }

  function bindGuideEvents() {
    const dialog = document.getElementById('guideDialog');
    const guideBtn = document.getElementById('guideBtn');
    const closeBtn = document.getElementById('closeGuideBtn');
    const searchInput = document.getElementById('guideSearchInput');
    const tryDemoBtn = document.getElementById('guideTryDemoBtn');
    const tourBtn = document.getElementById('guideStartTourBtn');
    const exitDemoBtn = document.getElementById('exitDemoBtn');
    const demoOpenGuideBtn = document.getElementById('demoOpenGuideBtn');
    const llmStatus = document.getElementById('llmStatus');

    guideBtn?.addEventListener('click', () => openGuide());
    closeBtn?.addEventListener('click', closeGuide);
    tryDemoBtn?.addEventListener('click', () => void runTryAction('demo-diff'));
    tourBtn?.addEventListener('click', startTour);
    exitDemoBtn?.addEventListener('click', exitDemoMode);
    demoOpenGuideBtn?.addEventListener('click', () => openGuide());

    llmStatus?.addEventListener('click', () => openGuide('providers-mcp'));

    searchInput?.addEventListener('input', () => {
      state.searchQuery = searchInput.value;
      renderNav();
      renderStage();
    });

    dialog?.addEventListener('click', (e) => {
      if (e.target === dialog) closeGuide();
    });

    dialog?.addEventListener('close', () => {
      dialog.querySelectorAll('video').forEach((video) => video.pause());
    });

    // Global deep-link support (/guide or #guide/section)
    if (window.location.pathname === '/guide' || window.location.hash.startsWith('#guide')) {
      const hashSection = window.location.hash.replace(/^#guide\/?/, '');
      openGuide(hashSection || 'overview');
    }
  }

  window.DiffStudyGuide = {
    open: openGuide,
    close: closeGuide,
    enterDemoMode,
    exitDemoMode,
    isDemoMode: () => state.demoActive,
    handleDemoRequest,
    startTour,
    cleanupTour,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindGuideEvents);
  } else {
    bindGuideEvents();
  }
})();
