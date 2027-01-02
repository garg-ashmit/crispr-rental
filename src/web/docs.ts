import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ALLOWED_EXTENSIONS, FILES_MB, MAX_FILES } from '../rentals/listings.js';
import { type PageDeps, plural, planSize, send, tokensPerWeek } from './common.js';
import { ASSETS_DIR, esc, one, siteInfo } from './layout.js';

const file = (name: string) => readFileSync(join(ASSETS_DIR, 'docs', name), 'utf8');
const TEXT = file('docs.html').replace('%%RENTALS%%', () => file('rentals.svg')).replace('%%DEPLOY%%', () => file('deploy.svg'));

/** The documentation says only what is true for this installation: parts that are switched off are left out, and numbers come from where they are kept. */
export function registerDocs(app: FastifyInstance, d: PageDeps): void {
  const { rentals } = d;
  app.get('/docs', async (req, reply) => {
    const [plans, limits] = await Promise.all([rentals.plans(), rentals.limits()]);
    const table = (backend: string) => {
      const list = plans.filter((p) => p.backend === backend && p.period === 'week');
      const linux = backend === 'linux-instances';
      return `<div class="tw"><table><tr><th>Plan</th><th>CPU and memory</th><th>${linux ? 'Running time' : 'Storage'}</th><th>Price</th></tr>${list.map((p) => `<tr><td>${esc(p.name)}${!linux && !p.display_tokens_per_period ? ' (websites only)' : ''}</td><td>${esc(planSize(p))}</td><td>${linux ? (p.weekly_hours ? `${p.weekly_hours} hours${p.display_tokens_per_period ? ', to be used within 7 days' : ' per week'}` : 'Not limited') : `${p.resources.storage_gib} GB`}</td><td>${linux && p.weekly_hours && p.display_tokens_per_period ? `${plural(p.display_tokens_per_period, 'token')} (${p.weekly_hours} h)` : tokensPerWeek(p.display_tokens_per_period)}</td></tr>`).join('')}</table></div>`;
    };
    const site = siteInfo();
    const copies = rentals.exports.on;
    const on: Record<string, boolean> = {
      copies, nocopies: !copies, restore: copies && rentals.k.s.restoreBackends.length > 0, sitesleep: !!d.siteSleepMinutes, linuxsleep: !!d.linuxSleepMinutes, gamefiles: rentals.listings.files,
      autoupdate: rentals.k.s.autoUpdate, noautoupdate: !rentals.k.s.autoUpdate, minecraft: !!d.minecraft, export: !!d.dataExport, repo: !!site.repoUrl, author: !!site.createdBy, noauthor: !site.createdBy,
    };
    const time = (minutes: number | undefined) => (!minutes ? '' : minutes % 60 ? plural(minutes, 'minute') : plural(minutes / 60, 'hour'));
    const values: Record<string, string> = {
      PLANS_HOSTING: table('hosting'), PLANS_LINUX: table('linux-instances'), MAX: esc(limits.maxActivePerUser), KEEP: esc(rentals.k.s.stoppedKeepDays), SITE_SLEEP: time(d.siteSleepMinutes), LINUX_SLEEP: time(d.linuxSleepMinutes),
      DOMAIN: esc(rentals.k.s.appsDomain), REPO: esc(site.repoUrl), AUTHOR: esc(site.createdBy), HELP: one('/help'),
      FILES_MB: String(FILES_MB), MAX_FILES: String(MAX_FILES), FILE_EXTS: esc(ALLOWED_EXTENSIONS.join(', ')),
    };
    const body = TEXT.replace(/<!--if:(\w+)-->([^]*?)<!--end-->/g, (_m, name: string, text: string) => (on[name] ? text : '')).replace(/%%(\w+)%%/g, (_m, name: string) => values[name] ?? '');
    return send(reply, { title: 'Documentation', viewer: req.viewer, active: 'docs', body });
  });
}
