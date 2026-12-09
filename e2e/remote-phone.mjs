// Acesso remoto pelo celular, de ponta a ponta, com tudo real:
// - servidor do Ponte (contas, painel, sinalização) neste processo;
// - app de computador (Electron) já configurado para esse servidor, com acesso sem supervisão
//   ligado e vinculado ao painel;
// - Chromium em tela de iPhone fazendo o papel do celular (Painel + sessão).
//
// Linux sem monitor:  xvfb-run -a -s "-screen 0 1280x800x24" npm run test:remote
// Capturas em e2e/output/remoto-*.png

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { openDatabase } from '../server/db.js';

const require = createRequire(import.meta.url);
const { _electron: electron, chromium, devices } = require('playwright');

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const OUT = join(ROOT, 'e2e/output');
mkdirSync(OUT, { recursive: true });

const db = await openDatabase(':memory:');
const server = createApp({ ...loadConfig({}), port: 0, stunUrls: [] }, { db, auditWrite: () => {} });
const { port } = await server.listen();
const BASE = `http://127.0.0.1:${port}`;
const ACCOUNT = { email: 'ana@example.com', password: 'Girassol-Verde-2026!', name: 'Ana Souza' };
const UA_PASSWORD = 'Casa-Rio#2026!azul';
await server.platform.register(ACCOUNT);

// App de computador já apontando para o servidor de teste (HTTP é aceito só no próprio computador).
const userData = mkdtempSync(join(tmpdir(), 'ponte-remoto-'));
writeFileSync(join(userData, 'settings.json'), JSON.stringify({ mode: 'remote', serverUrl: BASE, autoUpdate: false }));
const noSandbox = process.getuid?.() === 0 ? ['--no-sandbox'] : [];
const pc = await electron.launch({
  executablePath: process.env.PONTE_EXECUTABLE || require('electron'),
  args: process.env.PONTE_EXECUTABLE ? noSandbox : [ROOT, ...noSandbox],
  env: { ...process.env, PONTE_USER_DATA: userData, PONTE_TEST: '1' },
});
const browser = await chromium.launch();

const steps = [];
const errors = [];
async function step(name, fn) {
  try {
    await fn();
    steps.push(name);
    console.log(`✓ ${name}`);
  } catch (err) {
    console.log(`✗ ${name}`);
    throw err;
  }
}
const text = (page, sel) => page.textContent(sel).then((t) => t.trim());
const hook = (name) => pc.evaluate((_, n) => globalThis.__ponteTest[n](), name);
const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('tempo esgotado');
    await new Promise((r) => setTimeout(r, 100));
  }
};

