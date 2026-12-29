/** Service tokens (OAuth 2 client credentials) with a small cache. Pass force to replace a token that was refused. */
export type TokenSource = (force?: boolean) => Promise<string>;

export interface ClientCredentials {
  tokenUrl: string | (() => Promise<string>);
  clientId: string;
  clientSecret: string;
  /** A token carries only the scopes that are asked for. */
  scope: string;
  /** Audience the token is for (resource indicator, RFC 8707). */
  resource?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  onError: (status: number) => Error;
}

export function clientCredentials(o: ClientCredentials): TokenSource {
  const f = o.fetch ?? fetch;
  let token: { value: string; exp: number } | undefined;
  return async (force = false) => {
    if (!force && token && token.exp > Date.now() + 30_000) return token.value;
    const url = typeof o.tokenUrl === 'string' ? o.tokenUrl : await o.tokenUrl();
    const res = await f(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(o.clientId)}:${encodeURIComponent(o.clientSecret)}`).toString('base64')}`,
      },
      // "audience" is what mock-oidc and some servers read; Crispr One reads "resource".
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: o.scope, ...(o.resource ? { resource: o.resource, audience: o.resource } : {}) }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 5000),
    });
    if (!res.ok) throw o.onError(res.status);
    const j = (await res.json()) as { access_token: string; expires_in?: number };
    token = { value: j.access_token, exp: Date.now() + (j.expires_in ?? 300) * 1000 };
    return token.value;
  };
}
