// Ponte via extensão: o chat em http://localhost:3007 conversa com as abas de IA abertas
// no SEU Chrome, através da extensão MCP Local. Sem Chromium/Playwright.
// Mesma interface do antigo ponte.js (o chat.html não precisa mudar).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SITES = require('./sites');

const esperar = ms => new Promise(r => setTimeout(r, ms));

// Preferências da extensão que a página do chat controla (mesmos nomes da extensão)
const PREFS_PADRAO = {
  autoInsert: true, autoSubmit: true, autoExecute: true, autoInstructions: true,
  confirmRiskyTools: true, safeFolders: ['C:\\Users\\Main\\Desktop\\MCP'], maxAutoRounds: 20,
  autoInsertDelay: 1, autoSubmitDelay: 1, autoExecuteDelay: 0,
  customInstructionsEnabled: false, customInstructions: '',
  disabledTools: [],
  toolReminder: true,
  maxResultChars: 12000,
  checker: true,
  checkerMaxContinuar: 3,
  maxResultCharsPorSite: { chatgpt: 12000, deepseek: 40000, qwen: 40000, gemini: 30000, aistudio: 60000, zai: 30000 },
};
function limparPrefs(p) {
  const o = {};
  for (const [k, v0] of Object.entries(PREFS_PADRAO)) {
    if (!(k in (p || {}))) continue;
    const v = p[k];
    if (typeof v0 === 'boolean') o[k] = !!v;
    else if (typeof v0 === 'number') { const n = Number(v); if (Number.isFinite(n)) o[k] = k === 'maxResultChars' ? Math.max(1000, Math.min(200000, Math.round(n))) : Math.max(0, Math.min(k === 'maxAutoRounds' ? 200 : 60, k === 'maxAutoRounds' ? Math.round(n) || 1 : n)); }
    else if (v0 && typeof v0 === 'object' && !Array.isArray(v0)) {
      // limite por site: { chatgpt: 12000, ... }
      const obj = {};
      for (const [sk, sv] of Object.entries(v && typeof v === 'object' ? v : {})) { const n = Number(sv); if (/^[a-z]{2,20}$/.test(sk) && Number.isFinite(n)) obj[sk] = Math.max(1000, Math.min(200000, Math.round(n))); }
      o[k] = obj;
    }
    else if (Array.isArray(v0)) o[k] = (Array.isArray(v) ? v : String(v || '').split(/\r?\n/)).map(x => String(x).trim()).filter(Boolean).slice(0, k === 'disabledTools' ? 500 : 50);
    else o[k] = String(v ?? '').slice(0, 20000);
  }
  return o;
}

class PonteExtensao {
  constructor({ pasta, log }) {
    this.pasta = pasta || __dirname;
    this.log = log || console.log;
    this.extVistaEm = 0;           // última vez que a extensão falou com o servidor
    this.extVersao = '';
    this.abas = {};                // site -> { tabId, snap, em }
    this.fila = [];                // comandos esperando a extensão buscar
    this.esperandoFila = [];       // respostas de long-poll paradas esperando comando
    this.pendentes = new Map();    // id do comando -> { resolve, reject, timer }
    this.conversas = {};           // site -> { usuario: [{texto, em}], ultimoTexto, mudouEm }
    this.arqPrefs = path.join(pasta, 'config-extensao.json');
    try { this.prefs = { ...PREFS_PADRAO, ...limparPrefs(JSON.parse(fs.readFileSync(this.arqPrefs, 'utf8'))) }; } catch { this.prefs = { ...PREFS_PADRAO }; }
    this.prefs.maxResultCharsPorSite = { ...PREFS_PADRAO.maxResultCharsPorSite, ...(this.prefs.maxResultCharsPorSite || {}) };
    this.janelaVisivel = false;
    this.proc = null; // compatibilidade com o monitor.js antigo
    this.timerVerificador = setInterval(() => this.verificar().catch(e => this.log('Verificador: ' + e.message)), 5000);
  }

