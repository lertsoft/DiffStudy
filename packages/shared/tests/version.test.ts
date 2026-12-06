import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { VERSION } from '../src/version';

/**
 * The version used to be duplicated per entry point, which let the REST API
 * keep reporting 0.1.0 long after everything else moved on.
 */
describe('version reporting', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf-8'));

    test('src/version.ts matches package.json', () => {
        expect(VERSION).toBe(pkg.version);
    });
});
