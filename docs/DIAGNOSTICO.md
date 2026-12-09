# Diagnóstico técnico — evolução para plataforma de gerenciamento

Auditoria feita sobre a versão 0.3.1 (branch `main`, commit `9764fa9`), antes de qualquer
alteração. Linha de base: `npm run check` OK e **99/99** testes unitários/integração passando.

## 1. O que o Ponte é hoje

Um app de **suporte remoto assistido** com três peças:

| Peça | Onde | Papel |
|---|---|---|
| Servidor de sinalização | `server/` (Node + `ws`, sem framework) | Convite, consentimento, pareamento WebRTC, presença de computadores sem supervisão. **Estado só em memória**; nenhum banco. |
| Interface web | `public/` (HTML + ES modules, sem build) | Receber/Prestar suporte, sessão (tela, chat, arquivos, gravação, controle), histórico local, Ajustes. |
| App de computador | `desktop/` (Electron 45) | Mesma interface via `ponte://app`, servidor embutido, rede local (UDP+TLS com pinning), injeção de teclado/mouse num processo separado, acesso sem supervisão, bandeja, autoatualização. |

Regras puras e compartilhadas ficam em `shared/` (protocolo, permissões, identidade de
dispositivo, política de senha), usadas pelos dois lados.

## 2. Funcionalidades em relação à visão do produto

### Implementadas (e testadas)
- Compartilhamento de tela, controle de teclado/mouse, chat, arquivos, gravação com consentimento,
  código de verificação, reconexão, permissões individuais revogáveis.
- Acesso sem supervisão (senha por computador, scrypt + `safeStorage`, desafio-resposta amarrado
  ao DTLS, bloqueios, dispositivos autorizados, log de segurança local).
- Identidade criptográfica de computador (Ed25519, ID derivado da chave) com prova de posse.
- Presença do computador no servidor com reconexão (backoff) e keepalive.
- Ícone na bandeja, início com o sistema (opcional, visível), notificações do sistema.
- Atualização automática (SHA-512 da Release).
- Rate limiting por IP, validação estrita de mensagens, CSP sem `unsafe-inline`, log de
  auditoria com `redact`.

### Parcialmente implementadas
- **Execução em segundo plano / bandeja**: existe, mas só quando o acesso sem supervisão está ativo.
- **Histórico**: existe, mas é local ao navegador (`localStorage`), só de sessões de suporte.
- **Responsivo para celular**: a interface atual funciona em 390 px, mas não é PWA (sem manifesto,
  sem service worker, sem instalação).
- **Dispositivos autorizados**: existem no cofre local do PC (sem supervisão), não por conta.

### Ausentes
- **Contas de usuário** e qualquer autenticação de quem opera (hoje não há usuário: o servidor
  só conhece convites e computadores anônimos).
- **Persistência** (banco), migrações e política de retenção.
- Vínculo **computador ↔ conta** (pareamento por código), lista de computadores do usuário.
- **Comandos de energia** (desligar, reiniciar, suspender), ciclo de vida de comandos, idempotência.
- **Wake-on-LAN**.
- **Telemetria** (CPU, RAM, disco, tempo ligado).
- Painel (dashboard), PWA, automações, notificações push, integração com Alexa.

## 3. Componentes reutilizáveis

| Componente | Reuso planejado |
|---|---|
| `shared/device-identity.js` + `server/device-identity.js` | Identidade do **agente**: mesma técnica (Ed25519, ID de 9 dígitos), com prefixo de assinatura próprio (separação de domínio). |
| `desktop/presence.mjs` | Modelo do canal do agente (WebSocket, prova de posse, backoff, keepalive). |
| `server/rate-limiter.js`, `audit-log.js` (`redact`), `crypto-utils.js` | Limites de login/pareamento/comandos; auditoria; tokens e hashes. |
| `shared/password-policy.js` | Política de senha da conta. |
| `server/app.js` (`securityHeaders`, `resolveStaticPath`) | Servir a PWA com a mesma CSP. |
| Fluxo WebRTC inteiro (`public/js/*`) | Acesso remoto a partir do painel, sem reescrever. |

