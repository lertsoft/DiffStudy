import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Tests must never read or write the developer's real ~/.diffstudy (config,
// artifacts, harness cache), so every test process gets its own home.
process.env.DIFFSTUDY_HOME = mkdtempSync(join(tmpdir(), 'diffstudy-test-home-'));
