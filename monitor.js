// Monitor local do proxy MCP — sem dependências (Node 22+)
// Uso: node monitor.js   →  abre http://localhost:3007
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PROXY = process.env.MCP_PROXY_URL || 'http://localhost:3006';
const SSE_PATH = process.env.MCP_SSE_PATH || '/sse';
const PORT = Number(process.env.MONITOR_PORT || 3007);
const CONFIG_FILE = path.join(__dirname, 'config.json');
const PAGE_FILE = path.join(__dirname, 'monitor.html');
const CHAT_FILE = path.join(__dirname, 'chat.html');
const CHATS_FILE = path.join(__dirname, 'chats.json');

// ---------- histórico de conversas (sobrevive a fechar a página e reiniciar) ----------
let chats = {};
try { chats = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf8')) || {}; } catch { chats = {}; }
let salvarChatsT = null;
function salvarChats() {
  clearTimeout(salvarChatsT);
  salvarChatsT = setTimeout(() => {
    try { fs.writeFileSync(CHATS_FILE + '.tmp', JSON.stringify(chats)); fs.renameSync(CHATS_FILE + '.tmp', CHATS_FILE); }
    catch (e) { log('Não salvei o histórico: ' + e.message); }
  }, 500);
}
// Ponte via extensão MCP Local no seu Chrome (sem Chromium/Playwright)
const { PonteExtensao } = require('./ponte-extensao');
const ponte = new PonteExtensao({
  pasta: __dirname,
  log: (...a) => log(a.join(' ')),
});

const state = {
  proxyUp: false,
  health: null,          // texto retornado por /health (ou null se não existir)
  sseConnected: false,
  sessionEndpoint: null,
  serverInfo: null,
  tools: [],
  lastToolsUpdate: null,
  lastError: null,
  log: [],
};

function log(msg) {
  const line = `[${new Date().toLocaleTimeString('pt-BR')}] ${msg}`;
  state.log.unshift(line);
  state.log = state.log.slice(0, 60);
  console.log(line);
}

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch (e) { return { error: 'Não foi possível ler config.json: ' + e.message }; }
}

// ---------- Cliente MCP via SSE ----------
let nextId = 1;
const pending = new Map();
let abortCtl = null;
let reconnectTimer = null;

async function connectSSE() {
  clearTimeout(reconnectTimer);
  abortCtl = new AbortController();
  state.sessionEndpoint = null;
  try {
    const res = await fetch(PROXY + SSE_PATH, {
      headers: { Accept: 'text/event-stream' },
      signal: abortCtl.signal,
    });
    if (!res.ok) throw new Error(`SSE respondeu HTTP ${res.status}`);
    state.sseConnected = true;
    log('Conectado ao SSE do proxy');
    readStream(res.body).catch(onDisconnect);
  } catch (e) {
    onDisconnect(e);
  }
}

function onDisconnect(err) {
  if (state.sseConnected) log('SSE desconectado: ' + (err && err.message));
  state.sseConnected = false;
  state.sessionEndpoint = null;
  state.lastError = err ? err.message : 'desconectado';
  for (const [, p] of pending) p.reject(new Error('conexão perdida'));
  pending.clear();
  try { abortCtl && abortCtl.abort(); } catch {}
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connectSSE, 5000);
}

async function readStream(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    buf = buf.replace(/\r\n/g, '\n');
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = 'message';
      const data = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      handleEvent(event, data.join('\n'));
    }
  }
  throw new Error('stream encerrado pelo proxy');
}

function handleEvent(event, data) {
  if (event === 'endpoint') {
    state.sessionEndpoint = new URL(data, PROXY).toString();
    initialize().catch(e => log('Falha ao inicializar: ' + e.message));
    return;
  }
  if (event !== 'message' || !data) return;
  let msg;
  try { msg = JSON.parse(data); } catch { return; }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? p.reject(new Error(msg.error.message || 'erro MCP')) : p.resolve(msg.result);
  } else if (msg.method === 'notifications/tools/list_changed') {
    refreshTools();
  }
}

async function post(payload) {
  if (!state.sessionEndpoint) throw new Error('sem sessão SSE ativa');
  const r = await fetch(state.sessionEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!r.ok && r.status !== 202) throw new Error(`POST HTTP ${r.status}`);
}

