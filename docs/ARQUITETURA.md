# Arquitetura e segurança

## Visão geral

```
 Anfitrião (navegador)                Servidor de sinalização               Técnico (navegador)
 ┌──────────────────┐   WSS: convite,   ┌─────────────────────┐   WSS    ┌──────────────────┐
 │ HostController   │◄─ aprovação, ────►│ SessionStore        │◄────────►│ ViewerController │
 │  getDisplayMedia │   SDP/ICE         │ RateLimiter, Audit  │          │  vídeo, gravação │
 └────────┬─────────┘                   └─────────────────────┘          └────────┬─────────┘
          │        WebRTC (DTLS-SRTP + SCTP): vídeo, chat, arquivos — ponta a ponta│
          └──────────────────── direto ou via TURN (ainda cifrado) ────────────────┘
```

- O servidor **nunca vê** tela, chat ou arquivos. Ele só pareia os dois lados e repassa SDP/ICE
  depois da aprovação.
- **Quem compartilha é a autoridade das permissões.** Como os dados vão direto entre navegadores,
  o lado do anfitrião descarta toda mensagem não liberada (`authorizeIncoming`) e para de enviar
  vídeo no instante da revogação (`replaceTrack(null)`), sem esperar o servidor.
- O anfitrião sempre faz a oferta e o técnico só responde: sem colisões de negociação. O vídeo
  usa um transceiver `sendonly` criado no início, então pausar/retomar/revogar não renegocia.

## App de computador (Electron)

- A interface é a mesma da web, servida pelo protocolo próprio `ponte://app` (marcado como seguro).
  Janelas com `contextIsolation`, `sandbox` e sem Node na página; o `preload` expõe só 8 funções
  com argumentos convertidos para texto. Navegação externa, `window.open` e `<webview>` bloqueados.
- Permissões do Chromium liberadas apenas para a origem do app: captura de tela, escrita na área de
  transferência e tela cheia. Câmera, microfone etc. negados.
- Captura de tela: `setDisplayMediaRequestHandler` lista telas e janelas reais
  (`desktopCapturer`) e a pessoa escolhe no seletor do app; no macOS 15+ usa o seletor do sistema.
  Cancelar não compartilha nada.
- Modo "neste computador": servidor de sinalização embutido em `127.0.0.1` (porta aleatória).
  Modo "servidor da organização": endereço HTTPS em Ajustes, convertido para `wss://…/ws`; a CSP da
  página libera conexão só para esse endereço. O servidor aceita a origem `ponte://app`.
- Os instaladores são gerados por `electron-builder` (`npm run dist`) e pelo workflow
  `.github/workflows/release.yml` (Windows, macOS e Linux).

## Camadas

| Camada | Arquivos | Responsabilidade |
|---|---|---|
| Regras compartilhadas | `shared/permissions.js`, `protocol.js`, `session-machine.js`, `file-policy.js`, `verification.js` | Puras e testáveis; mesmas regras no servidor e no cliente |
| Servidor | `server/session-store.js` (estado, sem rede), `signaling.js` (WebSocket), `rate-limiter.js`, `audit-log.js`, `ice.js`, `app.js` | Convite, consentimento, prazos, pareamento |
| Comunicação (cliente) | `public/js/signaling-client.js`, `peer-link.js`, `file-transfer.js`, `recorder.js` | WebSocket com retomada, WebRTC, arquivos |
| Lógica de sessão | `public/js/session-controller.js` | Estados, aplicação de permissões; sem DOM |
| Interface | `public/index.html`, `css/app.css`, `js/main.js`, `ui.js`, `messages.js` | Renderização e acessibilidade |

## Fluxo de convite e consentimento

1. Anfitrião pede `host:create` → servidor gera ID (9 dígitos), código (8 caracteres sem ambíguos,
   ~40 bits) e token de anfitrião. **Só hashes SHA-256** ficam guardados.
2. Técnico envia `tech:join` com ID, código, nome e permissões pedidas. Código errado conta
   tentativa; na 5ª a sessão é destruída e o anfitrião avisado. ID inexistente/expirado responde
   igual a código errado (não permite descobrir IDs válidos). Limite por IP: 10 tentativas, +1 a cada 30 s.
