import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
for (const pad of [12, 20]) {
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  const errors=[]; p.on('pageerror', e=>errors.push(e.message)); p.on('console', m=>{ if (m.type()==='error') errors.push(m.text()); });
  await p.goto('http://localhost:8765/?label=saasdfa&labelPad=' + pad, { waitUntil: 'networkidle' });
  await p.waitForTimeout(1800);
  console.log(pad, 'slider', await p.$eval('#labelPad', e=>e.value), 'errors', errors);
  await p.screenshot({ path: `/tmp/pad-side-${pad}.png` });
  const [d] = await Promise.all([p.waitForEvent('download'), p.click('#download')]);
  await d.saveAs(`/tmp/pad-${pad}.stl`);
  await p.click('#view-top'); await p.waitForTimeout(1400);
  await p.screenshot({ path: `/tmp/pad-top-${pad}.png` });
  await p.close();
}
await browser.close();
