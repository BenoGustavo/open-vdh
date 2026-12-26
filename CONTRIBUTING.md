# Contribuindo com o OpenVDH

Contribuições são muito bem-vindas! O **OpenVDH** é 100% open-source (MIT), sem etapa de build e sem dependências externas.

## Configuração rápida do ambiente

1. Faça um fork e clone o repositório:
   ```bash
   git clone https://github.com/BenoGustavo/open-vdh.git
   cd open-vdh
   ```
2. Abra `chrome://extensions` (Chrome, Edge ou Brave), ative **Modo do desenvolvedor** e clique em **Carregar sem compactação** apontando para a pasta do projeto.
3. Após editar qualquer arquivo, clique em **Atualizar (↻)** no cartão da extensão em `chrome://extensions`.

## Princípios do projeto

- **Zero dependências externas & zero build step**: ES Modules puros prontos para rodar direto no navegador (com `shared/package.json` habilitando `"type": "module"` para execução compartilhada em Node.js).
- **Privacidade em primeiro lugar**: zero telemetria, zero rastreamento e zero servidores intermediários.
- **Compatibilidade Manifest V3**: respeitar os limites de Service Worker e Offscreen Document do Chromium.
- **Design System unificado**: utilize sempre os tokens CSS de `shared/design-system.css` para garantir consistência entre os temas **Obsidian Dark** e **Studio Daylight**.

## Rodando os testes automatizados

Execute a suíte Node.js do Companion App (`31/31 passed`) e abra `tests/test-runner.html` no Chrome com `--allow-file-access-from-files` (ou via Chrome headless):

```bash
node --test tests/companion.test.mjs
```

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --headless=new --no-sandbox --disable-gpu --disable-audio-output `
  --allow-file-access-from-files --virtual-time-budget=30000 --dump-dom `
  "file:///$(Resolve-Path tests/test-runner.html)"
```

Certifique-se de que todos os testes passam (`31/31` no Node.js e `17/17 PASSED, 0 FAILED` no Chromium) antes de abrir um Pull Request.

## Padrão de Commits

Utilizamos **Conventional Commits**:

- `feat(escopo): nova funcionalidade`
- `fix(escopo): correção de bug`
- `style(ui): ajustes visuais / Design System`
- `refactor(escopo): refatoração sem mudança de comportamento`
- `test(escopo): adição ou melhoria de testes`
- `docs(escopo): documentação`
- `chore(escopo): manutenção / CI`