3. Anfitrião vê nome (marcado como **não verificado**), permissões pedidas, aviso contra golpes e
   prazo do pedido (2 min). Só "Ver a tela" vem marcado; o resto é opt-in.
4. Ao aceitar com "Ver a tela", o navegador pede a escolha da tela **antes** de liberar a entrada.
5. Servidor invalida o código (uso único), emite token do técnico e credenciais ICE/TURN
   temporárias **apenas para participantes aprovados**.

## Prazos

| Item | Padrão | Variável |
|---|---|---|
| Convite sem uso | 10 min | `INVITE_TTL_SECONDS` |
| Pedido sem resposta | 2 min | `JOIN_REQUEST_TTL_SECONDS` |
| Reconexão (sinalização ou ICE) | 30 s | `RECONNECT_GRACE_SECONDS` |
| Duração máxima da sessão | 4 h | `MAX_SESSION_MINUTES` |
| Credencial TURN | 1 h | `TURN_TTL_SECONDS` |

## Medidas de segurança implementadas

- WSS/HTTPS (TLS direto ou proxy), HSTS quando TLS; servidor só em `127.0.0.1` por padrão.
- Checagem de `Origin` no WebSocket; `maxPayload` de 64 KB; limite de mensagens por conexão.
- Validação estrita de todas as mensagens (servidor e canal de dados); nomes sem caracteres de
  controle/direção (evita nomes que se disfarçam); permissões aceitam só `true` literal em
  propriedades próprias (teste pegou um caso de `__proto__`).
- CSP sem `unsafe-inline`, `frame-ancestors 'none'`, `Permissions-Policy` limitando câmera,
  microfone e captura; toda entrada externa vai para o DOM via `textContent`.
- Comparação de hashes em tempo constante; tokens de 256 bits.
- Log de auditoria em JSON por linha que mascara chaves sensíveis (`secret`, `token`, `sdp`,
  `candidate`, `text`, `data`…) — coberto por teste.
- Código de verificação de 8 dígitos derivado das impressões digitais DTLS dos dois lados: se
  os dois veem o mesmo número, não há intermediário na sinalização. É uma checagem leve, não um
  protocolo formal de SAS com compromisso (ZRTP).
- Arquivos: lista de tipos, 25 MB, MIME coerente, assinatura do conteúdo, SHA-256, aceite
  explícito, blocos fora de transferência aceita descartados, revalidação no lado que recebe.

## Rede local (modo padrão do app)

1. Ao gerar o convite, o app abre (só enquanto houver convite/sessão dele) um servidor de
   sinalização **TLS** em `0.0.0.0` com certificado próprio (gerado no 1º uso, chave `0600`) e um
   respondedor **UDP 47800**.
2. Quem presta suporte envia em broadcast (ou direto a um endereço) `{id, nonce}`. O código **não
   trafega**.
3. Só o computador com aquele convite responde `{porta, impressão digital do certificado, mac}`,
   onde `mac = HMAC-SHA256(scrypt(código, id), id|nonce|porta|impressão)`. Quem pede verifica com
   o código que tem: resposta forjada (sem o código) é descartada; o nonce impede reaproveitar
   respostas; o scrypt (N=2^15) torna inviável descobrir o código escutando a rede no prazo do convite.
4. A conexão `wss://` é aceita só se o certificado for exatamente o anunciado (pinning via
   `setCertificateVerifyProc`). Depois disso, o fluxo é o mesmo: pedido, aprovação, WebRTC.
5. Após o convite ser usado, o computador deixa de responder buscas; ao fim da sessão, fecha as portas.

## Controle remoto

- **Onde:** só no app de computador, via `@jitsi/robotjs` (N-API, binários prontos para Windows,
  macOS e Linux X11). Na web e no Wayland, a capacidade `inputInjection` é falsa e a permissão
  aparece como indisponível.
- **Quando fica ativo:** permissão `control` concedida **e** tela inteira compartilhada (não janela:
  sem mapeamento seguro de coordenadas) **e** compartilhamento não pausado **e** sessão conectada.
  O anfitrião avisa o técnico (`share-state.controlActive`), que só então envia eventos.
