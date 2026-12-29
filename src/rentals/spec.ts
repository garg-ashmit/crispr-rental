import type { Game } from '../backends/types.js';
import { HttpProblem } from '../problem.js';
import { parseSshKey } from './sshkey.js';

/**
 * Student input -> the backend-specific "spec". Checked here AND again by each backend (defence in depth).
 * Nothing in the spec is ever executed by this service.
 */
export const LINUX_IMAGES = ['ubuntu-24.04', 'debian-12'] as const;

const APP = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const RESERVED_APPS = new Set(['www', 'api', 'admin', 'auth', 'login', 'mail', 'git', 'crispr', 'crisper', 'status', 'traefik', 'dashboard', 'registry']);
// https only and no user:password@, which would end up in records and build logs.
const GIT_URL = /^https:\/\/[a-z0-9.-]+(:\d{1,5})?\/[^\s'"`$;|&<>\\@]+$/i;
const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,199}$/;
const ROOT_DIR = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*){0,9}$/;
const LOBBY_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{1,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED_ENV = new Set(['PORT', 'KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT']);

const bad = (detail: string) => new HttpProblem(400, 'invalid_request', 'Please check the form', detail);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Where hosting gets the code. */
export function parseSource(input: Record<string, unknown>): { git_url: string; git_ref?: string; root_dir?: string } {
  const url = str(input.git_url);
  if (!url) throw bad('The Git repository address is required. A plain website is a repository too: an index.html is enough.');
  if (url.length > 500 || !GIT_URL.test(url)) throw bad('The Git repository must be a public https address without a user name or password.');
  const ref = str(input.git_ref);
  if (ref && (!GIT_REF.test(ref) || ref.includes('..'))) throw bad('That is not a valid branch, tag or commit.');
  const dir = str(input.root_dir).replace(/\/+$/, '');
  if (dir && (dir.length > 200 || !ROOT_DIR.test(dir))) throw bad('The app folder must look like "frontend" or "apps/web", without a leading / or dot.');
  return { git_url: url, ...(ref ? { git_ref: ref } : {}), ...(dir ? { root_dir: dir } : {}) };
}

export function buildSpec(backend: string, input: Record<string, unknown>, games: Game[] = [], appsDomain = 'apps.example.test'): { spec: Record<string, unknown>; label: string; claim?: string } {
  if (backend === 'hosting') {
    const app = str(input.app).toLowerCase();
    if (!APP.test(app) || app.includes('--')) throw bad('The site name must be 3 to 32 lowercase letters, digits or single hyphens, starting with a letter.');
    if (RESERVED_APPS.has(app)) throw bad('That site name is reserved.');
    return { spec: { app, ...parseSource(input), port: 8080 }, label: `${app}.${appsDomain}`, claim: app };
  }
  if (backend === 'linux-instances') {
    const image = str(input.image);
    if (!(LINUX_IMAGES as readonly string[]).includes(image)) throw bad(`Pick an image: ${LINUX_IMAGES.join(', ')}.`);
    const key = parseSshKey(str(input.ssh_public_key));
    if ('error' in key) throw bad(key.error);
    return { spec: { image, ssh_public_key: key.key }, label: image };
  }
  if (backend === 'game-lobbies') {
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
