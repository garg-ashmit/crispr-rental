import type { Game, Image } from '../backends/types.js';
import { HttpProblem } from '../problem.js';
import { parseSshKey } from './sshkey.js';

/**
 * Student input -> the backend-specific "spec". Checked here AND again by each backend (defence in depth).
 * Nothing in the spec is ever executed by this service.
 */

/** Until linux-instances has told us its systems, and for versions of it that have no such list. */
export const FALLBACK_IMAGES: Image[] = [{ id: 'ubuntu-24.04', name: 'Ubuntu 24.04', note: '' }, { id: 'debian-12', name: 'Debian 12', note: '' }];

const APP = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const RESERVED_APPS = new Set(['www', 'api', 'admin', 'auth', 'login', 'mail', 'git', 'crispr', 'crisper', 'status', 'traefik', 'dashboard', 'registry',
  'one', 'crispr-one', 'rentals', 'library', 'drop', 'news', 'staff', 'games', 'minecraft', 'authbahn', 'vanika', 'account', 'signin', 'sign-in', 'password', 'help', 'support']);
// https only and no user:password@, which would end up in records and build logs.
const GIT_URL = /^https:\/\/[a-z0-9.-]+(:\d{1,5})?\/[^\s'"`$;|&<>\\@]+$/i;
const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,199}$/;
const ROOT_DIR = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*){0,9}$/;
const LOBBY_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{1,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED_ENV = new Set(['PORT', 'KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT']);

const bad = (detail: string) => new HttpProblem(400, 'invalid_request', 'Please check the form', detail);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

// Public registries only: a host with a dot, no port, no address in numbers. The platform refuses its own registry itself.
const IMAGE = /^(?=.{3,250}$)[a-z0-9]([a-z0-9._-]*[a-z0-9])?(\/[a-z0-9]([a-z0-9._-]*[a-z0-9])?)*(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(@sha256:[0-9a-f]{64})?$/;

export const APP_RULE = 'Use 3 to 32 lowercase letters, digits or hyphens, starting with a letter.';
/** Why this name cannot be part of an address; undefined: it can. Whether it is taken is another question. */
export function nameProblem(app: string): string | undefined {
  if (!APP.test(app) || app.includes('--')) return `This name cannot be used. ${APP_RULE}`;
  return RESERVED_APPS.has(app) ? 'This name is reserved. Choose another one.' : undefined;
}

/** Where hosting gets a finished image. */
export function parseImage(input: Record<string, unknown>): { image: string; port: number } {
  let image = str(input.docker_image).replace(/^https?:\/\//, '');
  if (!image) throw bad('Enter the address of the Docker image.');
  const parts = image.split('/');
  if (parts.length === 1) image = `docker.io/library/${image}`;
  else if (!/[.:]/.test(parts[0]!) && parts[0] !== 'localhost') image = `docker.io/${image}`;
  const host = image.split('/')[0]!;
  if (!IMAGE.test(image) || !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host)) throw bad('The image address must look like docker.io/name/app:1.0 and point to a public registry.');
  const port = str(input.port) === '' ? 8080 : Number(str(input.port));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw bad('The application port must be a number from 1024 to 65535. Ports below 1024 require administrator rights, which are not available.');
  return { image, port };
}

/** Where hosting gets the code. */
export function parseSource(input: Record<string, unknown>): { git_url: string; git_ref?: string; root_dir?: string } {
  const url = str(input.git_url);
  if (!url) throw bad('The Git repository address is required. A plain website is a repository too: an index.html is enough.');
  if (url.length > 500 || !GIT_URL.test(url)) throw bad('The Git repository must be a public https address without a user name or password.');
  if (![undefined, ':443'].includes(GIT_URL.exec(url)![1])) throw bad('The Git repository must be on the normal https port (443). Our builds cannot reach other ports.');
  const ref = str(input.git_ref);
  if (ref && (!GIT_REF.test(ref) || ref.includes('..'))) throw bad('That is not a valid branch, tag or commit.');
  const dir = str(input.root_dir).replace(/\/+$/, '');
  if (dir && (dir.length > 200 || !ROOT_DIR.test(dir))) throw bad('The app folder must look like "frontend" or "apps/web", without a leading / or dot.');
  return { git_url: url, ...(ref ? { git_ref: ref } : {}), ...(dir ? { root_dir: dir } : {}) };
}

/** `offer`: what the platform has at the moment. */
export function buildSpec(backend: string, input: Record<string, unknown>, offer: { games?: Game[]; images?: Image[]; excluded?: string[]; autoUpdate?: boolean } = {}, appsDomain = 'apps.example.test'): { spec: Record<string, unknown>; label: string; claim?: string } {
  if (backend === 'hosting') {
    const app = str(input.app).toLowerCase();
    const problem = nameProblem(app);
    if (problem) throw bad(problem);
    return { spec: { app, ...(input.src === 'image' ? parseImage(input) : { ...parseSource(input), port: 8080, ...(offer.autoUpdate ? { auto_update: input.auto === '1' } : {}) }) }, label: `${app}.${appsDomain}`, claim: app };
  }
  if (backend === 'linux-instances') {
    const images = offer.images ?? FALLBACK_IMAGES;
    const image = images.find((i) => i.id === str(input.image));
    if (!image) throw bad(images.length ? `Pick a system: ${images.map((i) => i.name).join(', ')}.` : 'No system can be chosen at the moment. Please try again later.');
    if (offer.excluded?.includes(image.id)) throw bad(`${image.name} requires a larger plan.`);
    const key = parseSshKey(str(input.ssh_public_key));
    if ('error' in key) throw bad(key.error);
    return { spec: { image: image.id, ssh_public_key: key.key }, label: image.name };
  }
  if (backend === 'game-lobbies') {
    const games = offer.games ?? [];
    const game = games.find((g) => g.id === str(input.game));
    if (!game) throw bad(`Pick a game: ${games.map((g) => g.name).join(', ')}.`);
    const name = str(input.name);
    if (!LOBBY_NAME.test(name)) throw bad('The room name must be 2 to 32 letters, digits, spaces, _ or -.');
    return { spec: { game: game.id, name }, label: `${game.name}: ${name}` };
  }
  throw bad('Unknown backend.');
}

/** "NAME=value" lines, as in a .env file. Error messages never repeat a value. */
export function parseEnvLines(raw: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  let bytes = 0;
  for (const [i, line] of (typeof raw === 'string' ? raw : '').split(/\r?\n/).entries()) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const at = line.indexOf('=');
    const name = line.slice(0, Math.max(at, 0)).trim();
    if (!ENV_NAME.test(name)) throw bad(`Line ${i + 1} of the variables is not NAME=value.`);
    if (RESERVED_ENV.has(name)) throw bad(`${name} is set by the platform.`);
    const v = line.slice(at + 1).trim();
    const value = /^(".*"|'.*')$/.test(v) ? v.slice(1, -1) : v;
    if (value.includes('\0')) throw bad(`Line ${i + 1} of the variables contains a character that is not allowed.`);
    env[name] = value;
    bytes += name.length + Buffer.byteLength(value);
  }
  if (Object.keys(env).length > 100 || bytes > 48 * 1024) throw bad('At most 100 variables with 48 KiB in total.');
  return env;
}