- **Consentimento:** desligado por padrão; ligar durante a sessão abre confirmação explícita.
- **Visibilidade e revogação:** aviso vermelho compacto sempre por cima de tudo ("X controlando ·
  Parar"), no canto inferior direito e arrastável. Pode ser minimizado: vira um botão na barra de
  tarefas com selo vermelho ("Controle remoto ativo"), que some quando o controle termina. Atalho
  global `Ctrl/⌘+Alt+Shift+X`. Revogar desliga a injeção imediatamente e solta botões presos.
- **Processo separado:** a injeção roda num `utilityProcess` (`desktop/input-worker.mjs`) e recebe
  os eventos por um `MessagePort` direto da janela, sem passar pela linha principal do app. No
  Windows, um clique remoto na barra de título de uma janela do próprio Ponte prende a linha
  principal num laço modal até o botão ser solto; com a injeção nessa linha, o "soltar" nunca
  chegava e o app travava (0.2.0/0.2.1). A linha principal só liga/desliga e define a tela-alvo.
  Botão pressionado por 15 s sem comandos é solto automaticamente.
- **Validação em camadas:** técnico → protocolo (`validateDataMessage`) → anfitrião (permissão e
  estado) → processo principal (valida de novo, só aceita eventos da janela dona do controle).
- **Teclado:** texto é digitado pelo caractere (funciona com ABNT2/AltGr); atalhos (Ctrl+C,
  Alt+Tab, setas, F1–F12) usam a tecla física com modificadores. Ctrl+Alt+Del não pode ser
  injetado (proteção do Windows).
- **Mouse:** coordenadas 0–1 da imagem (descontando faixas pretas) → pixels da tela compartilhada,
  com conversão de pontos lógicos para físicos em telas com escala (Windows/Linux).

## Atualização automática

`electron-updater` com o provedor GitHub: o app lê `latest*.yml` da última Release (publicada pelo
workflow junto com os instaladores), baixa e confere o **SHA-512**. Windows (NSIS) e AppImage
instalam ao fechar ou pelo botão "Reiniciar e atualizar" (bloqueado durante sessões). macOS (sem
assinatura), Windows portátil e .deb só avisam e abrem a página da Release. Pode ser desligada em
Ajustes. Limitação: sem assinatura de código, a confiança se apoia na Release do GitHub (HTTPS +
SHA-512); quem controlar a conta do repositório consegue publicar uma atualização.

## Acesso sem supervisão

Implementado no app de computador (0.3.0):
- `desktop/unattended.mjs`: cofre (scrypt + salt, cofre do sistema), desafio-resposta, bloqueios,
  dispositivos autorizados, log de segurança.
- `desktop/presence.mjs`: mantém o computador registrado (chave Ed25519; ID derivado da chave) no
  servidor embutido (rede local) e no servidor da internet.
- `server/signaling.js`: `device:register` (prova de posse da chave) e `unattended:connect` (sessão
  criada sem permissões; a senha nunca chega ao servidor).
- Sessão: o computador envia `auth-challenge`, o técnico responde `auth-response` com HMAC amarrado
  às impressões digitais DTLS; só então há captura (sem seletor) e permissões.

Requisitos e protocolo: [ACESSO-SEM-SUPERVISAO.md](ACESSO-SEM-SUPERVISAO.md). Implantação e
validação: [MIGRACAO-ORACLE.md](MIGRACAO-ORACLE.md).

## Painel Ponte (plataforma de gerenciamento)

Em desenvolvimento ([ROADMAP.md](../ROADMAP.md)). Três partes:

```
Celular (PWA /console/) ──HTTPS /api + WSS /live──► Servidor ◄──WSS /ws (agent:*)── App de computador (agente)
                                                     │ SQLite
```

**Dados** (`server/migrations.js`, reversível): versão 1 com `users`, `web_sessions`, `devices`,
`pairing_codes`, `commands`, `events`, `server_secrets`; versão 2 com `automations`.

**Autenticação do painel**: senha com scrypt (`scrypt$1$N$r$p$salt$hash`, N = 2^15) e comparação em
tempo constante (hash fictício quando a conta não existe). Sessão em cookie `HttpOnly`,
`SameSite=Strict`, `Secure` com prefixo `__Host-` quando há HTTPS; o banco guarda só o SHA-256 do
token. Expira por inatividade (7 dias) e prazo absoluto (30 dias); pode ser revogada em Perfil.
Toda mutação exige `Origin` permitido e `Content-Type: application/json` (proteção CSRF).
Limites de taxa por IP, por conta e por usuário.

**Vínculo do computador**: o painel gera um código de uso único (10 min, até 5 ativos). O app cria
uma chave Ed25519 nova, assina o código com prefixo de domínio (`ponte-agent-pair-v1`) e o servidor
registra a chave pública. Reconexões usam desafio assinado (`ponte-agent-auth-v1`). A chave fica no
cofre do sistema (`safeStorage`).

**Comandos de energia** (`shared/power.js`): lista fechada (`shutdown`, `restart`, `sleep`, `lock`,
`cancel_shutdown`, `wake`), nunca comandos livres. Ciclo: `pending → sent → received → executed →
confirmed`, ou `failed`/`rejected`/`expired`. "Confirmado" só quando há evidência (o computador caiu
depois de desligar; voltou depois de reiniciar ou acordar). Ações destrutivas exigem `confirm: true`;
cada pedido tem chave de idempotência; computador desligado não recebe fila de comandos.
No computador, cada ação precisa ser liberada em Ajustes (tudo desligado por padrão), o atraso de
desligamento nunca é menor que o mínimo local e IDs repetidos são ignorados.

**Wake-on-LAN**: o servidor não envia pacotes para a internet. Ele escolhe outro computador da
mesma conta na mesma rede (dica de rede = HMAC do IP público com chave secreta do servidor) que
tenha o relay ligado; esse computador envia o pacote mágico para broadcast local (255.255.255.255
ou faixa privada).

**API** (`server/api.js`): `/api/auth/*`, `/api/me`, `/api/sessions`, `/api/pairing-codes`,
`/api/devices/:id` (GET/PATCH/DELETE), `/api/devices/:id/commands`, `/api/commands/:id`,
`/api/events`, `/api/automations`. Respostas de erro com código curto (`device_offline`, `confirmation_required`…).

**Automações** (`shared/automation.js`, `server/automations.js`): ação da mesma lista fechada,
horário `HH:MM`, dias da semana (bitmask) e fuso IANA da pessoa; a próxima execução é calculada com
`Intl` (hora inexistente no horário de verão vai para logo depois; hora repetida roda uma vez). Um
agendador no servidor (a cada 20 s) reserva cada execução com `UPDATE` condicional e cria um
**comando comum** (`source = 'automation'`, chave de idempotência `automação + horário`), então
valem as mesmas travas: ação liberada no PC, aviso de 2 minutos antes de desligar/reiniciar,
computador offline recusa na hora (sem fila). Execução atrasada mais de 10 minutos (servidor fora do
ar) é pulada e registrada, nunca feita depois. Criar ou trocar para ação destrutiva exige
`confirm: true`; até 20 por conta; remover o computador apaga as automações dele. Rotas:
`GET|POST /api/automations`, `PATCH|DELETE /api/automations/:id`; tempo real `automation` e
`automation-removed`; histórico `automation_created|updated|deleted|run|missed`.

**PWA**: o service worker guarda só a interface; nunca `/api` nem `/live`. Atualização só quando a
pessoa aceita.

**Acesso remoto pelo celular** (`shared/remote-key.js`, `public/js/remote-keys.js`): o celular usa a
sessão sem supervisão já existente, provando a posse de uma chave ECDSA autorizada no próprio PC
(código mostrado só na tela dele). Rotas: `POST /api/devices/:id/remote-auth`,
`GET|DELETE /api/remote-auth/:id`, `POST /api/remote-auth/:id/complete`; mensagens do agente
`agent:remote-auth` / `agent:remote-auth-update`. O servidor não guarda nada disso. Detalhes em
[ACESSO-SEM-SUPERVISAO.md](ACESSO-SEM-SUPERVISAO.md#pelo-celular-painel-ponte).

## Próximos passos recomendados

1. Usar as contas do painel para identificar técnicos (identidade verificada na aprovação), com
   passkeys como próximo passo.
2. TURN próprio (coturn) com `use-auth-secret` — já suportado pelo servidor.
3. Persistência compartilhada (Redis) para múltiplas instâncias e reinícios sem derrubar sessões.
4. Acesso não assistido (com as salvaguardas acima).
5. Assinatura digital dos instaladores (Apple Developer ID + notarização; certificado Authenticode).
6. Revisão jurídica (LGPD), política de retenção do log de auditoria e teste de intrusão.
