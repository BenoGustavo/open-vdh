# Changelog

Todas as mudanças notáveis do **OpenVDH** estão documentadas neste arquivo.
O formato segue [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/) e [Semantic Versioning](https://semver.org/).

## [3.1.0] — 2026-12-25

### Adicionado
- **Companion App multiplataforma em Node.js 18+ (`companion/ytdlp.mjs`, `companion/host.mjs`, `companion/setup.mjs`)**: substitui os scripts PowerShell/CMD anteriores por um Native Messaging Host único para **Windows, macOS e Linux** (zero dependências externas), com CLI `node companion/setup.mjs install|uninstall` para Chrome, Edge, Brave e Chromium.
- **OpenVDH Studio YouTube & Setup Card (`popup/`, `shared/youtube-utils.js`)**: cards dedicados para vídeos e Shorts do YouTube com seleção de resolução, áudio M4A/MP3, bloqueio seguro para transmissões `AO VIVO`, botão **Baixar via Companion** sob demanda para 1.000+ sites do `yt-dlp` e **Setup Card** interativo com o comando de instalação copiável.
- **Legendas `.srt` em JS puro (`shared/subtitle-utils.js`)**: extração/conversão automática de legendas junto ao fluxo do Companion sem dependências externas.
- **Playlists do YouTube no Explorador em Lote (`batch/`)**: seleção de itens e entrega organizada em pasta dedicada no PC ou no Google Drive, preservando o empacotamento em **`1 único .ZIP`** para lotes web comuns.
- **Upload direto para o Google Drive a partir do Companion (`shared/gdrive-client.js`)**: envio resumível assíncrono em fatias diretas do disco para vídeos baixados via `yt-dlp`.
- **Suíte de 31 testes Node.js (`tests/companion.test.mjs`)** e **17 casos no Chromium (`tests/test-runner.html`)** integrados ao GitHub Actions.

### Corrigido
- **Google Drive Resumable Upload (`HTTP 308` e `401`)**: retomada precisa do byte offset confirmado pelo `Range` header em respostas `308` e renovação automática de token em `401` durante uploads de disco.
- **Hardening de segurança do Companion**: validação estrita de URLs/IDs, sanitização de caminhos e remoção do `shell` nos processos `yt-dlp`/`ffmpeg`.

## [3.0.0] — 2026-12-04

### Adicionado
- **OpenVDH Studio Design System (`shared/design-system.css`, `shared/theme.js`)**: identidade visual completa inspirada em Linear, Radix Colors e Raycast com alternância sincronizada entre tema **Escuro (Obsidian)** e **Claro (Daylight)** no Pop-up, Explorador em Lote e Downloader HLS/DASH, além de iconografia vetorial SVG unificada.
- **Integração nativa com Google Drive (`shared/gdrive-client.js`)**: OAuth 2.0 via `chrome.identity.launchWebAuthFlow` (escopo mínimo `drive.file`), criação/resolução automática de pastas (por nome ou link/ID) e **Upload Resumível em blocos de 4 MiB** (alinhado em 256 KiB) com recuperação em `HTTP 308`/`5xx`, renovação automática em `401`, pausa/retomada e botão **Drive ↗** ao concluir.
- **Seletor de destino (`PC` | `Drive` | `Ambos`)** integrado no Pop-up e no Explorador em Lote para todos os tipos de mídia (MP4, HLS/DASH, 1-ZIP, Galerias e Legendas `.srt`).
- **Filtros avançados no Pop-up (`shared/popup-filters.js`)**: busca multi-palavra por nome, chips de formato em 1 clique, filtro por aba/site/tamanho mínimo, ordenação natural (`Ep 2` antes de `Ep 10`), qualidade de stream e download de todos os itens filtrados em 1 `.ZIP` ou individualmente.
- **Identificação de todas as abas abertas direto no Pop-up**: alternador `Aba atual` / `Todas as abas` com agrupamento por aba, foco rápido (`↗`), botão **Acordar** silencioso para despertar players preguiçosos e sincronização em tempo real.
- **Suíte automatizada expandida para 16 testes** no Chromium headless + workflow de CI no GitHub Actions.

## [2.5.0] — 2026-12-04

### Corrigido
- **Proxy de Aba na Mesma Origem (`chrome.runtime.Port`)**: vence bloqueios `HTTP 403` causados por `Sec-Fetch-Site: same-origin`, cookies `SameSite=Strict/Lax` e Cloudflare tanto para downloads individuais quanto para empacotamento em 1 `.ZIP`.
- **Detecção de rotas de player disfarçadas de `.mp4`** (ex.: `<iframe src=".../bg.mp4?p=2">`): nunca mais classificadas cegamente como MP4; escalonamento automático para aba profunda no modo *Auto Inteligente*.
- **Sniffer `webRequest` limpo**: ignora redirecionamentos `3xx` e URLs confirmadas como `text/html`, além de suportar MP4s progressivos sem extensão do Blogger/GoogleVideo (`googlevideo.com/videoplayback`).
- **Escopo de regras DNR por `urlFilter`**: evita colisão de `Referer` entre downloads concorrentes do mesmo domínio.

## [2.4.0] — 2026-12-04

### Adicionado
- **Construtor PKZIP/ZIP64 puro em JS (`shared/zip-builder.js`)**: empacotamento em lote e galeria em **1 único arquivo `.ZIP`** modo `STORE` com CRC-32 IEEE 802.3 em streaming, nomes UTF-8 e deduplicação automática.
- **Validação rígida de magic bytes (`detectMediaSignature`)** + `chrome.downloads.onDeterminingFilename` para impedir downloads `.htm` disfarçados de `.mp4`.

### Corrigido
- Removidos headers `Sec-Fetch-*` proibidos nas regras `declarativeNetRequest` que causavam falha silenciosa no envio de `Referer`.

## [2.1.0] — 2026-12-04

### Adicionado
- **Download direto em segundo plano via MV3 Offscreen Document** (1 clique no pop-up sem abrir nova aba).
- **Explorador de Múltiplas Páginas & Lote (`batch/batch.html`)** com crawler recursivo de iframes/Base64/JSON e scan profundo em abas ocultas.
- **Proteção anti-HTTP 403 em 3 camadas** para o seletor de qualidades inline (`Qualidades ▾`).

## [2.0.0] — 2026-12-04

### Adicionado
- **Parser MPEG-DASH (`.mpd`)** completo, **Muxer ISO BMFF MP4 Vídeo+Áudio** e **Remuxer MPEG-TS → MP4** 100% em JavaScript puro.
- **Hook `MAIN world`** para playlists sintéticas `blob:` e gravador de buffer **MSE** opt-in.
- **Conversor WebVTT → SRT**, **Galeria de Imagens**, **Preferências persistentes** e **Companion App opcional** em PowerShell (`yt-dlp` + `ffmpeg`).

## [1.0.0] — 2026-12-04

### Adicionado
- Versão inicial Manifest V3 com sniffer `webRequest`, scanner de DOM e parser/downloader HLS `.m3u8` com suporte a AES-128.
