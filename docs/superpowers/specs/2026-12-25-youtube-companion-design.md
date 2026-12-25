# Design: Cross-Platform Companion App (YouTube, Playlists & 1.000+ Sites) — OpenVDH v3.1

**Data:** 2026-12-25  
**Autor:** OpenVDH  
**Status:** Aprovado (Ponytail Ultra)  
**Repositório:** `C:\Users\gusta\open-vdh` (`https://github.com/BenoGustavo/open-vdh`)

> **Adendo Ponytail Ultra (aprovado pelo usuário em 2026-12-25):**
> - Reutilizar `shared/gdrive-client.js` (com correção 308/401 + suporte a `slice` assíncrono em disco) em vez de criar `companion/drive-upload.mjs`.
> - Playlists do YouTube/Companion salvam sequencialmente em pasta limpa (`Downloads/<Playlist>/01 - Video.mp4` ou pasta `OpenVDH/<Playlist>/` no Google Drive), sem `companion/zip-file.mjs` (o modo `1 único .ZIP` permanece intacto para mídias web comuns no Lote).
> - Cache de probe no Service Worker usa `Map` em memória (TTL 10 min, máx. 40 entradas) em vez de evicção LRU em `chrome.storage.session`.
> - Consolidar `companion/` em 3 arquivos enxutos (`companion/ytdlp.mjs`, `companion/host.mjs`, `companion/setup.mjs` com `install`/`uninstall`), removendo os scripts legados `.ps1` e `companion-host.cmd`.

---

## 1. Intenção e Motivação

Hoje, quando o usuário abre um vídeo no YouTube usando o OpenVDH, o pop-up exibe apenas um aviso seco (*"YouTube usa streams protegidos por política da Chrome Web Store"*) com um botão para copiar um comando manual de `yt-dlp` ou disparar um script PowerShell simples (exclusivo de Windows) que abre uma janela minimizada sem seleção de resolução, sem progresso, sem cancelamento, sem playlists e sem integração com o Google Drive.

O objetivo desta entrega é transformar o **OpenVDH** em uma solução completa para **baixar vídeos, Shorts, áudio (M4A/MP3), legendas e playlists inteiras do YouTube — além de 1.000+ sites suportados pelo `yt-dlp` — 100% localmente, sem depender de sites de terceiro e de forma independente de sistema operacional (Windows, macOS e Linux)**, mantendo a experiência integrada ao visual **OpenVDH Studio** e ao pipeline de destinos **`PC` | `Drive` | `Ambos`**.

---

## 2. Objetivos, Não-Objetivos e Anti-Objetivos

### Objetivos (Goals)
1. **Companion App 100% multiplataforma (Windows, macOS e Linux)** escrito em **Node.js puro (ES Modules, zero `npm install`)**, com instalador e desinstalador automáticos (`install.mjs` / `uninstall.mjs`) para Chrome, Edge, Brave e Chromium (fazendo merge de `allowed_origins` para suportar múltiplos navegadores).
2. **Cards nativos de qualidade no Pop-up para YouTube** (vídeos e Shorts): consulta automática via Companion ao abrir o pop-up (com cache LRU de sessão), listando opções limpas e deduplicadas de vídeo (`4K/2160p`, `1440p`, `1080p`, `720p`, `480p`, `360p` com FPS e tamanho estimado), áudio (`M4A original`, `MP3 320 kbps`) e legendas (`.srt` em JS puro, sem exigir `ffmpeg`).
3. **Suporte sob demanda para 1.000+ sites** (Twitch, TikTok, Instagram, X/Twitter, Reddit, Vimeo etc.) via ação explícita *"Extrair via Companion"* no pop-up, sem interferir no sniffer instantâneo nativo da extensão.
4. **Suporte completo a Playlists do YouTube**:
   - Detecção automática de playlists no pop-up (tanto em `youtube.com/playlist?list=...` quanto em `watch?v=...&list=...`) com atalho de 1 clique para abrir no **Explorador em Lote (`batch/batch.html`)**.
   - Varredura de playlists e URLs do YouTube no Explorador em Lote com filtros, busca, seleção em massa, escolha de qualidade/áudio, download individual em fila sequencial **ou** empacotamento em **1 único `.ZIP`** em streaming direto em disco.
5. **Progresso ao vivo e cancelamento limpo**: comunicação persistente via `chrome.runtime.connectNative` enviando `%` monotônico (vídeo → áudio → merge), bytes baixados/totais, `speedBps`, `etaSeconds`, fase de mesclagem (`ffmpeg`) e fase de upload para o Google Drive diretamente para a bandeja de downloads do OpenVDH Studio.
6. **Integração nativa com Google Drive (`PC` | `Drive` | `Ambos`)**: o Service Worker resolve a pasta/subpasta e envia `{ accessToken, folderId }` em memória ao Companion, que executa upload resumível em blocos de 4 MiB (alinhados a 256 KiB) direto do disco para a Google Drive API v3 — sem passar arquivos de gigabytes pelo limite de 1 MiB do Native Messaging — com correção do header `Authorization` + `HTTP 308` sem `Range` (tanto no Companion quanto em `shared/gdrive-client.js`), renovação silenciosa em `HTTP 401` (com timeout de 20s) e remoção automática de temporários quando o destino for apenas `Drive`.
7. **Assistente de instalação guiado no Pop-up**: quando o Companion ou `yt-dlp`/`ffmpeg` não estiverem configurados, exibir cartão Studio com status individual (`Host`, `yt-dlp`, `ffmpeg`), seletor de SO (`Windows` | `macOS` | `Linux`), comando pronto já preenchido com `chrome.runtime.id` e botão *"Testar conexão"*.
8. **Qualidade verificada em CI**: testes automatizados para o Companion em Node.js (`tests/companion.test.mjs`) + extensão da suíte Chromium (`tests/test-runner.html`) rodando no GitHub Actions.

