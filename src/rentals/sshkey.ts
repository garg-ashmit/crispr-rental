/** The key types linux-instances accepts, and what must follow the type inside the key data. Same list as its own check. */
const KEY_FIELDS: Record<string, (f: Buffer[]) => boolean> = {
  'ssh-ed25519': (f) => f.length === 1 && f[0]!.length === 32,
  'sk-ssh-ed25519@openssh.com': (f) => f.length === 2 && f[0]!.length === 32,
  'ecdsa-sha2-nistp256': (f) => f.length === 2 && f[0]!.toString('latin1') === 'nistp256' && f[1]!.length === 65,
  'ssh-rsa': (f) => f.length === 2 && f[0]!.length > 0 && bits(f[1]!) >= 3072,
};

function bits(n: Buffer): number {
  const first = n.findIndex((b) => b !== 0);
  return first < 0 ? 0 : (n.length - first) * 8 - (Math.clz32(n[first]!) - 24);
}

/** SSH wire format: length-prefixed fields. undefined: damaged. */
function fields(blob: Buffer): Buffer[] | undefined {
  const out: Buffer[] = [];
  for (let at = 0; at < blob.length;) {
    if (at + 4 > blob.length) return undefined;
    const end = at + 4 + blob.readUInt32BE(at);
    if (end > blob.length) return undefined;
    out.push(blob.subarray(at + 4, end));
    at = end;
  }
  return out;
}

/** One OpenSSH public key line, returned as "type base64" (the comment is dropped). Otherwise what is wrong with it. */
export function parseSshKey(raw: string): { key: string } | { error: string } {
  if (/PRIVATE KEY/.test(raw)) return { error: 'That is a PRIVATE key. Never paste it anywhere. Paste the contents of the file that ends in .pub.' };
  const m = /^([a-z0-9@.-]+) +([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/.exec(raw.trim());
  if (raw.length > 4096 || !m || !Object.hasOwn(KEY_FIELDS, m[1]!)) {
    return { error: 'Paste one OpenSSH public key line, for example the contents of ~/.ssh/id_ed25519.pub. Accepted: ed25519, ECDSA P-256 and RSA with at least 3072 bits.' };
  }
  const [, type, b64] = m as unknown as [string, string, string];
  const [name, ...rest] = fields(Buffer.from(b64, 'base64')) ?? [];
  if (name?.toString('latin1') !== type) return { error: 'That key is damaged. Copy the whole line again.' };
  if (!KEY_FIELDS[type]!(rest)) return { error: type === 'ssh-rsa' ? 'RSA keys need at least 3072 bits. An ed25519 key is better: ssh-keygen -t ed25519' : 'That key is damaged. Copy the whole line again.' };
  return { key: `${type} ${b64}` };
}

const WHO = '[a-z_][a-z0-9_-]{0,31}@[A-Za-z0-9.-]{1,253}';
const COMMAND = new RegExp(`^ssh(?: -p (\\d{1,5}))?(?: -J (${WHO})(?::(\\d{1,5}))?)? (${WHO})$`);
const KEY_FILE: Record<string, string> = { 'ssh-rsa': 'id_rsa', 'ecdsa-sha2-nistp256': 'id_ecdsa' };

/**
 * The platform's command, offering one key only. ssh tries every key of the agent first, and a server hangs up after a few wrong ones ("Too many
 * authentication failures"). -J would not pass these options on to the jump host, so that one is written out. A command we do not know stays as it is.
 */
export function sshCommand(command: string, publicKey: unknown, hostKeyAlias?: string): string {
  const m = COMMAND.exec(command);
  if (!m) return command;
  const [, port, jump, jumpPort, target] = m;
  const key = `-i ~/.ssh/${KEY_FILE[String(publicKey ?? '').split(' ')[0]!] ?? 'id_ed25519'} -o IdentitiesOnly=yes`;
  const alias = hostKeyAlias && /^[a-z0-9._-]+$/i.test(hostKeyAlias) ? ` -o HostKeyAlias=${hostKeyAlias}` : '';
  return `ssh ${key}${alias}${port ? ` -p ${port}` : ''}${jump ? ` -o ProxyCommand="ssh ${key}${jumpPort ? ` -p ${jumpPort}` : ''} -W %h:%p ${jump}"` : ''} ${target}`;
}
