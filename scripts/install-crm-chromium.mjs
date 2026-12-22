// Explicit fallback when the Playwright CDN is unavailable. Use the installed
// lockfile's exact Chrome for Testing builds and Playwright cache locations.
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const platform = { 'darwin-arm64': 'mac-arm64', 'darwin-x64': 'mac-x64', 'linux-x64': 'linux64' }[process.platform + '-' + process.arch];
if (!platform) throw new Error('Use npx playwright install chromium on this platform.');
const core = dirname(createRequire(import.meta.url).resolve('playwright-core/package.json'));
const { browsers } = JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf8'));
const full = browsers.find(b => b.name === 'chromium');
const executable = chromium.executablePath();
let base = dirname(executable);
while (basename(base) !== 'chromium-' + full.revision) {
  if (base === dirname(base)) throw new Error('Unexpected Playwright installation path.');
  base = dirname(base);
}
const cache = dirname(base);
mkdirSync(cache, { recursive: true });
for (const name of ['chromium', 'chromium-headless-shell']) {
  const { browserVersion, revision } = browsers.find(b => b.name === name);
  if (!/^\d+(\.\d+){3}$/.test(browserVersion) || !/^\d+$/.test(revision)) throw new Error('Invalid browser metadata.');
  const product = name === 'chromium' ? 'chrome' : 'chrome-headless-shell';
  const folder = product + '-' + platform;
  const dest = join(cache, name.replaceAll('-', '_') + '-' + revision);
  const binary = name === 'chromium' ? executable : join(dest, folder, product);
  if (!existsSync(dest)) {
    const tmp = mkdtempSync(join(cache, 'crm-install-'));
    try {
      const zip = join(tmp, 'browser.zip');
      execFileSync('curl', ['--fail', '--silent', '--show-error', '--max-time', '300', '--output', zip,
        'https://storage.googleapis.com/chrome-for-testing-public/' + browserVersion + '/' + platform + '/' + folder + '.zip']);
      execFileSync('unzip', ['-q', zip, '-d', join(tmp, 'install')]);
      renameSync(join(tmp, 'install'), dest);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8' });
  if (!version.trim().endsWith(' ' + browserVersion)) throw new Error('Browser version mismatch. Inspect the existing cache.');
  console.log(name, browserVersion, 'verified');
}
