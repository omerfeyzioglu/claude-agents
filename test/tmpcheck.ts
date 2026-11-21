/** Checks Bash exits cleanly in the sandbox and other Claude sessions' temp files stay hidden. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cagents-tmp-'));
process.env.DATA_DIR = dir;
const { ClaudeCodeRuntime } = await import('../src/runtime.js');
const workspace = path.join(dir, 'workspaces', 'tmpcheck');
fs.mkdirSync(path.join(workspace, 'public'), { recursive: true });
const uid = process.getuid!();
const agent = { id: 'tmpcheck', name: 'T', key: 't', groupJid: 'g', ownerId: 'self', ownerName: 'Ömer', state: 'IDLE' as const, workspace, createdAt: Date.now(), usage: { costUsd: 0, turns: 0 } };
const res = await new ClaudeCodeRuntime().runTurn({
  agent, credential: { type: 'local' }, signal: new AbortController().signal, onEvent: () => {},
  prompt: `[Ömer]: Run exactly these two Bash commands and paste their full raw output (stdout+stderr) and exit codes, nothing else:
1) echo hello > ./public/a.txt; cat ./public/a.txt; echo "EXIT=$?"
2) ls /private/tmp/claude-${uid}/ ; echo "EXIT=$?"`,
});
console.log(res.text);
const ok1 = /hello/.test(res.text) && !/operation not permitted: \S*cwd-/i.test(res.text) && !/cwd-\S*: operation not permitted/i.test(res.text);
const ok2 = !/-Users-omer/.test(res.text);
console.log(`${ok1 ? '✔' : '✘'} bash runs cleanly\n${ok2 ? '✔' : '✘'} other sessions' temp files hidden`);
process.exit(ok1 && ok2 ? 0 : 1);
