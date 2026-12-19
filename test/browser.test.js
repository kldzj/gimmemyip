import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import axe from 'axe-core';
import { firefox } from 'playwright';
import { createService } from '../server.js';
import { request } from './http.js';

const domain = 'ip.example.test';
const service = createService({ domain, proxyFrom: '192.0.2.10' });
const ip4 = '192.168.123.234';
const ip6 = 'fd42:db11:aaaa:bbbb:cccc:dddd:eeee:1234';
/** @type {import('playwright').Browser} */
let browser;

before(async () => { browser = await firefox.launch(); });
after(async () => {
  service.close();
  await browser?.close();
});

/**
 * @param {import('node:test').TestContext} t
 * @param {import('playwright').BrowserContextOptions} [options]
 */
async function preview(t, options = {}) {
  const page = await browser.newPage({ reducedMotion: 'reduce', ...options });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const lookups = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));

  // Simulate each DNS path without making any network requests or touching the system clipboard.
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const ipv6 = url.hostname === 'v6.' + domain;
    const prefix = ipv6 ? `PROXY TCP6 ${ip6} 2001:db8::1 54321 443\r\n`
      : `PROXY TCP4 ${ip4} 192.0.2.1 54321 443\r\n`;
    const { accept, origin } = route.request().headers();
    /** @type {Record<string, string>} */
    const headers = { accept };
    if (origin) headers.origin = origin;
    if (url.pathname === '/ip') lookups.push(url.href);
    const response = await request(service, { host: url.hostname, path: url.pathname, headers, prefix });
    await route.fulfill(response);
  });
  await page.addInitScript(() => {
    let copied = '';
    /** @type {Pick<Clipboard, 'readText' | 'writeText'>} */
    const clipboard = {
      async writeText(text) { copied = text; },
      async readText() { return copied; },
    };
    Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  });
  await page.goto(`https://${domain}/`);
  if (options.javaScriptEnabled !== false) await page.evaluate(() => document.fonts.ready);
  return { page, lookups };
}

test('keyboard, masking, copying, refresh and family changes work together', async t => {
  const { page, lookups } = await preview(t, { colorScheme: 'light' });
  assert.deepEqual(lookups, []);
  assert.equal(await page.textContent('#address'), ip4);
  await page.keyboard.press('Tab');
  const focused = page.locator(':focus');
  assert.equal(await focused.getAttribute('id'), 'privacy');
  assert.equal(await focused.evaluate(el => getComputedStyle(el).outlineStyle), 'solid');
  await page.keyboard.press('Enter');
  assert.ok(!(await page.evaluate(() => document.body.textContent)).includes(ip4));
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), ip4);
  await page.click('#refresh');
  await page.waitForSelector('#refresh:not([aria-busy])');
  assert.deepEqual(lookups, [`https://${domain}/ip`]);

  await page.getByRole('link', { name: 'IPv6' }).click();
  await page.waitForSelector('nav a[aria-current="true"]:has-text("IPv6")');
  assert.equal(await page.textContent('#family'), 'IPv6');
  assert.ok(!(await page.evaluate(() => document.body.textContent)).includes(ip6));
  await page.getByRole('button', { name: 'Show IP' }).click();
  assert.equal(await page.textContent('#address'), ip6);
  assert.equal(await page.getAttribute('#plain', 'href'), `https://v6.${domain}/ip`);
  await page.click('#copy-ip');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), ip6);
  await page.click('#copy-command');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `curl https://v6.${domain}`);

  for (const label of ['IPv4', 'Auto']) {
    await page.getByRole('link', { name: label }).click();
    await page.waitForSelector(`nav a[aria-current="true"]:has-text("${label}")`);
    assert.equal(await page.textContent('#address'), ip4);
  }
  await page.getByRole('link', { name: 'Plain text' }).click();
  await page.waitForURL(`https://${domain}/ip`);
  assert.equal((await page.innerText('body')).trim(), ip4);
});

