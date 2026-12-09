// Adds accounting categories from a text file, one name per line (a first line reading
// "Account Name" is skipped). Each gets a code made from its name, such as
// "Permits and Licences - BIR" -> PERMITS-AND-LICENCES-BIR. A name or code that already
// exists is skipped and reported, never changed. Every category added is recorded in the
// history under the administrator named with --as.
//
//   node scripts/import-categories.mjs categories.txt --as erika [--dry-run]
//
// Uses FR_DATA_DIR like the service. Safe to run while the service is running.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.mjs';
import { createCategory } from '../src/categories.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const dataDirectory = path.resolve(process.env.FR_DATA_DIR || path.join(directory, '../data'));
const args = process.argv.slice(2);
const file = args.find(arg => !arg.startsWith('--') && args[args.indexOf(arg) - 1] !== '--as');
const username = args[args.indexOf('--as') + 1];
const dryRun = args.includes('--dry-run');
if (!file || !args.includes('--as') || !username) {
  console.error('Usage: node scripts/import-categories.mjs <file> --as <admin username> [--dry-run]');
  process.exit(1);
}

export const codeFor = name => name.toUpperCase().replace(/&/g, ' ').replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');
const normal = name => name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();

const names = [...new Set(readFileSync(file, 'utf8').split(/\r?\n/).map(line => line.replace(/\s+/g, ' ').trim())
  .filter(line => line && line.toLowerCase() !== 'account name'))];

const store = new Store(path.join(dataDirectory, 'finance.sqlite'));
try {
  const admin = store.get("SELECT id, username, full_name FROM users WHERE username = ? AND role = 'admin'", username);
  if (!admin) throw new Error(`No administrator named "${username}".`);
  const actor = { id: admin.id, username: admin.username, fullName: admin.full_name, role: 'admin' };
  const existing = store.all('SELECT code, name FROM categories');
  const added = [], skipped = [];
  for (const name of names) {
    const code = codeFor(name);
    const clash = existing.find(row => row.code === code || normal(row.name) === normal(name));
    if (clash) { skipped.push(`${name}  (already there as ${clash.code} "${clash.name}")`); continue; }
    if (!dryRun) createCategory(store, actor, { code, name, active: true });
    existing.push({ code, name });
    added.push(`${code}  ${name}`);
  }
  console.log(`${dryRun ? 'Would add' : 'Added'} ${added.length}:\n  ${added.join('\n  ')}`);
  if (skipped.length) console.log(`Skipped ${skipped.length}:\n  ${skipped.join('\n  ')}`);
} finally {
  store.close();
}
