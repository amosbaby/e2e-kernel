// M0 (spike): after a login in a profile, does the profile's browsing history (the `History` file) keep the login page's address?
// Run with `node scripts/m0/login-history-probe.ts`. Prints booleans and counts only: no file path, no temp directory name, no History bytes.
// It uses a fresh temporary user data directory that is removed at the end; it never reads the state directory or any existing profile.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startFixtureServer } from '../../test/support/fixture-server.ts';

// Raw bytes of every file named `History` or `History-journal` under the directory; the sqlite file stores URLs as plain text.
function historyBytes(dir: string): Buffer[] {
  const out: Buffer[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name === 'History' || name === 'History-journal') out.push(readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

function count(files: Buffer[], needle: string): number {
  const n = Buffer.from(needle, 'utf8');
  let total = 0;
  for (const f of files) {
    let at = f.indexOf(n);
    while (at !== -1) { total++; at = f.indexOf(n, at + n.length); }
  }
  return total;
}

const server = await startFixtureServer();
const host = server.altOrigin.slice('http://'.length);
try {
  // The kernel's real browsers are headed (a person logs in by hand); headless is what the tests use. Both are checked.
  for (const headless of [false, true]) {
    const userDataDir = mkdtempSync(join(tmpdir(), 'e2k-probe-'));
    try {
      const context = await chromium.launchPersistentContext(userDataDir, { headless, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        await page.goto(server.altOrigin + '/login.html');
        await page.fill('input[name=user]', 'probe-user');
        await page.fill('#pw', 'probe-' + server.fake.password);
        await Promise.all([page.waitForNavigation().catch(() => {}), page.click('button')]);
      } finally {
        await context.close();   // a clean stop: History is flushed to disk
      }
      const files = historyBytes(userDataDir);
      const login = count(files, host + '/login.html');
      const post = count(files, host + '/api/login');
      const unvisited = count(files, host + '/never-visited.html');
      console.log(`mode: ${headless ? 'headless' : 'headed'}`);
      console.log('  history-file-found:', files.length > 0);
      console.log(`  history-has-login-url: ${login > 0} (${login})`);
      console.log(`  history-has-login-post-url: ${post > 0} (${post})`);
      console.log(`  history-has-unvisited-url: ${unvisited > 0} (${unvisited})`);
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  }
} finally {
  await server.close();
}