test('failed lookups keep the last address and blocked clipboard access falls back to selection', async t => {
  const { page } = await preview(t);
  await page.route(`https://v6.${domain}/ip`, route => route.abort());
  await page.getByRole('link', { name: 'IPv6' }).click();
  await page.waitForSelector('#lookup:has-text("Couldn’t connect")');
  assert.equal(await page.textContent('#address'), ip4);
  assert.equal(await page.textContent('nav [aria-current="true"]'), 'Auto');
  assert.equal(await page.textContent('code'), `curl https://${domain}`);

  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException('Denied', 'NotAllowedError'));
  });
  await page.click('#copy-ip');
  assert.equal(await page.evaluate(() => getSelection()?.toString()), ip4);
  await page.click('#privacy');
  await page.click('#copy-ip');
  assert.match(await page.innerText('#feedback'), /Show your IP/);
  await page.getByRole('radio', { name: 'wget' }).check();
  await page.selectOption('#endpoint', '/port');
  await page.click('#copy-command');
  assert.equal(await page.evaluate(() => getSelection()?.toString()), `wget -qO- https://${domain}/port`);

  await page.evaluate(() => { window.getSelection = () => null; });
  await page.click('#copy-command');
  assert.equal(await page.textContent('#feedback'), 'Select the text and copy it manually.');
});

test('wget and curl reflect the chosen endpoint and family without sending the command', async t => {
  const { page, lookups } = await preview(t, { viewport: { width: 375, height: 812 } });
  const curl = page.getByRole('radio', { name: 'curl' });
  const wget = page.getByRole('radio', { name: 'wget' });
  const output = page.getByRole('combobox', { name: 'Command output' });
  assert.ok(await curl.isChecked());
  await curl.focus();
  await page.keyboard.press('ArrowRight');
  assert.ok(await wget.isChecked());
  assert.equal(await wget.evaluate(el => getComputedStyle(el).outlineStyle), 'solid');
  for (const path of ['', '/ua', '/port', '/json', '/headers']) {
    await output.selectOption(path);
    const command = `wget -qO- https://${domain}${path}`;
    assert.equal(await page.textContent('code'), command);
    await page.click('#copy-command');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), command);
  }
  assert.deepEqual(lookups, []);
  await page.getByRole('link', { name: 'IPv6' }).click();
  await page.waitForSelector('nav [aria-current="true"]:has-text("IPv6")');
  assert.equal(await page.textContent('code'), `wget -qO- https://v6.${domain}/headers`);
  assert.equal(await page.getAttribute('#plain', 'href'), `https://v6.${domain}/ip`);
  assert.equal(await page.getAttribute('details a[href$="/headers"]', 'href'), `https://v6.${domain}/headers`);
  await curl.check();
  assert.equal(await page.textContent('code'), `curl https://v6.${domain}/headers`);
  assert.deepEqual(lookups, [`https://v6.${domain}/ip`]);
});

test('a later selection wins while a lookup is pending, including with reduced motion', async t => {
  const { page } = await preview(t);
  /** @type {PromiseWithResolvers<import('playwright').Route>} */
  const delayed = Promise.withResolvers();
  await page.route(`https://v6.${domain}/ip`, route => delayed.resolve(route));
  await page.getByRole('link', { name: 'IPv6' }).click();
  const route = await delayed.promise;
  assert.equal(await page.textContent('#lookup'), 'Checking IPv6…');
  assert.equal(await page.locator('#refresh svg').evaluate(el => getComputedStyle(el).animationName), 'none');
  await page.getByRole('link', { name: 'IPv4' }).click();
  await route.fallback();
  await page.waitForSelector('nav [aria-current="true"]:has-text("IPv4")');
  assert.equal(await page.textContent('#address'), ip4);
  assert.equal(await page.textContent('#lookup'), '');
});

