/**
 * DiffStudy Web UI - Client-side JavaScript
 */

// API endpoint
const API_URL = '';

// State
// State
let currentView = 'local';
let currentDiff = null;
let currentCommit = null;
let commits = [];
let pendingContext = null;
let selectedForCompare = []; // Array of commit hashes selected for comparison (max 2)
let branchEntries = [];
let currentBranchName = '';
let branchSelection = {
    switchTo: '',
    base: '',
    target: '',
    mode: 'triple',
};
let currentDiffContext = {
    type: 'local',
    staged: false,
    commit: null,
    branchBase: null,
    branchTarget: null,
    branchMode: 'triple',
};

// DOM Elements
const elements = {
    llmStatus: document.getElementById('llmStatus'),
    refreshBtn: document.getElementById('refreshBtn'),
    commitList: document.getElementById('commitList'),
    diffHeader: document.getElementById('diffHeader'),
    diffStats: document.getElementById('diffStats'),
    diffContent: document.getElementById('diffContent'),
    quickActions: document.getElementById('quickActions'),
    explainBtn: document.getElementById('explainBtn'),
    checkBtn: document.getElementById('checkBtn'),
    skillHints: document.getElementById('skillHints'),
    tutorBanner: document.getElementById('tutorBanner'),
    endTutorBtn: document.getElementById('endTutorBtn'),
    summaryBtn: document.getElementById('summaryBtn'),
    exportBtn: document.getElementById('exportBtn'),
    chatPanel: document.getElementById('chatPanel'),
    chatMessages: document.getElementById('chatMessages'),
    chatForm: document.getElementById('chatForm'),
    chatInput: document.getElementById('chatInput'),
    sendBtn: document.getElementById('sendBtn'),
    clearChatBtn: document.getElementById('clearChatBtn'),
    viewBtns: document.querySelectorAll('.view-btn'),
};

// ============================================
// API Functions
// ============================================

async function fetchJSON(url, options = {}) {
    try {
        const response = await fetch(API_URL + url, {
            headers: { 'Content-Type': 'application/json' },
            ...options,
        });
        return await response.json();
    } catch (error) {
        console.error('API Error:', error);
        return { success: false, error: error.message };
    }
}

async function checkLLMStatus() {
    const result = await fetchJSON('/');
    const statusDot = elements.llmStatus.querySelector('.status-dot');
    const statusText = elements.llmStatus.querySelector('.status-text');

    if (result.llmAvailable) {
        statusDot.classList.add('ready');
        statusText.textContent = `LLM Ready (${result.llmProvider})`;
    } else if (result.status === 'running') {
        statusDot.classList.remove('ready', 'error');
        statusText.textContent = 'No LLM Configured';
    } else {
        statusDot.classList.add('error');
        statusText.textContent = 'API Error';
    }

    if (result.cwd) {
        const cwdEl = document.getElementById('cwdDisplay');
        if (cwdEl) {
            cwdEl.textContent = `You are seeing the Diffs for this directory: ${result.cwd}`;
        }
    }
}

async function fetchLocalDiff(staged = false) {
    const url = staged ? '/diff/local?staged=true' : '/diff/local';
    return await fetchJSON(url);
}

async function fetchCommitDiff(sha) {
    return await fetchJSON(`/diff/commit/${sha}`);
}

async function fetchHistory(limit = 20) {
    return await fetchJSON(`/history?limit=${limit}`);
}

async function fetchBranches() {
    return await fetchJSON('/branches');
}

async function fetchBranchDiff(base, target, mode = 'triple') {
    const params = new URLSearchParams({
        base,
        target,
        mode,
    });
    return await fetchJSON(`/diff/branch?${params.toString()}`);
}

async function switchBranch(branch, autoStash = true) {
    return await fetchJSON('/branch/switch', {
        method: 'POST',
        body: JSON.stringify({ branch, autoStash }),
    });
}

function getDiffRequestPayload() {
    if (currentDiffContext.type === 'branch_compare' && currentDiffContext.branchBase && currentDiffContext.branchTarget) {
        return {
            branchBase: currentDiffContext.branchBase,
            branchTarget: currentDiffContext.branchTarget,
            branchMode: currentDiffContext.branchMode || 'triple',
        };
    }

    if ((currentDiffContext.type === 'commit' || currentDiffContext.type === 'commit_compare') && currentDiffContext.commit) {
        return {
            commit: currentDiffContext.commit,
        };
    }

    return {
        staged: currentDiffContext.type === 'staged',
    };
}

function isDemoModeActive() {
    return Boolean(window.DiffStudyGuide && window.DiffStudyGuide.isDemoMode());
}

async function askQuestion(question, contextPayload = {}) {
    if (isDemoModeActive()) {
        return await window.DiffStudyGuide.handleDemoRequest('ask', { question, ...contextPayload });
    }
    return await fetchJSON('/ask', {
        method: 'POST',
        body: JSON.stringify({ question, ...contextPayload }),
    });
}

async function explainDiff(contextPayload = {}) {
    if (isDemoModeActive()) {
        return await window.DiffStudyGuide.handleDemoRequest('explain', contextPayload);
    }
    return await fetchJSON('/explain', {
        method: 'POST',
        body: JSON.stringify(contextPayload),
    });
}

async function reviewDiff(contextPayload = {}) {
    if (isDemoModeActive()) {
        return await window.DiffStudyGuide.handleDemoRequest('review', contextPayload);
    }
    return await fetchJSON('/review', {
        method: 'POST',
        body: JSON.stringify(contextPayload),
    });
}

async function summarizeDiff(contextPayload = {}) {
    if (isDemoModeActive()) {
        return await window.DiffStudyGuide.handleDemoRequest('summary', contextPayload);
    }
    return await fetchJSON('/summary', {
        method: 'POST',
        body: JSON.stringify(contextPayload),
    });
}

async function fetchSkills() {
    return await fetchJSON('/skills');
}

async function runSkill(skillId, payload = {}) {
    if (isDemoModeActive()) {
        return await window.DiffStudyGuide.handleDemoRequest('skill', { skillId, ...payload });
    }
    return await fetchJSON(`/skills/${encodeURIComponent(skillId)}/run`, {
        method: 'POST',
        body: JSON.stringify(payload),
    });
}

async function fetchSkillSuggestions(contextPayload = {}) {
    if (isDemoModeActive()) {
        return await window.DiffStudyGuide.handleDemoRequest('suggest', contextPayload);
    }
    return await fetchJSON('/skills/suggest', {
        method: 'POST',
        body: JSON.stringify(contextPayload),
    });
}

async function checkDiff(contextPayload = {}) {
    if (isDemoModeActive()) {
        return await window.DiffStudyGuide.handleDemoRequest('check', contextPayload);
    }
    const res = await fetchJSON('/check', {
        method: 'POST',
        body: JSON.stringify(contextPayload),
    });
    // Graceful fallback when running against the Go server without /check
    if (!res.success && !res.data) {
        const review = await reviewDiff(contextPayload);
        if (review.success && review.data) {
            if (review.data.llmAvailable === false) {
                return {
                    success: true,
                    data: {
                        llmAvailable: false,
                        plan: { run: [], skipped: [] },
                        prompt: review.data.prompt,
                        message: review.data.message,
                    },
                };
            }
            return {
                success: true,
                data: {
                    sections: [{ id: 'review', label: 'Code review', icon: '📋', content: review.data.review || 'No response' }],
                    skipped: [],
                },
            };
        }
    }
    return res;
}

// ============================================
// Rendering Functions
// ============================================

function renderCommitList() {
    if (currentView === 'history') {
        renderHistoryList();
    } else if (currentView === 'branches') {
        renderBranchView();
    } else {
        renderLocalChangesItem();
    }
}

function getBranchByRef(ref) {
    return branchEntries.find(branch => branch.ref === ref || branch.name === ref);
}

function getBranchLabel(branch) {
    if (!branch) return '';
    const tags = [];
    if (branch.current) tags.push('current');
    if (branch.kind === 'remote' && branch.needsLocalization) tags.push('will localize');
    const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
    return `${branch.name}${suffix}`;
}

function renderBranchOptions(selectedRef) {
    return branchEntries.map(branch => `
      <option value="${escapeHtml(branch.ref)}" ${branch.ref === selectedRef ? 'selected' : ''}>
        ${escapeHtml(getBranchLabel(branch))}
      </option>
    `).join('');
}

function updateBranchNotice() {
    const noticeEl = document.getElementById('branchNotice');
    if (!noticeEl) return;

    const selectedRemoteBranches = [branchSelection.switchTo, branchSelection.base, branchSelection.target]
        .map(getBranchByRef)
        .filter(branch => branch && branch.kind === 'remote');

    if (selectedRemoteBranches.length === 0) {
        noticeEl.style.display = 'none';
        noticeEl.textContent = '';
        return;
    }

    const names = [...new Set(selectedRemoteBranches.map(branch => branch.name))];
    noticeEl.style.display = 'block';
    noticeEl.textContent = `DiffStudy will fetch and create a local tracking branch for ${names.join(', ')} before continuing.`;
}

