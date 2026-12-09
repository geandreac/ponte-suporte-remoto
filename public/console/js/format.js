// Textos e formatação do painel.

export const STATE = {
  online: { label: 'Online', tone: 'success' },
  offline: { label: 'Offline', tone: 'neutral' },
  sleeping: { label: 'Suspenso', tone: 'accent' },
  starting: { label: 'Inicializando', tone: 'warning', pulse: true },
  shutting_down: { label: 'Desligando', tone: 'warning', pulse: true },
  restarting: { label: 'Reiniciando', tone: 'warning', pulse: true },
  reconnecting: { label: 'Reconectando', tone: 'warning', pulse: true },
  unknown: { label: 'Desconhecido', tone: 'neutral' },
  error: { label: 'Erro de comunicação', tone: 'danger' },
};

export const ACTION = {
  wake: { label: 'Ligar', icon: 'i-sun', verb: 'ligar' },
  shutdown: { label: 'Desligar', icon: 'i-power', verb: 'desligar', tone: 'danger' },
  restart: { label: 'Reiniciar', icon: 'i-restart', verb: 'reiniciar', tone: 'danger' },
  sleep: { label: 'Suspender', icon: 'i-moon', verb: 'suspender' },
  lock: { label: 'Bloquear', icon: 'i-lock', verb: 'bloquear a tela' },
  cancel_shutdown: { label: 'Cancelar desligamento', icon: 'i-x', verb: 'cancelar o desligamento' },
};

export const COMMAND_STATUS = {
  pending: 'Criado',
  sent: 'Enviado',
  received: 'Recebido pelo computador',
  executed: 'Executado — aguardando confirmação',
  confirmed: 'Confirmado',
  failed: 'Falhou',
  rejected: 'Recusado',
  expired: 'Sem resposta do computador',
};

export const COMMAND_ERROR = {
  device_offline: 'O computador está offline. Comandos não ficam guardados para depois.',
  not_permitted_on_device: 'Este comando não foi liberado no próprio computador (Ponte › Ajustes › Painel Ponte).',
  not_permitted: 'O computador recusou: o comando não está liberado nos Ajustes dele.',
  wol_not_configured: 'Configure o Wake-on-LAN deste computador (endereço MAC) antes.',
  no_relay: 'Nenhum outro computador seu, ligado e na mesma rede, pode enviar o sinal. Veja "Como ligar à distância".',
  already_online: 'O computador já está ligado.',
  no_ack: 'O computador não confirmou o recebimento a tempo.',
  not_confirmed: 'O comando foi executado, mas o estado esperado não se confirmou (o pedido pode ter sido cancelado no computador).',
  exec_failed: 'O sistema do computador não conseguiu executar o comando.',
  send_failed: 'O computador de apoio não conseguiu enviar o sinal na rede.',
  unsupported: 'Este sistema não oferece esse comando.',
};

export const API_ERROR = {
  network: 'Sem conexão com o servidor.',
  unauthorized: 'Sua sessão expirou. Entre de novo.',
  invalid_login: 'E-mail ou senha incorretos.',
  rate_limited: 'Muitas tentativas. Aguarde um pouco e tente de novo.',
  email_taken: 'Já existe uma conta com esse e-mail.',
  invalid_email: 'Informe um e-mail válido.',
  invalid_name: 'Informe um nome.',
  weak_password: 'A senha não atende aos requisitos.',
  registration_closed: 'Este servidor não aceita novos cadastros.',
  invalid_mac: 'Endereço MAC inválido. Exemplo: 3C-52-82-1A-2B-3C.',
  invalid_broadcast: 'Use 255.255.255.255 ou o broadcast da sua rede privada (ex.: 192.168.0.255).',
  too_many_codes: 'Há códigos demais ativos. Aguarde alguns minutos.',
  not_found: 'Não encontrado (talvez já tenha sido removido).',
  confirmation_required: 'Confirme a ação para continuar.',
  device_offline: 'O computador está offline.',
  remote_unavailable: 'Ative "Acessar computador sem supervisão" nos Ajustes do Ponte nesse computador.',
  request_closed: 'O pedido já foi encerrado. Comece de novo.',
  request_not_ready: 'Aguarde o código aparecer na tela do computador.',
  too_many_automations: 'Limite de 20 automações por conta. Apague uma para criar outra.',
  invalid_time: 'Escolha um horário válido.',
  invalid_days: 'Escolha pelo menos um dia da semana.',
  invalid_action: 'Escolha uma ação da lista.',
  invalid_timezone: 'Fuso horário não reconhecido por este navegador.',
  invalid_device: 'Escolha um computador.',
};

// Situação do pedido para autorizar este celular (mensagens para quem está com o celular).
// Resultado da última execução de uma automação.
export function automationResult(a) {
  if (!a.lastResult) return null;
  if (a.lastResult === 'sent') return { text: `Última: enviada ${relative(a.lastRunAt)}`, tone: 'success' };
  if (a.lastResult === 'missed') return { text: 'Última: pulada (o servidor estava fora do ar no horário)', tone: 'warning' };
  const code = a.lastResult.replace(/^rejected:/, '');
  return { text: `Última: não executada. ${COMMAND_ERROR[code] ?? API_ERROR[code] ?? ''}`.trim(), tone: 'danger' };
}