function rpc(method, params, timeoutMs = 30000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout em ${method}`)); }, timeoutMs);
    pending.set(id, {
      resolve: v => { clearTimeout(t); resolve(v); },
      reject: e => { clearTimeout(t); reject(e); },
    });
    post({ jsonrpc: '2.0', id, method, params }).catch(e => {
      clearTimeout(t); pending.delete(id); reject(e);
    });
  });
}

async function initialize() {
  const res = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'mcp-monitor-local', version: '1.0.0' },
  });
  state.serverInfo = res && res.serverInfo;
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  log('Sessão MCP inicializada' + (state.serverInfo ? ` (${state.serverInfo.name})` : ''));
  await refreshTools();
}

async function refreshTools() {
  try {
    const all = [];
    let cursor;
    do {
      const res = await rpc('tools/list', cursor ? { cursor } : {});
      all.push(...((res && res.tools) || []));
      cursor = res && res.nextCursor;
    } while (cursor);
    if (all.length !== state.tools.length) log(`${all.length} ferramentas disponíveis`);
    state.tools = all.map(t => ({ name: t.name, description: t.description || '', schema: t.inputSchema || null }));
    state.lastToolsUpdate = new Date().toISOString();
    state.lastError = null;
  } catch (e) {
    state.lastError = e.message;
    log('Erro ao listar ferramentas: ' + e.message);
  }
}

// ---------- Saúde do proxy ----------
async function checkHealth() {
  try {
    const r = await fetch(PROXY + '/health', { signal: AbortSignal.timeout(3000) });
    state.proxyUp = true;
    state.health = r.ok ? (await r.text()).slice(0, 200) : null;
  } catch {
    state.proxyUp = false;
    state.health = null;
  }
}

// Agrupa ferramentas por servidor do config.json (se o proxy usar prefixo no nome)
function groupTools(config) {
  const names = Object.keys((config && config.mcpServers) || {});
  const groups = {};
  for (const t of state.tools) {
    const owner = names.find(n => {
      const lower = t.name.toLowerCase(), nl = n.toLowerCase();
      return ['.', '_', '__', '-', ':', '/'].some(sep => lower.startsWith(nl + sep));
    });
    const key = owner || (names.length === 1 ? names[0] : 'ferramentas');
    (groups[key] = groups[key] || []).push(t);
  }
  return groups;
}

// ---------- Servidor HTTP do monitor ----------
function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const partes = []; let tam = 0;
    req.on('data', c => { partes.push(c); tam += c.length; if (tam > 5e6) req.destroy(); });
    req.on('end', () => { const b = Buffer.concat(partes).toString('utf8'); try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // só páginas do próprio localhost podem usar a API (protege contra sites externos)
  const origin = req.headers.origin;
  // a extensão MCP Local (chrome-extension://) só pode usar as rotas /api/ext/*
  const daExtensao = !!origin && /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
  if (origin && !daExtensao && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) { res.writeHead(403); return res.end('origem não permitida'); }
  if (daExtensao && !url.pathname.startsWith('/api/ext/')) { res.writeHead(403); return res.end('origem não permitida'); }
  if (url.pathname.startsWith('/api/ext/')) {
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' });
      return res.end();
    }
    try {
      if (req.method === 'GET' && url.pathname === '/api/ext/comandos') return sendJSON(res, 200, await ponte.buscarComandos(Number(url.searchParams.get('espera') || 20) * 1000, res));
      if (req.method === 'GET' && url.pathname === '/api/ext/prefs') return sendJSON(res, 200, ponte.lerPrefs());
      if (req.method === 'POST' && url.pathname === '/api/ext/estado') { ponte.receberEstado(await readBody(req)); return sendJSON(res, 200, { ok: true }); }
      if (req.method === 'POST' && url.pathname === '/api/ext/resultado') { ponte.receberResultado(await readBody(req)); return sendJSON(res, 200, { ok: true }); }
    } catch (e) { return sendJSON(res, 500, { error: e.message }); }
    return sendJSON(res, 404, { error: 'rota desconhecida' });
  }
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/chat')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(CHAT_FILE));
    }
    if (req.method === 'GET' && url.pathname === '/monitor') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(PAGE_FILE));
    }
    // ---------- Histórico de conversas ----------
    if (url.pathname === '/api/chats' && req.method === 'GET') {
      return sendJSON(res, 200, Object.values(chats).map(({ itens, ...c }) => ({ ...c, mensagens: (itens || []).length }))
        .sort((a, b) => b.atualizadoEm - a.atualizadoEm));
    }
    if (url.pathname === '/api/chats/um' && req.method === 'GET') return sendJSON(res, 200, chats[url.searchParams.get('id')] || null);
    if (url.pathname === '/api/chats/salvar' && req.method === 'POST') {
      const c = await readBody(req);
      if (!c.id || !/^[\w-]{4,64}$/.test(c.id)) return sendJSON(res, 400, { error: 'id inválido' });
      const antes = chats[c.id] || {};
      chats[c.id] = {
        id: c.id, site: String(c.site || antes.site || ''), titulo: String(c.titulo || antes.titulo || 'Nova conversa').slice(0, 120),
        url: String(c.url || antes.url || ''), criadoEm: antes.criadoEm || Date.now(), atualizadoEm: Date.now(),
        itens: Array.isArray(c.itens) ? c.itens.slice(-400) : (antes.itens || []),
      };
      salvarChats();
      return sendJSON(res, 200, { ok: true });
    }
    if (url.pathname === '/api/chats/excluir' && req.method === 'POST') { const { id } = await readBody(req); delete chats[id]; salvarChats(); return sendJSON(res, 200, { ok: true }); }
    if (url.pathname === '/api/chats/renomear' && req.method === 'POST') { const { id, titulo } = await readBody(req); if (chats[id]) { chats[id].titulo = String(titulo || '').slice(0, 120); salvarChats(); } return sendJSON(res, 200, { ok: true }); }

    // ---------- Ponte (chat pelos sites de IA) ----------
    if (req.method === 'GET' && url.pathname === '/api/ponte/instrucoes') {
      try { return sendJSON(res, 200, await ponte.instrucoes(url.searchParams.get('site'))); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/ponte/recarregar-extensao') {
      try { return sendJSON(res, 200, await ponte.recarregarExtensao()); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/ponte/abrir-pasta') {
      try { return sendJSON(res, 200, ponte.abrirPasta()); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url.pathname.startsWith('/api/ponte/')) {
      const acao = url.pathname.slice('/api/ponte/'.length);
      if (req.method === 'GET' && acao === 'config') return sendJSON(res, 200, ponte.lerPrefs());
      if (req.method === 'GET' && acao === 'estado') return sendJSON(res, 200, await ponte.estado(url.searchParams.get('site'), url.searchParams.get('conv') || null));
      const body = req.method === 'POST' ? await readBody(req) : {};
      if (acao === 'conectar') return sendJSON(res, 200, await ponte.conectar(body.site));
      if (acao === 'enviar') { await ponte.enviar(body.site, String(body.texto || ''), !!body.novo, { conv: body.conv || null }); return sendJSON(res, 200, { ok: true }); }
      if (acao === 'config' && req.method === 'GET') return sendJSON(res, 200, ponte.lerPrefs());
      if (acao === 'config') return sendJSON(res, 200, await ponte.salvarPrefs(body.prefs || {}));
      if (acao === 'abrir') { await ponte.abrirUrl(body.site, String(body.url || ''), body.conv || null); return sendJSON(res, 200, { ok: true }); }
      if (acao === 'vincular') return sendJSON(res, 200, ponte.vincular(body.site, String(body.url || ''), body.conv || null));
      if (acao === 'fechar-conversa') { await ponte.fecharConversa(body.site, body.conv || null); return sendJSON(res, 200, { ok: true }); }
      if (acao === 'novo') { await ponte.novaConversa(body.site); return sendJSON(res, 200, { ok: true }); }
      if (acao === 'executar') { await ponte.executar(body.site, Number(body.msg), Number(body.tool), body.conv || null); return sendJSON(res, 200, { ok: true }); }
      if (acao === 'janela') { await ponte.janela(!!body.mostrar, body.site, body.conv || null); return sendJSON(res, 200, { ok: true }); }
      if (acao === 'fechar') { await ponte.fechar(); return sendJSON(res, 200, { ok: true }); }
      return sendJSON(res, 404, { error: 'ação desconhecida' });
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const config = readConfig();
      const servers = Object.entries(config.mcpServers || {}).map(([name, s]) => ({
        name,
        type: s.url ? 'remoto (url)' : 'stdio',
        target: s.url || [s.command, ...(s.args || [])].join(' '),
      }));
      return sendJSON(res, 200, {
        proxyUrl: PROXY,
        sseUrl: PROXY + SSE_PATH,
        proxyUp: state.proxyUp,
        health: state.health,
        sseConnected: state.sseConnected,
        sessionActive: !!state.sessionEndpoint,
        serverInfo: state.serverInfo,
        configError: config.error || null,
        servers,
        toolCount: state.tools.length,
        toolGroups: groupTools(config),
        lastToolsUpdate: state.lastToolsUpdate,
        lastError: state.lastError,
        log: state.log,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      if (!state.sseConnected) connectSSE(); else await refreshTools();
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/ferramentas') {
      if (!state.tools.length) await refreshTools();
      return sendJSON(res, 200, { ferramentas: state.tools, desligadas: ponte.lerPrefs().disabledTools || [] });
    }
    if (req.method === 'POST' && url.pathname === '/api/call') {
      const { name, args } = await readBody(req);
      if (!name) return sendJSON(res, 400, { error: 'informe o nome da ferramenta' });
      const result = await rpc('tools/call', { name, arguments: args || {} }, 60000);
      log(`Ferramenta executada: ${name}`);
      return sendJSON(res, 200, result);
    }
    res.writeHead(404); res.end('não encontrado');
  } catch (e) {
    sendJSON(res, 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  log(`Chat em http://localhost:${PORT}  |  Monitor em http://localhost:${PORT}/monitor  (proxy: ${PROXY}${SSE_PATH})`);
  checkHealth();
  connectSSE();
  setInterval(checkHealth, 5000);
  setInterval(() => { if (state.sessionEndpoint) refreshTools(); }, 30000);
});

// fecha o navegador da ponte junto com o monitor
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, async () => { await ponte.fechar(); process.exit(0); });
process.on('exit', () => { try { ponte.proc?.kill(); } catch {} });
