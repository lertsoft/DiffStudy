/**
 * Single source of truth for the version DiffStudy reports from the CLI, the
 * REST API, and both MCP transports. Kept in sync with package.json by
 * tests/version.test.ts rather than a JSON import, so `bun build --compile`
 * does not need to embed package.json.
 */
export const VERSION = '0.4.0';
