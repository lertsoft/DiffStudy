#!/usr/bin/env bun
/**
 * Entry point for the hosted DiffStudy web service.
 *
 * Run with `bun run web` locally, or as the container command in production.
 * Configuration comes entirely from the environment; see `./config.ts`.
 */

import { startHostedServer } from './server';

export { createHostedApp, startHostedServer } from './server';
export type { HostedApp, HostedServerDeps } from './server';
export { loadHostedConfig } from './config';
export type { HostedConfig, HostedLimits } from './config';

// `import.meta.main` is true only when this file is the process entry, so
// importing the module for tests does not start a listener.
if (import.meta.main) {
    try {
        startHostedServer();
    } catch (error) {
        console.error(`Failed to start DiffStudy: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }
}