try {
  const host = await pc.firstWindow();
  await host.waitForSelector('#view-host:not([hidden])');
  host.on('pageerror', (e) => errors.push(`pc: ${e.message}`));

  const phone = await browser.newContext({ ...devices['iPhone 13'], reducedMotion: 'reduce' });
  const page = await phone.newPage();
  page.on('pageerror', (e) => errors.push(`celular: ${e.message}`));
  let remoteId;
  let panelId;

  await step('computador: acesso sem supervisão ligado e vinculado ao painel anuncia o acesso remoto', async () => {
    assert.match(await host.evaluate(() => window.ponteDesktop.signalingUrl), new RegExp(`^ws://127\\.0\\.0\\.1:${port}/ws$`));
    const enabled = await host.evaluate((pw) => window.ponteDesktop.unattendedEnable({
      confirm: true, password: pw, deviceName: 'PC de casa', permissions: { view: true, control: true, chat: true },
    }), UA_PASSWORD);
    assert.equal(enabled.ok, true);
    remoteId = enabled.status.deviceId;
    const owner = db.prepare('SELECT id FROM users WHERE email = ?').get(ACCOUNT.email);
    const { code } = server.platform.createPairingCode(owner.id);
    const paired = await host.evaluate((c) => window.ponteDesktop.agentPair(c), code);
    assert.equal(paired.ok, true, JSON.stringify(paired));
    panelId = (await hook('agentSummary')).deviceId;
    const device = await until(() => {
      const d = server.platform.getDevice(owner.id, panelId);
      return d?.capabilities.remote ? d : null;
    });
    assert.deepEqual(device.capabilities.remote, { deviceId: remoteId });
  });

  await step('celular: sem autorização, o Painel explica e não oferece "Acessar"', async () => {
    const login = await phone.request.post(`${BASE}/api/auth/login`, { data: { email: ACCOUNT.email, password: ACCOUNT.password }, headers: { origin: BASE } });
    assert.equal(login.status(), 200);
    await page.goto(`${BASE}/console/#/remoto`);
    await page.waitForSelector('text=Autorizar este aparelho');
    assert.equal(await page.locator('[data-remote-access]').count(), 0);
    // Na tela de sessão, sem chave o navegador nem tenta (e não há campo de senha na web).
    const probe = await browser.newPage();
    await probe.goto(`${BASE}/?acessar=${remoteId}#prestar`);
    await probe.waitForSelector('#ua-device');
    assert.equal(await probe.isVisible('#ua-password'), false);
    await probe.close();
  });

  let code;
  await step('autorizar: o código aparece só na tela do computador e o celular o digita', async () => {
    await page.click('text=Autorizar este aparelho');
    await page.waitForSelector('#ra-name');
    assert.equal(await page.inputValue('#ra-name'), 'iPhone de Ana');
    await page.click('text=Pedir autorização');
    await host.waitForSelector('#dlg-remote-auth[open]', { timeout: 10000 });
    assert.equal(await text(host, '#ra-name'), 'iPhone de Ana');
    code = await text(host, '#ra-code');
    assert.match(code, /^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);
    await host.screenshot({ path: join(OUT, 'remoto-01-codigo-no-pc.png') });
    await page.waitForSelector('#ra-code');
    // Código errado: o pedido é encerrado (uma tentativa só).
    await page.fill('#ra-code', code.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')));
    await page.click('#sheet button[type=submit]');
    await page.waitForSelector('text=Código incorreto');
    await host.waitForSelector('#dlg-remote-auth', { state: 'hidden' });
    assert.match(await hook('readSecurityLog'), /"key_rejected"/);

    await page.click('text=Tentar de novo');
    await page.click('text=Pedir autorização');
    await host.waitForSelector('#dlg-remote-auth[open]', { timeout: 10000 });
    code = await text(host, '#ra-code');
    await page.waitForSelector('#ra-code');
    await page.fill('#ra-code', code.toLowerCase());
    await page.click('#sheet button[type=submit]');
    await page.waitForSelector('text=Este aparelho está autorizado.', { timeout: 10000 });
    await host.waitForSelector('#dlg-remote-auth', { state: 'hidden' });
    const summary = await hook('unattendedSummary');
    const phoneDevice = summary.devices.find((d) => d.kind === 'key');
    assert.equal(phoneDevice?.name, 'iPhone de Ana');
    assert.match(await hook('readSecurityLog'), /"key_authorized"/);
    assert.ok(!(await hook('readSecurityLog')).includes(code.replace('-', '')), 'o código não vai para o log');
    await page.screenshot({ path: join(OUT, 'remoto-02-autorizado.png') });
  });

  let deviceWin;
  await step('acessar: o celular entra sem aprovação e sem senha, vendo a tela do computador', async () => {
    const opened = pc.waitForEvent('window', { timeout: 20000 });
    await page.click('text=Acessar agora');
    await page.waitForURL(`${BASE}/?acessar=${remoteId}#prestar`);
    await page.waitForFunction(() => document.querySelector('#ua-name').value === 'iPhone de Ana');
    await page.click('#btn-ua-connect');
    deviceWin = await opened;
    deviceWin.on('pageerror', (e) => errors.push(`pc-sessão: ${e.message}`));
    await page.waitForSelector('#conn-status[data-kind=ok]', { timeout: 30000 });
    await page.waitForFunction(() => document.querySelector('#video').videoWidth > 0, null, { timeout: 30000 });
    assert.match(await text(page, '#banner-share'), /PC de casa/);
    // No computador: vale o nome registrado na autorização, com os avisos de sempre.
    await deviceWin.waitForFunction(() => document.querySelector('#banner-share').textContent.includes('iPhone de Ana'), null, { timeout: 10000 });
    assert.equal(await deviceWin.isVisible('#dlg-approve[open]'), false, 'sem aprovação por sessão');
    const log = await hook('readSecurityLog');
    assert.match(log, /"auth_success","method":"key"/);
    await page.screenshot({ path: join(OUT, 'remoto-03-sessao-celular.png') });
  });

  await step('controle pelo toque: tocar move e clica o mouse real do computador', async () => {
    await deviceWin.waitForFunction(() => document.querySelector('#banner-control').textContent.includes('ATIVO'), null, { timeout: 10000 });
    await page.waitForSelector('#btn-control:not([disabled])');
    await page.click('#btn-control');
    assert.equal(await page.isVisible('#btn-keyboard'), true, 'botão do teclado do celular');
    const box = await page.$eval('#video', (v) => {
      const r = v.getBoundingClientRect();
      const scale = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
      const w = v.videoWidth * scale;
      const h = v.videoHeight * scale;
      return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, w, h };
    });
    const screen = await pc.evaluate(({ screen: s }) => s.getPrimaryDisplay().bounds);
    // Canto inferior esquerdo: área sem botões.
    await page.touchscreen.tap(box.left + box.w * 0.03, box.top + box.h * 0.97);
    const expected = { x: Math.round(0.03 * (screen.width - 1)), y: Math.round(0.97 * (screen.height - 1)) };
    const pos = await until(async () => {
      const p = await hook('mousePos');
      return Math.abs(p.x - expected.x) <= 4 && Math.abs(p.y - expected.y) <= 4 ? p : null;
    });
    assert.ok(pos, 'mouse no ponto tocado');
    await page.screenshot({ path: join(OUT, 'remoto-04-controle-toque.png') });
  });

  await step('revogar no computador encerra a sessão do celular e impede novas entradas', async () => {
    await host.click('.nav-item[data-nav=settings]');
    await host.waitForSelector('#ua-devices .btn-destructive-text');
    assert.match(await text(host, '#ua-devices'), /Celular \(Painel Ponte\)/);
    await host.click('#ua-devices .btn-destructive-text');
    await host.click('#confirm-yes');
    await page.waitForSelector('#view-ended:not([hidden])', { timeout: 15000 });
    assert.match(await text(page, '#ended-reason'), /revogou o acesso/);
    await deviceWin.close().catch(() => {});

    const again = pc.waitForEvent('window', { timeout: 20000 }).catch(() => null);
    // A chave continua neste aparelho (revogar é no computador): o Painel ainda oferece "Acessar".
    await page.goto(`${BASE}/console/#/remoto`);
    await page.click('[data-remote-access]');
    await page.waitForFunction(() => document.querySelector('#ua-name').value !== '');
    await page.click('#btn-ua-connect');
    await page.waitForSelector('#view-ended:not([hidden])', { timeout: 30000 });
    assert.match(await text(page, '#ended-reason'), /não está autorizado/);
    assert.match(await hook('readSecurityLog'), /device_not_allowed/);
    (await again)?.close().catch(() => {});
  });

  assert.deepEqual(errors, []);
  console.log(`\n${steps.length} etapas do acesso pelo celular OK. Capturas em e2e/output/`);
} finally {
  const proc = pc.process();
  await Promise.race([pc.close(), new Promise((r) => setTimeout(r, 5000))]);
  if (proc.exitCode === null) proc.kill('SIGKILL');
  await browser.close();
  await server.close();
  db.close();
  try {
    rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // pasta temporária
  }
}