  // ---------- verificador: percebe quando a conversa travou e tenta destravar sozinho ----------
  registrarChecker(site, msg, convId) {
    const conv = this.conversa(site, convId);
    conv.checker = { em: Date.now(), msg };
    this.log(`Verificador (${SITES[site]?.nome || site}): ${msg}`);
  }

  async verificar() {
    if (!this.prefs.checker || !this.extensaoConectada()) return;
    for (const conv of Object.values(this.conversas)) {
      const site = conv.site;
      if (!conv.usuario.length) continue; // só conversas iniciadas pelo chat
      const convId = conv.id.startsWith('site:') ? null : conv.id;
      const aba = this.abaDaConv(conv) || (convId ? null : this.abasDoSite(site)[0]);
      if (!aba || Date.now() - (aba.em || 0) > 15000) continue; // sem aba ou aba sem responder
      const tabId = aba.tabId;
      const e = await this.estado(site, convId);
      const c = e.conversa;
      if (!c) continue;
      const at = c.atividade || {};
      const itens = c.itens || [];
      const ult = itens[itens.length - 1];
      const parado = at.fase === 'parado' ? Math.min(at.ha || 0, at.semMudancaHa || 0) : 0;
      const chk = (conv.chk = conv.chk || { feito: {}, continuacoes: 0 });
      const umaVez = (chave, fn) => { if (chk.feito[chave]) return; chk.feito[chave] = Date.now(); return fn(); };
      const assinatura = `${itens.length}|${ult?.tipo}|${(ult?.ferramentas || []).map(t => t.estado).join(',')}`;
      try {
        // 1) erro do site (ex.: mensagem longa demais) → pede para continuar
        if (c.erroSite && at.fase !== 'pensando' && at.fase !== 'escrevendo') {
          await umaVez('erro|' + assinatura, async () => {
            if (chk.continuacoes >= this.prefs.checkerMaxContinuar) return this.registrarChecker(site, `o site mostrou erro ("${c.erroSite.slice(0, 60)}"), mas já pedi para continuar ${chk.continuacoes} vezes — esperando você.`, convId);
            chk.continuacoes++;
            this.registrarChecker(site, 'o site recusou a última mensagem — pedi para a IA continuar.', convId);
            await this.enviarDoChecker(site, convId, 'O site recusou a última mensagem (provavelmente grande demais) e o resultado não chegou até você. Continue de onde parou; se precisar ler algo grande, leia em partes menores.');
          });
          continue;
        }
        // 2) resultado da ferramenta não foi enviado de volta → aperta enviar de novo
        if (at.fase === 'enviando' && (at.ha || 0) > 15) {
          await umaVez('reenviar|' + assinatura, async () => {
            this.registrarChecker(site, 'o resultado da ferramenta ficou parado na caixa do site — apertei enviar de novo.', convId);
            await this.comando('reenviar', { site, tabId }, 20000).catch(() => {});
          });
          continue;
        }
        // 3) sua mensagem foi e o site não começou a responder
        if (ult?.tipo === 'usuario' && parado > 40) {
          await umaVez('semresposta|' + assinatura, async () => {
            this.registrarChecker(site, 'o site não começou a responder — apertei enviar de novo.', convId);
            await this.comando('reenviar', { site, tabId }, 20000).catch(() => {});
          });
          continue;
        }
        // 4) ferramenta pronta que não rodou sozinha (com o automático ligado e só leitura/segura)
        if (ult?.tipo === 'ia' && ult.indice != null && parado > 15 && this.prefs.autoExecute) {
          const ti = (ult.ferramentas || []).findIndex(t => t.estado === 'aguardando');
          const t = ti >= 0 ? ult.ferramentas[ti] : null;
          const curto = t ? String(t.nome).split('.').pop() : '';
          const soLeitura = /^(read_|list_|get_|search|find|browser_list|browser_get|browser_read|browser_screenshot|tool_lookup|get_tool_schema)/.test(curto);
          if (t && (soLeitura || !this.prefs.confirmRiskyTools)) {
            await umaVez(`exec|${ult.pos}|${ti}`, async () => {
              this.registrarChecker(site, `a ferramenta ${curto} estava pronta mas não rodou — executei.`, convId);
              await this.comando('executar', { site, msg: ult.indice, tool: ti, tabId }, 20000).catch(() => {});
            });
            continue;
          }
        }
        // 4b) a IA escreveu uma chamada com JSON quebrado (não virou ferramenta) → pede para refazer
        if (ult?.tipo === 'ia' && ult.ilegivel && parado > 20) {
          await umaVez('ilegivel|' + assinatura, async () => {
            if (chk.continuacoes >= this.prefs.checkerMaxContinuar) return this.registrarChecker(site, 'a última chamada de ferramenta veio com JSON quebrado; já pedi para refazer várias vezes — esperando você.', convId);
            chk.continuacoes++;
            this.registrarChecker(site, 'a última chamada de ferramenta veio com JSON quebrado e não rodou — pedi para a IA refazer.', convId);
            await this.enviarDoChecker(site, convId, 'Sua última chamada de ferramenta NÃO foi executada: o JSON veio inválido (provavelmente aspas ou quebras de linha sem escape dentro do valor). Refaça a mesma chamada com cada linha jsonl em JSON válido — dentro de "value" use \\" para aspas e \\n para quebras de linha. Coloque a cerca ```jsonl sozinha na linha.');
          });
          continue;
        }
        // 5) a IA parou depois de uma ferramenta que deu certo (o resultado deveria ter feito ela continuar)
        const ultTool = ult?.tipo === 'ia' ? (ult.ferramentas || [])[(ult.ferramentas || []).length - 1] : null;
        const acabouEmFerramenta = ultTool && ultTool.estado === 'ok' && /\[\[ferramenta:\d+\]\]\s*$/.test(ult.texto || '');
        if (acabouEmFerramenta && parado > 45) {
          await umaVez('continuar|' + assinatura, async () => {
            if (chk.continuacoes >= this.prefs.checkerMaxContinuar) return this.registrarChecker(site, `a IA parou depois da ferramenta; já pedi para continuar ${chk.continuacoes} vezes — esperando você.`, convId);
            chk.continuacoes++;
            this.registrarChecker(site, `a IA parou ${parado}s depois da ferramenta — pedi para continuar (${chk.continuacoes}/${this.prefs.checkerMaxContinuar}).`, convId);
            await this.enviarDoChecker(site, convId, 'Continue de onde parou. Se você estava esperando o resultado de uma ferramenta e ele não chegou, rode-a de novo.');
          });
        }
      } catch (err) {
        this.log('Verificador: ' + err.message);
      }
    }
  }

