// Captura de mouse e teclado sobre a tela remota (lado de quem presta suporte).
// Converte a posição do ponteiro para coordenadas 0–1 da imagem real, descontando as
// faixas pretas de "object-fit: contain". O teclado só é enviado com a tela em foco.
//
// Toque (celular): tocar = clique; arrastar = arrastar com o botão esquerdo; segurar = clique
// direito; dois dedos = rolar. O teclado do celular é tratado por startSoftKeyboard().

// Retângulo onde a imagem aparece dentro do elemento de vídeo.
export function contentRect(box, videoWidth, videoHeight) {
  if (!videoWidth || !videoHeight || !box.width || !box.height) return null;
  const scale = Math.min(box.width / videoWidth, box.height / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

// Ponto da página -> coordenadas normalizadas. Fora da imagem: null (ou limitado, com `clamp`).
export function normalizePoint(rect, clientX, clientY, { clamp = false } = {}) {
  if (!rect) return null;
  let x = (clientX - rect.left) / rect.width;
  let y = (clientY - rect.top) / rect.height;
  const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
  if (!inside && !clamp) return null;
  x = Math.min(Math.max(x, 0), 1);
  y = Math.min(Math.max(y, 0), 1);
  return { x, y };
}

const flags = (e) => ({ alt: e.altKey, ctrl: e.ctrlKey, shift: e.shiftKey, meta: e.metaKey });

// `send(msg)` envia o evento; devolve um objeto com stop().
export const TOUCH = Object.freeze({ slopPx: 10, longPressMs: 550, wheelStepPx: 30 });

// Interpreta gestos de toque e devolve eventos de mouse. `point(x, y)` converte para 0–1.
export function createTouchGestures({ send, point, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const touches = new Map(); // pointerId -> { x, y }
  let single = null; // { id, start: {x,y}, startP, dragging, done, timer }
  let scroll = null; // { y, acc, p }

  const avgY = () => [...touches.values()].reduce((sum, t) => sum + t.y, 0) / touches.size;
  const click = (p, button) => {
    send({ kind: 'pointermove', ...p });
    send({ kind: 'pointerdown', button, ...p });
    send({ kind: 'pointerup', button, ...p });
  };

  function cancelSingle() {
    if (!single) return;
    clearTimer(single.timer);
    if (single.dragging && !single.done) send({ kind: 'pointerup', button: 0, ...(point(single.last.x, single.last.y, true) ?? single.startP) });
    single = null;
  }

  return {
    down(id, x, y) {
      touches.set(id, { x, y });
      if (touches.size === 2) {
        // Segundo dedo: vira rolagem (desfaz o gesto de um dedo).
        cancelSingle();
        const [a] = touches.values();
        scroll = { y: avgY(), acc: 0, p: point(a.x, a.y, true) };
        return;
      }
      if (touches.size > 2 || scroll) return;
      const startP = point(x, y);
      if (!startP) return;
      single = { id, start: { x, y }, last: { x, y }, startP, dragging: false, done: false };
      single.timer = setTimer(() => {
        if (!single || single.dragging) return;
        single.done = true; // segurar = clique direito
        click(single.startP, 2);
      }, TOUCH.longPressMs);
    },
    move(id, x, y) {
      if (!touches.has(id)) return;
      touches.set(id, { x, y });
      if (scroll) {
        const y2 = avgY();
        scroll.acc += scroll.y - y2; // dedos para cima = rolar para baixo
        scroll.y = y2;
        while (Math.abs(scroll.acc) >= TOUCH.wheelStepPx && scroll.p) {
          const step = Math.sign(scroll.acc) * TOUCH.wheelStepPx;
          scroll.acc -= step;
          send({ kind: 'wheel', deltaY: step > 0 ? 100 : -100, ...scroll.p });
        }
        return;
      }
      if (!single || single.id !== id || single.done) return;
      single.last = { x, y };
      if (!single.dragging) {
        if (Math.hypot(x - single.start.x, y - single.start.y) < TOUCH.slopPx) return;
        clearTimer(single.timer);
        single.dragging = true;
        send({ kind: 'pointermove', ...single.startP });
        send({ kind: 'pointerdown', button: 0, ...single.startP });
      }
      const p = point(x, y, true);
      if (p) send({ kind: 'pointermove', ...p });
    },
    up(id, x, y) {
      touches.delete(id);
      if (scroll) {
        if (touches.size === 0) scroll = null;
        return;
      }
      if (!single || single.id !== id) return;
      clearTimer(single.timer);
      if (single.dragging) send({ kind: 'pointerup', button: 0, ...(point(x, y, true) ?? single.startP) });
      else if (!single.done) click(single.startP, 0);
      single = null;
    },
    cancel(id) {
      touches.delete(id);
      if (single?.id === id) cancelSingle();
      if (touches.size === 0) scroll = null;
    },
  };
}

export function startRemoteInput({ stage, video, send }) {
  let pendingMove = null;
  let frame = 0;
  const rect = () => contentRect(video.getBoundingClientRect(), video.videoWidth, video.videoHeight);
  const touch = createTouchGestures({
    send,
    point: (x, y, clamp = false) => normalizePoint(rect(), x, y, { clamp }),
  });
  const isTouch = (e) => e.pointerType === 'touch';

  const flushMove = () => {
    frame = 0;
    if (pendingMove) send({ kind: 'pointermove', ...pendingMove });
    pendingMove = null;
  };
  const onMove = (e) => {
    if (isTouch(e)) return touch.move(e.pointerId, e.clientX, e.clientY);
    const p = normalizePoint(rect(), e.clientX, e.clientY);
    if (!p) return;
    pendingMove = { ...p, ...flags(e) };
    // No máximo um movimento por quadro de tela (~60/s).
    frame ||= requestAnimationFrame(flushMove);
  };
  const onButton = (e) => {
    if (isTouch(e)) {
      e.preventDefault();
      if (e.type === 'pointerdown') {
        stage.setPointerCapture?.(e.pointerId);
        touch.down(e.pointerId, e.clientX, e.clientY);
      } else touch.up(e.pointerId, e.clientX, e.clientY);
      return;
    }
    if (e.button > 2) return;
    const p = normalizePoint(rect(), e.clientX, e.clientY, { clamp: e.type === 'pointerup' });
    if (!p) return;
    if (e.type === 'pointerdown') {
      stage.focus({ preventScroll: true });
      stage.setPointerCapture?.(e.pointerId);
    }
    e.preventDefault();
    send({ kind: e.type, button: e.button, ...p, ...flags(e) });
  };
  const onWheel = (e) => {
    const p = normalizePoint(rect(), e.clientX, e.clientY);
    if (!p) return;
    e.preventDefault();
    const deltaY = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
    send({ kind: 'wheel', deltaY: Math.max(-10_000, Math.min(10_000, deltaY)), ...p, ...flags(e) });
  };
  const onKey = (e) => {
    if (e.isComposing) return;
    e.preventDefault();
    send({ kind: e.type, code: e.code.slice(0, 32), key: e.key.slice(0, 32), ...flags(e) });
  };
  const block = (e) => e.preventDefault();
  const onCancel = (e) => {
    if (isTouch(e)) touch.cancel(e.pointerId);
  };

  stage.tabIndex = 0;
  stage.classList.add('controlling');
  stage.addEventListener('pointermove', onMove);
  stage.addEventListener('pointerdown', onButton);
  stage.addEventListener('pointerup', onButton);
  stage.addEventListener('pointercancel', onCancel);
  stage.addEventListener('wheel', onWheel, { passive: false });
  stage.addEventListener('keydown', onKey);
  stage.addEventListener('keyup', onKey);
  stage.addEventListener('contextmenu', block);
  stage.focus({ preventScroll: true });

  return {
    stop() {
      cancelAnimationFrame(frame);
      stage.classList.remove('controlling');
      stage.removeAttribute('tabindex');
      stage.removeEventListener('pointermove', onMove);
      stage.removeEventListener('pointerdown', onButton);
      stage.removeEventListener('pointerup', onButton);
      stage.removeEventListener('pointercancel', onCancel);
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('keydown', onKey);
      stage.removeEventListener('keyup', onKey);
      stage.removeEventListener('contextmenu', block);
    },
  };
}

// Teclado do celular: um campo invisível recebe o texto digitado e cada caractere vira uma tecla.
// Um caractere "sentinela" fica sempre no campo para o apagar (Backspace) funcionar mesmo vazio.
const SENTINEL = '\u00a0';
const NAMED_KEYS = new Set(['Backspace', 'Enter', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

export function textToKeys(text) {
  return [...String(text)].map((ch) => (ch === ' '
    ? { kind: 'keydown', code: 'Space', key: ' ' }
    : ch === '\n' ? { kind: 'keydown', code: 'Enter', key: 'Enter' } : { kind: 'keydown', code: 'Unidentified', key: ch }));
}

export function startSoftKeyboard({ field, send }) {
  const reset = () => {
    field.value = SENTINEL;
    field.setSelectionRange?.(1, 1);
  };
  const named = (key) => {
    send({ kind: 'keydown', code: key, key });
    send({ kind: 'keyup', code: key, key });
  };
  const onKeyDown = (e) => {
    if (e.isComposing || !NAMED_KEYS.has(e.key)) return;
    e.preventDefault();
    named(e.key);
  };
  const onBeforeInput = (e) => {
    e.preventDefault();
    if (e.inputType === 'deleteContentBackward') named('Backspace');
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') named('Enter');
    else if (e.data) for (const k of textToKeys(e.data)) send(k);
    reset();
  };
  // Alguns teclados (composição/autocorreção) não permitem cancelar o beforeinput.
  const onInput = () => {
    const typed = field.value.replace(SENTINEL, '');
    if (typed) for (const k of textToKeys(typed)) send(k);
    reset();
  };
  reset();
  field.addEventListener('keydown', onKeyDown);
  field.addEventListener('beforeinput', onBeforeInput);
  field.addEventListener('input', onInput);
  return {
    open() {
      reset();
      field.focus({ preventScroll: true });
    },
    stop() {
      field.removeEventListener('keydown', onKeyDown);
      field.removeEventListener('beforeinput', onBeforeInput);
      field.removeEventListener('input', onInput);
      field.blur();
    },
  };
}
