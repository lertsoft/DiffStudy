/**
 * Landing page interactions: resolve pasted GitHub URLs and open the app.
 */

const form = document.getElementById('landingSwitcher');
const input = document.getElementById('landingInput');
const hint = document.getElementById('landingHint');

form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = input?.value.trim();
    if (!value) return;

    hint.hidden = true;

    try {
        const response = await fetch(`/api/v1/resolve?url=${encodeURIComponent(value)}`);
        const body = await response.json();

        if (!response.ok || !body.ok) {
            hint.textContent = body.message ?? 'That URL is not supported yet.';
            hint.hidden = false;
            return;
        }

        location.assign(body.path);
    } catch {
        hint.textContent = 'Could not reach the server. Try again shortly.';
        hint.hidden = false;
    }
});
