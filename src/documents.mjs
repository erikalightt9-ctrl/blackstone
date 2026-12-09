import { randomUUID } from 'node:crypto';
import { documentSchema } from './schema.mjs';
import { AppError, permit, found } from './errors.mjs';
import { FILER_ROLES } from './defaults.mjs';
import { requestRow, seesAllRequests, MAKER_ROLES } from './requests.mjs';
import { isEditable } from './workflow.mjs';

// Supporting documents. Saved in the database, and moved to R2 when it is connected (see
// attachments.mjs). Without R2 a backup of the database is a complete record. Served back as downloads or, to print, opened in the
// browser when they are one of the PRINTABLE types - never as HTML.
export const MAX_BYTES = 7_000_000;
export const ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/tiff'];
const PRINTABLE = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
export const disposition = (document, view) => `${view && PRINTABLE.includes(document.mime) ? 'inline' : 'attachment'}; filename="supporting-document"; filename*=UTF-8''${encodeURIComponent(document.name)}`;

export function uploadDocument(store, actor, requestId, input) {
  permit(actor, [...MAKER_ROLES, 'approver']);
  const value = documentSchema.parse(input);
  if (!ALLOWED_MIME.includes(value.mime)) throw new AppError(`Attach a PDF or an image. "${value.mime}" is not accepted.`);
  const content = Buffer.from(value.content, 'base64');
  if (!content.length) throw new AppError('The attached file is empty.');
  if (content.length > MAX_BYTES) throw new AppError(`Attachments are limited to ${Math.floor(MAX_BYTES / 1_000_000)} MB.`, 413);
  return store.transaction(() => {
    const row = requestRow(store, requestId);
    if (!seesAllRequests(actor) && row.maker_id !== actor.id) throw new AppError('Request not found.', 404);
    // Makers may attach only while the request is still theirs to edit; reviewers may add
    // evidence at any time, which is recorded in the history like every other action.
    if (FILER_ROLES.includes(actor.role) && !isEditable(row.status)) throw new AppError('A submitted request can no longer be changed by the person who filed it. Ask an approver to attach the document.', 409);
    const document = { id: randomUUID(), name: value.name, mime: value.mime, size: content.length, uploadedBy: actor.fullName, uploadedAt: new Date().toISOString() };
    store.run('INSERT INTO documents(id, request_id, name, mime, size, uploaded_by, uploaded_at, content) VALUES(?,?,?,?,?,?,?,?)',
      document.id, requestId, document.name, document.mime, document.size, document.uploadedBy, document.uploadedAt, content);
    store.log(actor, 'attach', 'request', requestId, { status: row.status, detail: `Supporting document attached: ${document.name}` });
    return document;
  });
}

export function getDocument(store, actor, id) {
  const row = found(store.get('SELECT * FROM documents WHERE id = ?', id), 'Document');
  const request = requestRow(store, row.request_id);
  if (!seesAllRequests(actor) && request.maker_id !== actor.id) throw new AppError('Document not found.', 404);
  return { name: row.name, mime: row.mime, content: row.content, requestNumber: request.number };
}

// Checks a file carried in a JSON body (a refund's proof, an expense's receipt) and files it
// with the request's supporting documents. Call inside the caller's transaction.
export function saveAttachment(store, actor, requestId, file, at = new Date().toISOString()) {
  if (!ALLOWED_MIME.includes(file.mime)) throw new AppError(`Attach a PDF or an image. "${file.mime}" is not accepted.`);
  const content = Buffer.from(file.content, 'base64');
  if (!content.length) throw new AppError('The attached file is empty.');
  if (content.length > MAX_BYTES) throw new AppError(`Attachments are limited to ${Math.floor(MAX_BYTES / 1_000_000)} MB.`, 413);
  const id = randomUUID();
  store.run('INSERT INTO documents(id, request_id, name, mime, size, uploaded_by, uploaded_at, content) VALUES(?,?,?,?,?,?,?,?)',
    id, requestId, file.name, file.mime, content.length, actor.fullName, at, content);
  return { id, name: file.name };
}
