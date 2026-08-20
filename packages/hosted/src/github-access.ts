/**
 * GitHub access policy for hosted mode.
 *
 * Public content is fetched with the deployment token and shared cache scope.
 * When that returns 404 and the viewer has connected GitHub, the same operation
 * is retried with the viewer's token under a user-scoped cache entry.
 */

import type { AuthService, Viewer } from './auth';
import { HostedError } from './errors';
import type { AccessContext, GitHubClient } from './github';
import { PUBLIC_ACCESS } from './github';

export { PUBLIC_ACCESS };

export function userAccess(userId: string, token: string): AccessContext {
    return {
        scope: { kind: 'user', userId },
        token,
        allowPrivate: true,
    };
}

export function isNotFound(error: unknown): boolean {
    return error instanceof HostedError && error.code === 'not_found';
}

export async function withGitHubFallback<T>(
    auth: AuthService,
    viewer: Viewer | null | undefined,
    github: GitHubClient,
    operation: (client: GitHubClient, access: AccessContext) => Promise<T>,
): Promise<{ result: T; access: AccessContext }> {
    try {
        const result = await operation(github, PUBLIC_ACCESS);
        return { result, access: PUBLIC_ACCESS };
    } catch (error) {
        if (!isNotFound(error) || !auth.enabled || !viewer) throw error;

        const tokenResult = await auth.githubToken(viewer.userId);
        if (!tokenResult.token) throw error;

        const access = userAccess(viewer.userId, tokenResult.token);
        const result = await operation(github, access);
        return { result, access };
    }
}
