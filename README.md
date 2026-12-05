# OpenVDH — Open Video Downloader (v3.0)

Alternativa **100% open-source (MIT), gratuita, sem marca d'água, sem backend próprio e sem dependências externas** ao Video DownloadHelper para Google Chrome, Microsoft Edge e Brave (**Manifest V3**).

Funciona **direto no navegador (sem Companion App)** para MP4, WebM, áudio, **HLS (`.m3u8`)**, **MPEG-DASH (`.mpd`)**, **remux nativo `.ts` / fMP4 → `.mp4`**, **mesclagem Vídeo + Áudio**, **empacotamento em 1 único `.ZIP`**, **detecção de todas as abas abertas no pop-up**, **upload resumível direto para o Google Drive**, **captura MSE**, **legendas (`.vtt` → `.srt`)** e **galerias de imagens** — além de incluir um **Companion App opcional** em PowerShell para delegar YouTube e 1.000+ sites ao `yt-dlp` + `ffmpeg`.

---

## Principais recursos

### 1. Design System **OpenVDH Studio** (Escuro *Obsidian* & Claro *Daylight*)
- Interface redesenhada inspirada em **Linear, Radix Colors e Raycast** (`shared/design-system.css` + `shared/theme.js`), com alternância instantânea entre tema **Escuro** e **Claro** sincronizada no Pop-up, Explorador em Lote e Downloader HLS/DASH.
- Iconografia vetorial SVG unificada, números tabulares (`tabular-nums`) nas métricas ao vivo, foco acessível e paleta semântica dedicada por tipo de mídia (`MP4`, `HLS`, `DASH`, `Áudio`, `Legendas`, `Google Drive`).

### 2. Pop-up inteligente: **Aba atual**, **Todas as abas** & **Filtros avançados**
- **Seletor de escopo no pop-up**: alterne entre `Aba atual` e `Todas as abas` com contadores ao vivo, agrupamento por aba, atalho para focar a aba de origem e botão **Acordar** para despertar players/iframes preguiçosos em segundo plano.
- **Filtros completos e download em lote direto no pop-up** (`shared/popup-filters.js`):
  - Busca por **nome** com múltiplas palavras (ex.: `ep 07 mp4`), chips de **formato** em 1 clique (`MP4`, `HLS`, `DASH`, `VTT`, `PNG`, `JPG`, etc.), filtro por **aba aberta**, **domínio/servidor**, **tamanho mínimo** (`≥ 1 MB`, `≥ 10 MB`, `≥ 50 MB`) e **ordenação natural** (`Ep 2` antes de `Ep 10`).
  - Baixe todos os itens filtrados como **1 único `.ZIP`** (com nome automático baseado no filtro) ou individualmente, sem abrir novas abas.

### 3. Integração nativa com **Google Drive** (Upload direto da nuvem)
- **Cliente OAuth 2.0 + Google Drive API v3 Resumable Upload** puro em JS (`shared/gdrive-client.js`), usando `chrome.identity.launchWebAuthFlow` e escopo mínimo `drive.file`.
- Escolha entre **PC**, **Drive** (zero arquivos salvos no disco local!) ou **Ambos** tanto no Pop-up quanto no Explorador em Lote.
- Upload resumível em blocos de **4 MiB** (alinhados a 256 KiB), com recuperação automática em `HTTP 308` / `5xx`, renovação silenciosa de token, pausa/retomada/cancelamento, barra de velocidade ao vivo e botão **Drive ↗** ao concluir.