function bindBranchViewEvents() {
    const switchSelect = document.getElementById('switchBranchSelect');
    const baseSelect = document.getElementById('branchBaseSelect');
    const targetSelect = document.getElementById('branchTargetSelect');
    const compareBtn = document.getElementById('compareBranchesBtn');
    const switchBtn = document.getElementById('switchBranchBtn');
    const modeInputs = document.querySelectorAll('input[name=\"branchCompareMode\"]');

    switchSelect?.addEventListener('change', () => {
        branchSelection.switchTo = switchSelect.value;
        updateBranchNotice();
    });

    baseSelect?.addEventListener('change', () => {
        branchSelection.base = baseSelect.value;
        updateBranchNotice();
    });

    targetSelect?.addEventListener('change', () => {
        branchSelection.target = targetSelect.value;
        updateBranchNotice();
    });

    modeInputs.forEach(input => {
        input.addEventListener('change', () => {
            if (input.checked) {
                branchSelection.mode = input.value;
            }
        });
    });

    compareBtn?.addEventListener('click', async () => {
        if (!branchSelection.base || !branchSelection.target) return;
        if (branchSelection.base === branchSelection.target) {
            addMessage('assistant', '⚠️ Select two different branches to compare.');
            return;
        }
        await loadBranchComparisonDiff(branchSelection.base, branchSelection.target, branchSelection.mode);
    });

    switchBtn?.addEventListener('click', async () => {
        if (!branchSelection.switchTo) return;
        await handleBranchSwitch(branchSelection.switchTo);
    });

    document.getElementById('branchHelpBtn')?.addEventListener('click', () => {
        window.DiffStudyGuide?.open('branches');
    });
}

async function renderBranchView() {
    elements.commitList.innerHTML = '<div class=\"loading\">Loading branches...</div>';

    const result = await fetchBranches();
    if (!result.success || !result.data) {
        elements.commitList.innerHTML = `
      <div class=\"empty-state\">
        <div class=\"empty-icon\">❌</div>
        <p>Error loading branches: ${escapeHtml(result.error || 'Unknown error')}</p>
      </div>
    `;
        return;
    }

    branchEntries = result.data.branches || [];
    currentBranchName = result.data.currentBranch || '';

    const currentEntry = branchEntries.find(branch => branch.current)
        || branchEntries.find(branch => branch.kind === 'local' && branch.name === currentBranchName)
        || branchEntries[0];

    if (!currentEntry) {
        elements.commitList.innerHTML = `
      <div class=\"empty-state\">
        <div class=\"empty-icon\">🌿</div>
        <p>No branches found</p>
      </div>
    `;
        return;
    }

    if (!getBranchByRef(branchSelection.switchTo)) {
        branchSelection.switchTo = currentEntry.ref;
    }
    if (!getBranchByRef(branchSelection.base)) {
        branchSelection.base = currentEntry.ref;
    }
    if (!getBranchByRef(branchSelection.target) || branchSelection.target === branchSelection.base) {
        const fallbackTarget = branchEntries.find(branch => branch.ref !== branchSelection.base) || currentEntry;
        branchSelection.target = fallbackTarget.ref;
    }
    if (branchSelection.mode !== 'double') {
        branchSelection.mode = 'triple';
    }

    elements.commitList.innerHTML = `
      <div class=\"branch-panel\">
        <div class=\"branch-row\">
          <label class=\"branch-label\" for=\"switchBranchSelect\">Switch To</label>
          <select id=\"switchBranchSelect\" class=\"branch-select\">${renderBranchOptions(branchSelection.switchTo)}</select>
          <button id=\"switchBranchBtn\" class=\"btn btn-sm\">Switch</button>
        </div>
        <div class=\"branch-row\">
          <label class=\"branch-label\" for=\"branchBaseSelect\">Base</label>
          <select id=\"branchBaseSelect\" class=\"branch-select\">${renderBranchOptions(branchSelection.base)}</select>
        </div>
        <div class=\"branch-row\">
          <label class=\"branch-label\" for=\"branchTargetSelect\">Target</label>
          <select id=\"branchTargetSelect\" class=\"branch-select\">${renderBranchOptions(branchSelection.target)}</select>
        </div>
        <div class=\"branch-mode-row\">
          <label><input type=\"radio\" name=\"branchCompareMode\" value=\"triple\" ${branchSelection.mode === 'triple' ? 'checked' : ''}> merge-base...target</label>
          <label><input type=\"radio\" name=\"branchCompareMode\" value=\"double\" ${branchSelection.mode === 'double' ? 'checked' : ''}> base..target</label>
          <button type=\"button\" class=\"inline-help-btn\" id=\"branchHelpBtn\" title=\"What is the difference between ... and ..?\" aria-label=\"Branch comparison guide\">?</button>
        </div>
        <button id=\"compareBranchesBtn\" class=\"compare-go-btn\">Compare Branches</button>
        <div id=\"branchNotice\" class=\"branch-notice\" style=\"display:none;\"></div>
      </div>
    `;

    bindBranchViewEvents();
    updateBranchNotice();
}

async function renderLocalChangesItem() {
    const staged = currentView === 'staged';
    const label = staged ? 'Staged Changes' : 'Local Changes';

    elements.commitList.innerHTML = `
    <div class="commit-item local-changes-item active" data-type="local" data-staged="${staged}">
      <div class="commit-hash">📁 Working Directory</div>
      <div class="commit-message">${label}</div>
      <div class="commit-meta">
        <span>Click to view</span>
      </div>
    </div>
  `;

    // Auto-load local changes
    await loadLocalDiff(staged);
}

async function renderHistoryList() {
    elements.commitList.innerHTML = '<div class="loading">Loading commits...</div>';

    const result = await fetchHistory(30);

    if (!result.success || !result.data || result.data.length === 0) {
        elements.commitList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📭</div>
        <p>No commits found</p>
      </div>
    `;
        return;
    }

    commits = result.data;

    // Build the compare bar if commits are selected
    let compareBarHtml = '';
    if (selectedForCompare.length > 0) {
        const selectedCommits = selectedForCompare.map(hash => {
            const c = commits.find(commit => commit.hash === hash);
            return c ? { hash: c.hash, message: c.message.split('\n')[0].slice(0, 30) } : { hash, message: hash.slice(0, 7) };
        });

        compareBarHtml = `
        <div class="compare-bar" id="compareBar">
            <div class="compare-info">
                <span class="compare-label">🔀 Compare:</span>
                ${selectedCommits.map((c, i) => `
                    <span class="compare-commit" data-hash="${c.hash}">
                        <span class="compare-hash">${c.hash.slice(0, 7)}</span>
                        <button class="compare-remove" data-hash="${c.hash}" title="Remove">×</button>
                    </span>
                    ${i === 0 && selectedCommits.length === 2 ? '<span class="compare-vs">vs</span>' : ''}
                `).join('')}
            </div>
            <div class="compare-actions">
                ${selectedForCompare.length === 2 ? '<button class="compare-go-btn" id="compareGoBtn">Compare</button>' : '<span class="compare-hint">Select another commit</span>'}
                <button class="compare-clear-btn" id="compareClearBtn">Clear</button>
            </div>
        </div>
        `;
    }

    elements.commitList.innerHTML = compareBarHtml + commits.map((commit, index) => {
        const isSelected = selectedForCompare.includes(commit.hash);
        const canSelect = selectedForCompare.length < 2 || isSelected;

        return `
    <div class="commit-item ${index === 0 && selectedForCompare.length === 0 ? 'active' : ''} ${isSelected ? 'compare-selected' : ''}" 
         data-type="commit" 
         data-sha="${commit.hash}"
         role="option"
         tabindex="0"
         aria-selected="${index === 0 && selectedForCompare.length === 0 ? 'true' : 'false'}">
      <button class="compare-btn ${isSelected ? 'selected' : ''} ${!canSelect ? 'disabled' : ''}" 
              data-sha="${commit.hash}" 
              title="${isSelected ? 'Remove from compare' : 'Add to compare'}"
              ${!canSelect ? 'disabled' : ''}>
        ${isSelected ? '✓' : '+'}
      </button>
      <div class="commit-content">
        <div class="commit-hash">${commit.hash.slice(0, 7)}</div>
        <div class="commit-message">${escapeHtml(commit.message.split('\n')[0])}</div>
        <div class="commit-meta">
          <span>${formatDate(commit.date)}</span>
          <span>${escapeHtml(commit.author)}</span>
        </div>
      </div>
    </div>
  `;
    }).join('');

    // Add compare bar event listeners
    const compareGoBtn = document.getElementById('compareGoBtn');
    const compareClearBtn = document.getElementById('compareClearBtn');

    if (compareGoBtn) {
        compareGoBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            loadComparisonDiff();
        });
    }

    if (compareClearBtn) {
        compareClearBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            clearCompareSelection();
        });
    }

    // Add remove button listeners
    document.querySelectorAll('.compare-remove').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleCompareCommit(btn.dataset.hash);
        });
    });

    // Auto-load first commit if no compare selection
    if (commits.length > 0 && selectedForCompare.length === 0) {
        await loadCommitDiff(commits[0].hash);
    }
}

async function loadLocalDiff(staged = false) {
    elements.diffContent.innerHTML = '<div class="loading">Loading diff...</div>';

    const result = await fetchLocalDiff(staged);

    if (!result.success) {
        elements.diffContent.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">❌</div>
        <p>Error loading diff: ${result.error}</p>
      </div>
    `;
        return;
    }

    currentDiff = result.data;
    currentCommit = null;
    currentDiffContext = {
        type: staged ? 'staged' : 'local',
        staged,
        commit: null,
        branchBase: null,
        branchTarget: null,
        branchMode: 'triple',
    };

    const label = staged ? 'Staged Changes' : 'Local Changes';
    renderDiff(result.data, label);
}

