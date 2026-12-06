/**
 * Landing page interactions: resolve pasted GitHub URLs, reflect the active
 * host in the URL swap grammar strip, and copy the CLI install command.
 */

const form = document.getElementById('landingSwitcher');
const input = document.getElementById('landingInput');
const hint = document.getElementById('landingHint');
const hostLabel = document.getElementById('landingHost');
const copyButton = document.getElementById('copyInstallBtn');
const installCommand = document.getElementById('installCommand');

if (hostLabel && location.host) {
    hostLabel.textContent = location.host;
}

form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = input?.value.trim();
    if (!value) return;

    if (hint) hint.hidden = true;

    try {
        const response = await fetch(`/api/v1/resolve?url=${encodeURIComponent(value)}`);
        const body = await response.json();

        if (!response.ok || !body.ok) {
            if (hint) {
                hint.textContent = body.message ?? 'That URL is not supported yet.';
                hint.hidden = false;
            }
            return;
        }

        location.assign(body.path);
    } catch {
        if (hint) {
            hint.textContent = 'Could not reach the server. Try again shortly.';
            hint.hidden = false;
        }
    }
});

copyButton?.addEventListener('click', async () => {
    const command = installCommand?.textContent?.trim();
    if (!command) return;

    try {
        await navigator.clipboard.writeText(command);
        copyButton.textContent = 'Copied';
        setTimeout(() => {
            copyButton.textContent = 'Copy';
        }, 2000);
    } catch {
        copyButton.textContent = 'Select to copy';
        setTimeout(() => {
            copyButton.textContent = 'Copy';
        }, 2000);
    }
});