  async enviarDoChecker(site, convId, texto) {
    const conv = this.conversa(site, convId);
    const n = conv.chk?.continuacoes || 0;
    await this.enviar(site, texto, false, { doChecker: true, conv: convId });
    if (conv.chk) conv.chk.continuacoes = n; // mensagem automática não zera o contador
  }

  // ---------- conexão com a extensão ----------
  extensaoConectada() { return Date.now() - this.extVistaEm < 45000; }

  disponivel() {
    if (this.extensaoConectada()) return { ok: true };
    return { ok: false, motivo: 'A extensão MCP Local não está conectada. Abra o Chrome com a extensão ativa (versão 0.9 ou mais nova) e recarregue esta página.' };
  }
  aberto() { return this.extensaoConectada(); }

  /** GET /api/ext/comandos — long-poll da extensão. */
  async buscarComandos(esperaMs, res) {
    this.extVistaEm = Date.now();
    if (this.fila.length) return this.fila.splice(0);
    return new Promise(resolve => {
      const item = { resolve, timer: null, fechado: false };
      // conexão caiu antes de chegar comando: tira da lista para nenhum comando se perder nela
      if (res) res.on('close', () => { if (!item.entregue && !res.writableFinished) { item.fechado = true; clearTimeout(item.timer); this.esperandoFila = this.esperandoFila.filter(x => x !== item); } });
      item.timer = setTimeout(() => {
        this.esperandoFila = this.esperandoFila.filter(x => x !== item);
        resolve([]);
      }, Math.min(Math.max(esperaMs, 1000), 25000));
      this.esperandoFila.push(item);
    });
  }

