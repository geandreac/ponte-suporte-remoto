// Ajustes do vínculo com o painel (agente de gerenciamento), no app de computador.
// A interface só mostra e pede; quem valida e guarda é o processo principal (desktop/agent.mjs).

import { formatSessionId } from '../../shared/protocol.js';
import { $, confirmDialog, setBusy, toast } from './ui.js';

const ERRORS = {
  session_active: 'Termine as sessões em andamento antes de mudar isso (ninguém pode alterar o vínculo controlando o computador).',
  no_server: 'Configure antes o "Servidor da organização" (o mesmo endereço do painel) e salve.',
  invalid_code: 'Código inválido ou expirado. Gere um novo no painel (Dispositivos › Adicionar computador).',
  device_owned: 'Este computador já está vinculado a outra conta.',
  already_paired: 'Este computador já está vinculado.',
  rate_limited: 'Muitas tentativas. Aguarde um minuto e tente de novo.',
  timeout: 'O servidor não respondeu. Verifique a conexão e tente de novo.',
  connection_failed: 'Não foi possível conectar ao servidor.',
};

const STATE_TEXT = {
  online: 'Conectado ao painel',
  connecting: 'Conectando…',
  offline: 'Sem conexão com o servidor (tenta de novo sozinho)',
  error: 'O servidor recusou a identidade deste computador',
};

export function setupAgentSettings(desktop) {
  if (!desktop?.agentStatus) return;
  let pending = false;
  const switches = [...document.querySelectorAll('#agent-settings [data-actions]')];

  function render(s) {
    if (!s) return;
    const on = s.paired;
    $('agent-off').hidden = on;
    $('agent-on').hidden = !on;
    $('agent-off-hint').textContent = s.remoteConfigured
      ? 'Vincule este computador à sua conta no painel para ver o estado dele e, se você permitir aqui, desligar, reiniciar, suspender ou bloquear à distância.'
      : 'Para vincular, configure antes o "Servidor da organização" acima (o mesmo endereço do painel).';
    $('btn-agent-pair').disabled = !s.remoteConfigured;
    $('agent-code').disabled = !s.remoteConfigured;
    if (!on) return;
    $('agent-device-id').textContent = formatSessionId(s.deviceId);
    $('agent-state').textContent = STATE_TEXT[s.status] ?? 'Sem conexão';
    if (pending) return;
    for (const sw of switches) sw.checked = sw.dataset.actions.split(',').every((a) => s.settings.allowedActions.includes(a));
    $('agent-telemetry').checked = s.settings.telemetry;
    $('agent-relay').checked = s.settings.wakeRelay;
    $('agent-delay').value = String(s.settings.shutdownDelay);
  }

  const refresh = async () => render(await desktop.agentStatus());

  async function save(patch) {
    pending = true;
    const result = await desktop.agentUpdate(patch);
    pending = false;
    if (!result?.ok) {
      toast(ERRORS[result?.error] ?? 'Não foi possível salvar.', 'error');
      return refresh();
    }
    render(result.status);
    return result;
  }

  function currentActions() {
    return switches.filter((sw) => sw.checked).flatMap((sw) => sw.dataset.actions.split(','));
  }

  for (const sw of switches) {
    sw.addEventListener('change', async () => {
      // Liberar comandos que desligam o computador: confirmação explícita, como no controle remoto.
      if (sw.checked && sw.dataset.actions.includes('shutdown')) {
        const ok = await confirmDialog(
          'Permitir desligar e reiniciar pelo painel?',
          'Quem entrar na sua conta do painel poderá desligar ou reiniciar este computador. O Windows mostra um aviso antes, e dá para cancelar. Você pode desligar esta opção a qualquer momento.',
          { confirmLabel: 'Permitir' },
        );
        if (!ok) {
          sw.checked = false;
          return;
        }
      }
      save({ allowedActions: currentActions() });
    });
  }
  $('agent-telemetry').addEventListener('change', (e) => save({ telemetry: e.target.checked }));
  $('agent-relay').addEventListener('change', (e) => save({ wakeRelay: e.target.checked }));
  $('agent-delay').addEventListener('change', (e) => save({ shutdownDelay: Number(e.target.value) }));

  $('form-agent-pair').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('btn-agent-pair');
    $('err-agent').textContent = '';
    setBusy(button, true, 'Vinculando…');
    const result = await desktop.agentPair($('agent-code').value);
    setBusy(button, false);
    if (!result?.ok) {
      $('err-agent').textContent = ERRORS[result?.error] ?? 'Não foi possível vincular.';
      $('agent-code').focus();
      return;
    }
    $('agent-code').value = '';
    render(result.status);
    toast('Computador vinculado ao painel.');
  });

  $('btn-agent-unpair').addEventListener('click', async () => {
    const ok = await confirmDialog(
      'Desvincular do painel?',
      'Este computador sai da sua conta: o painel deixa de mostrar o estado dele e não consegue mais enviar comandos.',
      { confirmLabel: 'Desvincular', destructive: true },
    );
    if (!ok) return;
    const result = await desktop.agentUnpair();
    if (!result?.ok) return toast(ERRORS[result?.error] ?? 'Não foi possível desvincular.', 'error');
    render(result.status);
    toast('Computador desvinculado.');
  });

  desktop.onAgentChanged(render);
  refresh();
}
