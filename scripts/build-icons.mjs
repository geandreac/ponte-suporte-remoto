// Gera os ícones a partir de build/icon.svg usando o Chromium do Playwright:
// - build/icon.png (1024 px): o electron-builder converte nos formatos de cada sistema.
// - public/console/icons/: ícones da PWA (192, 512, "maskable" com margem de segurança, iOS 180).
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const svg = readFileSync(new URL('../build/icon.svg', import.meta.url), 'utf8');
const inner = svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
// Maskable: fundo cheio e o desenho dentro da zona segura (80% central).
const maskable = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect width="1024" height="1024" fill="#090B0D"/><g transform="translate(153.6 153.6) scale(0.7)">${inner}</g></svg>`;
const outDir = new URL('../public/console/icons/', import.meta.url);
mkdirSync(outDir, { recursive: true });

const jobs = [
  { source: svg, size: 1024, path: new URL('../build/icon.png', import.meta.url), transparent: true },
  { source: svg, size: 192, path: new URL('icon-192.png', outDir), transparent: true },
  { source: svg, size: 512, path: new URL('icon-512.png', outDir), transparent: true },
  { source: maskable, size: 512, path: new URL('maskable-512.png', outDir), transparent: false },
  { source: maskable, size: 180, path: new URL('apple-touch-icon.png', outDir), transparent: false },
];

const browser = await chromium.launch();
for (const job of jobs) {
  const page = await browser.newPage({ viewport: { width: job.size, height: job.size } });
  await page.setContent(`<html><body style="margin:0;background:transparent">${job.source.replace('<svg ', `<svg width="${job.size}" height="${job.size}" `)}</body></html>`);
  await page.screenshot({ path: job.path.pathname, omitBackground: job.transparent });
  await page.close();
  console.log(`${job.path.pathname.split('/').slice(-2).join('/')} gerado`);
}
await browser.close();