async function loadCommitDiff(sha) {
    elements.diffContent.innerHTML = '<div class="loading">Loading diff...</div>';

    // Update active state
    document.querySelectorAll('.commit-item').forEach(el => {
        el.classList.remove('active');
        el.setAttribute('aria-selected', 'false');
    });
    const activeItem = document.querySelector(`[data-sha="${sha}"]`);
    if (activeItem) {
        activeItem.classList.add('active');
        activeItem.setAttribute('aria-selected', 'true');
        // Ensure visible
        activeItem.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    const result = await fetchCommitDiff(sha);

    if (!result.success) {
        elements.diffContent.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">❌</div>
        <p>Error loading diff: ${result.error}</p>
      </div>
    `;
        return;
    }

    currentDiff = result.data;
    currentCommit = sha;
    currentDiffContext = {
        type: 'commit',
        staged: false,
        commit: sha,
        branchBase: null,
        branchTarget: null,
        branchMode: 'triple',
    };

    const commit = commits.find(c => c.hash === sha);
    const title = commit ? `${sha.slice(0, 7)}: ${commit.message.split('\n')[0]}` : sha.slice(0, 7);
    renderDiff(result.data, title);
}

function renderDiff(data, title) {
    endTutorSession(false);
    const { summary, files } = data;

    // Update header
    elements.diffHeader.querySelector('h2').textContent = title;
    elements.diffStats.innerHTML = `
    <span class="stat-add">+${summary.additions}</span>
    <span class="stat-del">-${summary.deletions}</span>
    <span>${summary.files} file(s)</span>
  `;

    // No changes
    if (!files || files.length === 0) {
        elements.diffContent.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">✨</div>
        <p>No changes in this view</p>
        <div class="empty-state-actions">
          <button type="button" class="btn btn-sm btn-primary" id="emptyTryDemoBtn">▶ Try Demo Diff</button>
          <button type="button" class="btn btn-sm" id="emptyOpenGuideBtn">📘 Open Guide &amp; Demos</button>
        </div>
      </div>
    `;
        document.getElementById('emptyTryDemoBtn')?.addEventListener('click', () => {
            void window.DiffStudyGuide?.enterDemoMode();
        });
        document.getElementById('emptyOpenGuideBtn')?.addEventListener('click', () => {
            window.DiffStudyGuide?.open('overview');
        });
        elements.quickActions.style.display = 'none';
        hideSkillHints();
        return;
    }

    // Render files
    elements.diffContent.innerHTML = files.map(file => renderFileDiff(file)).join('');
    elements.quickActions.style.display = 'flex';
    void refreshSkillHints();

    // Add click handlers for hunk headers
    document.querySelectorAll('.hunk-header').forEach(header => {
        header.addEventListener('click', (e) => {
            const btn = e.target.closest('.ask-btn');
            if (btn) {
                const hunkIndex = header.dataset.hunk;
                const fileName = header.dataset.file;
                askAboutHunk(fileName, hunkIndex);
            }
        });
    });
}

function renderFileDiff(file) {
    const status = file.isNew ? 'new' : file.isDeleted ? 'deleted' : file.isRenamed ? 'renamed' : 'modified';
    const statusLabel = file.isNew ? 'NEW' : file.isDeleted ? 'DEL' : file.isRenamed ? 'REN' : 'MOD';

    return `
    <div class="file-diff">
      <div class="file-header">
        <div class="file-name">
          <span class="file-status ${status}">${statusLabel}</span>
          <span>${escapeHtml(file.newFile || file.oldFile)}</span>
        </div>
        <div class="file-stats">
          <span class="stat-add">+${file.additions}</span>
          <span class="stat-del">-${file.deletions}</span>
        </div>
      </div>
      ${file.hunks.map((hunk, idx) => renderHunk(hunk, idx, file.newFile)).join('')}
    </div>
  `;
}

function renderHunk(hunk, index, fileName) {
    return `
    <div class="hunk">
      <div class="hunk-header" data-hunk="${index}" data-file="${escapeHtml(fileName)}">
        <span class="hunk-title">${escapeHtml(hunk.header)}</span>
        <button class="ask-btn">
            <span class="ask-icon">💬</span>
            <span class="ask-text">Ask</span>
        </button>
      </div>
      ${hunk.lines.map(line => renderDiffLine(line)).join('')}
    </div>
  `;
}

function renderDiffLine(line) {
    const type = line.type;
    // Map type to CSS class (CSS uses 'del' not 'delete')
    const cssClass = type === 'delete' ? 'del' : type;
    const prefix = type === 'add' ? '+' : type === 'delete' ? '-' : ' ';
    const lineNum = type === 'delete' ? (line.oldLineNumber || '') : (line.newLineNumber || '');

    return `
    <div class="diff-line ${cssClass}">
      <span class="line-num">${lineNum}</span>
      <span class="line-content">${prefix}${escapeHtml(line.content)}</span>
    </div>
  `;
}

// ============================================
// Chat Functions
// ============================================

function getContextLabel() {
    if (currentDiffContext.type === 'branch_compare' && currentDiffContext.branchBase && currentDiffContext.branchTarget) {
        const baseBranch = getBranchByRef(currentDiffContext.branchBase);
        const targetBranch = getBranchByRef(currentDiffContext.branchTarget);
        const operator = currentDiffContext.branchMode === 'double' ? '..' : '...';
        return `Branches ${baseBranch?.name || currentDiffContext.branchBase} ${operator} ${targetBranch?.name || currentDiffContext.branchTarget}`;
    }
    if ((currentDiffContext.type === 'commit' || currentDiffContext.type === 'commit_compare') && currentCommit) {
        return `Commit ${currentCommit.slice(0, 7)}`;
    }
    return currentDiffContext.type === 'staged' ? 'Staged Changes' : 'Local Changes';
}

function addMessage(role, content, meta = null) {
    const icon = role === 'user' ? '👤' : '🤖';
    const label = role === 'user' ? 'You' : 'DiffStudy';

    // Remove welcome message
    const welcome = elements.chatMessages.querySelector('.chat-welcome');
    if (welcome) welcome.remove();

    const metaHtml = meta ? `<div class="message-meta">${escapeHtml(meta)}</div>` : '';

    const messageEl = document.createElement('div');
    messageEl.className = `message ${role}`;
    let renderedContent;
    if (role === 'assistant' && typeof marked !== 'undefined') {
        renderedContent = marked.parse(content);
    } else {
        renderedContent = escapeHtml(content);
    }

    messageEl.innerHTML = `
    <div class="message-header">
      <span>${icon}</span>
      <span>${label}</span>
    </div>
    ${metaHtml}
    <div class="message-content">${renderedContent}</div>
  `;

    elements.chatMessages.appendChild(messageEl);
    elements.chatMessages.scrollTop = elements.chatMessages.scrollHeight;

    return messageEl;
}

function addLoadingMessage() {
    const messageEl = document.createElement('div');
    messageEl.className = 'message assistant loading-message';
    messageEl.innerHTML = `
    <div class="message-header">
      <span>🤖</span>
      <span>DiffStudy</span>
    </div>
    <div class="message-loading">
      <span></span>
      <span></span>
      <span></span>
    </div>
  `;

    elements.chatMessages.appendChild(messageEl);
    elements.chatMessages.scrollTop = elements.chatMessages.scrollHeight;

    return messageEl;
}

function removeLoadingMessage() {
    const loading = elements.chatMessages.querySelector('.loading-message');
    if (loading) loading.remove();
}

async function handleChat(question, contextOverride = null) {
    if (!question.trim()) return;

    // Check for slash commands first
    if (question.trim().startsWith('/')) {
        const handled = handleSlashCommand(question);
        if (handled) {
            elements.chatInput.value = '';
            return;
        }
    }

    let context = contextOverride;
    if (!context) {
        context = pendingContext || getContextLabel();
        // Clear pending context after use
        pendingContext = null;
    }

    addMessage('user', question, context);
    elements.chatInput.value = '';
    elements.sendBtn.disabled = true;

    const loadingEl = addLoadingMessage();

    try {
        let result;
        if (tutorSession.active) {
            result = await runSkill('socratic-tutor', {
                ...getDiffRequestPayload(),
                format: 'markdown',
                message: question,
                history: tutorSession.history,
            });
        } else {
            result = await askQuestion(question, getDiffRequestPayload());
        }

        removeLoadingMessage();

        if (result.success && result.data) {
            const data = result.data;
            const answer = data.answer || data.content || data.prompt || 'No response';
            const routed = data.routedBy;
            const routedMeta = routed ? `${context} · Answered with ${skillIcon(routed.skill)} ${routed.label}` : context;

            if (tutorSession.active) {
                if (data.llmAvailable !== false) {
                    tutorSession.history.push({ role: 'user', content: question });
                    tutorSession.history.push({ role: 'assistant', content: answer });
                }
                addMessage('assistant', answer, `${context} · ${skillLabel('socratic-tutor')}`);
            } else if (routed && data.html) {
                addArtifactMessage(data.skill, data.html, data.suggestedFilename, routedMeta);
            } else if (routed && routed.skill === 'socratic-tutor' && data.llmAvailable !== false) {
                startTutorSession(answer);
                addMessage('assistant', answer, routedMeta);
            } else {
                const msgEl = addMessage('assistant', answer, routedMeta);
                if (routed && data.llmAvailable !== false) {
                    addFollowUps(msgEl, routed.skill);
                    void refreshSkillHints();
                }
            }
        } else {
            addMessage('assistant', `Error: ${result.error || 'Unknown error'}`, context);
        }
    } catch (error) {
        removeLoadingMessage();
        addMessage('assistant', `Error: ${error.message}`);
    }

    elements.sendBtn.disabled = false;
    elements.chatInput.focus();
}

async function askAboutHunk(fileName, hunkIndex) {
    const question = `Please explain the changes in file "${fileName}", specifically the hunk at position ${hunkIndex}. What does this change do?`;

    // Pre-fill input instead of sending immediately
    elements.chatInput.value = question;
    pendingContext = `File: ${fileName}`;

    // Open chat panel
    elements.chatPanel.classList.add('open');
    elements.chatInput.focus();
}

function renderChatWelcomeHtml() {
    return `
    <div class="chat-welcome">
      <p>👋 Ask questions about the selected diff!</p>
      <p class="hint">Click a prompt below or ask in your own words:</p>
      <div class="starter-chips" aria-label="Starter prompts">
        <button type="button" class="starter-chip" data-starter-prompt="What does this change do?">💡 Explain change</button>
        <button type="button" class="starter-chip" data-starter-prompt="Is this safe?">🛡️ Is this safe?</button>
        <button type="button" class="starter-chip" data-starter-prompt="Can this race?">🔄 Can this race?</button>
        <button type="button" class="starter-chip" data-starter-prompt="Walk me through it">📖 Study guide</button>
        <button type="button" class="starter-chip" data-starter-prompt="Draw how this works">⚙️ Visual diagram</button>
        <button type="button" class="starter-chip" data-starter-prompt="Quiz me">🎓 Quiz me</button>
      </div>
      <button type="button" class="welcome-guide-link" data-open-guide="overview">📘 Open Guide, Visuals &amp; Demos →</button>
    </div>
  `;
}

function bindChatWelcomeEvents() {
    elements.chatMessages.querySelectorAll('[data-starter-prompt]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const prompt = btn.dataset.starterPrompt;
            if (!prompt) return;
            if ((!currentDiff || !currentDiff.files || currentDiff.files.length === 0) && window.DiffStudyGuide) {
                void window.DiffStudyGuide.enterDemoMode().then(() => handleChat(prompt));
                return;
            }
            void handleChat(prompt);
        });
    });
    elements.chatMessages.querySelectorAll('[data-open-guide]').forEach((btn) => {
        btn.addEventListener('click', () => {
            window.DiffStudyGuide?.open(btn.dataset.openGuide || 'overview');
        });
    });
}

