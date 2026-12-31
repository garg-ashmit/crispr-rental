// The picture of the README, from the running demo (needs Google Chrome):   npm run demo   and in a second terminal   node dev/picture.mjs
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signIn } from './smoke.mjs';

const s = await signIn(randomUUID(), { email: 'mira@example.test', name: 'Mira Berg', roles: ['student'] });
const key = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 9)]).toString('base64')}`;
await s.post('/hosting', { request_id: randomUUID(), plan: 'host-medium', src: 'git', app: `timetable-${randomUUID().slice(0, 4)}`, git_url: 'https://git.example.org/mira/timetable.git' });
await s.post('/linux', { request_id: randomUUID(), plan: 'playground-free', image: 'debian-12', ssh_public_key: key });
await new Promise((r) => setTimeout(r, 14_000));
const t = mkdtempSync(join(tmpdir(), 'rental-'));
cpSync('assets', join(t, 'assets'), { recursive: true });
for (const [f, p] of [['a', '/hosting'], ['b', '/rentals']]) writeFileSync(join(t, `${f}.html`), (await s.page(p)).replaceAll('/assets/', 'assets/').replace(/<script[^]*?<\/script>/, '').replaceAll(' data-off>', '>').replaceAll('<i></i>', '<i style="--h:43%;--b:#3F8FC4"></i>').replace(/<meta http-equiv="refresh"[^>]*>/, '').replace('</head>', '<style>*{animation:none!important}</style></head>'));
writeFileSync(join(t, 's.html'), '<body style="margin:0;padding:30px;background:#D9DFDF;display:flex;gap:40px;width:1700px;box-sizing:border-box"><iframe src=a.html width=1200 height=900 style="border:0"></iframe><iframe src=b.html width=390 height=900 style="border:0"></iframe>');
spawnSync('timeout', ['-k', '2', '25', 'google-chrome', '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', '--allow-file-access-from-files', `--user-data-dir=${t}/c`, '--window-size=1700,960', `--screenshot=${process.cwd()}/docs/rentals.png`, `file://${t}/s.html`]);
try { rmSync(t, { recursive: true, force: true }); } catch { /* Chrome still writes */ }
