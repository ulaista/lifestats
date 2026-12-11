// Loads prebuilt summaries into the database for the Mini App's "📚 Выжимки" tab.
//   npm run reads:import -- <folder>
// The folder holds index.json (sections + entries) and s/<route>.json (route → markdown).
// The content goes only to the database from .env (Turso in the cloud), never into the repository.
import fs from 'node:fs';
import path from 'node:path';
import { importReads } from '../server/app/reads.ts';

const dir = process.argv[2];
if (!dir) { console.error('usage: npm run reads:import -- <folder with index.json and s/>'); process.exit(1); }
const pages: Record<string, string> = { index: fs.readFileSync(path.join(dir, 'index.json'), 'utf8') };
for (const f of fs.readdirSync(path.join(dir, 's'))) {
  if (f.endsWith('.json')) pages[f.slice(0, -5)] = fs.readFileSync(path.join(dir, 's', f), 'utf8');
}
const r = importReads(pages);
console.log(`reads: saved ${r.saved} pages, removed ${r.removed}`);