function clearChat() {
    endTutorSession(false);
    elements.chatMessages.innerHTML = renderChatWelcomeHtml();
    bindChatWelcomeEvents();
}

// ============================================
// Quick Actions
// ============================================

async function handleQuickAction(action) {
    if (action === 'check') {
        await handleCheck();
        return;
    }

    const requestPayload = getDiffRequestPayload();
    const btn = elements[`${action}Btn`];
    const originalText = btn ? btn.innerHTML : '';

    const questions = {
        explain: 'Please explain these changes.',
        review: 'Please review these changes for potential issues.',
        summary: 'Please provide a summary of these changes.'
    };

    const context = getContextLabel();
    addMessage('user', questions[action] || `Action: ${action}`, context);

    setButtonBusy(btn, true, 'Loading...');

    addLoadingMessage();

    try {
        let result;
        switch (action) {
            case 'explain':
                result = await explainDiff(requestPayload);
                break;
            case 'review':
                result = await reviewDiff(requestPayload);
                break;
            case 'summary':
                result = await summarizeDiff(requestPayload);
                break;
        }

        removeLoadingMessage();

        if (result.success && result.data) {
            const content = result.data.explanation || result.data.review || result.data.summary || result.data.prompt || 'No response';
            const msgEl = addMessage('assistant', content, context);
            if (action === 'explain' && result.data.llmAvailable !== false) {
                addFollowUps(msgEl);
            }
        } else {
            addMessage('assistant', `Error: ${result.error || 'Unknown error'}`, context);
        }
    } catch (error) {
        removeLoadingMessage();
        addMessage('assistant', `Error: ${error.message}`);
    }

    setButtonBusy(btn, false, originalText);
}

function setButtonBusy(btn, busy, label) {
    if (!btn) return;
    btn.disabled = busy;
    btn.innerHTML = busy ? `<span class="action-icon">⏳</span> ${escapeHtml(label)}` : label;
}

// Pre-merge check: one message with a tab per section (review + relevant audits)
async function handleCheck() {
    if (!currentDiff || !currentDiff.files || currentDiff.files.length === 0) {
        addMessage('assistant', '⚠️ No changes to check. Select local/staged changes, a commit, or a branch comparison first.');
        return;
    }

    const context = getContextLabel();
    const btn = elements.checkBtn;
    const originalText = btn ? btn.innerHTML : '';
    addMessage('user', 'Run a pre-merge check on these changes.', context);
    if (elements.chatPanel) elements.chatPanel.classList.add('open');
    setButtonBusy(btn, true, 'Checking...');
    addLoadingMessage();

    try {
        const result = await checkDiff(getDiffRequestPayload());
        removeLoadingMessage();

        if (!result.success || !result.data) {
            addMessage('assistant', `Error: ${result.error || 'Unknown error'}`, context);
        } else if (result.data.llmAvailable === false) {
            const plan = result.data.plan || { run: [], skipped: [] };
            const planned = ['Code review', ...plan.run.map(skillLabel)].join(', ');
            addMessage('assistant', `${result.data.message}\n\n**Would run:** ${planned}\n\n\`\`\`markdown\n${result.data.prompt}\n\`\`\``, context);
        } else if (result.data.message) {
            addMessage('assistant', result.data.message, context);
        } else {
            addCheckMessage(result.data, context);
            void refreshSkillHints();
        }
    } catch (error) {
        removeLoadingMessage();
        addMessage('assistant', `Error: ${error.message}`, context);
    }

    setButtonBusy(btn, false, originalText);
}

function addCheckMessage(data, context) {
    const sections = data.sections || [];
    const welcome = elements.chatMessages.querySelector('.chat-welcome');
    if (welcome) welcome.remove();

    const checkId = `check-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const messageEl = document.createElement('div');
    messageEl.className = 'message assistant';
    const tabs = sections.map((section, index) => `
        <button type="button" class="check-tab${index === 0 ? ' active' : ''}${section.error ? ' error' : ''}"
          role="tab" aria-selected="${index === 0}" aria-controls="${checkId}-${index}" data-check-tab="${index}">
          ${escapeHtml(section.icon)} ${escapeHtml(section.label)}
        </button>`).join('');
    const panes = sections.map((section, index) => {
        const body = typeof marked !== 'undefined' ? marked.parse(section.content) : escapeHtml(section.content);
        return `<div class="check-pane" id="${checkId}-${index}" role="tabpanel"${index === 0 ? '' : ' hidden'}>${body}</div>`;
    }).join('');
    const skipped = (data.skipped || []).length > 0
        ? `<p class="check-skipped">Skipped: ${data.skipped.map(s => `${escapeHtml(s.label)} (${escapeHtml(s.reason.toLowerCase())})`).join('; ')}</p>`
        : '';

    messageEl.innerHTML = `
      <div class="message-header">
        <span>🤖</span>
        <span>DiffStudy · Pre-merge check</span>
      </div>
      <div class="message-meta">${escapeHtml(context)}</div>
      <div class="message-content">
        <div class="check-tabs" role="tablist">${tabs}</div>
        ${panes}
        ${skipped}
      </div>
    `;

    messageEl.querySelectorAll('[data-check-tab]').forEach((tab) => {
        tab.addEventListener('click', () => {
            const index = tab.dataset.checkTab;
            messageEl.querySelectorAll('[data-check-tab]').forEach((t) => {
                const active = t === tab;
                t.classList.toggle('active', active);
                t.setAttribute('aria-selected', String(active));
            });
            messageEl.querySelectorAll('.check-pane').forEach((pane) => {
                pane.hidden = pane.id !== `${checkId}-${index}`;
            });
        });
    });

    const report = sections.map(s => `## ${s.icon} ${s.label}\n\n${s.content}`).join('\n\n');
    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'btn btn-sm';
    dlBtn.textContent = '📥 Download report (.md)';
    dlBtn.addEventListener('click', () => downloadTextArtifact(report, `check-${Date.now()}.md`));
    messageEl.querySelector('.message-content')?.appendChild(dlBtn);

    elements.chatMessages.appendChild(messageEl);
    elements.chatMessages.scrollTop = elements.chatMessages.scrollHeight;
}

// ============================================
// Skills (explain-diff, anatomy, socratic-tutor, security-audit, audit-state-machines)
// ============================================

const skillArtifacts = new Map();
let activeArtifactId = null;
const tutorSession = {
    active: false,
    history: [],
};

// Registry metadata from GET /skills (label, icon, command, goal, output...).
const skillRegistry = new Map();
let skillsBackgroundMode = 'suggest';
let skillHintsToken = 0;
const backgroundSkillRuns = new Set();
const runningSkills = new Set();

const FALLBACK_SKILLS = [
    { id: 'explain-diff', label: 'Study guide', icon: '📖', summary: 'Guided walkthrough with examples, diagrams, and a short quiz', command: '/study', aliases: ['/explain-diff'], goal: 'understand', output: 'html' },
    { id: 'anatomy', label: 'Visual diagram', icon: '⚙️', summary: 'Interactive diagram of the mechanism as a physical machine', command: '/anatomy', aliases: ['/visual'], goal: 'understand', output: 'html' },
    { id: 'socratic-tutor', label: 'Quiz me', icon: '🎓', summary: 'Tutoring session that asks one question at a time until you master the change', command: '/tutor', aliases: ['/socratic-tutor', '/quiz'], goal: 'understand', output: 'markdown' },
    { id: 'security-audit', label: 'Security check', icon: '🛡️', summary: 'Read-only security review with evidence, fixes, and regression tests', command: '/security-audit', aliases: ['/security'], goal: 'check', output: 'markdown' },
    { id: 'audit-state-machines', label: 'State & workflow check', icon: '🔄', summary: 'Finds invalid states, missing transitions, and race conditions', command: '/audit-state-machines', aliases: ['/state-audit'], goal: 'check', output: 'markdown' },
];

