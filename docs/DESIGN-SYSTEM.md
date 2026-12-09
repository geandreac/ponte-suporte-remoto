# Design system do Painel Ponte

Vale para o painel em `/console/` (PWA). A interface de suporte (`/`) segue [DESIGN.md](DESIGN.md).
Os tokens ficam no topo de `public/console/css/console.css`; os componentes, em `public/console/js/ui.js`.

## Cores (tema escuro)

| Token | Valor | Uso |
|---|---|---|
| `--bg` | `#090B0D` | Fundo |
| `--surface-1/2/3` | `#121619` / `#191F22` / `#20282B` | Cartões, listas, campos (do mais baixo ao mais alto) |
| `--accent` / `--accent-hover` | `#62D6C1` / `#7AE5D2` | Ação principal, foco, estado ativo |
| `--accent-ink` | `#062823` | Texto sobre o destaque (10:1) |
| `--text-1/2/3` | `#F5F7F7` / `#8F999D` / `#626C70` | Texto principal, secundário, terciário |
| `--success` / `--warning` / `--danger` | `#4FCF8C` / `#F0B85A` / `#FF6B6B` | Estados; sempre com ícone ou texto, nunca só cor |
| `--line` | `rgba(255,255,255,0.08)` | Separadores |

Ajustes de acessibilidade: o texto secundário passou de `#899397` para `#8F999D` e o terciário de
`#596367` para `#626C70` para atingir contraste AA nos tamanhos usados.

## Tipografia

Fonte do sistema (SF, Segoe UI Variable, Roboto). Escala: display `clamp(2rem, 5vw, 2.5rem)`,
título de página `clamp(1.625rem, 4vw, 2rem)`, seção 18 px, corpo 15 px, legenda 13 px.
Números em métricas usam algarismos tabulares.

## Espaço, forma e toque

- Espaços: 4, 8, 12, 16, 24, 32, 40, 48, 64 px (`--s-1` … `--s-9`).
- Raios: cartões 16 px, botões 11 px, campos 10 px.
- Alvos de toque de no mínimo 44 px; áreas seguras (`env(safe-area-inset-*)`) no celular.

## Movimento

Pressão 120 ms, folhas/diálogos 200 ms, troca de tela 220 ms. Com `prefers-reduced-motion`,
as animações são removidas.

## Componentes

| Componente | Função em `ui.js` | Notas |
|---|---|---|
| Botão / botão de ícone | `button`, `iconButton`, `setBusy` | Estado ocupado bloqueia clique duplo |
| Selo de estado | `statusBadge` | Ligado, desligado, suspenso, iniciando, desligando… |
| Métricas | `metrics`, `progress` | Sensor ausente aparece como "indisponível" |
| Progresso de comando | `commandProgress` | Etapas reais vindas do servidor |
| Folha / confirmação | `openSheet`, `confirmDialog` | `<dialog>` nativo; ações destrutivas em vermelho |
| Aviso | `toast` | No máximo 2, sem repetição, anunciado a leitores de tela |
| Campos | `field`, `showFieldError` | Erro junto ao campo com `aria-invalid` |
| Vazio / erro / carregando | `emptyState`, `errorState`, `skeleton` | Nunca dados fictícios |

## Navegação

- Celular: abas inferiores Início, Dispositivos, Remoto, Automações, Perfil.
- Computador (≥ 900 px): barra lateral Dashboard, Dispositivos, Acesso remoto, Automações,
  Histórico, Configurações.