### Não-Objetivos (Non-Goals)
- Quebrar ou contornar **DRM** (Widevine, FairPlay, PlayReady — ex.: filmes pagos/alugados do YouTube). Quando DRM ou conteúdo indisponível for detectado pelo `yt-dlp`, exibir mensagem clara ao usuário.
- Extrair bancos de cookies criptografados do navegador automaticamente por padrão (evita prompts de Keychain no macOS e falhas de lock/DPAPI no Windows).
- Publicar na Chrome Web Store (o projeto continua distribuído como extensão open-source via GitHub Releases / *Load unpacked*).
- Pausar/retomar um download `yt-dlp` no meio da execução (o controle suportado para jobs do Companion é **Cancelar** com encerramento limpo da árvore de processos e remoção de `.part`).
- Gravar transmissões ao vivo em andamento (`isLive: true`, ex.: lives ativas no YouTube ou Twitch): lives em andamento exibem badge `AO VIVO` + aviso claro (*"Transmissão ao vivo em andamento — aguarde o VOD finalizar ou use a Captura MSE"*), têm os botões de download desabilitados no pop-up e são puladas automaticamente no modo lote (`batch_download`). VODs já finalizados funcionam normalmente.

### Anti-Objetivos (Anti-Goals)
- **Nenhuma dependência externa** (`node_modules`, `npm install`, pacotes pip ou binários proprietários) no Companion ou na extensão.
- **Nenhum envio de URLs ou mídia a servidores de terceiro** (apenas a máquina local do usuário, o site de origem e a Google Drive API oficial quando o usuário escolher `Drive`/`Ambos`).
- **Nenhum processo zumbi em segundo plano**: o processo `node` do Companion encerra automaticamente quando o port Native Messaging fecha (`stdin` `end`/`close`) — matando toda a árvore de filhos e limpando temporários — ou após 60s ociosos sem jobs/RPCs ativos.
- **Nenhuma regressão na detecção nativa**: sites não-YouTube continuam usando o sniffer `webRequest`, proxy same-origin e remux JS puro sem disparar `yt-dlp` automaticamente.
- **Nenhum vazamento de token ou injeção de comando**: `accessToken` nunca gravado em disco/`bg_downloads`/logs (sanitizado de erros com regex `ya29\.` / `Bearer`); `child_process.spawn` sempre com `shell: false`, `--ignore-config` e `--` antes de URLs.

---

## 3. Abordagens Consideradas e Escolha Final

| Abordagem | Como funciona | Trade-offs | Decisão |
| :--- | :--- | :--- | :---: |
| **1. Node.js puro (`host.mjs` + `install.mjs`, zero `npm install`)** | Script único ES Module usando apenas biblioteca padrão do Node (`node:child_process`, `node:fs`, `node:https`) + instalador multiplataforma que gera o launcher nativo (`.cmd` UTF-8 sem BOM no Windows, `.sh` `chmod 0755` no macOS/Linux) apontando para o caminho absoluto do `node`. | Exige Node.js 18+ na máquina do usuário (junto com `yt-dlp` e `ffmpeg`). Em troca: mantém o repositório **100% JavaScript**, zero etapa de build, 100% auditável e **zero bloqueios de Windows SmartScreen / macOS Gatekeeper**. | **Escolhida** |
| **2. Binário único compilado em Go** | Executável estático compilado no GitHub Actions para Win/macOS/Linux com auto-instalador embutido. | Dispensa runtime (Node/Python) para o usuário final, porém exige certificados pagos de assinatura digital para não disparar alertas agressivos de SmartScreen/Gatekeeper, adiciona segunda linguagem e exige build. | Descartada |
| **3. Python 3 puro (`host.py` + `install.py`)** | Script com biblioteca padrão Python 3.8+. | Sem build e sem SmartScreen, mas no Windows ainda exige instalar Python e introduz segunda linguagem além do JS da extensão. | Descartada |

**Por que a Opção 1 venceu:** preserva o princípio central do OpenVDH (*100% JavaScript, zero dependências, zero build step*), funciona de forma idêntica em Windows, macOS e Linux, evita fricção de SmartScreen/Gatekeeper em projetos open-source sem certificado pago e permite reutilizar módulos puros e testes no mesmo ecossistema JS já usado no CI.

---

## 4. Restrições Técnicas, Segurança e Invariantes

