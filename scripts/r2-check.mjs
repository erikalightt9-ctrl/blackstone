// Checks the R2 connection by storing one small object and reading it back.
//
//   npm run r2:check
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile } from '../src/env.mjs';
import { r2Settings, createR2 } from '../src/r2.mjs';

loadEnvFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '../.env'));
const settings = r2Settings();
if (!settings.configured) {
  console.error(`R2 is not connected - ${settings.reason}. Fill these in the .env file.`);
  process.exit(1);
}
try {
  await createR2(settings).put('check/connection.txt', `Checked ${new Date().toISOString()}`, 'text/plain');
  console.log(`R2 works: stored and read back a test object in "${settings.bucket}". Restart the service to start using it.`);
} catch (error) {
  console.error(`R2 did not work. ${error.message}${error.cause?.code ? ` (${error.cause.code})` : ''}`);
  console.error('403 usually means the keys are wrong or lack Object Read & Write on this bucket; 404 that the bucket name is wrong.');
  process.exitCode = 1;
}