### 4. Detecção universal, proteção anti-HTML/403 & Empacotador **1-ZIP**
- **Sniffer de rede (`webRequest`)**: captura respostas `200–299` reais (ignorando redirecionamentos `302` e páginas `text/html`), lendo tamanho real em HTTP `206` (`Content-Range`) e suportando MP4s progressivos sem extensão (`googlevideo.com/videoplayback`).
- **Pre-flight por magic bytes (`detectMediaSignature`)**: valida assinatura binária real (`MP4/ftyp`, `WebM`, `MPEG-TS`, áudio, imagens, `#EXTM3U`, `<MPD>`) antes de gravar — impedindo salvar páginas `.htm` disfarçadas de `.mp4`.
- **Anti-HTTP 403 em 4 camadas**: regras `declarativeNetRequest` com `urlFilter`/`requestDomains` sem vazar `Origin: chrome-extension://`, retry sem `Range`, desempacotamento de players HTML e **Proxy de Aba na Mesma Origem** (`chrome.runtime.Port` com `Sec-Fetch-Site: same-origin` e cookies `SameSite` reais).
- **Construtor PKZIP/ZIP64 puro em JS** (`shared/zip-builder.js`): modo `STORE` com CRC-32 IEEE 802.3 em streaming, nomes UTF-8, suporte automático a arquivos > 4 GB e deduplicação de nomes.

### 5. Downloader HLS & MPEG-DASH com Remux e Mux MP4 nativo
- **Parser HLS (RFC 8216)** e **Parser MPEG-DASH (`.mpd`)** completos (incluindo `SegmentTemplate`, `SegmentTimeline` com `r="-1"`, `SegmentList`, `SegmentBase`, **AES-128** via Web Crypto API e detecção de DRM).
- **Remuxer MPEG-TS → `.mp4` puro em JS** (`shared/ts-remuxer.js`) e **Muxer ISO BMFF Vídeo + Áudio → `.mp4`** (`shared/mp4-muxer.js`), gerando arquivos `.mp4` padrão e buscáveis sem recodificar e sem FFmpeg externo.
- **Scanner de Múltiplas Páginas (`batch/batch.html`)**: modos *Auto Inteligente*, *Profundo (Abas ocultas)* e *Rápido (HTML + Iframes + Base64)* com crawler recursivo e despertador de players.
- **Captura MSE (Buffer)**, **Legendas WebVTT → `.srt`** e **Galerias de Imagens em 1 ZIP**.

---

## Como instalar no Chrome / Edge / Brave

1. Clone ou baixe este repositório.
2. Abra `chrome://extensions` (ou `edge://extensions` / `brave://extensions`).
3. Ative o **Modo do desenvolvedor** (*Developer mode*).
4. Clique em **Carregar sem compactação** (*Load unpacked*) e selecione a pasta `open-vdh`.
5. Fixe o ícone do **OpenVDH** na barra do navegador.

---

## Como configurar o Google Drive (opcional, ~2 min)

