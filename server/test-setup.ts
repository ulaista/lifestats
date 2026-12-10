// Loaded before every test file (npm test → node --import): tests never touch the cloud database or
// real data — a fresh local SQLite in a temp folder per run. Runs before config.ts reads .env, which
// never overrides variables that are already set.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TURSO_DATABASE_URL = '';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifestats-test-'));
process.env.DATA_DIR = dir;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