async function loadSkillRegistry() {
    const result = await fetchSkills();
    const list = (result.success && Array.isArray(result.data) && result.data.length > 0)
        ? result.data
        : FALLBACK_SKILLS;
    list.forEach((skill) => {
        if (skill.command) skillRegistry.set(skill.id, skill);
    });
    skillsBackgroundMode = result.backgroundMode || 'suggest';
    registerSkillSlashCommands();
}

function skillLabel(skillId) {
    return skillRegistry.get(skillId)?.label || skillId;
}

function skillIcon(skillId) {
    return skillRegistry.get(skillId)?.icon || '🧩';
}

function startTutorSession(firstAssistantMessage) {
    tutorSession.active = true;
    tutorSession.history = [{ role: 'assistant', content: firstAssistantMessage }];
    setTutorBannerVisible(true);
}

// "Go deeper" chips after an explanation: study guide, visual diagram, quiz.
function addFollowUps(messageEl, excludeId = null) {
    const skills = [...skillRegistry.values()].filter(s => s.goal === 'understand' && s.id !== excludeId);
    if (!messageEl || skills.length === 0) return;

    const row = document.createElement('div');
    row.className = 'follow-ups';
    row.innerHTML = '<span class="follow-ups-label">Go deeper:</span>';
    skills.forEach((skill) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'skill-chip';
        chip.title = skill.summary || '';
        chip.textContent = `${skill.icon} ${skill.label}`;
        chip.addEventListener('click', () => handleSkillAction(skill.id));
        row.appendChild(chip);
    });
    messageEl.querySelector('.message-content')?.appendChild(row);
}

function hideSkillHints() {
    skillHintsToken += 1;
    if (elements.skillHints) {
        elements.skillHints.hidden = true;
        elements.skillHints.innerHTML = '';
    }
}

// Ask the server which skills this diff calls for (local heuristics, no LLM)
// and which results are already cached for it.
async function refreshSkillHints() {
    if (!elements.skillHints || !currentDiff || !currentDiff.files?.length) {
        hideSkillHints();
        return;
    }

    const token = ++skillHintsToken;
    const payload = getDiffRequestPayload();
    const result = await fetchSkillSuggestions(payload);
    if (token !== skillHintsToken) return;
    if (!result.success || !result.data) {
        hideSkillHints();
        return;
    }

    renderSkillHints(result.data);
    startBackgroundSkillRuns(result.data, payload);
}

function renderSkillHints(data) {
    const container = elements.skillHints;
    const suggestions = data.suggestions || [];
    const ready = data.ready || [];
    const readyIds = new Set(ready.map(r => r.skill));
    container.innerHTML = '';

    suggestions.forEach((suggestion) => {
        const isReady = readyIds.has(suggestion.skillId);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `skill-hint${isReady ? ' ready' : ''}`;
        chip.title = suggestion.evidence?.length ? `Based on: ${suggestion.evidence.join(', ')}` : '';
        chip.innerHTML = `
          <span class="skill-hint-icon" aria-hidden="true">${isReady ? '✓' : escapeHtml(suggestion.icon)}</span>
          <span class="skill-hint-text">
            <strong>${escapeHtml(suggestion.label)}${isReady ? ' ready' : '?'}</strong>
            <span>${escapeHtml(suggestion.reason)}</span>
          </span>`;
        chip.addEventListener('click', () => handleSkillAction(suggestion.skillId));
        container.appendChild(chip);
    });

    const suggestedIds = new Set(suggestions.map(s => s.skillId));
    const otherReady = ready.filter(r => !suggestedIds.has(r.skill));
    if (otherReady.length > 0) {
        const row = document.createElement('div');
        row.className = 'skill-results';
        row.innerHTML = '<span class="follow-ups-label">Results for this diff:</span>';
        otherReady.forEach((item) => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'skill-chip';
            chip.textContent = `${item.icon} ${item.label}`;
            chip.addEventListener('click', () => handleSkillAction(item.skill));
            row.appendChild(chip);
        });
        container.appendChild(row);
    }

    if (container.childElementCount > 0) {
        const helpBtn = document.createElement('button');
        helpBtn.type = 'button';
        helpBtn.className = 'inline-help-btn';
        helpBtn.title = 'How DiffStudy detects signals & caches skill results';
        helpBtn.setAttribute('aria-label', 'About smart diff hints');
        helpBtn.textContent = '?';
        helpBtn.addEventListener('click', () => window.DiffStudyGuide?.open('signals-cache'));
        container.appendChild(helpBtn);
    }

    container.hidden = container.childElementCount === 0;
}

// In `auto` mode the server marks cheap audits as autoRun; run them quietly so
// the result is ready when the user clicks.
function startBackgroundSkillRuns(data, payload) {
    if (skillsBackgroundMode !== 'auto' || !data.llmAvailable || !data.diffHash) return;
    const readyIds = new Set((data.ready || []).map(r => r.skill));

    (data.suggestions || []).filter(s => s.autoRun && !readyIds.has(s.skillId)).forEach((suggestion) => {
        const runKey = `${suggestion.skillId}|${data.diffHash}`;
        if (backgroundSkillRuns.has(runKey)) return;
        backgroundSkillRuns.add(runKey);
        runSkill(suggestion.skillId, { ...payload, format: 'markdown' })
            .then(() => refreshSkillHints())
            .finally(() => backgroundSkillRuns.delete(runKey));
    });
}

function setTutorBannerVisible(visible) {
    if (elements.tutorBanner) {
        elements.tutorBanner.style.display = visible ? 'flex' : 'none';
    }
}

function endTutorSession(announce = true) {
    const wasActive = tutorSession.active;
    tutorSession.active = false;
    tutorSession.history = [];
    setTutorBannerVisible(false);
    if (announce && wasActive) {
        addMessage('assistant', '🎓 Ended Socratic Tutor session.');
    }
}

function downloadTextArtifact(content, filename, mimeType = 'text/markdown;charset=utf-8') {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || `diffstudy-artifact-${Date.now()}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function downloadHtmlArtifact(html, filename) {
    downloadTextArtifact(html, filename || `diffstudy-artifact-${Date.now()}.html`, 'text/html;charset=utf-8');
}

function openHtmlArtifactInTab(html) {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function openArtifactModal(artifactId) {
    const artifact = skillArtifacts.get(artifactId);
    const dialog = document.getElementById('skillArtifactDialog');
    const frame = document.getElementById('artifactFrame');
    const titleEl = document.getElementById('artifactModalTitle');

    if (!artifact || !dialog || !frame || !titleEl) return;

    activeArtifactId = artifactId;
    titleEl.textContent = artifact.title;
    frame.srcdoc = artifact.html;
    if (!dialog.open) {
        dialog.showModal();
    }
}

function addArtifactMessage(skillId, html, filename, context) {
    const artifactId = `artifact-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const label = skillLabel(skillId);
    const title = `${label} — ${context}`;

    skillArtifacts.set(artifactId, {
        id: artifactId,
        skillId,
        title,
        html,
        filename: filename || `${skillId}-${Date.now()}.html`,
    });

    const welcome = elements.chatMessages.querySelector('.chat-welcome');
    if (welcome) welcome.remove();

    const messageEl = document.createElement('div');
    messageEl.className = 'message assistant';
    messageEl.innerHTML = `
      <div class="message-header">
        <span>🤖</span>
        <span>DiffStudy · ${escapeHtml(skillIcon(skillId))} ${escapeHtml(label)}</span>
      </div>
      <div class="message-meta">${escapeHtml(context)}</div>
      <div class="message-content artifact-card">
        <p>✨ Your <strong>${escapeHtml(label)}</strong> is ready (<code>${escapeHtml(filename || `${skillId}.html`)}</code>).</p>
        <div class="artifact-card-actions">
          <button type="button" class="btn btn-sm" data-artifact-open="${artifactId}">Open Interactive View</button>
          <button type="button" class="btn btn-sm" data-artifact-tab="${artifactId}">Open in Tab ↗</button>
          <button type="button" class="btn btn-sm" data-artifact-download="${artifactId}">Download HTML</button>
        </div>
      </div>
    `;

    messageEl.querySelector(`[data-artifact-open="${artifactId}"]`)?.addEventListener('click', () => {
        openArtifactModal(artifactId);
    });
    messageEl.querySelector(`[data-artifact-tab="${artifactId}"]`)?.addEventListener('click', () => {
        const artifact = skillArtifacts.get(artifactId);
        if (artifact) openHtmlArtifactInTab(artifact.html);
    });
    messageEl.querySelector(`[data-artifact-download="${artifactId}"]`)?.addEventListener('click', () => {
        const artifact = skillArtifacts.get(artifactId);
        if (artifact) downloadHtmlArtifact(artifact.html, artifact.filename);
    });

    addFollowUps(messageEl, skillId);
    elements.chatMessages.appendChild(messageEl);
    elements.chatMessages.scrollTop = elements.chatMessages.scrollHeight;

    openArtifactModal(artifactId);
}

