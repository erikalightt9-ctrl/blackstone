import { AppError } from './errors.mjs';
import { sha256 } from './r2.mjs';

// Where the bytes of an attached file are kept. Every upload is first saved in the database, so
// attaching never waits on R2 or fails because of it. With R2 configured the file is then moved:
// copied to R2, read back and compared, and only then emptied from the database. Until that
// succeeds it stays 'pending' in the database, can be opened as usual, and is tried again.
//
//   r2_state  ''         in the database (R2 not configured when it was attached)
//             'pending'  in the database, waiting to be moved
//             'stored'   in R2, with r2_sha256 to check it against
const TABLES = ['documents', 'payable_documents'];
const keyFor = (table, id) => `attachments/${table}/${id}`;

export function createAttachments(store, r2, { report = message => console.error(message) } = {}) {
  let moving = null;

  async function moveOne(table, id) {
    const row = store.get(`SELECT content, mime FROM ${table} WHERE id = ? AND r2_state = 'pending'`, id);
    if (!row) return;
    const hash = await r2.put(keyFor(table, id), row.content, row.mime);
    if (hash !== sha256(row.content)) throw new Error('the stored copy does not match');
    store.run(`UPDATE ${table} SET content = zeroblob(0), r2_state = 'stored', r2_sha256 = ? WHERE id = ? AND r2_state = 'pending'`, hash, id);
  }
  async function moveAll() {
    for (const table of TABLES) {
      for (const { id } of store.all(`SELECT id FROM ${table} WHERE r2_state = 'pending'`)) {
        try { await moveOne(table, id); } catch (error) { report(`Attachment ${id} is still in the database; it will be tried again. ${error.message}`); }
      }
    }
  }
  // One move at a time; a file attached during one is picked up by the next pass straight after.
  let again = false;
  function move() {
    if (!r2) return Promise.resolve();
    if (moving) { again = true; return moving; }
    moving = (async () => {
      do { again = false; await moveAll(); } while (again);
    })().finally(() => { moving = null; });
    return moving;
  }

  return {
    move,
    // Called once a file is safely in the database.
    added(table, document) {
      if (!r2) return document;
      store.run(`UPDATE ${table} SET r2_state = 'pending' WHERE id = ?`, document.id);
      move().catch(error => report(`Attachments could not be moved: ${error.message}`));
      return document;
    },
    // The bytes of a document already checked to be visible to whoever is asking.
    async content(table, id, document) {
      const { r2_state: state, r2_sha256: expected } = store.get(`SELECT r2_state, r2_sha256 FROM ${table} WHERE id = ?`, id);
      if (state !== 'stored') return Buffer.from(document.content);
      if (!r2) throw new AppError('This file is kept in R2, which is not connected. Ask your administrator.', 503);
      let content;
      try { content = await r2.get(keyFor(table, id)); } catch (error) {
        report(`Attachment ${id} could not be read. ${error.message}`);
        throw new AppError('The file storage could not be reached. Try again in a moment.', 503);
      }
      if (sha256(content) !== expected) {
        report(`Attachment ${id} in R2 is not the file that was attached.`);
        throw new AppError('This file no longer matches what was attached, so it was not opened. Ask your administrator.', 502);
      }
      return content;
    },
  };
}
