import { createHash, createHmac } from 'node:crypto';

export interface S3Settings {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  forcePathStyle: boolean;
}

/** A presigned URL lives at most 15 minutes. */
export const MAX_LINK_SECONDS = 900;
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();

/** A temporary download link (AWS Signature Version 4, query string form). Pure: no request is made. */
export function presignGet(s: S3Settings, bucket: string, key: string, o: { seconds?: number; filename?: string; now?: Date } = {}): string {
  const base = new URL(s.endpoint);
  const host = s.forcePathStyle ? base.host : `${bucket}.${base.host}`;
  const path = `${base.pathname.replace(/\/$/, '')}${s.forcePathStyle ? `/${enc(bucket)}` : ''}/${key.split('/').map(enc).join('/')}`;
  const stamp = (o.now ?? new Date()).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = stamp.slice(0, 8);
  const scope = `${day}/${s.region}/s3/aws4_request`;
  const params: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${s.accessKey}/${scope}`],
    ['X-Amz-Date', stamp],
    ['X-Amz-Expires', String(Math.min(o.seconds ?? MAX_LINK_SECONDS, MAX_LINK_SECONDS))],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  if (o.filename) {
    params.push(['response-content-disposition', `attachment; filename="${o.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`]);
    params.push(['response-content-type', 'application/octet-stream']);
  }
  const query = params.map(([k, v]) => [enc(k), enc(v)] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = ['GET', path, query, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const signing = hmac(hmac(hmac(hmac(`AWS4${s.secretKey}`, day), s.region), 's3'), 'aws4_request');
  return `${base.protocol}//${host}${path}?${query}&X-Amz-Signature=${createHmac('sha256', signing).update(toSign).digest('hex')}`;
}