1. **Requisitos mínimos e compatibilidade Node 18+:**
   - Requer Node.js **18+** (`fetch` nativo, `node:test`, ES Modules).
   - Para que `companion/*.mjs` importe `../shared/subtitle-utils.js` (e futuros utilitários puros em `shared/`) sem erro em Node 18 e Node 20 (< 20.19) nem warning `MODULE_TYPELESS_PACKAGE_JSON`, adicionar **`shared/package.json`** contendo `{ "type": "module" }` (todos os arquivos em `shared/` já são ESM puros; nunca adicionar `package.json` na raiz para não quebrar scripts classic em `content/` ou snippets CommonJS).
   - Qualquer módulo em `shared/` importado pelo navegador (`tests/test-runner.html`, popup, SW) jamais importa módulos `node:*`.
2. **Protocolo Native Messaging e limite rígido de 1 MiB:**
   - Frames binários `UInt32LE` + UTF-8 JSON.
   - No `host.mjs`, sobrescrever **`console.log = console.error`** na primeira linha para que nenhum log acidental corrompa `stdout`.
   - Em `protocol.mjs`: fila serializada de escrita com `Buffer.concat([lenBuf, bodyBuf])` respeitando backpressure (`drain`), teto rígido de **950 KiB** para saída (truncando campos extensos ou retornando erro controlado antes de escrever, jamais deixando o Chrome matar o host por frame > 1 MiB) e validação estrita na leitura de `stdin` (`0 < len <= 1048576`).
   - Payloads de `probe_playlist` usam `--yes-playlist --playlist-end <maxItems + 1>` (padrão `maxItems = 250`, buscando até 251 para detectar `truncated: true` sem paginar milhares de entradas), filtram `[Private video]`/`[Deleted video]`, truncam `title` (180 chars) e `uploader` (80 chars) e mantêm apenas `{ id, index, title, url, duration, uploader, thumbnail }`.
   - Em `batch_download`, emitir **apenas delta** (`itemStatePatch: { [id]: { state, label, detail? } }` com `detail` truncado em 200 chars) em vez de reenviar o dicionário completo de 250 itens a cada evento de progresso; o Service Worker faz deep-merge no `itemStates` e remove `itemStatePatch` antes de persistir em `bg_downloads`.
   - Se uma resposta exceder 950 KiB (`ERR_NATIVE_MSG_TOO_LARGE`), `host.mjs` envia resposta controlada `{ type: 'response', reqId, ok: false, error }` em vez de deixar a RPC pendente.