async function handleSkillAction(skillId) {
    if (!currentDiff || !currentDiff.files || currentDiff.files.length === 0) {
        addMessage('assistant', '⚠️ No changes to analyze. Select local/staged changes, a commit, or a branch comparison first.');
        return;
    }

    if (runningSkills.has(skillId)) return;
    runningSkills.add(skillId);

    const entry = skillRegistry.get(skillId);
    const label = skillLabel(skillId);
    const context = getContextLabel();
    const skillMeta = `${context} · ${skillIcon(skillId)} ${label}`;
    const activeTheme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    const isHtmlSkill = entry ? entry.output === 'html' : (skillId === 'explain-diff' || skillId === 'anatomy');
    const requestPayload = {
        ...getDiffRequestPayload(),
        format: isHtmlSkill ? 'html' : 'markdown',
        ...(skillId === 'anatomy' ? { theme: activeTheme } : {}),
    };

    if (skillId === 'socratic-tutor') {
        tutorSession.active = false;
        tutorSession.history = [];
        setTutorBannerVisible(false);
    } else {
        endTutorSession(false);
    }

    addMessage('user', `${label}: ${entry?.summary || `run ${skillId}`}`, skillMeta);
    if (elements.chatPanel) elements.chatPanel.classList.add('open');

    addLoadingMessage();

    try {
        const result = await runSkill(skillId, requestPayload);
        removeLoadingMessage();

        const resultMeta = result.data?.cached ? `${context} · from cache` : context;

        if (!result.success || !result.data) {
            addMessage('assistant', `Error: ${result.error || 'Unknown error'}`, context);
        } else if (result.data.html) {
            addArtifactMessage(skillId, result.data.html, result.data.suggestedFilename, resultMeta);
        } else if (result.data.llmAvailable === false && result.data.prompt) {
            const combinedPrompt = result.data.systemPrompt
                ? `${result.data.systemPrompt}\n\n---\n\n${result.data.prompt}`
                : result.data.prompt;
            const msgEl = addMessage(
                'assistant',
                `No LLM configured. Copy this **${label}** skill prompt into Claude Code, Cursor, Codex, or any LLM:\n\n\`\`\`markdown\n${result.data.prompt.slice(0, 1200)}${result.data.prompt.length > 1200 ? '\n... (click Copy Full Skill Prompt below)' : ''}\n\`\`\``,
                context,
            );
            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'btn btn-sm';
            copyBtn.style.marginTop = '8px';
            copyBtn.textContent = `📋 Copy Full ${skillId} Prompt`;
            copyBtn.addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(combinedPrompt);
                    copyBtn.textContent = '✅ Copied!';
                    setTimeout(() => { copyBtn.textContent = `📋 Copy Full ${skillId} Prompt`; }, 2000);
                } catch {
                    copyBtn.textContent = '⚠️ Clipboard unavailable';
                }
            });
            msgEl.querySelector('.message-content')?.appendChild(copyBtn);
        } else {
            const content = result.data.content || 'No response';
            if (skillId === 'socratic-tutor') {
                startTutorSession(content);
            }
            const msgEl = addMessage('assistant', content, `${resultMeta} · ${label}`);
            if (entry?.goal === 'check') {
                const dlBtn = document.createElement('button');
                dlBtn.type = 'button';
                dlBtn.className = 'btn btn-sm';
                dlBtn.style.marginTop = '8px';
                dlBtn.textContent = '📥 Download Report (.md)';
                dlBtn.addEventListener('click', () => {
                    downloadTextArtifact(content, result.data.suggestedFilename || `${skillId}-${Date.now()}.md`);
                });
                msgEl.querySelector('.message-content')?.appendChild(dlBtn);
            }
        }
        void refreshSkillHints();
    } catch (error) {
        removeLoadingMessage();
        addMessage('assistant', `Error: ${error.message}`);
    } finally {
        runningSkills.delete(skillId);
    }
}

function showSkillsList() {
    if (skillRegistry.size === 0) {
        addMessage('assistant', '⚠️ No bundled skills found.');
        return;
    }

    const lines = [...skillRegistry.values()].map(s => `- ${s.icon} **${s.label}** (\`${s.command}\`): ${s.summary}`);
    addMessage('assistant', [
        'You rarely need these commands: just ask in your own words (e.g. *"is this safe?"*, *"quiz me"*, *"walk me through it"*) and the right skill runs.',
        '',
        ...lines,
        '- ✅ **Pre-merge check** (`/check`): Review plus the audits this diff needs',
    ].join('\n'));
}

function initArtifactModal() {
    const dialog = document.getElementById('skillArtifactDialog');
    const closeBtn = document.getElementById('closeArtifactBtn');
    const openTabBtn = document.getElementById('artifactOpenTabBtn');
    const downloadBtn = document.getElementById('artifactDownloadBtn');

    if (!dialog) return;

    closeBtn?.addEventListener('click', () => dialog.close());
    openTabBtn?.addEventListener('click', () => {
        const artifact = activeArtifactId ? skillArtifacts.get(activeArtifactId) : null;
        if (artifact) openHtmlArtifactInTab(artifact.html);
    });
    downloadBtn?.addEventListener('click', () => {
        const artifact = activeArtifactId ? skillArtifacts.get(activeArtifactId) : null;
        if (artifact) downloadHtmlArtifact(artifact.html, artifact.filename);
    });
    dialog.addEventListener('click', (e) => {
        if (e.target === dialog) dialog.close();
    });
}

// ============================================
// Export Function
// ============================================

function handleExport() {
    if (!currentDiff) {
        addMessage('assistant', '⚠️ No diff to export. Select local/staged changes or a commit first.');
        return;
    }

    const { summary, files } = currentDiff;

    // Generate markdown export
    let markdown = `# Diff Export\n\n`;
    markdown += `**Summary:** ${summary.files} file(s), +${summary.additions}/-${summary.deletions}\n\n`;

    if (currentCommit) {
        markdown += `**Commit:** ${currentCommit}\n\n`;
    } else if (currentDiffContext.type === 'branch_compare' && currentDiffContext.branchBase && currentDiffContext.branchTarget) {
        const baseBranch = getBranchByRef(currentDiffContext.branchBase);
        const targetBranch = getBranchByRef(currentDiffContext.branchTarget);
        const operator = currentDiffContext.branchMode === 'double' ? '..' : '...';
        markdown += `**Branches:** ${baseBranch?.name || currentDiffContext.branchBase} ${operator} ${targetBranch?.name || currentDiffContext.branchTarget}\n\n`;
    } else {
        markdown += `**View:** ${currentDiffContext.type === 'staged' ? 'Staged Changes' : 'Local Changes'}\n\n`;
    }

    markdown += `---\n\n`;

    files.forEach(file => {
        const status = file.isNew ? '[NEW]' : file.isDeleted ? '[DEL]' : file.isRenamed ? '[REN]' : '[MOD]';
        markdown += `## ${status} ${file.newFile || file.oldFile}\n\n`;
        markdown += `+${file.additions}/-${file.deletions}\n\n`;

        file.hunks.forEach(hunk => {
            markdown += `\`\`\`diff\n${hunk.header}\n`;
            hunk.lines.forEach(line => {
                const prefix = line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
                markdown += `${prefix}${line.content}\n`;
            });
            markdown += `\`\`\`\n\n`;
        });
    });

    // Create download
    const blob = new Blob([markdown], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `diff-export-${Date.now()}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    addMessage('assistant', '📤 Diff exported as markdown file!');
}

// ============================================
// Slash Command Handling
// ============================================

const SLASH_COMMANDS = [
    { cmd: '/explain', desc: 'Get AI explanation of changes', action: 'explain' },
    { cmd: '/check', desc: 'Pre-merge check: review plus the audits this diff needs', action: 'check' },
    { cmd: '/tutor-end', desc: 'End the active quiz session', action: 'tutor-end' },
    { cmd: '/skills', desc: 'List bundled DiffStudy skills', action: 'skills' },
    { cmd: '/guide', desc: 'Open DiffStudy Guide, Visuals & Demos', action: 'guide' },
    { cmd: '/help', desc: 'Alias for /guide', action: 'guide', hidden: true },
    { cmd: '/review', desc: 'Get AI code review', action: 'review' },
    { cmd: '/summarize', desc: 'Get AI summary of changes', action: 'summary' },
    { cmd: '/export', desc: 'Export diff as markdown', action: 'export' },
    { cmd: '/local', desc: 'Switch to local changes view', action: 'local' },
    { cmd: '/staged', desc: 'Switch to staged changes view', action: 'staged' },
    { cmd: '/history', desc: 'Switch to commit history view', action: 'history' },
    { cmd: '/branches', desc: 'Switch to branch tools view', action: 'branches' },
    { cmd: '/clear', desc: 'Clear chat messages', action: 'clear' },
];

function registerSkillSlashCommands() {
    const insertAt = SLASH_COMMANDS.findIndex(c => c.cmd === '/tutor-end');
    const skillCommands = [...skillRegistry.values()].flatMap(skill => [
        { cmd: skill.command, desc: `${skill.icon} ${skill.label}: ${skill.summary}`, action: 'skill', skillId: skill.id },
        ...(skill.aliases || []).map(alias => ({ cmd: alias, desc: `Alias for ${skill.command}`, action: 'skill', skillId: skill.id, hidden: true })),
    ]).filter(command => !SLASH_COMMANDS.some(c => c.cmd === command.cmd));
    SLASH_COMMANDS.splice(insertAt === -1 ? SLASH_COMMANDS.length : insertAt, 0, ...skillCommands);
}

function handleSlashCommand(input) {
    const cmd = input.trim().toLowerCase();

    // Find matching command
    const match = SLASH_COMMANDS.find(c => c.cmd === cmd);
    if (!match) {
        // Show available commands
        if (cmd === '/') {
            let helpText = '**Available Commands:**\n\n';
            SLASH_COMMANDS.filter(c => !c.hidden).forEach(c => {
                helpText += `\`${c.cmd}\` - ${c.desc}\n`;
            });
            addMessage('assistant', helpText);
            return true;
        }
        return false;
    }

    switch (match.action) {
        case 'explain':
        case 'review':
        case 'summary':
            if (!currentDiff || !currentDiff.files || currentDiff.files.length === 0) {
                addMessage('assistant', '⚠️ No changes to analyze. Select local/staged changes or a commit with content first.');
            } else {
                handleQuickAction(match.action);
            }
            break;
        case 'check':
            handleCheck();
            break;
        case 'skill':
            handleSkillAction(match.skillId);
            break;
        case 'tutor-end':
            endTutorSession(true);
            break;
        case 'skills':
            showSkillsList();
            break;
        case 'guide':
            window.DiffStudyGuide?.open('overview');
            break;
        case 'export':
            handleExport();
            break;
        case 'local':
            document.querySelector('[data-view="local"]')?.click();
            addMessage('assistant', '📝 Switched to Local Changes view');
            break;
        case 'staged':
            document.querySelector('[data-view="staged"]')?.click();
            addMessage('assistant', '📦 Switched to Staged Changes view');
            break;
        case 'history':
            document.querySelector('[data-view="history"]')?.click();
            addMessage('assistant', '📜 Switched to Commit History view');
            break;
        case 'branches':
            document.querySelector('[data-view="branches"]')?.click();
            addMessage('assistant', '🌿 Switched to Branches view');
            break;
        case 'clear':
            clearChat();
            break;
    }

    return true;
}

