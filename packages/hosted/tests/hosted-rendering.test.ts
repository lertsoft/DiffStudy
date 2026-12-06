import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

let renderHunksIncrementally: typeof import('../src/web/rendering.js').renderHunksIncrementally;
let reorderFileList: typeof import('../src/web/rendering.js').reorderFileList;

beforeAll(async () => {
    GlobalRegistrator.register();
    ({ renderHunksIncrementally, reorderFileList } = await import('../src/web/rendering.js'));
});

afterAll(async () => {
    await GlobalRegistrator.unregister();
});

function card(index: number): HTMLElement {
    const element = document.createElement('article');
    element.dataset.fileIndex = String(index);
    return element;
}

describe('hosted diff card ordering', () => {
    test('uses stable file indexes across repeated reorderings', () => {
        const list = document.createElement('div');
        list.append(card(0), card(1), card(2));

        reorderFileList(list, 3, [2, 0, 1], true);
        expect([...list.children].map((element) => element.getAttribute('data-file-index'))).toEqual(['2', '0', '1']);

        reorderFileList(list, 3, [2, 0, 1], false);
        expect([...list.children].map((element) => element.getAttribute('data-file-index'))).toEqual(['0', '1', '2']);
    });

    test('incorporates cards rendered after importance ordering was selected', () => {
        const list = document.createElement('div');
        list.append(card(0), card(1));

        reorderFileList(list, 3, [2, 1, 0], true);
        expect([...list.children].map((element) => element.getAttribute('data-file-index'))).toEqual(['1', '0']);

        list.appendChild(card(2));
        reorderFileList(list, 3, [2, 1, 0], true);
        expect([...list.children].map((element) => element.getAttribute('data-file-index'))).toEqual(['2', '1', '0']);
    });
});

describe('incremental hosted diff rendering', () => {
    test('bounds each render turn and stops after navigation detaches the file', () => {
        const container = document.createElement('div');
        document.body.appendChild(container);

        const lines = Array.from({ length: 450 }, (_, index) => ({
            type: 'add',
            content: `line ${index}`,
            newLineNumber: index + 1,
        }));
        const callbacks: Array<() => void> = [];

        renderHunksIncrementally(container, [{
            header: '@@ -0,0 +1,450 @@',
            lines,
        }], {
            chunkSize: 200,
            schedule: (callback: () => void) => callbacks.push(callback),
        });

        expect(container.querySelectorAll('.line')).toHaveLength(0);
        callbacks.shift()?.();
        expect(container.querySelectorAll('.line')).toHaveLength(200);
        expect(callbacks).toHaveLength(1);

        container.remove();
        callbacks.shift()?.();
        expect(container.querySelectorAll('.line')).toHaveLength(200);
        expect(callbacks).toHaveLength(0);
    });
});
