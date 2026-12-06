const root = document.documentElement;
const isHosted = document.body.dataset.edition === 'hosted';
const THEME_STORAGE_KEY = isHosted ? 'diffstudy.theme' : 'theme';

function readInitialTheme() {
    try {
        if (isHosted) {
            return localStorage.getItem('diffstudy.theme') ?? localStorage.getItem('difflearn.theme');
        }
        return localStorage.getItem('theme');
    } catch {
        return null;
    }
}

function effectiveTheme() {
    const explicit = root.dataset.theme;
    if (explicit === 'light' || explicit === 'dark') return explicit;
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
    }
    return 'light';
}

function applyTheme(theme) {
    root.dataset.theme = theme;
    try {
        localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
        // Ignore storage restrictions; the active document theme still updates.
    }
}

const initialTheme = readInitialTheme();
if (initialTheme === 'light' || initialTheme === 'dark') {
    root.dataset.theme = initialTheme;
}

const themeToggle = document.querySelector('#guide-theme-toggle');
themeToggle?.addEventListener('click', () => {
    applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
});

const form = document.querySelector('#doc-search');
const input = document.querySelector('#query');
const clearButton = document.querySelector('#clear-search');
const results = document.querySelector('#search-results');
const heading = document.querySelector('#search-heading');
const resultList = document.querySelector('#result-list');
const status = document.querySelector('#search-status');
const noResults = document.querySelector('#no-results');
const topics = document.querySelector('#topics');
const nav = document.querySelector('.guide-nav');
const quickJumps = document.querySelector('.quick-jumps');
const chapters = Array.from(topics.querySelectorAll('.chapter'));
const sectionLinks = Array.from(nav.querySelectorAll('a'));
const promptFilterButtons = Array.from(document.querySelectorAll('[data-prompt-filter]'));
const promptArticles = Array.from(document.querySelectorAll('#agent-prompts article[data-prompt-category]'));

const normalize = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();
const collapseWhitespace = (text) => text.replace(/\s+/g, ' ').trim();

const index = Array.from(topics.querySelectorAll('[data-topic]'), (topic) => {
    const section = topic.closest('.chapter')?.querySelector('h2')?.textContent ?? '';
    const title = topic.querySelector('h3')?.textContent ?? '';
    const rawBody = collapseWhitespace(
        Array.from(topic.children)
            .filter((child) => !child.matches('h3'))
            .map((child) => child.textContent ?? '')
            .join(' '),
    );
    return {
        topic,
        section,
        title,
        rawBody,
        searchable: normalize(`${section} ${title} ${rawBody}`),
        heading: normalize(title),
    };
});

function buildSnippet(rawBody, terms) {
    if (!rawBody) return '';
    const lower = rawBody.toLowerCase();
    let matchPos = -1;
    for (const term of terms) {
        const pos = lower.indexOf(term);
        if (pos !== -1 && (matchPos === -1 || pos < matchPos)) {
            matchPos = pos;
        }
    }
    const maxLen = 128;
    if (rawBody.length <= maxLen) return rawBody;
    const start = matchPos > 32 ? Math.max(0, matchPos - 32) : 0;
    const slice = rawBody.slice(start, start + maxLen).trim();
    const prefix = start > 0 ? '…' : '';
    const suffix = start + maxLen < rawBody.length ? '…' : '';
    return `${prefix}${slice}${suffix}`;
}

function setPromptFilter(category) {
    for (const button of promptFilterButtons) {
        const active = button.dataset.promptFilter === category;
        button.setAttribute('aria-pressed', String(active));
    }
    let visible = 0;
    for (const article of promptArticles) {
        const match = category === 'all' || article.dataset.promptCategory === category;
        article.hidden = !match;
        if (match) visible++;
    }
    if (status) {
        status.textContent = category === 'all'
            ? `Showing all ${visible} prompts.`
            : `Showing ${visible} ${category} ${visible === 1 ? 'prompt' : 'prompts'}.`;
    }
}

for (const button of promptFilterButtons) {
    button.addEventListener('click', () => {
        setPromptFilter(button.dataset.promptFilter || 'all');
    });
}

function ensureTargetVisible(target) {
    if (target?.matches?.('#agent-prompts article[data-prompt-category]') && target.hidden) {
        setPromptFilter('all');
    }
}

