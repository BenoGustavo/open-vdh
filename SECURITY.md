# Política de Segurança & Privacidade

## Compromisso de Privacidade

- **Zero telemetria**: o OpenVDH não coleta analytics, histórico de navegação nem métricas de uso.
- **Processamento 100% local**: detecção de mídia, descriptografia AES-128, remux TS→MP4, mux Vídeo+Áudio e empacotamento `.ZIP` acontecem integralmente no seu navegador.
- **Google Drive opcional e com escopo mínimo**:
  - A autenticação OAuth 2.0 usa exclusivamente o Client ID configurado pelo próprio usuário (`chrome.identity.launchWebAuthFlow`).
  - O escopo solicitado é apenas `https://www.googleapis.com/auth/drive.file` (acesso restrito a arquivos e pastas criados ou indicados pela extensão — sem acesso amplo ao restante do seu Google Drive).
  - Os uploads vão diretamente do navegador para `googleapis.com`, sem passar por nenhum servidor de terceiros.
- **Respeito a DRM**: a extensão não contorna nem descriptografa streams protegidos por DRM (Widevine, FairPlay, PlayReady ou `SAMPLE-AES`).

## Como reportar vulnerabilidades

Se você encontrar alguma falha de segurança (ex.: XSS em páginas da extensão, vazamento de cabeçalhos/tokens ou falha de validação no Companion App):

1. **Não** abra uma issue pública com detalhes exploráveis.
2. Utilize a aba **Security → Report a vulnerability** no GitHub (Private Vulnerability Reporting) ou entre em contato diretamente com o mantenedor pelo perfil do GitHub.
3. Inclua passos para reproduzir, versão da extensão e navegador utilizado.
