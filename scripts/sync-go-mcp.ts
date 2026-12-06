#!/usr/bin/env bun
/**
 * Write the MCP catalog the Go port serves (tool definitions, server
 * instructions, prompt arguments) from the TypeScript definitions, so both
 * MCP servers list identical tools.
 *
 *   bun scripts/sync-go-mcp.ts          write go-source/internal/mcp/catalog.json
 *   bun scripts/sync-go-mcp.ts --check  exit 1 when the file is out of date
 */
import * as fs from 'fs';
import * as path from 'path';
import { MCP_SERVER_INSTRUCTIONS } from '../packages/local/src/mcp/server';
import { MODEL_TOOL_NOTICE, TOOL_DEFINITIONS, promptTargetArguments } from '../packages/local/src/mcp/tools';

export const CATALOG_FILE = 'go-source/internal/mcp/catalog.json';

const ROOT = path.resolve(import.meta.dir, '..');

export function expectedCatalog(): string {
    const catalog = {
        instructions: MCP_SERVER_INSTRUCTIONS,
        modelToolNotice: MODEL_TOOL_NOTICE,
        tools: TOOL_DEFINITIONS,
        promptTargetArguments: promptTargetArguments(false),
        promptProjectArgument: promptTargetArguments(true).at(-1),
    };
    return `${JSON.stringify(catalog, null, 2)}\n`;
}

export function catalogDrift(root: string = ROOT): boolean {
    const file = path.join(root, CATALOG_FILE);
    return !fs.existsSync(file) || fs.readFileSync(file, 'utf-8') !== expectedCatalog();
}

if (import.meta.main) {
    if (process.argv.includes('--check')) {
        if (catalogDrift()) {
            console.error(`${CATALOG_FILE} is out of date. Run: bun scripts/sync-go-mcp.ts`);
            process.exit(1);
        }
        console.log(`${CATALOG_FILE} is up to date.`);
    } else {
        fs.writeFileSync(path.join(ROOT, CATALOG_FILE), expectedCatalog());
        console.log(`Wrote ${CATALOG_FILE}.`);
    }
}