## 4. Conflitos entre a arquitetura atual e o produto desejado

1. **Sem usuário, sem banco.** Tudo que é "meus computadores" precisa de conta e persistência.
   Decisão: SQLite embutido no Node (`node:sqlite`, já disponível no Node 22 do projeto e do
   Docker) atrás de uma camada de repositório. Zero dependências novas; trocar por Postgres depois
   é uma mudança localizada.
2. **Servidor gratuito no Render tem disco efêmero.** Contas e vínculos se perderiam a cada
   reimplantação. A implantação da Oracle (`deploy/oracle/`) já usa Docker com volume: passa a ser
   a recomendada. No Render, só com disco persistente (**pago**) — fica documentado, não alterado.
3. **Acesso sem supervisão pelo celular.** A prova de senha usa scrypt N=2^17 (128 MB) no processo
   principal do Electron; num navegador de celular isso é lento e pesado. Além disso, o modelo de
   segurança atual diz que o servidor não pode, sozinho, abrir uma sessão. Solução planejada
   (próximo incremento): o navegador confiável da conta gera uma chave não exportável (WebCrypto)
   que o **próprio PC autoriza uma vez**; o PC verifica a assinatura amarrada ao DTLS. Assim o
   servidor nunca passa a ter poder de entrar nos computadores.
4. **A interface atual é a ferramenta de suporte** (também dentro do Electron e coberta por e2e).
   Reescrevê-la arriscaria regressões. Decisão: o painel nasce como uma PWA em `/console/`,
   no mesmo servidor e com os mesmos módulos `shared/`, e o suporte continua em `/`. O design
   system novo começa no painel e migra para a ferramenta de suporte depois.
5. **Comandos destrutivos vindos do servidor** contrariam o princípio de consentimento se forem
   implícitos. Decisão: o agente só aceita comandos de energia se a pessoa **ligar isso no próprio
   PC** (desligado por padrão), com lista fechada de ações e atraso visível de desligamento.

## 5. Riscos técnicos e de segurança

| Risco | Mitigação |
|---|---|
| Servidor comprometido controlando PCs | Comandos só de lista fechada; agente valida tudo; energia desligada por padrão no PC; acesso à tela continua exigindo prova que o servidor não tem. |
| Roubo de sessão web | Cookie `HttpOnly`, `SameSite=Strict`, `Secure`; token de 256 bits guardado só como hash; expiração por inatividade e absoluta; revogação. |
| CSRF | `SameSite=Strict` + exigência de `Origin` igual ao host + `Content-Type: application/json`. |
| Replay de comandos | ID único (UUID), expiração curta, idempotência por chave, agente recusa IDs já vistos. |
| Força bruta (login, código de pareamento) | Rate limit por IP e por conta; códigos de uso único com prazo de 10 min. |
| Agente usado como refletor UDP (Wake-on-LAN) | Destino do pacote só em faixas privadas/broadcast; MAC validado; ação só do dono. |
| Isolamento entre usuários | Toda consulta filtra por `user_id`; testes dedicados de acesso cruzado. |
| `node:sqlite` experimental no Node 22 | Uso de API mínima (`prepare/run/get/all/exec`), coberta por testes; isolado em `server/db.js`. |
| Wake-on-LAN não funcionar | Depende de placa, BIOS e rede; a interface explica requisitos e nunca promete. |

## 6. Estratégia recomendada

Construir primeiro a **espinha dorsal** que todo o resto usa, de ponta a ponta e testada:
banco + contas + pareamento + canal autenticado do agente + comandos com ciclo de vida +
telemetria + histórico. Sobre ela entram, em incrementos validados: a PWA (painel, dispositivos,
ações), Wake-on-LAN via agente da mesma rede, automações, notificações push, acesso remoto pelo
celular, e por fim a preparação para Alexa. Detalhes e estado real em [`ROADMAP.md`](../ROADMAP.md).