3. **Execução fora do shell GUI (`PATH` reduzido), WinGet 3 níveis, FFmpeg e JS Runtime do `yt-dlp`:**
   - `install.mjs` grava o launcher com o **caminho absoluto de `process.execPath`**:
     - **Windows (`companion-host.cmd` — UTF-8 SEM BOM):**
       ```cmd
       @echo off
       setlocal DisableDelayedExpansion
       chcp 65001 >nul 2>&1
       "<absNodePathComPercentEscapado>" "%~dp0host.mjs" %*
       ```
       (escapando `%` como `%%`; compatível com espaços, `&`, `!`, `( )` e pastas de usuário com acentos).
     - **macOS / Linux (`companion-host.sh` — LF, `chmod 0o755`):**
       ```sh
       #!/bin/sh
       exec '<absNodePathSingleQuoted>' '<absHostMjsSingleQuoted>' "$@"
       ```
       (escapando aspas simples como `'\''` para impedir expansão de `$` ou `` ` `` no caminho).
   - `binaries.mjs` procura `yt-dlp` e `ffmpeg` (no Windows, **somente `.exe`**, nunca `.cmd`/`.bat` para compatibilidade com `shell: false` no Node 18.20+/20.12+/22+) primeiro no `PATH` e depois em locais conhecidos por SO:
     - **Windows:** `%LOCALAPPDATA%\Microsoft\WinGet\Links`, pastas de `%LOCALAPPDATA%\Microsoft\WinGet\Packages` filtradas por `/yt-dlp|ffmpeg|gyan|btbn/i` até **profundidade 3** (`<pkg>`, `<pkg>/bin`, `<pkg>/*`, `<pkg>/*/bin` — cobre exatamente `Gyan.FFmpeg_.../ffmpeg-9.1-full_build/bin/ffmpeg.exe`), `%USERPROFILE%\scoop\shims`, `C:\ProgramData\chocolatey\bin`.
     - **macOS:** `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`.
     - **Linux:** `/usr/local/bin`, `/usr/bin`, `~/.local/bin`, `/snap/bin`.
   - **Propagação para o `yt-dlp`:** sempre passar `--ffmpeg-location <ffmpegDir>` quando `ffmpeg` for detectado; injetar `path.dirname(process.execPath)`, `ffmpegDir` e `ytdlpDir` no `env.PATH` dos processos filhos; detectar uma vez em `binaries.mjs` se `yt-dlp --help` suporta `--js-runtimes` e, quando suportado, passar `--js-runtimes`, `node:${process.execPath}` para resolver o YouTube EJS/n-challenge mesmo com `PATH` reduzido.
4. **Processos filhos cross-platform sem janelas piscando e cleanup garantido:**
   - Todo `spawn()` usa `{ shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }`.
   - Cancelamento (`cancel`) e encerramento (`stdin` `end`/`close`): no Windows mata a árvore aguardando a conclusão de `spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, shell: false })` + evento `'close'` do filho (timeout 3s); no POSIX envia `process.kill(-pid, 'SIGTERM')` com fallback `SIGKILL` após 3s, aborta qualquer upload Drive via `AbortController` e apaga diretórios temporários ativos com `fs.rm(..., { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })` antes de `process.exit(0)`.
   - O `host.mjs` também mantém timer ocioso próprio de 60s (pausado com jobs/probes ativos) e emite `{ type: 'keepalive' }` a cada 15s enquanto houver downloads ativos (mantendo o Service Worker MV3 acordado durante merges longos de `ffmpeg`).
5. **Reconciliação de estado e Manifest V3:**
   - Nenhuma permissão nova em `manifest.json` (versão atualizada para `3.1.0`; `SW_VERSION = '3.1.0'`; nova capability `'COMPANION_V31'` em `PING_SW` validada em `popup.js` e `batch.js`).
   - O port `chrome.runtime.connectNative` é aberto sob demanda pelo Service Worker e fechado após **60s de ociosidade** sem RPCs pendentes nem jobs ativos.
   - Em `port.onDisconnect` (crash do host ou desconexão inesperada) e no cold start do Service Worker: rejeitar todas as RPCs pendentes e marcar qualquer job `source === 'companion'` ainda ativo em `bg_downloads` como `status: 'error'` (*"Conexão com o Companion interrompida"*), evitando cards travados eternamente.
   - Coalescer patches de `job_progress` no SW (~250–350 ms com deep-merge de `itemStatePatch`, flush imediato em mudanças de fase/estado final) e limitar o cache de `probe` em `chrome.storage.session` a **20 URLs (LRU, TTL 10 min)** com namespaces separados (`probe:<key>` vs `playlist:<playlistUrl>:<maxItems>`), tratando erros `QUOTA_BYTES` silenciosamente.
6. **Segurança de argumentos, paths, `MAX_PATH` e `EXDEV`:**
   - `url` validada com `new URL(u)` (`protocol === 'http:' || 'https:'`, sem `[\r\n\0]`) e sempre precedida por `--`.
   - Sempre passar **`--ignore-config`** ao `yt-dlp` (bloqueia sequestro via `yt-dlp.conf` local) e **`--no-playlist`** em `probe` e `download` individuais.
   - `preset` validado contra `Set` fechado; `formatId` validado contra `/^[a-zA-Z0-9._-]{1,40}$/`; `subtitleLang` validado contra `/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,2}$/` passado como `--sub-langs=<lang>`; `drive.folderId` validado contra `/^[a-zA-Z0-9_-]{0,128}$/`.
   - Diretório temporário de cada job criado atomicamente com **`fs.mkdtemp(path.join(os.tmpdir(), 'openvdh-'))`** (modo `0o700`; nunca interpolar `jobId` em paths).
   - `yt-dlp` baixa no diretório temporário curto com **`-o "media.%(ext)s"`** (elimina `MAX_PATH` de 260 chars no Windows e problemas de acentuação/emoji no merge do `ffmpeg`). Ao concluir, move para `Downloads` (ou subpasta sanitizada) com nome final sanitizado (removendo `/`, `\`, `:`, `..`, controle, nomes reservados Windows `CON/PRN/AUX/NUL/COM1-9/LPT1-9`, truncado a `<= 100` chars), verificando `path.resolve(dest).startsWith(path.resolve(downloadsDir) + path.sep)`, evitando sobrescrita com sufixo ` (2)`, ` (3)` e tratando **`EXDEV`** (cross-drive no Windows, ex.: `C:\Temp` → `D:\Downloads`) via `copyFile + unlink`.
   - Limites contra DoS: `batch_download.items.length <= 250`, máx. 3 downloads simultâneos no host, fila de até 16 probes rodando 2 por vez (sem rejeitar o 3º probe enquanto o Lote escaneia em paralelo ao Pop-up), timeouts de 45s (`probe`) e 90s (`probe_playlist`).
7. **Legado Windows:** `companion/install-windows.ps1` e `companion/uninstall-windows.ps1` tornam-se wrappers finos que invocam `node companion/install.mjs` / `uninstall.mjs` (sem usar `Set-Content -Encoding UTF8` com BOM), substituindo `companion-host.ps1`.

---

## 5. Arquitetura da Solução

```text
Popup / Batch Explorer (OpenVDH Studio)
        │  chrome.runtime.sendMessage + storage.session (bg_downloads)
        ▼
Background Service Worker (service-worker.js)
  ├─ Gerenciador de Port Persistente sob demanda (connectNative 'com.openvdh.companion')
  ├─ Reconciliação onDisconnect / cold start + roteamento de cancelamento (source === 'companion')
  ├─ Cache LRU de probe em chrome.storage.session (máx. 20 URLs, TTL 10 min)
  ├─ OAuth Google Drive (resolve folderId/subpasta no SW; renova token em 401)
  └─ Coalesce de eventos job_progress + merge delta itemStatePatch em bg_downloads
        │  Native Messaging (stdin/stdout UInt32LE + JSON <= 950 KiB)
        ▼