export const REMOTE_AUTH = {
  pending: 'Pedido enviado. Aguarde o código aparecer na tela do computador…',
  showing: 'Digite o código que apareceu na tela do computador.',
  verifying: 'Conferindo no computador…',
  approved: 'Este aparelho está autorizado.',
  wrong_code: 'Código incorreto. Por segurança, o pedido foi cancelado: comece de novo.',
  cancelled: 'O pedido foi cancelado.',
  busy: 'O computador está em uma sessão agora. Termine a sessão e tente de novo.',
  unavailable: 'O acesso sem supervisão está desligado nesse computador.',
  expired: 'O pedido expirou. Comece de novo.',
  failed: 'Não foi possível autorizar. Tente de novo.',
};

export const EVENT = {
  account_created: ['Conta criada', 'i-user', 'success'],
  login: ['Entrada na conta', 'i-shield'],
  login_failed: ['Tentativa de entrada com senha errada', 'i-alert', 'warning'],
  password_changed: ['Senha da conta alterada', 'i-shield'],
  session_revoked: ['Navegador desconectado da conta', 'i-logout'],
  device_paired: ['Computador vinculado', 'i-link', 'success'],
  device_removed: ['Computador removido', 'i-trash', 'warning'],
  device_unpaired_locally: ['Computador desvinculado no próprio PC', 'i-trash', 'warning'],
  device_updated: ['Configuração do computador alterada', 'i-edit'],
  device_online: ['Ficou online', 'i-check', 'success'],
  remote_key_authorized: ['Celular autorizado para acesso remoto', 'i-shield', 'success'],
  remote_key_rejected: ['Código errado ao autorizar celular', 'i-alert', 'warning'],
  device_offline: ['Ficou offline', 'i-offline'],
  device_sleeping: ['Entrou em suspensão', 'i-moon'],
  automation_created: ['Automação criada', 'i-zap'],
  automation_updated: ['Automação alterada', 'i-zap'],
  automation_deleted: ['Automação apagada', 'i-trash'],
  automation_run: ['Automação executada', 'i-zap', 'success'],
  automation_missed: ['Automação pulada (servidor fora do ar no horário)', 'i-alert', 'warning'],
  command_confirmed: ['Comando confirmado', 'i-check', 'success'],
  command_failed: ['Comando falhou', 'i-alert', 'danger'],
  command_rejected: ['Comando recusado', 'i-alert', 'danger'],
  command_expired: ['Comando sem resposta', 'i-alert', 'warning'],
};

export function eventText(e, deviceName) {
  let [label, icon, tone] = EVENT[e.type] ?? [e.type, 'i-info'];
  const parts = [];
  // Automação que virou comando recusado (PC offline, ação não liberada…): mostra como falha.
  const refused = e.type === 'automation_run' && String(e.detail?.result ?? '').startsWith('rejected:');
  if (refused) [label, icon, tone] = ['Automação não executada', 'i-alert', 'danger'];
  if (e.detail?.action) parts.push(ACTION[e.detail.action]?.label ?? e.detail.action);
  const name = e.detail?.name ?? deviceName(e.deviceId);
  if (name) parts.push(name);
  const error = e.detail?.error ?? (refused ? e.detail.result.slice('rejected:'.length) : null);
  if (error) parts.push(COMMAND_ERROR[error] ?? error);
  return { label, icon, tone, sub: parts.join(' · ') };
}

const rtf = new Intl.RelativeTimeFormat('pt-BR', { numeric: 'auto' });
export function relative(ts, now = Date.now()) {
  if (!ts) return 'nunca';
  const s = Math.round((ts - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return 'agora';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86_400) return rtf.format(Math.round(s / 3600), 'hour');
  return rtf.format(Math.round(s / 86_400), 'day');
}

export const dateTime = (ts) => new Date(ts).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
export const time = (ts) => new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
export const day = (ts) => new Date(ts).toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' });

export function bytes(n) {
  if (n === null || n === undefined) return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const rounded = v >= 100 || i === 0 ? Math.round(v) : Math.round(v * 10) / 10;
  return `${String(rounded).replace('.', ',')} ${units[i]}`;
}

export function duration(sec) {
  if (sec === null || sec === undefined) return null;
  const d = Math.floor(sec / 86_400);
  const h = Math.floor((sec % 86_400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  return `${m} min`;
}

export function greeting(date = new Date()) {
  const h = date.getHours();
  if (h < 5) return 'Boa noite';
  if (h < 12) return 'Bom dia';
  if (h < 18) return 'Boa tarde';
  return 'Boa noite';
}

export const formatId = (id) => String(id ?? '').replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3');