1. Abra o pop-up do OpenVDH → clique no botão **PC / Drive** no topo e copie a **Redirect URI** exibida (`https://<seu-id>.chromiumapp.org/oauth2`).
2. No [Google Cloud Console](https://console.cloud.google.com/):
   - Crie um projeto gratuito e ative a **Google Drive API**.
   - Em **Tela de permissão OAuth** (*Externo*), adicione seu e-mail em **Usuários de teste**.
   - Em **Credenciais → Criar ID do cliente OAuth**, selecione **Aplicativo da Web**, cole a **Redirect URI** em *URIs de redirecionamento autorizados* e salve.
3. Cole o **Client ID** no painel Google Drive do OpenVDH, informe a pasta desejada (ex.: `OpenVDH` ou cole o link de uma pasta existente) e clique em **Conectar Google Drive**.

---

## Companion App opcional (YouTube e 1.000+ sites via `yt-dlp`)

A extensão funciona 100% sozinha sem instalar nada extra. Para delegar YouTube e 1.000+ sites suportados pelo `yt-dlp`:

```powershell
winget install yt-dlp.yt-dlp
winget install Gyan.FFmpeg
.\companion\install-windows.ps1 -ExtensionId "<SEU_EXTENSION_ID>"
```

---

## Estrutura do projeto

```text
open-vdh/
├── manifest.json                 # Manifest V3 (v3.0.0)
├── background/
│   └── service-worker.js         # Sniffer de rede, multi-abas, anti-403, proxy same-origin e Drive auth
├── offscreen/
│   ├── offscreen.html
│   └── offscreen.js              # Motor invisível: HLS/DASH, MP4 verificado, 1-ZIP e upload Google Drive
├── content/
│   ├── mse-hook.js               # Hook MAIN world: playlists Blob sintéticas + gravador MSE opt-in
│   └── page-bridge.js            # Ponte ISOLATED: deep DOM/gallery scanner + mux MP4 de MSE
├── shared/
│   ├── design-system.css         # OpenVDH Studio Design System (Obsidian Dark & Daylight Light)
│   ├── theme.js                  # Controlador de tema sincronizado entre todas as páginas
│   ├── media-utils.js            # Classificador de mídia/legendas, magic bytes, templates e CLI
│   ├── popup-filters.js          # Filtros (nome, formato, site, tamanho), ordenação natural e nomeação ZIP
│   ├── gdrive-client.js          # OAuth 2.0 + Google Drive API v3 Resumable Chunked Upload (4 MiB)
│   ├── zip-builder.js            # Construtor PKZIP/ZIP64 STORE em streaming com CRC-32 IEEE 802.3
│   ├── page-crawler.js           # Extrator HTML/iframes/Base64/JSON/GoogleVideo + filtro de rotas disfarçadas
│   ├── hls-parser.js             # Parser RFC 8216 (HLS Master/Media, AES-128, ByteRange, fMP4)
│   ├── dash-parser.js            # Parser MPEG-DASH (.mpd) XML completo
│   ├── mp4-muxer.js              # Parser/Writer ISO BMFF e muxer lossless Vídeo + Áudio -> MP4
│   ├── ts-remuxer.js             # Demuxer/Remuxer MPEG-TS (H.264 + AAC) -> MP4 buscável
│   ├── subtitle-utils.js         # Conversor WebVTT -> SRT e mesclagem de legendas HLS
│   ├── dnr-rules.js              # Regras declarativeNetRequest (urlFilter/requestDomains, anti-leak Origin)
│   ├── settings.js               # Preferências persistentes do usuário
│   └── companion-bridge.js       # Cliente Native Messaging para Companion App opcional
├── popup/                        # Pop-up principal (Aba atual, Todas as abas, Filtros, Drive, MSE, Galeria)
├── batch/                        # Explorador de múltiplas páginas & download em lote (1-ZIP / Google Drive)
├── downloader/                   # Downloader avançado HLS & DASH + motor DualTrackDownloadJob
├── companion/                    # Companion App opcional em PowerShell (Windows) + instalador
├── icons/                        # Ícones PNG (16, 48, 128)
└── tests/
    └── test-runner.html          # Suíte automatizada com 16 testes (Chromium decode, ZIP, DNR, Drive, filtros)
```

---

## Testes automatizados

Abra `tests/test-runner.html` em Chrome com `--allow-file-access-from-files` (ou via servidor local estático): são **16 suítes automatizadas** cobrindo decodificação real `<video>`/`<audio>` no Chromium de MP4s remuxados/mesclados, parsers HLS/DASH, AES-128, CRC-32/PKZIP, magic bytes anti-HTML, regras DNR, crawler, filtros e upload resumível do Google Drive.

---

## Limitações honestas

- **DRM**: fluxos protegidos por Widevine, FairPlay, PlayReady ou `SAMPLE-AES` não são descriptografados (a extensão avisa claramente quando DRM é detectado).
- **Remux WebM**: streams DASH em WebM (VP9/AV1 + Opus) não podem ser empacotados em MP4 sem recodificação; para esses casos, o OpenVDH salva as faixas ou gera o comando FFmpeg/Companion pronto.

## Licença

[MIT](LICENSE)
