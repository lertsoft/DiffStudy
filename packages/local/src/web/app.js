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

// Monotonic request lanes prevent slower responses from overwriting newer UI selections.
let viewRequestSeq = 0;
let viewRequestController = null;
let diffRequestSeq = 0;
let diffRequestController = null;

function beginViewRequest() {
    viewRequestController?.abort();
    viewRequestController = new AbortController();
    return { seq: ++viewRequestSeq, signal: viewRequestController.signal };
}

function beginDiffRequest() {
    diffRequestController?.abort();
    diffRequestController = new AbortController();
    return { seq: ++diffRequestSeq, signal: diffRequestController.signal };
}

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
    reviewBtn: document.getElementById('reviewBtn'),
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
        if (error?.name === 'AbortError' || options.signal?.aborted) {
            return { success: false, aborted: true };
        }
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

async function fetchLocalDiff(staged = false, signal) {
    const url = staged ? '/diff/local?staged=true' : '/diff/local';
    return await fetchJSON(url, { signal });
}

async function fetchCommitDiff(sha, signal) {
    return await fetchJSON(`/diff/commit/${sha}`, { signal });
}

async function fetchHistory(limit = 20, signal) {
    return await fetchJSON(`/history?limit=${limit}`, { signal });
}

async function fetchBranches(signal) {
    return await fetchJSON('/branches', { signal });
}

async function fetchBranchDiff(base, target, mode = 'triple', signal) {
    const params = new URLSearchParams({
        base,
        target,
        mode,
    });
    return await fetchJSON(`/diff/branch?${params.toString()}`, { signal });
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

async function askQuestion(question, contextPayload = {}) {
    return await fetchJSON('/ask', {
        method: 'POST',
        body: JSON.stringify({ question, ...contextPayload }),
    });
}

async function explainDiff(contextPayload = {}) {
    return await fetchJSON('/explain', {
        method: 'POST',
        body: JSON.stringify(contextPayload),
    });
}

async function reviewDiff(contextPayload = {}) {
    return await fetchJSON('/review', {
        method: 'POST',
        body: JSON.stringify(contextPayload),
    });
}

async function summarizeDiff(contextPayload = {}) {
    return await fetchJSON('/summary', {
        method: 'POST',
        body: JSON.stringify(contextPayload),
    });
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
}

async function renderBranchView() {
    const { seq, signal } = beginViewRequest();
    elements.commitList.innerHTML = '<div class=\"loading\">Loading branches...</div>';

    const result = await fetchBranches(signal);
    if (result.aborted || seq !== viewRequestSeq) return;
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
        </div>
        <button id=\"compareBranchesBtn\" class=\"compare-go-btn\">Compare Branches</button>
        <div id=\"branchNotice\" class=\"branch-notice\" style=\"display:none;\"></div>
      </div>
    `;

    bindBranchViewEvents();
    updateBranchNotice();
}

async function renderLocalChangesItem() {
    beginViewRequest();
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
    const { seq, signal } = beginViewRequest();
    elements.commitList.innerHTML = '<div class="loading">Loading commits...</div>';

    const result = await fetchHistory(30, signal);
    if (result.aborted || seq !== viewRequestSeq) return;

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
    const { seq, signal } = beginDiffRequest();
    elements.diffContent.innerHTML = '<div class="loading">Loading diff...</div>';

    const result = await fetchLocalDiff(staged, signal);
    if (result.aborted || seq !== diffRequestSeq) return;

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
    const { seq, signal } = beginDiffRequest();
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

    const result = await fetchCommitDiff(sha, signal);
    if (result.aborted || seq !== diffRequestSeq) return;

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
        <p>No changes</p>
      </div>
    `;
        elements.quickActions.style.display = 'none';
        return;
    }

    // Render files
    elements.diffContent.innerHTML = files.map(file => renderFileDiff(file)).join('');
    elements.quickActions.style.display = 'flex';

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
        const result = await askQuestion(question, getDiffRequestPayload());

        removeLoadingMessage();

        if (result.success && result.data) {
            const answer = result.data.answer || result.data.prompt || 'No response';
            addMessage('assistant', answer, context);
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

function clearChat() {
    elements.chatMessages.innerHTML = `
    <div class="chat-welcome">
      <p>👋 Ask questions about the selected diff!</p>
      <p class="hint">Try: "What does this change do?" or "Is there a bug here?"</p>
    </div>
  `;
}

// ============================================
// Quick Actions
// ============================================

async function handleQuickAction(action) {
    const requestPayload = getDiffRequestPayload();
    const btn = elements[`${action}Btn`];
    const originalText = btn.innerHTML;

    const questions = {
        explain: 'Please explain these changes.',
        review: 'Please review these changes for potential issues.',
        summary: 'Please provide a summary of these changes.'
    };

    const context = getContextLabel();
    addMessage('user', questions[action] || `Action: ${action}`, context);

    btn.disabled = true;
    btn.innerHTML = '<span class="action-icon">⏳</span> Loading...';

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
            addMessage('assistant', content, context);
        } else {
            addMessage('assistant', `Error: ${result.error || 'Unknown error'}`, context);
        }
    } catch (error) {
        removeLoadingMessage();
        addMessage('assistant', `Error: ${error.message}`);
    }

    btn.disabled = false;
    btn.innerHTML = originalText;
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
    { cmd: '/review', desc: 'Get AI code review', action: 'review' },
    { cmd: '/summarize', desc: 'Get AI summary of changes', action: 'summary' },
    { cmd: '/export', desc: 'Export diff as markdown', action: 'export' },
    { cmd: '/local', desc: 'Switch to local changes view', action: 'local' },
    { cmd: '/staged', desc: 'Switch to staged changes view', action: 'staged' },
    { cmd: '/history', desc: 'Switch to commit history view', action: 'history' },
    { cmd: '/branches', desc: 'Switch to branch tools view', action: 'branches' },
    { cmd: '/prompts', desc: 'Show copyable AI agent prompts', action: 'prompts' },
    { cmd: '/docs', desc: 'Open DiffStudy documentation', action: 'docs' },
    { cmd: '/clear', desc: 'Clear chat messages', action: 'clear' },
];

