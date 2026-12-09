# Roadmap do Ponte

Situação real de cada parte. Legenda:
✅ implementado e coberto por testes · 🟡 parcial · ⏳ planejado (não implementado) · ⛔ depende de algo externo

Diagnóstico que originou este plano: [docs/DIAGNOSTICO.md](docs/DIAGNOSTICO.md).

## Já existia (0.3.1)

| Recurso | Situação |
|---|---|
| Suporte assistido por convite (tela, chat, arquivos, gravação) via WebRTC ponta a ponta | ✅ |
| Controle remoto com consentimento e aviso sempre visível (app de computador) | ✅ |
| Acesso sem supervisão por senha fixa (app de computador) | ✅ |
| Rede local sem servidor, atualização automática, implantação Oracle/Render | ✅ |

## Plataforma de gerenciamento (branch atual, ainda não lançada)

### Servidor
| Recurso | Situação | Onde |
|---|---|---|
| Banco SQLite (`node:sqlite`) com migrações versionadas e reversíveis | ✅ | `server/db.js`, `server/migrations.js` |
| Contas (scrypt, política de senha), login, sessões por cookie `HttpOnly`/`SameSite=Strict`, revogação | ✅ | `server/platform.js`, `server/api.js` |
| Cadastro: primeiro usuário vira dono; depois fechado (configurável) | ✅ | `REGISTRATION` |
| Proteção CSRF (origem + JSON), limites de taxa por IP/conta, corpo máx. 16 KB | ✅ | `server/api.js` |
| Vínculo de computador por código de uso único (10 min) + prova de chave Ed25519 | ✅ | `server/agent-hub.js` |
| Isolamento por usuário (computador de outra conta → 404) | ✅ | testes de integração |
| Comandos de energia com ciclo de vida (enviado → recebido → executado → confirmado/falhou/expirou) | ✅ | `shared/power.js` |
| Chave de idempotência, confirmação obrigatória para ações destrutivas, sem fila para offline | ✅ | |
| Wake-on-LAN via outro computador da mesma rede (relay) | ✅ | |
| Telemetria (CPU, memória, disco, tempo ligado; temperatura quando disponível) | 🟡 temperaturas aparecem como "indisponível" (sem sensor portátil) |
| Uso de rede na telemetria | ⏳ | |
| Eventos/histórico com retenção (90 dias) | ✅ | |
| Atualizações ao vivo (`/live`, WebSocket com cookie) | ✅ | `server/live.js` |

### Agente no app de computador
| Recurso | Situação |
|---|---|
| Vincular/desvincular em Ajustes › Painel Ponte (chave guardada no cofre do sistema) | ✅ |
| Cada ação liberada localmente, tudo desligado por padrão | ✅ |
| Desligar/reiniciar com atraso mínimo local e opção de cancelar | ✅ |
| Suspender, bloquear tela | ✅ (Windows/Linux/macOS, comandos fixos) |
| Telemetria opcional e relay de Wake-on-LAN opcional | ✅ |
| Ícone na área de notificação enquanto vinculado | ✅ |

### Painel (PWA em `/console/`)
| Recurso | Situação |
|---|---|
| Instalável (manifesto, ícones, service worker só para a interface) | ✅ |
| Login/cadastro, Início, Dispositivos, detalhes, renomear, remover, Wake-on-LAN | ✅ |
| Comandos com progresso real e confirmação | ✅ |
| Histórico, Perfil (sessões ativas, trocar senha) | ✅ |
| Navegação celular (abas) e computador (barra lateral), modo de movimento reduzido | ✅ |
| **Acesso remoto pelo celular** sem convite: aparelho autorizado no próprio PC (código na tela dele), chave não exportável no navegador, revogável | ✅ (`npm run test:remote`) |
| Controle pelo toque (tocar, arrastar, segurar = clique direito, dois dedos = rolar) e teclado do celular | ✅ |
| Tela da sessão otimizada para celular (paisagem, zoom com pinça, barra de atalhos de teclado) | ⏳ hoje: tela da sessão responsiva + "Tela cheia" |
| Vínculo por QR code | ⏳ (hoje: código de 8 caracteres) |
| **Automações**: desligar, reiniciar, suspender, bloquear ou ligar em horário fixo (dias da semana, fuso da pessoa, horário de verão), com confirmação para ações destrutivas, pausar/editar/apagar e resultado da última execução | ✅ (migração v2) |
| Automações por condição (ex.: avisar quando o PC ficar offline) | ⏳ |
| Notificações push (Web Push com consentimento) | ⏳ hoje só avisos dentro do app |
| Alexa | ⏳ apenas planejada; nada simulado |

## Próximas prioridades

1. **Web Push** com chaves VAPID e consentimento por dispositivo (avisos de automação executada,
   pulada ou recusada fora do app).
2. Automações por condição (computador offline há X minutos) usando o Web Push.
3. Sessão remota no celular: modo paisagem, zoom com pinça e atalhos (Ctrl, Alt, Tab, Esc).
4. Vínculo por QR code, uso de rede na telemetria, histórico de sessões remotas.
5. Documento de arquitetura para Alexa (vinculação OAuth de conta, escopos restritos).

## Bloqueios externos

- Hospedagem com disco persistente para o banco (Oracle com volume, ou Render pago com disco).
  O plano gratuito do Render apaga o banco a cada reinício.
- Assinatura digital dos instaladores (certificados pagos).
