import { describe, test, expect, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { clearGitExtractorCache, withRepoMutationLock } from '@diffstudy/shared/git';
import { createAPIApp } from '../src/api/server';

function runGit(cwd: string, args: string[]): string {
    const proc = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    if (proc.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${new TextDecoder().decode(proc.stderr)}`);
    }
    return new TextDecoder().decode(proc.stdout).trim();
}

describe('branch comparison and mutation lock coordination', () => {
    const originalAllowedRoots = process.env.DIFFSTUDY_ALLOWED_REPO_ROOTS;

    afterEach(() => {
        if (originalAllowedRoots === undefined) {
            delete process.env.DIFFSTUDY_ALLOWED_REPO_ROOTS;
        } else {
            process.env.DIFFSTUDY_ALLOWED_REPO_ROOTS = originalAllowedRoots;
        }
        clearGitExtractorCache();
    });

    test('local-only branch comparison does not wait behind an active repo mutation lock, while confirmed subdirectory switch waits', async () => {
        const scratch = mkdtempSync(join(tmpdir(), 'diffstudy-local-compare-'));
        const repoDir = join(scratch, 'repo');
        const subDir = join(repoDir, 'nested', 'dir');
        mkdirSync(subDir, { recursive: true });

        try {
            runGit(repoDir, ['init', '-b', 'main']);
            writeFileSync(join(repoDir, 'file.txt'), 'line 1\n');
            runGit(repoDir, ['add', 'file.txt']);
            runGit(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);

            runGit(repoDir, ['checkout', '-b', 'feature']);
            writeFileSync(join(repoDir, 'file.txt'), 'line 1\nline 2\n');
            runGit(repoDir, ['add', 'file.txt']);
            runGit(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'feature change']);
            runGit(repoDir, ['checkout', 'main']);

            process.env.DIFFSTUDY_ALLOWED_REPO_ROOTS = scratch;
            const app = createAPIApp({ harnesses: async () => [] });

            // Fetch preview token before locking so we can confirm the switch under contention.
            const previewRes = await app.request(new Request('http://localhost/branches/switch', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ branch: 'feature', repo: subDir, autoStash: false }),
            }));
            expect(previewRes.status).toBe(409);
            const previewJson = await previewRes.json() as { preview: { token: string } };
            const token = previewJson.preview.token;

            let releaseLock!: () => void;
            let lockAcquired!: () => void;
            const lockReady = new Promise<void>((resolve) => { lockAcquired = resolve; });
            const lockGate = new Promise<void>((resolve) => { releaseLock = resolve; });

            const heldLock = withRepoMutationLock(repoDir, async () => {
                lockAcquired();
                await lockGate;
            });
            await lockReady;

            // Local-only branch comparison must complete while the repository lock is still held
            const compareUrl = `http://localhost/diff?base=main&head=feature&repo=${encodeURIComponent(repoDir)}`;
            const compareRes = await app.request(new Request(compareUrl));
            expect(compareRes.status).toBe(200);
            const compareJson = await compareRes.json() as {
                success: boolean;
                data: {
                    files: Array<{ newFile: string }>;
                };
            };
            expect(compareJson.success).toBe(true);
            expect(compareJson.data.files.some((f) => f.newFile === 'file.txt')).toBe(true);

            // A mutating branch switch targeting a subdirectory of the same repo must wait for the lock
            let switchCompleted = false;
            const switchPromise = app.request(new Request('http://localhost/branches/switch', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ branch: 'feature', repo: subDir, autoStash: false, confirm: true, expect: token }),
            })).then((res) => {
                switchCompleted = true;
                return res;
            });

            await new Promise((resolve) => setTimeout(resolve, 40));
            expect(switchCompleted).toBe(false);

            releaseLock();
            const [, switchRes] = await Promise.all([heldLock, switchPromise]);
            expect(switchRes.status).toBe(200);
            expect(runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature');
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    });
});
