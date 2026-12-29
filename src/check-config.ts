import { loadConfig } from './config.js';

// "node dist/check-config.js": are the settings complete and allowed? Run by the deploy scripts before anything is changed. Prints no values.
try {
  const c = loadConfig();
  const platforms = Object.entries(c.backends).map(([n, b]) => `${n}=${b.mode}`).join(' ');
  console.log(`settings ok: ${c.production ? 'real deployment' : 'development copy'}, ledger=${c.ledger.mode}, ${platforms}, push to deploy=${c.push ? 'on' : 'off'}`);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
