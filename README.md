<div align="center">

<img src="icons/icon128.png" alt="OpenVDH Logo" width="88" height="88" />

# OpenVDH — Open Video Downloader

**Alternativa 100% open-source, sem marca d'água e sem dependências externas ao Video DownloadHelper — agora com Design System Studio, captura de todas as abas, filtros avançados, empacotador 1-ZIP e upload direto para o Google Drive.**

[![Release](https://img.shields.io/github/v/release/BenoGustavo/open-vdh?style=flat-square&color=5B7CFA&label=release)](https://github.com/BenoGustavo/open-vdh/releases/latest)
[![CI](https://github.com/BenoGustavo/open-vdh/actions/workflows/ci.yml/badge.svg)](https://github.com/BenoGustavo/open-vdh/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/BenoGustavo/open-vdh?style=flat-square&color=22C55E)](LICENSE)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-3B82F6?style=flat-square&logo=googlechrome&logoColor=white)](manifest.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-10B981?style=flat-square)](#%EF%B8%8F-arquitetura)
[![Browsers](https://img.shields.io/badge/Chrome%20%7C%20Edge%20%7C%20Brave-compatível-6366F1?style=flat-square)](#-instalação-rápida)

[Instalação](#-instalação-rápida) • [Galeria Visual](#-galeria-visual--openvdh-studio) • [Comparativo](#-openvdh-vs-video-downloadhelper) • [Recursos](#-principais-recursos) • [Google Drive](#%EF%B8%8F-integração-com-google-drive-2-min) • [Arquitetura](#%EF%B8%8F-arquitetura) • [Testes](#-testes-automatizados)

</div>

---

## 🎨 Galeria visual — OpenVDH Studio

Interface redesenhada do zero com o **OpenVDH Studio Design System** (inspirado em Linear, Radix Colors e Raycast), com alternância instantânea entre tema **Obsidian Dark** e **Studio Daylight**, iconografia vetorial SVG e métricas em tempo real.

<table>
  <thead>
    <tr>
      <th align="center">Obsidian Dark · Todas as Abas & Filtros</th>
      <th align="center">Studio Daylight · Tema Claro</th>
      <th align="center">Google Drive · Upload Direto na Nuvem</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><img src="docs/screenshots/popup-dark.png" alt="OpenVDH Pop-up Tema Escuro Obsidian" width="280" /></td>
      <td align="center"><img src="docs/screenshots/popup-light.png" alt="OpenVDH Pop-up Tema Claro Daylight" width="280" /></td>
      <td align="center"><img src="docs/screenshots/popup-gdrive.png" alt="OpenVDH Painel Integrado do Google Drive" width="280" /></td>
    </tr>
  </tbody>
</table>

<p align="center">
  <img src="docs/screenshots/batch-explorer.png" alt="OpenVDH Explorador de Múltiplas Páginas em Lote" width="100%" />
  <br />
  <sub><strong>Explorador de Múltiplas Páginas (Batch Explorer)</strong> — varredura profunda em múltiplas URLs com filtros, seleção em massa, empacotamento em 1 único <code>.ZIP</code> e envio direto ao Google Drive.</sub>
</p>

---

## ⚡ OpenVDH vs. Video DownloadHelper

| Recurso | **OpenVDH v3.1** | Video DownloadHelper |
| :--- | :---: | :---: |
| Licença & Código | **MIT · 100% Open Source** | Proprietário (Freemium) |
| Marca d'água / Limite de downloads | **Nunca (ilimitado)** | Limite / Marca d'água sem licença |
| Remux HLS `.ts` → `.mp4` e Mux Vídeo+Áudio direto no navegador | **✅ Nativo em JS puro** | ❌ Exige Companion App |
| YouTube, Shorts, Playlists e **1.000+ sites** (`yt-dlp`) | **✅ Companion cross-platform (Node.js)** | ⚠️ Pago / Marca d'água |
| Upload direto para o **Google Drive** (sem gravar no disco) | **✅ Nativo (OAuth + Resumable 4 MiB)** | ❌ Não possui |
| Detectar mídia de **todas as abas abertas** no pop-up | **✅ Sim, com agrupamento e foco** | ⚠️ Apenas aba ativa |
| Filtros avançados no pop-up (nome, formato, aba, tamanho) | **✅ Sim + ordenação natural** | ❌ Básico |
| Baixar lotes e galerias em **1 único `.ZIP`** (PKZIP/ZIP64) | **✅ Nativo em streaming** | ❌ Múltiplos arquivos soltos |
| Proteção anti-HTML & bypass HTTP 403 (Same-Origin Proxy) | **✅ 4 camadas + magic bytes** | ⚠️ Parcial |
| Telemetria / Servidores intermediários | **Zero (100% local + Google API)** | Coleta básica / licenciamento |
| Tema Escuro (*Obsidian*) & Claro (*Daylight*) sincronizados | **✅ Sim** | ⚠️ Limitado |

---

## ✨ Principais recursos

### 1. Pop-up Inteligente: **Aba atual**, **Todas as abas** & **Filtros avançados**
- Alterne em 1 clique entre **Aba atual** e **Todas as abas** com contadores ao vivo, agrupamento por aba, atalho para focar a aba de origem (`↗`) e botão **Acordar** silencioso para despertar players preguiçosos em segundo plano.
- **Filtros em tempo real (`shared/popup-filters.js`)**: busca multi-palavra por nome (ex.: `ep 07 mp4`), chips de formato (`MP4`, `HLS`, `DASH`, `VTT`, `PNG`, `JPG`), filtro por aba aberta, servidor/domínio, tamanho mínimo (`≥ 1 MB`, `≥ 10 MB`, `≥ 50 MB`) e **ordenação natural** (`Ep 2` antes de `Ep 10`).
- Baixe todos os itens filtrados em **1 único `.ZIP`** (com nome automático derivado do filtro) ou individualmente, sem poluir a barra de downloads.

### 2. Integração nativa com **Google Drive** (Upload direto da nuvem)
- Cliente **OAuth 2.0 + Google Drive API v3 Resumable Upload** escrito 100% em JavaScript puro (`shared/gdrive-client.js`), usando `chrome.identity.launchWebAuthFlow` e o escopo mínimo **`drive.file`**.
- Seletor de destino em 3 vias (**`PC`** | **`Drive`** | **`Ambos`**) disponível tanto no Pop-up quanto no Explorador em Lote — no modo **Drive**, **nenhum arquivo toca seu disco local**.
- Upload resumível em blocos de **4 MiB** (alinhados a 256 KiB) com recuperação automática em `HTTP 308`/`5xx`, renovação silenciosa em `401`, pausa/retomada/cancelamento, velocidade ao vivo e botão **Drive ↗** ao concluir.

### 3. Detecção universal, proteção anti-HTML / HTTP 403 & Empacotador **1-ZIP**
- **Sniffer `webRequest` limpo**: captura respostas `200–299` reais (ignorando redirecionamentos `3xx` e URLs `text/html`), lê o tamanho real em `HTTP 206` (`Content-Range`) e reconhece MP4s progressivos sem extensão (ex.: `googlevideo.com/videoplayback`).
- **Pre-flight por magic bytes (`detectMediaSignature`)**: valida assinatura binária real (`MP4/ftyp`, `WebM`, `MPEG-TS`, áudio, imagens, `#EXTM3U`, `<MPD>`) antes de gravar — impedindo salvar arquivos `.htm` disfarçados de `.mp4`.
- **Anti-HTTP 403 em 4 camadas**: regras `declarativeNetRequest` escopadas por `urlFilter` sem vazar `Origin: chrome-extension://`, retry sem `Range`, desempacotamento de iframes/Base64 e **Proxy de Aba na Mesma Origem** (`chrome.runtime.Port` com `Sec-Fetch-Site: same-origin` e cookies `SameSite` reais).
- **Construtor PKZIP/ZIP64 nativo (`shared/zip-builder.js`)**: modo `STORE` com CRC-32 IEEE 802.3 em streaming, nomes UTF-8, suporte automático a arquivos > 4 GB e deduplicação de nomes.

### 4. Downloader HLS & MPEG-DASH com Remux e Mux MP4 nativo
- **Parser HLS (RFC 8216)** e **Parser MPEG-DASH (`.mpd`)** completos (`SegmentTemplate`, `SegmentTimeline` com `r="-1"`, `SegmentList`, `SegmentBase`, descriptografia **AES-128** via Web Crypto API e detecção de DRM).
- **Remuxer MPEG-TS → `.mp4`** (`shared/ts-remuxer.js`) e **Muxer ISO BMFF Vídeo + Áudio → `.mp4`** (`shared/mp4-muxer.js`) sem recodificar e sem FFmpeg externo.
- **Explorador de Múltiplas Páginas (`batch/batch.html`)**: modos *Auto Inteligente*, *Profundo (Abas ocultas)* e *Rápido (HTML + Iframes + Base64)* com crawler recursivo.
- **Captura MSE (Buffer)**, conversão de legendas **WebVTT → `.srt`** e **Galerias de Imagens em 1 ZIP**.

---

## 🚀 Instalação rápida

### Opção A — Baixar a Release pronta (Recomendada)

1. Acesse a página de [**Releases**](https://github.com/BenoGustavo/open-vdh/releases/latest) e baixe **`open-vdh-v3.1.0.zip`**.
2. Extraia o arquivo ZIP (ele criará uma pasta limpa `open-vdh/`).
3. Abra `chrome://extensions` (ou `edge://extensions` / `brave://extensions`).
4. Ative o **Modo do desenvolvedor** (*Developer mode*) no canto superior direito.
5. Clique em **Carregar sem compactação** (*Load unpacked*) e selecione a pasta `open-vdh` extraída.
6. Fixe o ícone do **OpenVDH** na barra do navegador.

### Opção B — Clonar o repositório (Desenvolvimento)

```bash
git clone https://github.com/BenoGustavo/open-vdh.git
```

Depois carregue a pasta `open-vdh` via **Carregar sem compactação** em `chrome://extensions`. Não há `npm install` nem etapa de build!

---

## ☁️ Integração com Google Drive (~2 min)

> **Privacidade em primeiro lugar:** o OpenVDH usa exclusivamente o escopo restrito **`drive.file`** — ele **só consegue acessar os arquivos e pastas criados por ele mesmo**, nunca seus outros documentos do Google Drive. Tudo roda direto entre o seu navegador e a API oficial do Google, sem nenhum servidor intermediário.

1. Abra o pop-up do OpenVDH, clique em **PC / Drive** no topo e copie a **Redirect URI** exibida (`https://<seu-id>.chromiumapp.org/oauth2`).
2. No [**Google Cloud Console**](https://console.cloud.google.com/):
   - Crie um projeto gratuito e ative a **Google Drive API**.
   - Em **Tela de permissão OAuth** (*Externo*), adicione seu e-mail em **Usuários de teste**.
   - Em **Credenciais → Criar ID do cliente OAuth**, escolha **Aplicativo da Web**, cole a **Redirect URI** em *URIs de redirecionamento autorizados* e salve.
3. Cole o **Client ID** no painel do OpenVDH, escolha a pasta de destino (ex.: `OpenVDH` ou cole o link de uma pasta já existente) e clique em **Conectar Google Drive**.

---

## 🧩 Companion App opcional (YouTube, Playlists & 1.000+ sites)

A extensão funciona **100% sozinha** para a grande maioria dos sites. Para baixar **vídeos do YouTube, Shorts, áudio M4A/MP3, legendas `.srt` em JS puro, playlists do YouTube em pastas organizadas (PC ou Google Drive)** — mantendo **`1 único .ZIP`** para lotes web comuns — e **1.000+ sites suportados pelo `yt-dlp`** sob demanda com progresso ao vivo, cancelamento e upload direto para o Google Drive, conecte o Companion App multiplataforma (**Windows, macOS e Linux**, requer apenas **Node.js 18+** sem `npm install`):

**1. Instale `yt-dlp` e `ffmpeg`:**

- **Windows:**
  ```powershell
  winget install yt-dlp.yt-dlp
  winget install Gyan.FFmpeg
  ```
- **macOS:**
  ```bash
  brew install yt-dlp ffmpeg
  ```
- **Linux (Debian/Ubuntu):**
  ```bash
  sudo apt install ffmpeg pipx && pipx install yt-dlp
  ```

**2. Registre o Native Messaging Host (copie o ID em `chrome://extensions` ou direto pelo Setup Card no pop-up):**

```bash
node companion/setup.mjs install <SEU_EXTENSION_ID>
# Para remover o registro depois:
node companion/setup.mjs uninstall
```

---

## 🏗️ Arquitetura

```mermaid
flowchart LR
    subgraph Tabs["Abas do Navegador"]
        DOM["DOM, Players & Iframes"]
        MSE["mse-hook.js + page-bridge.js"]
    end

    subgraph SW["Background Service Worker (MV3)"]
        Sniffer["Sniffer webRequest + Anti-HTML"]
        DNR["Regras DNR (urlFilter anti-403)"]
        Proxy["Proxy Same-Origin (runtime.Port)"]
        Auth["OAuth 2.0 (chrome.identity)"]
    end

    subgraph UI["Interface OpenVDH Studio"]
        Popup["Pop-up (Todas as Abas + Filtros)"]
        Batch["Explorador em Lote (Multi-URL)"]
        DL["Downloader HLS / DASH"]
    end

    subgraph Offscreen["Offscreen Engine (JS Puro)"]
        Stream["Parser HLS / DASH + AES-128"]
        Mux["Remux .ts -> .mp4 & Mux V+A"]
        Zip["Construtor PKZIP / ZIP64 (1-ZIP)"]
        Deliver["Pipeline unificado deliverBlob"]
    end

    subgraph Output["Destinos"]
        Disk["Download Local (PC)"]
        Drive["Google Drive API v3 (Resumable 4 MiB)"]
    end

    DOM --> Sniffer
    MSE --> SW
    Popup <--> SW
    Batch <--> SW
    DL <--> SW
    Sniffer --> Offscreen
    DNR --> Offscreen
    Proxy --> Offscreen
    Auth --> Deliver
    Stream --> Mux
    Mux --> Deliver
    Zip --> Deliver
    Deliver --> Disk
    Deliver --> Drive
```

<details>
<summary><strong>📂 Ver estrutura completa do projeto</strong></summary>

```text
open-vdh/
├── manifest.json                 # Manifest V3 (v3.1.0)
├── background/
│   └── service-worker.js         # Sniffer, multi-abas, anti-403, proxy same-origin, Companion e Drive OAuth
├── offscreen/
│   ├── offscreen.html
│   └── offscreen.js              # Motor invisível: HLS/DASH, MP4 verificado, 1-ZIP e upload Drive
├── content/
│   ├── mse-hook.js               # Hook MAIN world: playlists Blob sintéticas + gravador MSE opt-in
│   └── page-bridge.js            # Ponte ISOLATED: deep DOM/gallery scanner + mux MP4 de MSE
├── shared/
│   ├── package.json              # Habilita Node ESM para módulos compartilhados
│   ├── design-system.css         # OpenVDH Studio Design System (Obsidian Dark & Daylight Light)
│   ├── theme.js                  # Controlador de tema sincronizado entre todas as páginas
│   ├── media-utils.js            # Classificador de mídia/legendas, magic bytes, templates e CLI
│   ├── youtube-utils.js          # Classificador de URLs do YouTube (vídeo, Shorts, live, playlist, Mix)
│   ├── popup-filters.js          # Filtros (nome, formato, site, tamanho), ordenação natural e ZIP
│   ├── gdrive-client.js          # OAuth 2.0 + Google Drive API v3 Resumable Upload (4 MiB / disk-slice)
│   ├── zip-builder.js            # Construtor PKZIP/ZIP64 STORE em streaming com CRC-32 IEEE 802.3
│   ├── page-crawler.js           # Extrator HTML/iframes/Base64/JSON/GoogleVideo + filtro anti-disfarce
│   ├── hls-parser.js             # Parser RFC 8216 (HLS Master/Media, AES-128, ByteRange, fMP4)
│   ├── dash-parser.js            # Parser MPEG-DASH (.mpd) XML completo
│   ├── mp4-muxer.js              # Parser/Writer ISO BMFF e muxer lossless Vídeo + Áudio -> MP4
│   ├── ts-remuxer.js             # Demuxer/Remuxer MPEG-TS (H.264 + AAC) -> MP4 buscável
│   ├── subtitle-utils.js         # Conversor WebVTT -> SRT e mesclagem de legendas HLS
│   ├── dnr-rules.js              # Regras declarativeNetRequest (urlFilter/requestDomains)
│   ├── settings.js               # Preferências persistentes do usuário
│   └── companion-bridge.js       # Cliente Native Messaging persistente sob demanda
├── popup/                        # Pop-up principal (Aba atual, Todas as abas, YouTube/1000+ sites, Setup Card, Drive)
├── batch/                        # Explorador de múltiplas páginas & lote (1-ZIP web, pastas para playlists, Drive)
├── downloader/                   # Downloader avançado HLS & DASH + motor DualTrackDownloadJob
├── companion/
│   ├── ytdlp.mjs                 # Wrapper yt-dlp/ffmpeg, extração, download e parser de progresso
│   ├── host.mjs                  # Host Native Messaging stdio cross-platform (Windows/macOS/Linux)
│   └── setup.mjs                 # Instalador/desinstalador CLI para Chrome, Edge, Brave e Chromium
├── docs/screenshots/             # Capturas oficiais da interface Studio
├── icons/                        # Ícones PNG (16, 48, 128)
└── tests/
    ├── companion.test.mjs        # Suíte Node.js (30 testes) do Companion App e classificadores YouTube
    └── test-runner.html          # Suíte automatizada com 17 testes no Chromium real
```

</details>

---

## 🧪 Testes automatizados

O projeto conta com **30 testes em Node.js** (`tests/companion.test.mjs`) e **17 suítes automatizadas** executadas em **Chromium real** (`tests/test-runner.html`), verificadas automaticamente a cada push/PR no **GitHub Actions**, cobrindo:

- Host Native Messaging, instalador multiplataforma (`setup.mjs`), parser `yt-dlp`, validação de URLs/paths e classificador de URLs do YouTube (`shared/youtube-utils.js`)
- Decodificação real `<video>` / `<audio>` de MP4s remuxados (`.ts` → `.mp4`) e mesclados (Vídeo + Áudio)
- Parsers **HLS (RFC 8216)** e **MPEG-DASH (`.mpd`)** + descriptografia **AES-128** via Web Crypto API
- Construtor **PKZIP / ZIP64** + CRC-32 IEEE 802.3 e detecção de magic bytes anti-HTML
- Regras **DNR**, crawler de páginas, filtros com ordenação natural e cliente **Google Drive Resumable Upload**

Para rodar localmente:

```bash
node --test tests/companion.test.mjs
```

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --headless=new --no-sandbox --disable-gpu --disable-audio-output `
  --allow-file-access-from-files --virtual-time-budget=30000 --dump-dom `
  "file:///$(Resolve-Path tests/test-runner.html)"
```

---

## ⚠️ Limitações honestas

- **DRM**: fluxos protegidos por Widevine, FairPlay, PlayReady ou `SAMPLE-AES` não são descriptografados (o OpenVDH avisa claramente quando DRM é detectado).
- **Remux WebM**: streams DASH em WebM (VP9/AV1 + Opus) não podem ser empacotados em contêiner MP4 sem recodificação; nesses casos, o OpenVDH salva as faixas ou gera o comando FFmpeg/Companion pronto.

---

## 🤝 Contribuindo, Segurança e Licença

- Veja [**CONTRIBUTING.md**](CONTRIBUTING.md) para diretrizes de desenvolvimento e padrões de commit.
- Acompanhe todas as versões em [**CHANGELOG.md**](CHANGELOG.md).
- Para reportar vulnerabilidades ou questões de privacidade, consulte [**SECURITY.md**](SECURITY.md).
- Distribuído sob a licença [**MIT**](LICENSE).