  /** POST /api/ext/estado — retrato das abas vindo da extensão. */
  receberEstado(body) {
    this.extVistaEm = Date.now();
    if (body && body.versao) this.extVersao = String(body.versao);
    // uma entrada por aba (chave = id da aba); várias abas do mesmo site = várias conversas
    const novas = (body && body.abas) || {};
    const abas = {};
    for (const [k, a0] of Object.entries(novas)) {
      const a = a0 && !a0.site && SITES[k] ? { ...a0, site: k } : a0; // extensão antiga (até 0.17) mandava por site
      if (a && a.site && SITES[a.site] && a.tabId != null) abas[String(a.tabId)] = a;
    }
    this.abas = abas;
  }

  /** POST /api/ext/resultado — resposta de um comando. */
  receberResultado(body) {
    this.extVistaEm = Date.now();
    const p = body && this.pendentes.get(body.id);
    if (!p) return;
    this.pendentes.delete(body.id);
    clearTimeout(p.timer);
    body.ok ? p.resolve(body.dados || { ok: true }) : p.reject(new Error(body.erro || 'falhou'));
  }

  comando(tipo, dados = {}, timeoutMs = 60000) {
    if (!this.extensaoConectada()) return Promise.reject(new Error(this.disponivel().motivo));
    const id = crypto.randomUUID();
    const cmd = { id, tipo, ...dados };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pendentes.delete(id); reject(new Error(`A extensão não respondeu (${tipo}).`)); }, timeoutMs);
      this.pendentes.set(id, { resolve, reject, timer });
      let espera;
      while ((espera = this.esperandoFila.shift()) && espera.fechado) { /* descarta conexões mortas */ }
      if (espera) { espera.entregue = true; clearTimeout(espera.timer); espera.resolve([cmd]); }
      else this.fila.push(cmd);
    });
  }

  // ---------- configurações da extensão ----------
  lerPrefs() { return { ...this.prefs }; }
  async salvarPrefs(mudancas) {
    const antesPorSite = this.prefs.maxResultCharsPorSite || {};
    this.prefs = { ...this.prefs, ...limparPrefs(mudancas) };
    this.prefs.maxResultCharsPorSite = { ...PREFS_PADRAO.maxResultCharsPorSite, ...antesPorSite, ...(this.prefs.maxResultCharsPorSite || {}) };
    fs.writeFileSync(this.arqPrefs, JSON.stringify(this.prefs, null, 2));
    let aplicados = [];
    try {
      const r = await this.comando('prefs', { prefs: this.prefs }, 15000);
      if (r && r.aplicados) aplicados = [...new Set(Object.values(this.abas).map(a => SITES[a.site].nome))];
      this.log(`Ponte: configurações aplicadas em ${r?.aplicados || 0} aba(s)`);
    } catch (e) { this.log('Ponte: configurações salvas (serão aplicadas quando a extensão conectar): ' + e.message); }
    return { prefs: this.lerPrefs(), aplicados };
  }

  // ---------- ações ----------
  async conectar(site) {
    await this.comando('conectar', { site }, 60000);
    await this.prefsNaAba();
    await esperar(800);
    return this.statusDo(site);
  }
  async prefsNaAba() { try { await this.comando('prefs', { prefs: this.prefs }, 10000); } catch {} }

  // ---------- abas e conversas (uma aba por conversa) ----------
  abasDoSite(site) { return Object.values(this.abas).filter(a => a.site === site); }
  abaDe(tabId) { return tabId != null ? this.abas[String(tabId)] || null : null; }
  idConv(site, conv) { return conv ? String(conv) : 'site:' + site; }
  conversa(site, conv) {
    const id = this.idConv(site, conv);
    if (!this.conversas[id]) this.conversas[id] = { id, site, tabId: null, usuario: [], ultimoTexto: '', mudouEm: 0 };
    return this.conversas[id];
  }
  zerarConversa(c) { Object.assign(c, { usuario: [], hist: [], histUrl: '', ultimoTexto: '', mudouEm: 0, chk: null, checker: null }); }
  abaDaConv(c) {
    const a = c && this.abaDe(c.tabId);
    return a && a.site === c.site ? a : null;
  }
  /** Aba do site que não pertence a nenhuma conversa (ex.: a aberta pelo Conectar). */
  abaLivre(site) {
    const ocupadas = new Set(Object.values(this.conversas).filter(c => !c.id.startsWith('site:') && this.abaDaConv(c)).map(c => String(c.tabId)));
    // só reaproveita aba parada na página inicial do site (uma aba com conversa aberta pode estar trabalhando)
    const naRaiz = a => { try { const p = new URL(a.snap?.url || '').pathname.replace(/\/+$/, ''); return !p || ['/app', '/prompts/new_chat'].includes(p); } catch { return false; } };
    return this.abasDoSite(site).find(a => !ocupadas.has(String(a.tabId)) && naRaiz(a)) || null;
  }
  /** Aba que já está mostrando essa conversa no site (mesmo endereço). */
  abaNaUrl(site, url) {
    const cam = u => { try { const x = new URL(u); return x.hostname + x.pathname.replace(/\/+$/, ''); } catch { return ''; } };
    const alvo = cam(url);
    if (!alvo || alvo.split('/').length < 3) return null; // endereço raiz não identifica conversa
    return this.abasDoSite(site).find(a => cam(a.snap?.url) === alvo) || null;
  }

  async janela(mostrar, site, conv) {
    if (!site) return;
    this.janelaVisivel = !!mostrar;
    const c = conv ? this.conversas[this.idConv(site, conv)] : null;
    await this.comando('mostrar', { site, mostrar: !!mostrar, tabId: this.abaDaConv(c)?.tabId }, 45000);
  }

  async fechar() { /* o Chrome é seu: nada a fechar */ }

  async novaConversa(site) {
    const c = this.conversa(site, null);
    this.zerarConversa(c);
    await this.comando('novo', { site }, 60000);
    this.log(`Ponte: nova conversa no ${SITES[site].nome}`);
  }

  /** Liga uma conversa salva à aba que ainda está aberta com ela (sem abrir nada). */
  vincular(site, url, conv) {
    if (!SITES[site] || !conv) return { vivo: false, conhecido: false };
    const c = this.conversa(site, conv);
    let aba = this.abaDaConv(c);
    if (!aba && url) {
      aba = this.abaNaUrl(site, url);
      if (aba) { c.tabId = aba.tabId; this.zerarConversa(c); }
    }
    return { vivo: !!aba, conhecido: !!(aba && c.hist && c.hist.length && c.usuario.length) };
  }

  /** Abre o endereço de uma conversa: na aba dela, numa aba que já esteja nele, numa livre ou numa nova. */
  async abrirUrl(site, url, conv) {
    if (!SITES[site]) throw new Error('Site desconhecido: ' + site);
    const c = this.conversa(site, conv);
    const aba = this.abaDaConv(c) || this.abaNaUrl(site, url) || (conv ? this.abaLivre(site) : this.abasDoSite(site)[0]);
    const r = await this.comando('abrir', { site, url, tabId: aba?.tabId, novaAba: !aba && !!conv }, 60000);
    if (String(r?.tabId) !== String(c.tabId)) this.zerarConversa(c);
    c.tabId = r?.tabId ?? aba?.tabId ?? null;
    this.log(`Ponte: conversa retomada no ${SITES[site].nome}`);
  }

  async enviar(site, texto, novo, opcoes = {}) {
    if (!SITES[site]) throw new Error('Site desconhecido: ' + site);
    const c = this.conversa(site, opcoes.conv);
    if (novo) this.zerarConversa(c);
    if (!opcoes.doChecker && c.chk) c.chk.continuacoes = 0; // você mandou mensagem: o verificador recomeça a contar
    // em qual aba: a da conversa; senão uma livre do site (vai para um chat novo); senão uma aba nova
    const aba = this.abaDaConv(c);
    const dados = { site, texto };
    if (aba) { dados.tabId = aba.tabId; if (novo) dados.novo = true; }
    else if (opcoes.conv) { const livre = this.abaLivre(site); if (livre) { dados.tabId = livre.tabId; dados.novo = true; } else dados.novaAba = true; if (!novo) this.zerarConversa(c); }
    else { dados.novo = !!novo; }
    const antes = dados.novo || dados.novaAba ? 0 : ((c.hist && c.hist.length) || aba?.snap?.msgs?.length || 0);
    c.usuario.push({ texto, em: antes, auto: !!opcoes.doChecker });
    c.mudouEm = Date.now();
    try {
      const r = await this.comando('enviar', dados, 120000);
      if (r?.tabId != null) c.tabId = r.tabId;
    } catch (e) {
      c.usuario = c.usuario.filter(u => u.texto !== texto || u.em !== antes);
      throw e;
    }
    this.log(`Ponte: mensagem enviada ao ${SITES[site].nome}`);
  }

  /** Conversa excluída no chat: fecha a aba dela. */
  async fecharConversa(site, conv) {
    const id = this.idConv(site, conv);
    const c = this.conversas[id];
    const aba = this.abaDaConv(c);
    delete this.conversas[id];
    if (aba) await this.comando('fechar-aba', { site, tabId: aba.tabId }, 15000).catch(() => {});
  }

  /** Prévia das instruções que a extensão manda na 1ª mensagem (geradas numa aba conectada). */
  async instrucoes(site) {
    if (!this.extensaoConectada()) throw new Error(this.disponivel().motivo);
    return this.comando('instrucoes', { site: site || '' }, 15000);
  }

  /** Recarrega a extensão no Chrome (para pegar uma versão nova da pasta). */
  async recarregarExtensao() {
    if (!this.extensaoConectada()) throw new Error(this.disponivel().motivo);
    return this.comando('recarregar', {}, 10000);
  }

  async executar(site, msgIdx, toolIdx, conv) {
    const c = conv ? this.conversas[this.idConv(site, conv)] : null;
    await this.comando('executar', { site, msg: msgIdx, tool: toolIdx, tabId: this.abaDaConv(c)?.tabId }, 20000);
    this.log(`Ponte: execução confirmada pelo usuário (${SITES[site].nome})`);
  }

  statusDo(site, conv) {
    // status da aba da conversa; sem ela, de qualquer aba do site
    const a = this.abaDaConv(conv) || this.abasDoSite(site).sort((x, y) => (y.em || 0) - (x.em || 0))[0];
    if (!a || !a.snap) return { status: 'desconectado', motivo: '' };
    if (Date.now() - a.em > 20000) return { status: 'abrindo', motivo: 'A aba não responde — recarregue-a (F5) se continuar.' };
    const s = a.snap;
    if (s.cloudflare) return { status: 'precisa_voce', motivo: 'Verificação anti-robô: resolva na aba do site.' };
    if (s.login || !s.composer) return { status: 'precisa_voce', motivo: 'Faça login na aba do site.' };
    return { status: 'pronto', motivo: '' };
  }

  /** Pasta da extensão no PC e a versão que está nela (para a tela de instalação). */
  infoPasta() {
    const pasta = require('path').join(this.pasta, 'mcp-local-extensao');
    let versao = '';
    try { versao = JSON.parse(require('fs').readFileSync(require('path').join(pasta, 'manifest.json'), 'utf8')).version || ''; } catch {}
    return { extPasta: pasta, extVersaoPasta: versao };
  }

  /** Abre a pasta da extensão no Explorador de Arquivos (Windows). */
  abrirPasta() {
    const { extPasta } = this.infoPasta();
    if (!require('fs').existsSync(extPasta)) throw new Error('Pasta não encontrada: ' + extPasta);
    const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    require('child_process').spawn(cmd, [extPasta], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, pasta: extPasta };
  }

  /** Estado para a página do chat (mesmo formato do ponte.js antigo). */
  async estado(site, convId) {
    const d = this.disponivel();
    const out = { disponivel: d.ok, motivo: d.motivo || '', navegador: this.aberto() ? 'aberto' : 'fechado', modo: 'extensao', extVersao: this.extVersao, janelaVisivel: this.janelaVisivel, sites: {}, conversa: null, ...this.infoPasta() };
    const conv = site ? this.conversa(site, convId) : null;
    for (const [id, cfg] of Object.entries(SITES)) out.sites[id] = { nome: cfg.nome, ...this.statusDo(id, id === site ? conv : null) };
    // conversa com id (chat novo/retomado) só olha a aba dela; sem id (antigo), qualquer aba do site
    const aba = conv ? this.abaDaConv(conv) || (convId ? null : this.abasDoSite(site)[0]) : null;
    const snap = aba?.snap;
    if (!snap) return out;
    // Histórico: o ChatGPT (e outros) tiram da página as mensagens antigas quando a conversa cresce.
    // Guardamos tudo o que já apareceu e encaixamos o que está na página agora no fim.
    const caminho = u => { try { return new URL(u).pathname.replace(/\/+$/, ''); } catch { return ''; } };
    const ehRaiz = p => !p || ['/app', '/prompts/new_chat', '/a', '/chat'].includes(p);
    if (conv.histUrl && caminho(conv.histUrl) !== caminho(snap.url) && !ehRaiz(caminho(conv.histUrl))) { conv.hist = []; conv.usuario = []; }
    conv.histUrl = snap.url;
    const sig = m => (m.texto || '').replace(/\s+/g, ' ').slice(0, 80);
    let hist = conv.hist || [];
    let offset = 0;
    if (snap.msgs.length && hist.length) {
      const s0 = sig(snap.msgs[0]);
      let k = -1;
      for (let j = hist.length - 1; j >= 0; j--) if (sig(hist[j]) === s0) { k = j; break; }
      offset = k >= 0 ? k : (snap.msgs.length >= hist.length ? 0 : hist.length);
    }
    hist = hist.slice(0, offset).concat(snap.msgs);
    conv.hist = hist;
    if (conv.usuario.some(u => u.em > hist.length)) conv.usuario = []; // outra conversa foi aberta na aba
    const ult = hist.length ? hist[hist.length - 1] : null;
    const ultimo = ult ? ult.texto + JSON.stringify(ult.tools.map(t => t.estado)) : '';
    if (ultimo !== conv.ultimoTexto) { conv.ultimoTexto = ultimo; conv.mudouEm = Date.now(); }
    const itens = [];
    let ui = 0;
    hist.forEach((m, i) => {
      while (ui < conv.usuario.length && conv.usuario[ui].em <= i) { const u = conv.usuario[ui++]; itens.push({ tipo: 'usuario', texto: u.texto, auto: u.auto || undefined }); }
      itens.push({ tipo: 'ia', indice: i >= offset ? i - offset : null, pos: i, texto: m.texto, ferramentas: m.tools, ilegivel: m.ilegivel || undefined });
    });
    while (ui < conv.usuario.length) { const u = conv.usuario[ui++]; itens.push({ tipo: 'usuario', texto: u.texto, auto: u.auto || undefined }); }
    const executando = snap.msgs.some(m => m.tools.some(t => t.estado === 'executando'));
    const esperandoResposta = conv.usuario.length > 0 && itens[itens.length - 1]?.tipo === 'usuario';
    // atividade em tempo real: fase vinda da aba + há quanto tempo está nela
    const at = snap.atividade || { fase: 'parado' };
    const chaveFase = at.fase + '|' + (at.ferramenta || '');
    if (conv.chaveFase !== chaveFase) { conv.chaveFase = chaveFase; conv.faseDesde = Date.now(); }
    const atividade = { ...at, ha: Math.round((Date.now() - (conv.faseDesde || Date.now())) / 1000), semMudancaHa: Math.round((Date.now() - (conv.mudouEm || conv.faseDesde || Date.now())) / 1000) };
    out.conversa = { itens, escrevendo: (Date.now() - conv.mudouEm < 2000 || esperandoResposta || ['pensando', 'escrevendo'].includes(at.fase)) && !snap.erroSite, executando, url: snap.url, erroSite: snap.erroSite || '', atividade, inicio: conv.usuario.length ? conv.usuario[0].em : null, checker: conv.checker && Date.now() - conv.checker.em < 90000 ? { msg: conv.checker.msg, ha: Math.round((Date.now() - conv.checker.em) / 1000) } : null };
    return out;
  }
}

module.exports = { PonteExtensao, SITES };