Companion Host Multiplataforma — Node.js Puro (companion/host.mjs)
  ├─ protocol.mjs      → Framing binário Native Messaging (fila drain, cap 950 KiB, console.log->stderr)
  ├─ binaries.mjs      → Descoberta cross-platform de yt-dlp/ffmpeg (WinGet depth-3), versões e --js-runtimes
  ├─ format-utils.mjs  → Presets seguros, legendas manuais+auto, playlists, parser OVDH_PROG / OVDH_PP
  ├─ drive-upload.mjs  → Upload Resumível Drive API v3 (Auth em PUT, 308 sem Range=0, 401 timeout 20s)
  ├─ zip-file.mjs      → PKZIP/ZIP64 STORE 2 passadas sem Bit 3 (BigInt, Windows Explorer 100% compatível)
  └─ Job Manager       → --no-simulate, --ignore-config, --match-filter anti-live, fs.mkdtemp, kill tree
```

### 5.1 Módulos e detalhes críticos de implementação

- **`shared/package.json`:** `{ "type": "module" }` para interoperabilidade limpa de `shared/subtitle-utils.js` (e `shared/youtube-utils.js`) em Node.js 18+.
- **`shared/youtube-utils.js` (puro browser + Node, zero `node:*`):** classificador determinístico de URLs do YouTube:
  - `watch?v=...`, `shorts/<id>`, `youtu.be/<id>`, `live/<id>` → vídeo individual (`kind: 'video'` ou `'short'`, preservando `playlistId` quando houver `?list=` normal)
  - `playlist?list=<id>` → playlist pura (com `isPrivateList: true`, `privateListKind: 'WL'|'LL'` para listas privadas e `isMix: true` para `RD...`, ambos bloqueados para `probe_playlist` com aviso amigável)
  - `watch?v=...&list=<id>` → vídeo com `playlistId`/`playlistUrl` quando lista normal (`PL...`, `OLAK...`, `UU...`), ou apenas vídeo individual quando `list=RD...` (mix infinito ignorado) ou `list=WL`/`LL` (`isPrivateList: true`, exibindo aviso amigável de que a lista privada exige login).
- **`companion/format-utils.mjs`:**
  - **Vídeo/Áudio (`download`):** sempre usa `--no-simulate --progress --no-colors --ignore-config --no-playlist --match-filter "!is_live & live_status!=is_upcoming" --newline` (pois `--print` ativa `--quiet` implicitamente!), com leitura de `OVDH_PROG|` / `OVDH_PP|` em **ambos `stdout` e `stderr`**:
    - `--progress-template "download:OVDH_PROG|%(info.vcodec)s|%(info.acodec)s|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate|NA)s|%(progress.speed|NA)s|%(progress.eta|NA)s|%(progress.status)s"`
    - `--progress-template "postprocess:OVDH_PP|%(progress.postprocessor)s|%(progress.status)s"`
    - `--print "after_move:OVDH_FILE|%(filepath)s"` (+ fallback escaneando o `jobTmpDir` caso `after_move` não emita; detectar `does not pass filter` quando exit code for `0` em lives/estreias).
  - **Resolução correta em Shorts/verticais e ultrawide:** classificar pelo lado menor (`shortEdge = min(w, h)`) com ajuste ultrawide (`w >= 3840 ? 2160 : w >= 2560 ? 1440 : w >= 1920 ? 1080 : shortEdge`); selecionar no `yt-dlp` com `-S "res:${H},vcodec:h264,ext:mp4:m4a"` (≤1080p com FFmpeg), `-S "res:${H},ext:mp4:m4a"` (1440p/2160p com FFmpeg), ou `-f "b[ext=mp4]/b" -S "res:${H}"` (sem FFmpeg), derivando sempre a extensão final do arquivo real gravado pelo `yt-dlp`.
  - **Progresso monotônico dinâmico:** rastreia `sawVideoOnly` — quando há vídeo-only + áudio-only, mapeia vídeo `0–85%`, áudio `85–95%` e `OVDH_PP` `96–99%` (`status: 'muxing'`); em downloads somente áudio (`audio_m4a`/`audio_mp3`) ou single-stream muxed, mapeia `0–95%` continuamente sem pular para `85%`. Em `"NA"`, nunca emite `NaN`.
  - **Legendas (`subtitleLang`):** fluxo dedicado com `--skip-download --no-simulate --ignore-config --no-playlist --sub-format vtt/best` + `--write-subs` (se `!subtitleAuto`) ou `--write-auto-subs` (se `subtitleAuto`) + `--sub-langs=<lang>` gravando em `jobTmpDir` (`-o "sub.%(ext)s"`). Descarta `"live_chat"` no `probe`, localiza `*.vtt` (converte via `vttToSrt`) ou fallback `*.srt` em `jobTmpDir`, validando saída não-vazia (funciona mesmo sem `ffmpeg`).
  - **Compatibilidade sem `ffmpeg`:** quando `!ffmpeg.installed`, desabilita presets que exigem merge/transcode (vídeos DASH > 720p sem mux nativo e MP3) na UI e no host, liberando `best` progressivo, formatos progressivos muxados, M4A nativo e legendas `.srt`.
- **`companion/drive-upload.mjs` (+ correção equivalente em `shared/gdrive-client.js`):**
  - Envia `Authorization: Bearer ${token}` no `POST` de criação da sessão resumível, em **todo `PUT` de chunk**, no upload 0-byte e na consulta de offset (`PUT` `Content-Range: bytes */<total>`).
  - Em **`HTTP 308`**: quando o header `Range` estiver ausente, trata explicitamente como **`offset = 0`**; sempre que `nextOffset <= prevOffset` (sem progresso real), incrementa contador de estagnação (máx. 4 tentativas, evitando loop infinito).
  - Em **`HTTP 401`**: solicita `drive_refresh_token` ao Service Worker com **timeout de 20s** (com limite de 1 retry no `initSession` para evitar recursão infinita); em `batch_download`, propaga o token renovado para os itens restantes do lote.
  - Suporta arquivos de **0 bytes** (`PUT` direto com `Authorization` e `Content-Length: 0`), leitura resistente a short reads em `fileHandle.read`, múltiplos exatos de 4 MiB, `Content-Type` correto por extensão (`.mp4`, `.mkv`, `.webm`, `.m4a`, `.mp3`, `.srt`, `.zip`), e em `destination === 'both'` entrega o arquivo local **antes** do upload (nunca apaga o arquivo local se o upload ao Drive falhar). `uploadBaseUrl` nunca é aceito via Native Messaging (apenas injetado em testes).
  - Sanitiza `ya29\.[A-Za-z0-9._-]+` e `Bearer\s+\S+` de qualquer erro/log e zera o token em memória no `finally`.
- **`companion/zip-file.mjs`:**
  - Construtor **PKZIP / ZIP64 modo `STORE`** incremental (`createStreamingZipWriter(outPath)` com `addFile` + `finalize` e wrapper `buildStreamingZipFile`) em **2 passadas em streaming por arquivo** (buffer de 64 KiB, < 2 MB de RAM), permitindo que `batch_download` empacote e apague cada vídeo imediatamente após baixá-lo (sem pico de 2× o tamanho da playlist em disco):
    - *Passada 1:* calcula CRC-32 IEEE 802.3 + tamanho exato via `fs.stat(..., { bigint: true }).size`.
    - *Passada 2:* escreve Local File Header com **`flags = 0x0800` (UTF-8, SEM Bit 3 Data Descriptor)** e **`versionNeeded = 45` + bloco extra ZIP64 `0x0001` conforme APPNOTE §4.5.3** (`16B` uncompressed+compressed no Local Header quando `size >= 0xFFFFFFFFn`; campos condicionais no CD) — 100% compatível com Windows Explorer, macOS Archive Utility e Linux `unzip` — usando `BigInt` (`writeBigUInt64LE`) e sanitizando `archiveName` contra Zip Slip (`..`, `/` inicial). Falha explicitamente em `batch_download` se 0 arquivos válidos forem baixados (nunca gera `.zip` vazio de 22 bytes).
- **`companion/install.mjs` / `uninstall.mjs`:**
  - Valida `ExtensionId` estritamente contra `/^[a-p]{32}$/`.
  - Faz **merge deduplicado** em `allowed_origins` se o manifesto já existir (suporta `--replace` para sobrescrever).
  - Registra todos os 4 navegadores Chromium por SO:
    - Windows (`reg.exe`, sem Admin): `HKCU\Software\Google\Chrome`, `Microsoft\Edge`, `BraveSoftware\Brave-Browser`, `Chromium`.
    - macOS: `~/Library/Application Support/Google/Chrome`, `Microsoft Edge`, `BraveSoftware/Brave-Browser`, `Chromium`.
    - Linux: `~/.config/google-chrome`, `microsoft-edge`, `BraveSoftware/Brave-Browser`, `chromium` — além de detectar Chromium Snap (`~/snap/chromium`) ou Flatpak e imprimir aviso claro sobre a limitação de sandbox.

---

## 6. Protocolo Native Messaging (Mensagens)

Todas as mensagens incluem `reqId` (RPC) ou `jobId` (streaming de longa duração).

### Extensão → Host
| `action` | Campos principais | Comportamento |
| :--- | :--- | :--- |
| `ping` | `reqId` | Retorna `{ ok, version: '3.1.0', platform, nodeVersion, ytdlp: { installed, version, path, supportsJsRuntimes }, ffmpeg: { installed, version, path }, downloadsDir }`. |
| `probe` | `reqId`, `url` | Executa `yt-dlp --dump-single-json --no-playlist --ignore-config --no-warnings --skip-download -- <url>` (timeout 45s). Retorna `{ title, uploader, duration, thumbnail, isLive, liveStatus, presets[], subtitles[], webpageUrl, extractor }`. |
| `probe_playlist` | `reqId`, `url`, `maxItems` (padrão 250) | Executa `yt-dlp --flat-playlist --dump-single-json --ignore-config --no-warnings --playlist-end <maxItems+1> -- <url>` (timeout 90s). Retorna `{ title, uploader, totalCount, truncated, entries[] }`. |
| `download` | `reqId`, `jobId`, `url`, `preset`, `formatId?`, `subtitleLang?`, `subtitleAuto?`, `filename`, `subfolder`, `destination` (`local`\|`gdrive`\|`both`), `drive?` (`{ accessToken, folderId }`) | Valida entrada e envia ack síncrono `{ type: 'response', reqId, ok }` antes de iniciar. Baixa vídeo, áudio ou legenda (`.vtt → .srt` em JS puro), faz merge via `ffmpeg` quando aplicável, entrega em `Downloads` e/ou Google Drive e transmite progresso. |
| `batch_download` | `reqId`, `jobId`, `items[]` (máx. 250), `preset`, `packZip` (boolean), `zipFilename`, `subfolder`, `destination`, `drive?` | Valida entrada e envia ack síncrono `{ type: 'response', reqId, ok }`. Baixa sequencialmente (1 por vez para evitar HTTP 429), pulando automaticamente lives (`--match-filter`), emite delta `itemStatePatch` (`{ state, label, detail? }`); quando `packZip: true`, empacota incrementalmente via `createStreamingZipWriter` e falha explicitamente se 0 arquivos forem válidos. |
| `cancel` | `jobId` | Encerra a árvore de processos (`taskkill /T /F` no Windows; `kill(-pid)` no POSIX), aborta upload Drive e limpa arquivos temporários. |
| `drive_token_reply` | `jobId`, `ok`, `accessToken?`, `folderId?`, `error?` | Resposta do Service Worker ao evento `drive_refresh_token` (aguardada com timeout de 20s). |

### Host → Extensão
- `{ type: 'response', reqId, ok, ...data, error? }` — resposta de `ping`, `probe`, `probe_playlist`.
- `{ type: 'job_progress', jobId, patch }` — schema alinhado ao `bg_downloads` existente: `source: 'companion'`, `status` estritamente em `['analyzing','downloading','muxing','uploading','completed','cancelled','error']` (compatível com `clear_done`; fase de empacotamento ZIP usa `status: 'muxing', phase: 'zipping'`), `phase` (`video`\|`audio`\|`muxing`\|`zipping`\|`uploading`\|`batch_zip`\|`batch_individual`), `percent`, `downloadedBytes`, `totalBytes`, `speedBps`, `etaSeconds`, `filename`, `completed`, `total`, `okCount`, `failed`, `itemStatePatch`, `driveFileId`, `driveWebViewLink`, `localPath`, `error`.
- `{ type: 'keepalive' }` — heartbeat leve enviado a cada 15s enquanto houver jobs ativos no host para manter o Service Worker MV3 acordado em merges longos.
- `{ type: 'drive_refresh_token', jobId, subfolder }` — solicita renovação silenciosa do token OAuth ao Service Worker em caso de `HTTP 401`.

---

## 7. Experiência de Usuário (OpenVDH Studio) e Integração na Extensão

### 7.1 Pop-up (`popup/popup.html`, `popup/popup.js`, `popup/popup.css`)
1. **Verificação do Companion independente do escopo:** executar `COMPANION_PING` na inicialização mesmo quando o usuário estiver com `viewScope === 'all'`, e ler explicitamente `Boolean(res.ytdlp?.installed)` / `Boolean(res.ffmpeg?.installed)` (corrigindo o check truthy de objeto).
2. **Companion desconectado ou sem `yt-dlp` (no YouTube):**
   - Exibe **Cartão de Setup OpenVDH Studio** com status individual (`Companion Host`, `yt-dlp`, `ffmpeg`), seletor de SO (`Windows` | `macOS` | `Linux`), comandos prontos com botão **Copiar** já preenchidos com `chrome.runtime.id` (`node companion/install.mjs <ID>`), botão **Testar conexão** (que ao conectar dispara o `probe` automaticamente) e botão secundário **Copiar comando `yt-dlp`**.
3. **Companion conectado em vídeo ou Short do YouTube (`Aba atual`):**
   - Exibe cabeçalho compacto (título, canal, duração, badge `YouTube · Companion`) e lista de cards Studio:
     - **Se `isLive: true`:** exibe badge `AO VIVO` + aviso amigável e desabilita botões de download.
     - **Vídeo MP4:** `2160p 4K`, `1440p`, `1080p`, `720p`, `480p`, `360p` (apenas as resoluções existentes, marcando indisponíveis que exigem `ffmpeg` quando ele faltar).
     - **Áudio:** `Áudio M4A (Original)` e `Áudio MP3 (320 kbps)`.
     - **Legendas (integradas à aba `Legendas` e contador `count-subtitle`):** manuais + automáticas (`{ lang, label, isAuto }`), priorizando original + `pt`/`pt-BR`/`en`/`es` + até 15 idiomas populares; ocultando/deduplicando `.vtt` residuais do `webRequest` no YouTube.
   - Respeita a pílula global `PC` | `Drive` | `Ambos`.
   - **Playlist no vídeo (`watch?v=...&list=...`):** exibe barra **`Playlist detectada · Abrir playlist no Lote`** apenas para playlists normais (`PL...`, `OLAK...`, `UU...`); ignora Mixes infinitos (`RD...`); exibe aviso amigável em `WL`/`LL`.
4. **Companion conectado em Playlist pura (`youtube.com/playlist?list=...`):**
   - Consulta `probe_playlist`, exibe título + quantidade de vídeos e botões **`Abrir playlist no Lote (N vídeos)`** e **`Baixar tudo (Melhor MP4)`**.
5. **Companion conectado em outros sites (1.000+ sites):**
   - Mantém o sniffer nativo intacto; oferece botão discreto **"Extrair via Companion"** no rodapé e no Empty State para acionar `probe` sob demanda na aba ativa.
6. **Bandeja `bg_downloads` (`renderBgDownloads`):**
   - Oculta botão **Pausar** quando `job.source === 'companion'` (mantém **Cancelar `✕`** roteado ao Companion).
   - Renderiza `speedBps` + `etaSeconds` e textos claros por fase (`Baixando vídeo...`, `Baixando áudio...`, `Mesclando via FFmpeg...`, `Empacotando ZIP...`, `Baixando lote (X/Y)...`, `Enviando ao Drive...`).

### 7.2 Explorador em Lote (`batch/batch.html`, `batch/batch.js`)
- Suporta abertura via `?companionUrl=<URL>` preenchendo e iniciando a varredura automaticamente.
- Em `select-scan-mode`, adiciona **`Companion (YouTube / Playlists / 1.000+ sites)`** e intercepta URLs do YouTube em `scanSingleUrl` **antes** de `scanFastWithIframes` / `SCAN_URL_DEEP_TAB` mesmo no modo **`Auto Inteligente`**.
- Expande `select-quality` com `Áudio M4A` e `Áudio MP3` (mapeando para `'best'` caso o lote misture itens web HLS/DASH).
- Roteia todos os itens selecionados do Companion (com ou sem `1 único .ZIP`) via `batch_download` sequencial no host, rastreando `activeCompanionJobId` no botão **`Cancelar`**, enviando `subfolder: ''` quando `packZip: true` (evitando `OpenVDH_Lote/OpenVDH_Lote.zip`). Em lotes mistos (web + Companion), executa os dois pipelines separadamente de forma transparente.

### 7.3 Service Worker (`background/service-worker.js` e `shared/companion-bridge.js`)
- `shared/companion-bridge.js` passa a encapsular o cliente persistente `connectNative` com timeout de ociosidade de 60s, fila de RPCs com `reqId`, handlers de `job_progress` / `drive_refresh_token` / `onDisconnect` e cancelamento por `jobId`.
- `CONTROL_BG_DOWNLOAD`: quando `command === 'cancel'` e `job.source === 'companion'`, envia `{ action: 'cancel', jobId }` ao Companion (ou marca `cancelled` imediatamente se o port não estiver ativo).
- `PING_SW`: adiciona `'COMPANION_V31'` e sobe `SW_VERSION` para `'3.1.0'`.

---

## 8. Decisões Deixadas ao Implementador

- Layout exato de classes CSS do cartão de setup do Companion em `popup/popup.css` (obedecendo aos tokens de `shared/design-system.css` em *Obsidian Dark* e *Studio Daylight*).
- Mapeamento detalhado de mensagens de erro do `yt-dlp` (DRM, privado, indisponível, HTTP 429, ausência de `ffmpeg`) para frases curtas em PT-BR.
- Detalhes visuais da exibição de versão de `yt-dlp` e `ffmpeg` na gaveta de Preferências (`settings-drawer`).

---

## 9. Estratégia de Verificação e Testes

1. **Suíte Node.js do Companion (`tests/companion.test.mjs`, `node:test` nativo — zero deps):**
   - `protocol.mjs`: framing binário fragmentado, múltiplos frames por chunk, UTF-8 acentuado, proteção de limite 950 KiB e rejeição de frame inválido.
   - `binaries.mjs`: descoberta WinGet profundidade 3 (mock de árvore de diretórios), detecção de `--js-runtimes`.
   - `format-utils.mjs`: normalização de JSON YouTube (4K/1080p60/720p/M4A/MP3, legendas manuais + auto com cap, `isLive: true`, gating sem `ffmpeg`), `--flat-playlist` (filtrando Private/Deleted e `truncated`), parser `OVDH_PROG` (incluindo `"NA"` e progresso monotônico vídeo→áudio) + `OVDH_PP`, sanitização de URLs/subpastas/legendas/nomes reservados Windows (`CON`, `NUL`, `../`, `file://`, `--exec`).
   - `zip-file.mjs`: ZIP 2 passadas sem Bit 3 (`flags === 0x0800`), CRC-32 IEEE 802.3, deduplicação case-insensitive, verificação estrutural ZIP64 com `BigInt` e remoção dos temporários.
   - `drive-upload.mjs`: mock `http.Server` validando `Authorization: Bearer` em `PUT`/status, alinhamento 256 KiB, `HTTP 308` **sem `Range`** voltando para `offset = 0`, `HTTP 503` retry, arquivo 0-byte, renovação `HTTP 401` (sucesso e timeout) e sanitização de token em erros.
   - `install.mjs`: resolução de caminhos para `win32`/`darwin`/`linux`, merge de `allowed_origins`, rejeição de `ExtensionId` inválido e ausência de BOM no `.cmd`.
2. **Suíte Chromium (`tests/test-runner.html`):**
   - Testes para `shared/youtube-utils.js` (vídeo, Shorts, `youtu.be`, playlist pura, vídeo em playlist normal, Mix `RD...`, listas privadas `WL`/`LL`) e correções do `shared/gdrive-client.js` (`Authorization` em `PUT` + `HTTP 308` sem `Range`).
3. **GitHub Actions (`.github/workflows/ci.yml`):**
   - Incluir `companion/*.mjs` e `tests/*.mjs` na validação de sintaxe (`node --check`) e adicionar passo `node --test tests/companion.test.mjs` antes da suíte de Chromium headless.
4. **Validação ponta-a-ponta na máquina local:**
   - Instalar `yt-dlp` (`winget install yt-dlp.yt-dlp`), executar `node companion/install.mjs <EXTENSION_ID>`, validar `ping`, `probe`, `probe_playlist` e download real (PC e Google Drive).