function handleSlashCommand(input) {
    const cmd = input.trim().toLowerCase();

    // Find matching command
    const match = SLASH_COMMANDS.find(c => c.cmd === cmd);
    if (!match) {
        // Show available commands
        if (cmd === '/') {
            let helpText = '**Available Commands:**\n\n';
            SLASH_COMMANDS.forEach(c => {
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
        case 'prompts':
            addMessage(
                'assistant',
                '**Quick-Win AI Prompts** (click a pill below the chat or open [All prompts](/docs#agent-prompts)):\n\n'
                + '- **1-min walkthrough:** Explain this diff in plain language: 1-sentence goal, top 3 files to read in order, and user-visible behavior changes.\n'
                + '- **Spot bugs:** Review strictly for concrete bugs, edge cases, race conditions, or error-handling gaps ranked by severity.\n'
                + '- **PR description:** Draft a PR title and Markdown Summary, Key Changes, and Verification checklist.\n'
                + '- **Test plan:** Propose up to four high-signal tests (setup, action, expected result) citing motivating hunks.',
            );
            break;
        case 'docs':
            window.open('/docs', '_blank', 'noopener');
            addMessage('assistant', 'Opened [DiffStudy Docs](/docs) — covers Webapp, CLI examples, AI agent prompts, MCP/REST APIs, and all functions.');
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

    const { seq, signal } = beginDiffRequest();
    const [sha1, sha2] = selectedForCompare;
    elements.diffContent.innerHTML = '<div class="loading">Loading comparison...</div>';

    try {
        const result = await fetchJSON(`/diff/commit/${sha1}?compare=${sha2}`, { signal });
        if (result.aborted || seq !== diffRequestSeq) return;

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
    const { seq, signal } = beginDiffRequest();
    elements.diffContent.innerHTML = '<div class="loading">Loading branch comparison...</div>';

    try {
        const result = await fetchBranchDiff(baseRef, targetRef, mode, signal);
        if (result.aborted || seq !== diffRequestSeq) return;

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
elements.reviewBtn.addEventListener('click', () => handleQuickAction('review'));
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

function initPromptBar() {
    const promptBar = document.getElementById('chatPromptBar');
    if (!promptBar) return;

    promptBar.addEventListener('click', (e) => {
        const pill = e.target.closest('.prompt-pill');
        if (!pill || !pill.dataset.prompt) return;

        if (elements.chatPanel) elements.chatPanel.classList.add('open');
        if (elements.chatInput) {
            elements.chatInput.value = pill.dataset.prompt;
            elements.chatInput.focus();
        }
    });
}

async function init() {
    initTheme();
    initPromptBar();
    initShortcutsModal();
    initKeyboardShortcuts();
    await checkLLMStatus();
    await renderCommitList();
}

init();
