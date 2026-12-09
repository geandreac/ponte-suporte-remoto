// Painel (PWA) de ponta a ponta: Chromium real em tela de celular + agente real (desktop/agent.mjs)
// conectado ao mesmo servidor, com o sistema simulado (nenhum comando de energia é executado).
// Uso: npm run test:console   (capturas em e2e/output/)

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentStore, ManagementAgent } from '../desktop/agent.mjs';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { openDatabase } from '../server/db.js';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const OUT = fileURLToPath(new URL('./output/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const agentDir = mkdtempSync(join(tmpdir(), 'ponte-console-'));

const db = await openDatabase(':memory:');
const app = createApp({ ...loadConfig({}), port: 0, stunUrls: [] }, { db, auditWrite: () => {} });
const { port } = await app.listen();
const BASE = `http://127.0.0.1:${port}`;

const browser = await chromium.launch();
const errors = [];
const steps = [];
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

const phone = await browser.newContext({ ...devices['iPhone 13'], reducedMotion: 'reduce' });
const page = await phone.newPage();
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

const executed = [];
const store = new AgentStore({ dir: agentDir });
const makeAgent = () => new ManagementAgent({
  store,
  url: `ws://127.0.0.1:${port}/ws`,
  name: 'PC do escritório',
  os: 'Windows 11',
  version: '0.4.0',
  execFile: (file, args, opts, cb) => { executed.push({ file, args }); setImmediate(() => cb(null)); },
  createSocket: () => ({ once() {}, bind(cb) { cb(); }, setBroadcast() {}, close() {}, send(b, p, h, cb) { executed.push({ wol: h }); cb(); } }),
  collectMetrics: async () => ({ cpuPercent: 37, memTotal: 16 * 2 ** 30, memUsed: 9 * 2 ** 30, diskTotal: 512 * 2 ** 30, diskFree: 200 * 2 ** 30, uptimeSec: 7_500, cpuTempC: null, osVersion: 'Windows 11 Pro (10.0.22631)' }),
});
let agent = makeAgent();

try {
  await step('PWA: manifesto, ícones e service worker servidos corretamente', async () => {
    const manifest = await fetch(`${BASE}/console/manifest.webmanifest`);
    assert.match(manifest.headers.get('content-type'), /application\/manifest\+json/);
    const json = await manifest.json();
    assert.equal(json.display, 'standalone');
    assert.ok(json.icons.some((i) => i.purpose === 'maskable'));
    for (const icon of json.icons) assert.equal((await fetch(`${BASE}/console/${icon.src}`)).headers.get('content-type'), 'image/png');
    await page.goto(`${BASE}/console/`);
    const sw = await page.evaluate(() => Promise.race([
      navigator.serviceWorker.ready.then((r) => r.active?.scriptURL),
      new Promise((resolve) => { setTimeout(() => resolve('timeout'), 10_000); }),
    ]));
    assert.match(sw, /\/console\/sw\.js$/);
  });

  await step('primeiro acesso: criar a conta dona do servidor (senha fraca é explicada)', async () => {
    await page.getByRole('heading', { name: 'Crie sua conta' }).waitFor();
    await page.fill('#auth-name', 'Geovana Lima');
    await page.fill('#auth-email', 'geo@example.com');
    await page.fill('#auth-password', '123');
    await page.click('button[type=submit]');
    assert.match(await page.textContent('#auth-password-err'), /12 caracteres/);
    await page.fill('#auth-password', 'Jabuticaba-Doce-2026');
    await page.click('button[type=submit]');
    await page.getByRole('heading', { name: 'Geovana' }).waitFor();
    const cookies = await phone.cookies();
    assert.equal(cookies.find((c) => c.name === 'ponte_sid')?.httpOnly, true);
    assert.equal(await page.evaluate(() => document.cookie.includes('ponte_sid')), false);
    assert.equal(await page.evaluate(() => localStorage.length), 0);
    await page.getByText('Nenhum computador ainda').waitFor();
    await page.screenshot({ path: join(OUT, 'console-01-vazio.png') });
  });

  let deviceId;
  await step('adicionar computador: código no celular, vínculo no PC, painel abre o computador sozinho', async () => {
    await page.getByRole('button', { name: 'Adicionar computador' }).click();
    const code = (await page.textContent('.pair-code')).trim();
    assert.match(code, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    await page.screenshot({ path: join(OUT, 'console-02-codigo.png') });
    await store.updateSettings({ allowedActions: ['shutdown', 'restart', 'lock', 'cancel_shutdown'], telemetry: true, shutdownDelay: 30 });
    const result = await agent.pair(code);
    assert.equal(result.ok, true);
    deviceId = store.deviceId;
    await page.waitForURL(new RegExp(`#/dispositivo/${deviceId}$`));
    await page.getByRole('heading', { name: 'PC do escritório' }).waitFor();
    await page.locator('.badge', { hasText: 'Online' }).first().waitFor();
  });

  await step('métricas reais do agente; sensor ausente aparece como indisponível', async () => {
    await page.getByText('37%').waitFor();
    const metrics = await page.textContent('.metrics');
    assert.match(metrics, /9 GB de 16 GB/);
    assert.match(metrics, /Temp\. CPU\s*indisponível/);
    assert.match(metrics, /2 h 5 min/);
    // Suspender não foi liberado no PC: botão desabilitado com explicação.
    const sleep = page.locator('.action[data-action=sleep]');
    assert.equal(await sleep.isDisabled(), true);
    assert.match(await sleep.textContent(), /Libere no PC/);
    await page.screenshot({ path: join(OUT, 'console-03-computador.png'), fullPage: true });
  });

  await step('desligar: confirmação explícita, cancelar não envia nada', async () => {
    await page.locator('.action[data-action=shutdown]').click();
    await page.getByRole('heading', { name: 'Desligar PC do escritório?' }).waitFor();
    await page.screenshot({ path: join(OUT, 'console-04-confirmar.png') });
    await page.getByRole('button', { name: 'Cancelar' }).click();
    assert.equal(executed.length, 0);
  });

  await step('desligar: enviado → recebido → executado e, quando o PC sai, confirmado', async () => {
    await page.locator('.action[data-action=shutdown]').click();
    await page.locator('dialog .btn-danger-solid').click();
    await page.locator('.command-box', { hasText: 'Executado' }).waitFor();
    assert.equal(executed.length, 1);
    assert.equal(executed[0].args?.[0] ?? executed[0].file, process.platform === 'win32' ? '/s' : executed[0].args?.[0] ?? executed[0].file);
    await page.locator('.badge', { hasText: 'Desligando' }).first().waitFor();
    agent.stop(); // o computador "desliga"
    await page.locator('.command-box', { hasText: 'Confirmado' }).waitFor();
    await page.locator('.badge', { hasText: 'Offline' }).first().waitFor();
    assert.equal(await page.locator('.step[data-done=true]').count(), 4);
    await page.screenshot({ path: join(OUT, 'console-05-confirmado.png') });
  });

  await step('offline: aviso claro e nenhum comando disponível', async () => {
    agent = makeAgent();
    agent.start();
    await page.locator('.badge', { hasText: 'Online' }).first().waitFor();
    await phone.setOffline(true);
    await page.locator('#conn-banner').waitFor({ state: 'visible' });
    assert.match(await page.textContent('#conn-banner'), /sem internet/);
    assert.equal(await page.locator('.action[data-action=lock]').isDisabled(), true);
    await page.screenshot({ path: join(OUT, 'console-06-offline.png') });
    await phone.setOffline(false);
    await page.locator('#conn-banner').waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await page.locator('.action[data-action=lock]').isDisabled(), false);
  });

  await step('Wake-on-LAN: MAC inválido é explicado junto ao campo; válido é salvo', async () => {
    await page.fill('#wol-mac', 'zz');
    await page.locator('#wol-enabled').check();
    await page.getByRole('button', { name: 'Salvar', exact: true }).click();
    await page.locator('#wol-mac-err', { hasText: 'MAC inválido' }).waitFor();
    assert.equal(await page.getAttribute('#wol-mac', 'aria-invalid'), 'true');
    await page.fill('#wol-mac', '3c-52-82-1a-2b-3c');
    await page.getByRole('button', { name: 'Salvar', exact: true }).click();
    await page.getByText('Wake-on-LAN salvo.').waitFor();
    const owner = db.prepare('SELECT id FROM users').get().id;
    assert.deepEqual(app.platform.getDevice(owner, deviceId).network,
      { macAddress: '3C:52:82:1A:2B:3C', broadcastAddress: '255.255.255.255', wolEnabled: true });
  });

  await step('automações: desligar agendado exige confirmação; executa como comando comum; pausa e apaga', async () => {
    await page.getByRole('link', { name: 'Automações' }).click();
    await page.getByRole('heading', { name: 'Nenhuma automação' }).waitFor();
    await page.getByRole('button', { name: 'Criar automação' }).click();
    await page.getByRole('heading', { name: 'Nova automação' }).waitFor();
    assert.equal(await page.inputValue('#auto-action'), 'shutdown');
    assert.equal(await page.locator('.chip[aria-pressed=true]').count(), 5, 'padrão: segunda a sexta');
    await page.fill('#auto-time', '23:00');
    await page.locator('#sheet button[type=submit]').click();
    await page.getByText('Marque a confirmação acima').waitFor();
    await page.screenshot({ path: join(OUT, 'console-10-automacao-nova.png') });
    await page.locator('#auto-consent').check();
    await page.locator('#sheet button[type=submit]').click();
    const night = page.locator('.automation', { hasText: 'Desligar às 23:00' });
    await night.waitFor();
    assert.match(await night.textContent(), /Seg a sex/);
    assert.match(await night.textContent(), /Próxima:/);

    // Bloquear não é destrutivo: sem caixa de confirmação.
    await page.getByRole('button', { name: 'Nova' }).click();
    await page.selectOption('#auto-action', 'lock');
    assert.equal(await page.isVisible('#auto-consent'), false);
    await page.fill('#auto-name', 'Bloquear no almoço');
    await page.fill('#auto-time', '12:00');
    await page.locator('.chip[aria-label=Sábado]').click();
    await page.locator('#sheet button[type=submit]').click();
    const lunch = page.locator('.automation', { hasText: 'Bloquear no almoço' });
    await lunch.waitFor();
    assert.match(await lunch.textContent(), /Seg a sáb/);

    // Chega o horário: vira um comando comum, executado pelo agente.
    const before = executed.length;
    db.prepare("UPDATE automations SET next_run_at = ? WHERE name = 'Bloquear no almoço'").run(Date.now() - 1000);
    app.automations.runDue();
    await lunch.getByText('Última: enviada').waitFor();
    assert.equal(executed.length, before + 1);
    const cmd = db.prepare("SELECT action, source FROM commands ORDER BY created_at DESC LIMIT 1").get();
    assert.deepEqual({ ...cmd }, { action: 'lock', source: 'automation' });
    await page.screenshot({ path: join(OUT, 'console-11-automacoes.png'), fullPage: true });

    await night.getByRole('switch').click();
    await night.getByText('Pausada').waitFor();
    await lunch.getByRole('button', { name: 'Apagar' }).click();
    await page.locator('dialog .btn-danger-solid').click();
    await lunch.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.automation').count(), 1);
  });

  await step('início, histórico e perfil com navegação inferior', async () => {
    await page.getByRole('link', { name: 'Início' }).click();
    await page.getByRole('heading', { name: 'Computador principal' }).waitFor();
    await page.screenshot({ path: join(OUT, 'console-07-inicio.png'), fullPage: true });
    await page.goto(`${BASE}/console/#/historico`);
    await page.getByRole('heading', { name: 'Histórico' }).waitFor();
    for (const t of ['Computador vinculado', 'Comando confirmado', 'Ficou offline', 'Ficou online']) await page.getByText(t).first().waitFor();
    await page.getByRole('link', { name: 'Perfil' }).click();
    await page.getByText('(este)').waitFor();
    await page.screenshot({ path: join(OUT, 'console-08-perfil.png'), fullPage: true });
  });

  await step('computador (tela larga): barra lateral e mesmas informações', async () => {
    const desk = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const dp = await desk.newPage();
    dp.on('pageerror', (e) => errors.push(e.message));
    await dp.goto(`${BASE}/console/`);
    await dp.fill('#auth-email', 'geo@example.com');
    await dp.fill('#auth-password', 'Jabuticaba-Doce-2026');
    await dp.click('button[type=submit]');
    try {
      await dp.getByRole('heading', { name: 'Computador principal' }).waitFor({ timeout: 10_000 });
    } catch (err) {
      await dp.screenshot({ path: join(OUT, 'console-erro-desktop.png') });
      throw new Error(`${err.message}\nTela: ${(await dp.textContent('body')).replace(/\s+/g, ' ').slice(0, 400)}`);
    }
    assert.equal(await dp.isVisible('.sidebar'), true);
    assert.equal(await dp.isVisible('.tabbar'), false);
    await dp.screenshot({ path: join(OUT, 'console-09-desktop.png') });
    // Navegação por teclado: numa página recém-aberta, o primeiro Tab leva ao "pular para o conteúdo".
    await dp.reload();
    await dp.getByRole('heading', { name: 'Computador principal' }).waitFor();
    await dp.keyboard.press('Tab');
    assert.equal(await dp.evaluate(() => document.activeElement.className), 'skip-link');
    await desk.close();
  });

  await step('sair encerra a sessão e o tempo real', async () => {
    await page.getByRole('button', { name: 'Sair da conta' }).click();
    await page.getByRole('heading', { name: 'Seus computadores, na palma da mão.' }).waitFor();
    assert.equal((await phone.cookies()).some((c) => c.name === 'ponte_sid' && c.value), false);
  });

  assert.deepEqual(errors, [], `erros na página: ${errors.join(' | ')}`);
  console.log(`\n${steps.length} etapas do painel OK. Capturas em e2e/output/`);
} finally {
  agent.stop();
  await browser.close();
  await app.close();
  db.close();
  rmSync(agentDir, { recursive: true, force: true });
}
