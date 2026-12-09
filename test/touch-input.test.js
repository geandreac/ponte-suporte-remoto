// Controle remoto pelo celular: gestos de toque viram eventos de mouse, e o teclado do celular
// vira teclas que o computador sabe reproduzir.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTouchGestures, textToKeys, TOUCH } from '../public/js/remote-input.js';
import { validateDataMessage } from '../shared/protocol.js';
import { planKey } from '../desktop/input.mjs';

function setup() {
  const sent = [];
  const timers = [];
  const g = createTouchGestures({
    send: (m) => sent.push(m),
    point: (x, y) => ({ x: x / 1000, y: y / 1000 }),
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: (id) => { timers[id - 1] = null; },
  });
  const fire = () => timers.splice(0).forEach((fn) => fn?.());
  return { g, sent, fire, kinds: () => sent.map((m) => (m.button === undefined ? m.kind : `${m.kind}:${m.button}`)) };
}

test('toque: tocar = clique esquerdo no ponto tocado', () => {
  const { g, kinds, sent } = setup();
  g.down(1, 500, 250);
  g.move(1, 503, 252); // tremida dentro da tolerância
  g.up(1, 503, 252);
  assert.deepEqual(kinds(), ['pointermove', 'pointerdown:0', 'pointerup:0']);
  assert.deepEqual([sent[1].x, sent[1].y], [0.5, 0.25]);
});

test('toque: arrastar = segurar o botão esquerdo e mover; segurar parado = clique direito', () => {
  const a = setup();
  a.g.down(1, 100, 100);
  a.g.move(1, 100 + TOUCH.slopPx + 5, 100);
  a.g.move(1, 300, 120);
  a.g.up(1, 300, 120);
  assert.deepEqual(a.kinds(), ['pointermove', 'pointerdown:0', 'pointermove', 'pointermove', 'pointerup:0']);
  a.fire(); // o temporizador do "segurar" foi cancelado ao arrastar
  assert.equal(a.sent.length, 5);

  const b = setup();
  b.g.down(1, 400, 400);
  b.fire();
  b.g.up(1, 400, 400);
  assert.deepEqual(b.kinds(), ['pointermove', 'pointerdown:2', 'pointerup:2']);
});

test('toque: dois dedos rolam a tela (sem clicar)', () => {
  const { g, sent } = setup();
  g.down(1, 100, 500);
  g.down(2, 200, 500);
  g.move(1, 100, 430);
  g.move(2, 200, 430); // média subiu 70 px → rolar para baixo
  g.up(1, 100, 430);
  g.up(2, 200, 430);
  assert.ok(sent.length >= 2);
  assert.ok(sent.every((m) => m.kind === 'wheel' && m.deltaY === 100));
  // Cada evento é aceito pela validação do protocolo.
  for (const m of sent) assert.equal(validateDataMessage({ type: 'input', ...m }).ok, true);
});

test('teclado do celular: texto vira teclas aceitas e reproduzidas pelo computador', () => {
  const keys = textToKeys('Olá, 2!\n');
  for (const k of keys) assert.equal(validateDataMessage({ type: 'input', ...k }).ok, true);
  const plans = keys.map((k) => planKey(validateDataMessage({ type: 'input', ...k }).value));
  assert.deepEqual(plans.slice(0, 3), [{ type: 'text', text: 'O' }, { type: 'text', text: 'l' }, { type: 'text', text: 'á' }]);
  assert.equal(plans[4].type, 'tap'); // espaço
  assert.equal(plans.at(-1).type, 'tap'); // Enter
});
