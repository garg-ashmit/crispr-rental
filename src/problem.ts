// RFC 9457 problem+json
export class HttpProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly title: string,
    readonly detail?: string,
  ) {
    super(detail ?? title);
  }
}

export function problemBody(p: HttpProblem, instance: string, requestId: string) {
  return {
    type: `urn:crisper:problem:${p.code}`,
    title: p.title,
    status: p.status,
    detail: p.detail,
    code: p.code,
    instance,
    request_id: requestId,
  };
}
