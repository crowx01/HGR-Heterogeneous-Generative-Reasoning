// paths.mjs: the one place that decides where the engine finds its data, scripts and relays.
// Nothing here is tied to one machine: every location can be set through the environment.
import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

// Where the engine's own .mjs files live. Scripts are always run from here, so CONFIG_DIR only
// has to hold data files.
export const ENGINE_DIR = dirname(fileURLToPath(import.meta.url));

function defaultConfigDir() {
  const home = join(homedir(), '.config', 'delegate-skills');
  return existsSync(join(home, 'models.json')) ? home : ENGINE_DIR;
}
export const CONFIG_DIR = process.env.CONFIG_DIR || defaultConfigDir();
export const SKILLS_DIR = process.env.SKILLS_DIR || join(homedir(), '.claude', 'skills');
export const PROVIDER_ENV_FILE = process.env.PROVIDER_ENV_FILE || join(homedir(), '.config', 'delegate-skills', 'providers.env');

// An installed delegate skill wins; the relay bundled in this repo is the fallback.
export function relayPath(cli) {
  const installed = join(SKILLS_DIR, `${cli}-delegate`, 'scripts', 'relay.mjs');
  if (existsSync(installed)) return installed;
  const bundled = join(ENGINE_DIR, 'relays', cli, 'relay.mjs');
  return existsSync(bundled) ? bundled : null;
}

// A pool can be up over HTTP while the CLI that would use it is not on this machine.
const installed = new Map();
export function cliInstalled(cli) {
  if (!installed.has(cli)) {
    const names = process.platform === 'win32' ? [`${cli}.exe`, `${cli}.cmd`] : [cli];
    installed.set(cli, (process.env.PATH || '').split(delimiter).some((dir) => names.some((n) => {
      try { accessSync(join(dir, n), constants.X_OK); return true; } catch { return false; }
    })));
  }
  return installed.get(cli);
}

// Mission names become file names (ledger.<mission>.json, HOLD.<mission>.json).
export function assertMissionName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) {
    throw new Error(`invalid mission name ${JSON.stringify(name)}: use letters, digits, dot, dash and underscore (max 128, starting with a letter or digit)`);
  }
  return name;
}

export const DOMAINS = ['cyber', 'other', 'both'];
export function assertDomain(domain) {
  if (!DOMAINS.includes(domain)) throw new Error(`invalid domain ${JSON.stringify(domain)}: use ${DOMAINS.join('|')}`);
  return domain;
}
