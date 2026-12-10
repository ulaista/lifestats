// launchd agent for this Mac: every 5 minutes sends Music plays to the cloud (scripts/mac-music-push.ts).
//   node --no-warnings scripts/mac-agent.ts install | uninstall | status
// Runs as you (a LaunchAgent, no root); logs go to data/mac-agent.log.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LABEL = 'dev.lifestats.mac';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plist = path.join(os.homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
const log = path.join(root, 'data', 'mac-agent.log');
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const domain = `gui/${process.getuid?.() ?? 501}`;
const launchctl = (...a: string[]) => { try { return execFileSync('launchctl', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return String((e as { stderr?: string }).stderr || ''); } };

const cmd = process.argv[2];
if (cmd === 'install') {
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(process.execPath)}</string><string>--no-warnings</string><string>${xml(path.join(root, 'scripts/mac-music-push.ts'))}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
  launchctl('bootout', domain, plist);
  const err = launchctl('bootstrap', domain, plist);
  console.log(err.trim() ? `launchctl: ${err.trim()}` : `Установлено: ${plist}\nКаждые 5 минут, лог: ${log}`);
} else if (cmd === 'uninstall') {
  launchctl('bootout', domain, plist);
  fs.rmSync(plist, { force: true });
  console.log('Удалено');
} else if (cmd === 'status') {
  console.log(fs.existsSync(plist) ? launchctl('print', `${domain}/${LABEL}`).split('\n').filter((l) => /state|last exit|runs/.test(l)).join('\n') || 'не загружен' : 'не установлен');
  try { console.log(fs.readFileSync(log, 'utf8').trim().split('\n').slice(-5).join('\n')); } catch { /* no log yet */ }
} else {
  console.log('node --no-warnings scripts/mac-agent.ts install | uninstall | status');
}