// ============================================
// Utility Functions
// ============================================

function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function formatDate(dateStr) {
    const date = new Date(dateStr);
    const now = new Date();
    const diff = now - date;

    if (diff < 60000) return 'just now';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
    if (diff < 604800000) return `${Math.floor(diff / 86400000)}d ago`;

    return date.toLocaleDateString();
}

// ============================================
// Compare Functions
// ============================================

function toggleCompareCommit(hash) {
    const index = selectedForCompare.indexOf(hash);
    if (index >= 0) {
        // Remove from selection
        selectedForCompare.splice(index, 1);
    } else if (selectedForCompare.length < 2) {
        // Add to selection
        selectedForCompare.push(hash);
    }
    // Re-render to update UI
    renderHistoryList();
}

function clearCompareSelection() {
    selectedForCompare = [];
    renderHistoryList();
}

async function loadComparisonDiff() {
    if (selectedForCompare.length !== 2) return;

    const [sha1, sha2] = selectedForCompare;
    elements.diffContent.innerHTML = '<div class="loading">Loading comparison...</div>';

    try {
        const result = await fetchJSON(`/diff/commit/${sha1}?compare=${sha2}`);

        if (!result.success) {
            elements.diffContent.innerHTML = `
              <div class="empty-state">
                <div class="empty-icon">❌</div>
                <p>Error loading comparison: ${result.error}</p>
              </div>
            `;
            return;
        }

        currentDiff = result.data;
        currentCommit = `${sha1}..${sha2}`;
        currentDiffContext = {
            type: 'commit_compare',
            staged: false,
            commit: `${sha1}..${sha2}`,
            branchBase: null,
            branchTarget: null,
            branchMode: 'triple',
        };

        const commit1 = commits.find(c => c.hash === sha1);
        const commit2 = commits.find(c => c.hash === sha2);
        const title1 = commit1 ? commit1.message.split('\n')[0].slice(0, 25) : sha1.slice(0, 7);
        const title2 = commit2 ? commit2.message.split('\n')[0].slice(0, 25) : sha2.slice(0, 7);

        renderDiff(result.data, `${sha1.slice(0, 7)} vs ${sha2.slice(0, 7)}`);

        // Show comparison info in chat
        addMessage('assistant', `🔀 **Comparing commits:**\n\n**From:** \`${sha1.slice(0, 7)}\` - ${title1}\n\n**To:** \`${sha2.slice(0, 7)}\` - ${title2}\n\n${result.data.summary.files} file(s) changed, +${result.data.summary.additions}/-${result.data.summary.deletions}`);
    } catch (error) {
        elements.diffContent.innerHTML = `
          <div class="empty-state">
            <div class="empty-icon">❌</div>
            <p>Error: ${error.message}</p>
          </div>
        `;
    }
}

async function loadBranchComparisonDiff(baseRef, targetRef, mode = 'triple') {
    elements.diffContent.innerHTML = '<div class="loading">Loading branch comparison...</div>';

    try {
        const result = await fetchBranchDiff(baseRef, targetRef, mode);

        if (!result.success) {
            elements.diffContent.innerHTML = `
              <div class="empty-state">
                <div class="empty-icon">❌</div>
                <p>Error loading branch comparison: ${escapeHtml(result.error || 'Unknown error')}</p>
              </div>
            `;
            return;
        }

        currentDiff = result.data;
        currentCommit = null;
        currentDiffContext = {
            type: 'branch_compare',
            staged: false,
            commit: null,
            branchBase: baseRef,
            branchTarget: targetRef,
            branchMode: mode,
        };

        const baseBranch = getBranchByRef(baseRef);
        const targetBranch = getBranchByRef(targetRef);
        const operator = mode === 'double' ? '..' : '...';
        const title = `${baseBranch?.name || baseRef} ${operator} ${targetBranch?.name || targetRef}`;
        renderDiff(result.data, title);

        const comparison = result.data?.comparison;
        if (comparison?.messages?.length > 0) {
            addMessage('assistant', comparison.messages.join('\n'));
        }
    } catch (error) {
        elements.diffContent.innerHTML = `
          <div class="empty-state">
            <div class="empty-icon">❌</div>
            <p>Error: ${escapeHtml(error.message)}</p>
          </div>
        `;
    }
}