function updateSearch() {
    const query = normalize(input.value);
    clearButton.hidden = !input.value;
    topics.hidden = Boolean(query);
    results.hidden = !query;
    resultList.replaceChildren();
    if (!query) {
        status.textContent = '';
        return;
    }

    const terms = query.split(' ');
    const matches = index
        .filter(({ searchable }) => terms.every((term) => searchable.includes(term)))
        .sort((a, b) => {
            const aHeading = Number(a.heading.includes(query));
            const bHeading = Number(b.heading.includes(query));
            if (bHeading !== aHeading) return bHeading - aHeading;
            const aAny = Number(terms.every((term) => a.heading.includes(term)));
            const bAny = Number(terms.every((term) => b.heading.includes(term)));
            return bAny - aAny;
        });

    for (const { topic, title, section, rawBody } of matches) {
        const row = document.createElement('li');
        const link = document.createElement('a');
        const head = document.createElement('span');
        const titleEl = document.createElement('span');
        const context = document.createElement('span');
        const snippet = document.createElement('span');

        link.href = `#${topic.id}`;
        head.className = 'result-head';
        titleEl.textContent = title;
        context.className = 'result-section';
        context.textContent = section;
        snippet.className = 'result-snippet';
        snippet.textContent = buildSnippet(rawBody, terms);

        head.append(titleEl, context);
        link.append(head, snippet);
        row.append(link);
        resultList.append(row);
    }

    noResults.hidden = matches.length !== 0;
    const count = `${matches.length} ${matches.length === 1 ? 'topic' : 'topics'}`;
    heading.textContent = `Search results (${count})`;
    status.textContent = `${count} found.`;
}

function resetSearch() {
    input.value = '';
    updateSearch();
}

let currentChapter;
function markCurrentChapter(id) {
    if (currentChapter === id) return;
    currentChapter = id;
    for (const link of sectionLinks) {
        if (link.hash === `#${id}`) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
    }
}

function updateChapterFromHash() {
    const target = document.getElementById(location.hash.slice(1));
    ensureTargetVisible(target);
    markCurrentChapter(target?.closest('.chapter')?.id ?? chapters[0]?.id);
}

let scrollFrame;
window.addEventListener('scroll', () => {
    if (topics.hidden || scrollFrame !== undefined) return;
    scrollFrame = requestAnimationFrame(() => {
        scrollFrame = undefined;
        if (topics.hidden) return;
        const atEnd = scrollY + innerHeight >= root.scrollHeight - 4;
        const chapter = atEnd ? chapters.at(-1) : chapters.findLast((item) => item.getBoundingClientRect().top < 120);
        markCurrentChapter((chapter ?? chapters[0])?.id);
    });
}, { passive: true });

function openResult(event) {
    const link = event.target.closest('a[href^="#"]');
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const topic = document.getElementById(link.hash.slice(1));
    if (!topic) return;

    resetSearch();
    ensureTargetVisible(topic);
    topic.focus({ preventScroll: true });
    // The default fragment navigation scrolls and preserves browser history.
}

function isEditableElement(el) {
    if (!el) return false;
    const tag = el.tagName?.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(el.isContentEditable);
}

form.hidden = false;
if (/Mac/.test(navigator.platform)) {
    const shortcutEl = document.querySelector('#search-shortcut');
    if (shortcutEl) shortcutEl.textContent = '⌘ K';
}
updateSearch();
updateChapterFromHash();

form.addEventListener('submit', (event) => {
    event.preventDefault();
    resultList.querySelector('a')?.focus();
});
input.addEventListener('input', updateSearch);
input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
        const first = resultList.querySelector('a');
        if (first) {
            event.preventDefault();
            first.focus();
        }
    }
});
resultList.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const links = Array.from(resultList.querySelectorAll('a'));
    const current = links.indexOf(document.activeElement);
    if (current === -1) return;
    event.preventDefault();
    if (event.key === 'ArrowDown') {
        links[Math.min(links.length - 1, current + 1)]?.focus();
    } else if (current === 0) {
        input.focus();
    } else {
        links[current - 1]?.focus();
    }
});

clearButton.addEventListener('click', () => {
    resetSearch();
    input.focus();
});
nav.addEventListener('click', openResult);
quickJumps?.addEventListener('click', openResult);
resultList.addEventListener('click', openResult);
window.addEventListener('hashchange', () => {
    if (topics.hidden) resetSearch();
    updateChapterFromHash();
});

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && (form.contains(document.activeElement) || results.contains(document.activeElement))) {
        resetSearch();
        input.focus();
        return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        input.focus();
        input.select?.();
        return;
    }
    if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditableElement(document.activeElement)) {
        event.preventDefault();
        input.focus();
    }
});

for (const { topic } of index) topic.tabIndex = -1;
for (const chapter of chapters) chapter.tabIndex = -1;

for (const snippet of topics.querySelectorAll('[data-copy]')) {
    const wrapper = document.createElement('div');
    wrapper.className = 'copyable';
    if (snippet.matches('blockquote') || snippet.textContent.includes('\n')) wrapper.classList.add('multiline');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Copy';
    button.setAttribute('aria-label', snippet.dataset.copy);

    snippet.before(wrapper);
    wrapper.append(snippet, button);

    let resetTimer;
    button.addEventListener('click', async () => {
        clearTimeout(resetTimer);
        try {
            await navigator.clipboard.writeText(snippet.textContent.trim());
            button.textContent = 'Copied';
            button.dataset.copied = '';
            status.textContent = 'Copied to clipboard.';
        } catch {
            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(snippet);
            selection.removeAllRanges();
            selection.addRange(range);
            status.textContent = 'Clipboard unavailable. The text is selected for manual copying.';
            button.textContent = 'Selected';
        }
        resetTimer = setTimeout(() => {
            button.textContent = 'Copy';
            delete button.dataset.copied;
        }, 2000);
    });
}