test('a family check rejects successful responses containing the wrong IP version or no IP', async t => {
  const { page } = await preview(t);
  for (const body of [ip4, '', 'not an IP']) {
    await page.route(`https://v6.${domain}/ip`, route => route.fulfill({
      body, headers: { 'Access-Control-Allow-Origin': `https://${domain}` },
    }), { times: 1 });
    await page.getByRole('link', { name: 'IPv6' }).click();
    await page.waitForSelector('#lookup:has-text("Couldn’t connect")');
    assert.equal(await page.textContent('#address'), ip4);
    assert.equal(await page.textContent('nav [aria-current="true"]'), 'Auto');
  }
});

test('both themes fit long IPs and pass automated accessibility checks on desktop and mobile', async t => {
  const { page } = await preview(t);
  await page.evaluate(axe.source);
  /** @type {('light' | 'dark')[]} */
  const themes = ['light', 'dark'];
  for (const colorScheme of themes) {
    await page.emulateMedia({ colorScheme });
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      for (const label of ['IPv4', 'IPv6']) {
        await page.getByRole('link', { name: label }).click();
        await page.waitForSelector(`nav [aria-current="true"]:has-text("${label}")`);
        const metrics = await page.evaluate(() => {
          const address = document.querySelector('#address');
          const sky = document.querySelector('.sky');
          const refresh = document.querySelector('#refresh');
          if (!address || !sky || !refresh) throw new Error('Missing IP display controls');
          const line = parseFloat(getComputedStyle(address).lineHeight);
          const range = document.createRange();
          range.selectNodeContents(address);
          return {
            width: document.documentElement.scrollWidth,
            lines: Math.round(range.getBoundingClientRect().height / line),
            fits: address.scrollWidth <= address.clientWidth + 1,
            clearance: sky.getBoundingClientRect().bottom - refresh.getBoundingClientRect().bottom,
          };
        });
        assert.equal(metrics.width, width);
        assert.equal(metrics.lines, label === 'IPv4' ? 1 : 2);
        assert.ok(metrics.fits);
        if (width === 375) assert.ok(metrics.clearance >= 180);
      }
      const violations = await page.evaluate(async () => {
        const { violations } = await axe.run(document);
        return violations.map(v => [v.id, v.nodes.map(n => [n.target, n.failureSummary])]);
      });
      assert.deepEqual(violations, [], `${colorScheme} at ${width}px: ${JSON.stringify(violations)}`);
    }
  }
});

test('small screens and enlarged text keep the controls on screen', async t => {
  const { page } = await preview(t);
  await page.getByRole('radio', { name: 'wget' }).check();
  await page.selectOption('#endpoint', '/headers');
  for (const [width, scale] of [[320, 100], [375, 200], [430, 150], [640, 200], [812, 100]]) {
    await page.setViewportSize({ width, height: width === 812 ? 375 : 812 });
    const clipped = await page.evaluate(percent => {
      document.documentElement.style.fontSize = percent + '%';
      const details = document.querySelector('details');
      const display = document.querySelector('.display');
      if (!details || !display) throw new Error('Missing help or IP display');
      details.open = true;
      const bounds = display.getBoundingClientRect();
      return [...document.querySelectorAll('button, a, summary, select, input')].filter(el => {
        const rect = el.getBoundingClientRect();
        const right = el.closest('.display') ? bounds.right : innerWidth;
        return rect.left < 0 || rect.right > right || rect.width < 44 || rect.height < 44;
      }).map(el => el.outerHTML);
    }, scale);
    assert.deepEqual(clipped, []);
    const notice = await page.locator('footer > p').boundingBox();
    const help = await page.locator('summary').boundingBox();
    assert.ok(notice && help, 'The privacy notice and help must both be visible');
    assert.ok(help.x >= notice.x + notice.width || help.y >= notice.y + notice.height,
      `Footer overlaps at ${width}px and ${scale}% text size`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
});

test('the first IP and links are available without JavaScript', async t => {
  const { page } = await preview(t, { javaScriptEnabled: false });
  assert.equal(await page.textContent('#address'), ip4);
  assert.equal(await page.locator('button:visible, select:visible, input:visible').count(), 0);
  await page.getByRole('link', { name: 'IPv6' }).click();
  assert.equal(await page.textContent('#address'), ip6);
});
