# Ambiente MCP local com proxy agregador

```
[Cliente MCP] -> [Proxy :3006 /sse] -> [desktop-commander (stdio) + outros]
                        ^
               [Monitor :3007] (página de status)
```

## Como usar
1. Dê dois cliques em **iniciar-tudo.bat**. Ele abre duas janelas (proxy e monitor) e o navegador em http://localhost:3007.
   Na primeira vez o `npx` baixa os pacotes, o que pode levar 1 a 2 minutos.
2. No cliente MCP (por exemplo, a extensão MCP SuperAssistant), use o endpoint: **http://localhost:3006/sse**
3. Para parar, feche as janelas do proxy e do monitor.

## Arquivos
| Arquivo | Função |
|---|---|
| `config.json` | Lista de servidores MCP agregados |
| `iniciar-proxy.bat` | Sobe o proxy na porta 3006 (SSE + /health) |
| `iniciar-monitor.bat` | Sobe a página de monitoramento na porta 3007 |
| `iniciar-tudo.bat` | Sobe os dois |
| `monitor.js` / `monitor.html` | Monitor (Node puro, sem dependências) |

## Endpoints do proxy
- SSE: `http://localhost:3006/sse`
- Mensagens (POST): `http://localhost:3006/message`
- Saúde: `http://localhost:3006/health` (retorna `ok`)

## Adicionar ou remover servidores
Edite o `config.json` e reinicie o proxy. Cada chave em `mcpServers` é um servidor:

```json
{
  "mcpServers": {
    "desktop-commander": { "command": "npx", "args": ["-y", "@wonderwhy-er/desktop-commander@latest"] },
    "meu-servidor-stdio": { "command": "npx", "args": ["-y", "pacote-mcp"], "env": { "API_KEY": "..." } },
    "meu-servidor-remoto": { "url": "https://exemplo.com/sse" }
  }
}
```

As ferramentas aparecem com o nome do servidor como prefixo (ex.: `desktop-commander.read_file`).

## Restringir as pastas do Desktop Commander
O Desktop Commander **não** lê `ALLOWED_DIRECTORIES` do `env`. A configuração é feita pela ferramenta
`set_config_value` e fica salva na configuração do próprio Desktop Commander.
O jeito mais fácil é pelo monitor, no card "Desktop Commander - pastas permitidas": coloque uma pasta por linha e clique em **Aplicar**.

- Lista vazia = acesso a todo o disco para operações de arquivo.
- Comandos de terminal **não** ficam restritos por essa lista.

## Opções úteis do proxy
`--port`, `--host`, `--ssePath`, `--messagePath`, `--outputTransport sse|streamableHttp|ws`,
`--healthEndpoint /health`, `--cors "http://origem"`, `--logLevel debug|info|none`.
Veja todas com `npx -y @srbhptl39/mcp-superassistant-proxy@latest --help`.

## Extensão MCP Local (pasta `mcp-local-extensao`) — recomendada
Nossa versão da MCP SuperAssistant (licença MIT), já configurada:
- Instruções colocadas sozinhas na 1ª mensagem de cada chat novo (geradas das ferramentas do proxy).
- `localhost:3006/sse` e Inserir/Enviar/Executar automático já ligados.
- Ações que alteram o PC (gravar, mover, rodar comando…) esperam o clique em **Executar**; leitura roda sozinha.
- Sem telemetria e sem configuração remota do autor. Interface em português.

Instalar: desative a MCP SuperAssistant original e a MCP Auto-Instruções em `chrome://extensions`, depois
**Carregar sem compactação** → `C:\Users\Main\Desktop\MCP\mcp-local-extensao`.
Ajustes: barra lateral → **Configurações** (Automação / Segurança / Tempos de espera).
Código-fonte: `mcp-local-codigo-fonte.zip` (build: `pnpm install` e `pnpm build`, a saída fica em `dist`).

A pasta `auto-instrucoes` é a solução antiga (companheira da SuperAssistant original) e não é necessária com a MCP Local.

## Anti-detecção (por que o DeepSeek reclamou e o que mudou)
Os sites percebem automação por três caminhos: fingerprint do navegador, eventos sintéticos
e ritmo. A ponte antiga (`ponte.js`) abria o Chromium de automação com `navigator.webdriver=true`.
Agora:
- `mcp-local-extensao/furtivo.js` (mundo MAIN, `document_start`) esconde os sinais: `webdriver`,
  plugins/mimeTypes, `window.chrome`, WebGL vendor/renderer, permissões, idiomas.
- `mcp-local-extensao/humanizar.js` põe rastro de humano: sequência de ponteiro + jitter no
  botão Enviar e teclas ao preencher a caixa.
- `ponte.js` passou a usar o **Chrome de verdade** (não o Chromium), com
  `--disable-blink-features=AutomationControlled`, `webdriver=false` e digitação tecla a tecla
  (curto) ou em blocos (longo), com pausas aleatórias.
- Proxy opcional: `set PONTE_PROXY=http://user:senha@host:porta` antes de iniciar.
- Desligar a humanização em um site/teste: `localStorage.mcpHumano = '0'`.

Se o DeepSeek limitou a conta, o cadastro novo em outro IP costuma resolver; o ritmo também
conta — evite muitas rodadas automáticas seguidas no mesmo chat.


## Chat próprio em http://localhost:3007 (ponte pela extensão)
Converse com DeepSeek, Qwen, Gemini, AI Studio e Z.ai direto nesta página. Desde a versão 0.9 da extensão
**não há mais Chromium**: a própria extensão MCP Local, no seu Chrome, faz a ponte com as abas dos sites
(usa as contas que você já tem logadas).

Uso:
1. Chrome aberto com a MCP Local 0.9+ ativa. Abra http://localhost:3007.
2. Clique no site → **Conectar**: ele abre numa janela do seu Chrome (deixe aberta; pode ficar atrás, só não minimize).
3. Escreva no chat. Ações que alteram o PC aparecem com o botão **Executar**.
4. Se o site pedir login/captcha, resolva na aba dele e volte.

Arquivos: `ponte-extensao.js` (servidor da ponte), rotas `/api/ext/*` no `monitor.js`.
Não são mais usados: `ponte.js`, `instalar-ponte.bat`, `perfil-ponte/` e `node_modules/` (podem ser apagados).
Atenção: os termos de uso desses sites não permitem automação; use por sua conta e risco.

## Ligar / reiniciar / parar (sem janelas)
- `iniciar-tudo.bat` — liga o proxy (3006) e o chat (3007) escondidos e abre http://localhost:3007.
- `iniciar-monitor.bat` / `iniciar-proxy.bat` — reinicia só um deles.
- `parar.bat` — desliga os dois.
Antes de ligar, a versão antiga é fechada (processo e janela). Os registros ficam em `logs\proxy.log` e `logs\monitor.log`.