async function handleBranchSwitch(branchRef) {
    const selected = getBranchByRef(branchRef);
    const branchName = selected?.name || branchRef;
    const result = await switchBranch(branchRef, true);

    if (!result.success || !result.data) {
        addMessage('assistant', `Error switching branch: ${result.error || 'Unknown error'}`);
        return;
    }

    const messages = result.data.messages || [];
    addMessage('assistant', `🌿 Switched to \`${result.data.currentBranch}\`\n\n${messages.join('\n')}`);

    currentDiff = null;
    currentCommit = null;
    currentDiffContext = {
        type: 'local',
        staged: false,
        commit: null,
        branchBase: null,
        branchTarget: null,
        branchMode: 'triple',
    };

    elements.diffHeader.querySelector('h2').textContent = `Switched to ${branchName}`;
    elements.diffStats.innerHTML = '';
    elements.quickActions.style.display = 'none';
    hideSkillHints();
    elements.diffContent.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">✅</div>
        <p>Branch switched successfully. Select a view to load new changes.</p>
      </div>
    `;

    await checkLLMStatus();
    await renderCommitList();
}

// ============================================
// Event Handlers
// ============================================

// View selector
elements.viewBtns.forEach(btn => {
    btn.addEventListener('click', () => {
        if (isDemoModeActive()) {
            window.DiffStudyGuide?.exitDemoMode();
        }
        elements.viewBtns.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentView = btn.dataset.view;
        renderCommitList();
    });
});

// Commit list clicks
elements.commitList.addEventListener('click', async (e) => {
    // Check if clicking a compare button
    const compareBtn = e.target.closest('.compare-btn');
    if (compareBtn) {
        e.stopPropagation();
        const sha = compareBtn.dataset.sha;
        if (sha) {
            toggleCompareCommit(sha);
        }
        return;
    }

    const item = e.target.closest('.commit-item');
    if (!item) return;

    if (item.dataset.type === 'local') {
        const staged = item.dataset.staged === 'true';
        await loadLocalDiff(staged);
    } else if (item.dataset.type === 'commit') {
        await loadCommitDiff(item.dataset.sha);
    }
});

// Refresh button
elements.refreshBtn.addEventListener('click', () => {
    renderCommitList();
});

// Chat form
elements.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    handleChat(elements.chatInput.value);
});

// Clear chat
elements.clearChatBtn.addEventListener('click', clearChat);

// Quick actions
elements.explainBtn.addEventListener('click', () => handleQuickAction('explain'));
if (elements.checkBtn) {
    elements.checkBtn.addEventListener('click', () => handleCheck());
}
if (elements.endTutorBtn) {
    elements.endTutorBtn.addEventListener('click', () => endTutorSession(true));
}
elements.summaryBtn.addEventListener('click', () => handleQuickAction('summary'));
if (elements.exportBtn) {
    elements.exportBtn.addEventListener('click', handleExport);
}

// ============================================
// Mobile Interactions
// ============================================

const sidebar = document.querySelector('.sidebar');
const mobileChatToggle = document.getElementById('mobileChatToggle');
const closeChatBtn = document.getElementById('closeChatBtn');

// Toggle sidebar on mobile (tap header to expand/collapse)
if (sidebar) {
    const sidebarHeader = sidebar.querySelector('.sidebar-header');

    sidebarHeader?.addEventListener('click', (e) => {
        // Don't toggle if clicking the refresh button
        if (e.target.closest('#refreshBtn')) return;

        if (window.innerWidth <= 700) {
            sidebar.classList.toggle('expanded');
        }
    });

    // Collapse sidebar when clicking outside on mobile
    document.addEventListener('click', (e) => {
        if (window.innerWidth <= 700 &&
            !sidebar.contains(e.target) &&
            sidebar.classList.contains('expanded')) {
            sidebar.classList.remove('expanded');
        }
    });
}

// Mobile chat toggle button (floating)
if (mobileChatToggle) {
    mobileChatToggle.addEventListener('click', () => {
        elements.chatPanel.classList.add('open');
        elements.chatInput.focus();
    });
}

// Header chat button
const headerChatBtn = document.getElementById('headerChatBtn');
if (headerChatBtn) {
    headerChatBtn.addEventListener('click', () => {
        elements.chatPanel.classList.add('open');
        elements.chatInput.focus();
    });
}

// Close chat button
if (closeChatBtn) {
    closeChatBtn.addEventListener('click', () => {
        elements.chatPanel.classList.remove('open');
    });
}

// Close chat panel when clicking outside on mobile
document.addEventListener('click', (e) => {
    if (window.innerWidth <= 900) {
        const chatPanel = elements.chatPanel;
        const toggle = mobileChatToggle;
        const headerBtn = document.getElementById('headerChatBtn');

        if (chatPanel.classList.contains('open') &&
            !chatPanel.contains(e.target) &&
            !toggle?.contains(e.target) &&
            !headerBtn?.contains(e.target)) {
            chatPanel.classList.remove('open');
        }
    }
});

// Handle window resize
let resizeTimeout;
window.addEventListener('resize', () => {
    clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(() => {
        // Reset mobile states when resizing to desktop
        if (window.innerWidth > 900) {
            elements.chatPanel.classList.remove('open');
        }
        if (window.innerWidth > 700) {
            sidebar?.classList.remove('expanded');
        }
    }, 100);
});

// ============================================
// Initialize
// ============================================

function initTheme() {
    const themeToggleBtn = document.getElementById('themeToggleBtn');
    if (!themeToggleBtn) return;

    const saved = localStorage.getItem('theme');

    // Default is dark (no attribute)
    // If saved is light, switch to light
    if (saved === 'light') {
        document.documentElement.setAttribute('data-theme', 'light');
        themeToggleBtn.textContent = '🌙';
    } else {
        document.documentElement.removeAttribute('data-theme');
        themeToggleBtn.textContent = '☀️';
    }

    themeToggleBtn.addEventListener('click', () => {
        const current = document.documentElement.getAttribute('data-theme');
        if (current === 'light') {
            // Switch to Dark
            document.documentElement.removeAttribute('data-theme');
            themeToggleBtn.textContent = '☀️';
            localStorage.setItem('theme', 'dark');
        } else {
            // Switch to Light
            document.documentElement.setAttribute('data-theme', 'light');
            themeToggleBtn.textContent = '🌙';
            localStorage.setItem('theme', 'light');
        }
    });
}

function initKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
        const isInput = e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA';
        if (isInput) {
            if (e.key === 'Escape') {
                e.target.blur();
            }
            return;
        }

        switch (e.key) {
            case '/':
                e.preventDefault();
                if (elements.chatPanel) elements.chatPanel.classList.add('open');
                if (elements.chatInput) elements.chatInput.focus();
                break;
            case '?':
                e.preventDefault();
                window.DiffStudyGuide?.open();
                break;
            case 'a':
            case 'ArrowLeft':
                cycleView(-1);
                break;
            case 'd':
            case 'ArrowRight':
                cycleView(1);
                break;
            case 's':
            case 'ArrowDown':
                moveCommitSelection(1);
                break;
            case 'w':
            case 'ArrowUp':
                moveCommitSelection(-1);
                break;
            case 'Enter':
                selectCurrentCommit();
                break;
            case 'Escape':
                if (elements.chatPanel) elements.chatPanel.classList.remove('open');
                const sidebar = document.querySelector('.sidebar');
                if (window.innerWidth <= 700 && sidebar) {
                    sidebar.classList.remove('expanded');
                }
                break;
        }
    });
}

function cycleView(direction) {
    const views = Array.from(elements.viewBtns);
    const currentIndex = views.findIndex(btn => btn.classList.contains('active'));
    if (currentIndex === -1) return;

    let newIndex = currentIndex + direction;
    if (newIndex < 0) newIndex = views.length - 1;
    if (newIndex >= views.length) newIndex = 0;

    views[newIndex].click();
}

function moveCommitSelection(direction) {
    const active = elements.commitList.querySelector('.commit-item.active');
    let target;

    if (!active) {
        target = elements.commitList.querySelector('.commit-item');
    } else {
        target = direction > 0 ? active.nextElementSibling : active.previousElementSibling;
    }

    if (target && target.classList.contains('commit-item')) {
        target.click();
        target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
}

function selectCurrentCommit() {
    const active = elements.commitList.querySelector('.commit-item.active');
    if (active) active.click();
}

// Init Shortcuts Modal
function initShortcutsModal() {
    const btn = document.getElementById('shortcutsBtn');
    const dialog = document.getElementById('shortcutsDialog');
    const closeBtn = document.getElementById('closeShortcutsBtn');

    if (!btn || !dialog || !closeBtn) return;

    btn.addEventListener('click', () => {
        dialog.showModal();
    });

    closeBtn.addEventListener('click', () => {
        dialog.close();
    });

    dialog.addEventListener('click', (e) => {
        if (e.target === dialog) {
            dialog.close();
        }
    });
}

// Coding-agent CLIs Modal
function describeHarnessAuth(harness) {
    if (!harness.installed) return 'not installed';
    if (harness.blockedReason) return 'blocked';
    if (harness.auth.status === 'authenticated') {
        return harness.auth.label ? `signed in (${harness.auth.label})` : 'signed in';
    }
    return harness.auth.status === 'unauthenticated' ? 'signed out' : 'sign-in unknown';
}

function renderHarnesses(data) {
    const list = document.getElementById('harnessList');
    const checked = document.getElementById('harnessChecked');
    if (!list) return;
    const harnesses = data?.harnesses ?? [];
    if (harnesses.length === 0) {
        list.innerHTML = '<li class="harness-empty">Could not check coding-agent CLIs.</li>';
        return;
    }
    list.innerHTML = harnesses.map((harness) => {
        const meta = [harness.version, describeHarnessAuth(harness)].filter(Boolean).join(' · ');
        const selected = harness.id === data.provider ? '<span class="harness-selected">selected</span>' : '';
        const message = harness.status !== 'ready' && harness.message
            ? `<span class="harness-message">${escapeHtml(harness.message)}</span>`
            : '';
        return `
          <li class="harness-item" data-status="${escapeHtml(harness.status)}" data-installed="${harness.installed}">
            <span class="harness-dot" aria-hidden="true"></span>
            <span class="harness-name">${escapeHtml(harness.displayName)}${selected}</span>
            <span class="harness-meta">${escapeHtml(meta)}</span>
            ${message}
          </li>`;
    }).join('');
    if (checked) {
        const oldest = harnesses.map((harness) => Date.parse(harness.checkedAt)).filter(Number.isFinite).sort()[0];
        checked.textContent = oldest ? `Checked ${new Date(oldest).toLocaleTimeString()}` : '';
    }
}

async function loadHarnesses(refresh = false) {
    const list = document.getElementById('harnessList');
    const button = document.getElementById('refreshHarnessesBtn');
    if (refresh && list) list.innerHTML = '<li class="harness-empty">Checking…</li>';
    if (button) button.disabled = true;
    const result = await fetchJSON(refresh ? '/harnesses/refresh' : '/harnesses', refresh ? { method: 'POST' } : {});
    if (button) button.disabled = false;
    renderHarnesses(result.success ? result.data : null);
}

function initHarnessesModal() {
    const btn = document.getElementById('harnessesBtn');
    const dialog = document.getElementById('harnessesDialog');
    const closeBtn = document.getElementById('closeHarnessesBtn');
    const refreshBtn = document.getElementById('refreshHarnessesBtn');
    if (!btn || !dialog || !closeBtn) return;

    btn.addEventListener('click', () => {
        dialog.showModal();
        void loadHarnesses(false);
    });
    closeBtn.addEventListener('click', () => dialog.close());
    refreshBtn?.addEventListener('click', () => void loadHarnesses(true));
    dialog.addEventListener('click', (e) => {
        if (e.target === dialog) dialog.close();
    });
}

window.DiffStudyApp = {
    loadDemoDiff(fixture) {
        currentDiff = fixture.diff;
        currentCommit = null;
        currentDiffContext = {
            type: 'local',
            staged: false,
            commit: null,
            branchBase: null,
            branchTarget: null,
            branchMode: 'triple',
        };
        renderDiff(fixture.diff, fixture.title || 'Demo Diff');
    },
    exitDemoDiff() {
        clearChat();
        void renderCommitList();
    },
    async triggerAction(action) {
        await handleQuickAction(action);
    },
    async triggerSkill(skillId) {
        await handleSkillAction(skillId);
    },
    async sendChat(prompt) {
        if (elements.chatPanel) elements.chatPanel.classList.add('open');
        await handleChat(prompt);
    },
};

async function init() {
    initTheme();
    initShortcutsModal();
    initHarnessesModal();
    initArtifactModal();
    initKeyboardShortcuts();
    bindChatWelcomeEvents();
    await Promise.all([checkLLMStatus(), loadSkillRegistry()]);
    await renderCommitList();
}

init();
