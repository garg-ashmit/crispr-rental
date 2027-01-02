import type { FastifyRequest } from 'fastify';
import { HttpProblem } from '../problem.js';
import { FILES_BYTES, FILES_MB, type Listings, MAX_FILES, POSTER_BYTES, type Stored, makePoster } from '../rentals/listings.js';

export interface FormData { fields: Record<string, string | string[]>; poster?: Buffer; files: Stored[] }

/**
 * Reads a form that may carry a poster and game files, in the order of the page: first the words, then the poster, then the files. `ready` is called
 * when everything before the files is there, so that a wrong form is refused before a single file is stored. After a refusal the rest of the upload is
 * read and thrown away: a browser shows our answer only when it could send everything.
 */
export async function readForm(req: FastifyRequest, listings: Listings, sub: string, ready: (f: FormData) => Promise<void>): Promise<FormData> {
  const form: FormData = { fields: {}, files: [] };
  if (!req.isMultipart()) {
    form.fields = (req.body ?? {}) as FormData['fields'];
    await ready(form);
    return form;
  }
  if (Number(req.headers['content-length'] ?? 0) > FILES_BYTES + POSTER_BYTES + 1024 * 1024) throw new HttpProblem(413, 'too_large', 'The files are too large', `Game files can have ${FILES_MB} MB in total.`);
  let failed: unknown;
  let called = false;
  let left = FILES_BYTES;
  const first = async () => { if (!called) { called = true; await ready(form); } };
  for await (const part of req.parts({ limits: { fileSize: FILES_BYTES + 1, files: MAX_FILES + 1, fields: 60, fieldSize: 64 * 1024, parts: 80 } })) {
    if (part.type === 'field') {
      const had = form.fields[part.fieldname];
      const v = String(part.value);
      if (part.fieldname !== '__proto__') form.fields[part.fieldname] = had === undefined ? v : ([] as string[]).concat(had, v);
      continue;
    }
    try {
      if (failed || !part.filename) { part.file.resume(); continue; } // refused already, or an empty file box
      if (part.fieldname === 'l_poster') {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of part.file as AsyncIterable<Buffer>) {
          size += c.length;
          if (size <= POSTER_BYTES) chunks.push(c);
        }
        if (size > POSTER_BYTES) throw new HttpProblem(413, 'too_large', 'The poster is too large', 'At most 2 MB.');
        form.poster = await makePoster(Buffer.concat(chunks));
      } else if (part.fieldname === 'l_files') {
        await first();
        if (form.files.length >= MAX_FILES) throw new HttpProblem(400, 'invalid_request', 'Too many files', `At most ${MAX_FILES} game files.`);
        const f = await listings.storeFile(sub, part.filename, part.file as AsyncIterable<Buffer>, left, FILES_BYTES - left);
        form.files.push(f);
        left -= f.bytes;
      } else part.file.resume();
    } catch (e) {
      failed = e;
      part.file.resume();
    }
  }
  try {
    if (failed) throw failed;
    await first();
  } catch (e) {
    await listings.discard(form.files);
    form.files = [];
    // What was typed is not lost.
    if (e instanceof HttpProblem) (e as HttpProblem & { form?: FormData }).form = form;
    throw e;
  }
  return form;
}
export const formOf = (e: unknown): FormData | undefined => (e as { form?: FormData }).form;
