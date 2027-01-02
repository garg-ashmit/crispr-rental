import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MinecraftPlayer } from '../minecraft.js';
import { HttpProblem } from '../problem.js';
import { type PageDeps, type Viewer, checkCsrf, csrf, helpers, notice, send } from './common.js';
import { esc, one } from './layout.js';

export const FRESH_MS = 10 * 60_000;
const NAME = /^[A-Za-z0-9_]{3,16}$/;
const light = (n: number) => (n < 70 ? '#5AA9E6' : n < 90 ? '#F0BE57' : '#F08A78');

/** The switch between the two halves of Game Lobbies. Without the server there is nothing to switch. */
export const gameTabs = (d: PageDeps, on: 'student' | 'servers'): string => (d.minecraft
  ? `<div class="seg"><a href="/games"${on === 'student' ? ' class="on" aria-current="page"' : ''}>Games by Students</a><a href="/games/servers"${on === 'servers' ? ' class="on" aria-current="page"' : ''}>Hosted Servers</a></div>` : '');

export function registerMinecraft(app: FastifyInstance, d: PageDeps): void {
  const mc = d.minecraft;
  if (!mc) return;
  const { stubBanner, day } = helpers(d);
  const fresh = (v: Viewer) => !!v.authAt && Date.now() - v.authAt.getTime() < FRESH_MS;
  const AGAIN = `/login?fresh=1&return_to=${encodeURIComponent('/games/servers?account=1')}`;

  const page = async (req: FastifyRequest, reply: FastifyReply, p?: HttpProblem) => {
    const v = req.viewer;
    const wants = (req.query as { account?: string }).account === '1' || !!p;
    const [s, me] = await Promise.all([mc.api.status(), v ? mc.api.player(v.sub).catch(() => undefined) : undefined]) as [Awaited<ReturnType<typeof mc.api.status>>, MinecraftPlayer | null | undefined];
    const tone = !s || s.online >= 45 ? 'r' : s.online >= 35 ? 'y' : 'g';
    const speed = !s ? '' : s.tps >= 19 ? 'Smooth' : s.tps >= 15 ? 'Minor delay' : 'Delayed';
    const meter = (label: string, text: string, n: number) => `<div><b>${text}</b><i style="--w:${n}%;--b:${light(n)}"></i>${label}</div>`;
    const meters = s ? [meter('Response', speed, Math.min(100, Math.round(s.mspt * 2))), ...([['CPU', s.cpu_percent], ['Memory', s.memory_percent]] as const).filter(([, n]) => n !== null).map(([k, n]) => meter(k, `${Math.round(n!)}%`, Math.round(n!)))].join('') : '';
    const stage = v?.name ?? '';
    const form = v && `<form class="stack" method="post" action="/games/servers/password" style="width:min(280px,100%)" autocomplete="off">${csrf(v)}<label class="field">Password<input name="p1" type="password" autocomplete="new-password" required minlength="8" maxlength="72"></label><label class="field">Repeat password<input name="p2" type="password" autocomplete="new-password" required minlength="8" maxlength="72"></label>${p ? `<div class="err" role="alert">${esc(p.detail ?? p.title)}</div>` : ''}<button class="btn pri" type="submit">Save password</button></form>`;
    let gate = '';
    if (!v) gate = '<p><b>Create your game account</b><br>One account per student. The server details become visible after registration.</p><a class="btn pri" href="/login?return_to=/games/servers">Sign in to play</a>';
    else if (me === undefined) gate = '<p><b>The game server is not available</b><br>Please try again later.</p>';
    else if (me?.banned) gate = `<p><b>Your game account is suspended</b><br>${me.banned_until ? `Until ${day(new Date(me.banned_until))}. ` : ''}${esc(me.ban_reason)}</p><a class="btn ext" href="${one('/help')}">Get help</a>`;
    else if (!me && !NAME.test(stage)) gate = `<p><b>Choose a suitable stage name</b><br>The player name is your stage name. It needs 3 to 16 letters, digits or _ without spaces.</p><a class="btn pri ext" href="${one('/account')}">Account settings</a><p class="fine">Sign in again here afterwards.</p>`;
    else if (wants && fresh(v)) gate = `<p><b>Set a game password</b><br>At least 8 characters. Do not reuse your college password.</p>${form}`;
    else if (!me) gate = `<p><b>Create your game account</b><br>One account per student. Crispr One confirms your identity first; you then set a game password.</p><a class="btn pri" href="${AGAIN}">Sign up to play</a>`;
    const details = `<div class="stack${gate ? ' blur' : ''}" style="gap:16px"${gate ? ' aria-hidden="true" inert' : ''}><h2 class="s">Server details</h2><dl class="kv"><dt>Edition</dt><dd>Java Edition${s?.version ? ` ${esc(s.version)}` : ''}</dd><dt>Address</dt><dd>${gate ? 'xxxx.xxxxxx.xxxxx' : esc(mc.address)}</dd><dt>Player name</dt><dd>${gate ? 'xxxxxx' : esc(me!.name)}</dd></dl><p class="fine">Your player name is your Crispr One stage name.</p>
      <div class="acts">${gate ? '' : `<button class="btn sm nojs-hide" type="button" data-copy="${esc(mc.address)}" data-said="Address copied">Copy address</button><a class="btn sm" href="${AGAIN}">Change password</a>`}</div></div>`;
    const renameWarn = me && !me.banned && stage && me.name.toLowerCase() !== stage.toLowerCase()
      ? `<div class="warnb">Your game name is still <b>${esc(me.name)}</b>. Your new name is taken or not possible in the game (3 to 16 letters, digits, _).</div>` : '';
    return send(reply.status(p?.status ?? 200), {
      title: 'Hosted Servers', viewer: v, active: 'games', body: `<div class="head"><div><h1 class="t">Game Lobbies</h1><p class="lead">Play games created by students, or join a server hosted by CRISPR.</p></div>${gameTabs(d, 'servers')}</div>${notice(req)}${stubBanner()}${renameWarn}
      <section class="mc"><div class="l ${tone}"><div><h2>CRISPR Minecraft</h2><p>A shared survival world for the entire campus. Java Edition.</p></div><div class="count">${s ? `${s.online} of ${s.max} <small>players online</small>` : '<small>The server does not answer at the moment</small>'}</div><div class="meters">${meters}</div></div>
        <div class="rr">${details}${gate ? `<div class="gate">${gate}</div>` : ''}</div></section>
      <section class="blk"><h2 class="s">Server rules</h2><ul class="rules"><li><b>Identity.</b> Players appear under their Crispr One stage name. It can be changed only in the Crispr One account settings. A change ends the current game session.</li><li><b>Fair play.</b> Items, privileges and advantages are not granted to anyone. Requests to the moderator will be declined.</li><li><b>Moderation.</b> The moderator supervises the server and does not take part in the game.</li><li><b>Respect for property.</b> Destroying or taking the work of others is prohibited. All changes are recorded and can be reversed.</li><li><b>Conduct.</b> Harassment, cheating and modified clients that give an advantage lead to exclusion.</li><li><b>Sanctions.</b> A ban applies to the student, regardless of the player name.</li><li><b>Availability.</b> Players without activity for 15 minutes are disconnected to make room for others.</li></ul></section>
      <details class="dd"><summary>How to connect</summary><div><ol style="margin:0;padding-left:20px"><li>Sign up above and set a game password.</li><li>Install Minecraft Java Edition and start version ${esc(s?.version || 'shown above')}.</li><li>Enter your Crispr One stage name as the player name.</li><li>Connect to the campus network.</li><li>Open Multiplayer, select Add Server and paste the address.</li><li>Join the server and enter your game password when prompted.</li></ol><p><b>Connection timed out:</b> check that you are on the campus network.<br><b>Outdated client:</b> select the version shown above in the launcher.<br><b>Wrong password:</b> set a new one with Change password.</p></div></details>
      <div class="ctr"><a class="btn ext" href="${one('/help?category=feature')}">Request more game servers</a></div>`,
    });
  };
  app.get('/games/servers', (req, reply) => page(req, reply));
  app.post('/games/servers/password', async (req, reply) => {
    const v = checkCsrf(req);
    const { p1, p2 } = (req.body ?? {}) as { p1?: unknown; p2?: unknown };
    // Nothing below may put a password into a message, a log line or an answer.
    if (!fresh(v)) return reply.redirect(AGAIN, 303);
    try {
      if (typeof p1 !== 'string' || p1.length < 8 || Buffer.byteLength(p1) > 72 || /\s/.test(p1)) throw new HttpProblem(400, 'invalid_request', 'Please check the form', 'The password needs 8 to 72 characters without spaces.');
      if (p1 !== p2) throw new HttpProblem(400, 'invalid_request', 'Please check the form', 'The passwords do not match.');
      const me = await mc.api.player(v.sub);
      if (me?.banned) throw new HttpProblem(403, 'banned', 'Your game account is suspended');
      if (me) await mc.api.setPassword(v.sub, p1);
      else {
        if (!NAME.test(v.name ?? '')) throw new HttpProblem(400, 'invalid_request', 'Please check the form', 'Your stage name cannot be used as a player name.');
        await mc.api.create(v.sub, v.name!, p1);
      }
      req.log.info({ created: !me }, 'game password set');
    } catch (e) {
      if (e instanceof HttpProblem) return page(req, reply, e);
      throw new HttpProblem(503, 'game_server_unavailable', 'The game server is not available', 'Please try again later.');
    }
    return reply.redirect('/games/servers?notice=game_password', 303);
  });
}
