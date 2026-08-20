/**
 * Rendering helpers kept separate from the application shell so the expensive
 * diff paths can be tested without booting the whole hosted client.
 */

const DEFAULT_RENDER_CHUNK_SIZE = 200;

function scheduleWhenIdle(callback) {
    if (globalThis.requestIdleCallback) {
        globalThis.requestIdleCallback(callback, { timeout: 100 });
    } else {
        setTimeout(callback, 16);
    }
}

function diffLineRow(line) {
    const row = document.createElement('tr');
    row.className = `line line-${line.type}`;

    const oldNumber = document.createElement('td');
    oldNumber.className = 'line-num';
    oldNumber.textContent = line.oldLineNumber ?? '';

    const newNumber = document.createElement('td');
    newNumber.className = 'line-num';
    newNumber.textContent = line.newLineNumber ?? '';

    const content = document.createElement('td');
    content.className = 'line-content';

    const marker = document.createElement('span');
    marker.className = 'line-marker';
    marker.setAttribute('aria-hidden', 'true');
    marker.textContent = line.type === 'add' ? '+' : line.type === 'delete' ? '−' : ' ';

    const text = document.createElement('span');
    text.className = 'line-text';
    text.textContent = line.content;

    content.append(marker, text);
    row.append(oldNumber, newNumber, content);
    return row;
}

function startHunk(hunk) {
    const table = document.createElement('table');
    table.className = 'hunk';

    const body = document.createElement('tbody');
    const header = document.createElement('tr');
    header.className = 'hunk-header';

    const cell = document.createElement('td');
    cell.className = 'hunk-header-cell';
    cell.colSpan = 3;
    cell.textContent = hunk.header;

    header.appendChild(cell);
    body.appendChild(header);
    table.appendChild(body);
    return { table, body };
}

/**
 * Render a large file in bounded chunks. Work stops once its container leaves
 * the document, so navigation cannot keep building an abandoned diff tree.
 */
export function renderHunksIncrementally(
    container,
    hunks,
    { chunkSize = DEFAULT_RENDER_CHUNK_SIZE, schedule = scheduleWhenIdle } = {},
) {
    let hunkIndex = 0;
    let lineIndex = 0;
    let currentBody = null;

    const step = () => {
        if (!container.isConnected) return;

        let rendered = 0;
        while (hunkIndex < hunks.length && rendered < chunkSize) {
            const hunk = hunks[hunkIndex];
            if (!currentBody) {
                const current = startHunk(hunk);
                container.appendChild(current.table);
                currentBody = current.body;
            }

            while (lineIndex < hunk.lines.length && rendered < chunkSize) {
                currentBody.appendChild(diffLineRow(hunk.lines[lineIndex]));
                lineIndex++;
                rendered++;
            }

            if (lineIndex >= hunk.lines.length) {
                hunkIndex++;
                lineIndex = 0;
                currentBody = null;
            }
        }

        if (hunkIndex < hunks.length) schedule(step);
    };

    schedule(step);
}

/**
 * Reorder currently rendered cards by their stable original indexes.
 * Cards that have not been rendered yet are simply considered on the next pass.
 */
export function reorderFileList(list, fileCount, rankedOrder, byImportance) {
    const cards = new Map(
        [...list.children].map((card) => [Number(card.dataset.fileIndex), card]),
    );
    const sequence = byImportance
        ? rankedOrder
        : Array.from({ length: fileCount }, (_, index) => index);
    const fragment = document.createDocumentFragment();

    for (const index of sequence) {
        const card = cards.get(index);
        if (card) fragment.appendChild(card);
    }

    list.appendChild(fragment);
}
