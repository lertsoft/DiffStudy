import './docs-assets';
import guide from '../../../go-source/web/docs/guide.html' with { type: 'text' };
import script from '../../../go-source/web/docs/guide.js' with { type: 'text' };
import styles from '../../../go-source/web/docs/guide.css' with { type: 'text' };

// The text loader overrides Bun's default HTMLBundle loader for this import.
// Go embeds the same files into its standalone binary.
export const guideHtml = guide as unknown as string;
export const guideAssets = new Map([
    ['guide.css', { body: styles, contentType: 'text/css; charset=utf-8' }],
    ['guide.js', { body: script, contentType: 'text/javascript; charset=utf-8' }],
]);
