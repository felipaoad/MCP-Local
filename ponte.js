// Ponte: controla um Chromium próprio (perfil salvo + extensão MCP Local dentro)
// e conversa com os sites de IA por você. Quem executa as ferramentas é a extensão;
// a ponte só digita, lê a conversa e mostra tudo em http://localhost:3007.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const SITES = require('./sites');

let playwright = null;
try { playwright = require('playwright'); } catch { /* instalar-ponte.bat ainda não rodou */ }

const CDP_PORT = Number(process.env.PONTE_CDP_PORT || 9335);
const FORA_DA_TELA = { left: -3200, top: 40, width: 1280, height: 900 };
const NA_TELA = { left: 80, top: 40, width: 1280, height: 900 };

function esperar(ms) { return new Promise(r => setTimeout(r, ms)); }
// Nunca deixa uma chamada ao navegador travar a ponte para sempre.
function comTempo(promessa, ms, oque) {
  let t;
  return Promise.race([promessa, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${oque}: sem resposta em ${ms / 1000}s`)), ms); })])
    .finally(() => clearTimeout(t));
}
function hostDe(u) { try { return new URL(u).host; } catch { return ''; } }

// Chrome de verdade é bem menos detectável que o Chromium empacotado do Playwright.
// Procura o Chrome/Edge instalado; se não achar, cai no Chromium do Playwright.
function acharNavegador() {
  if (process.env.PONTE_CHROME) return process.env.PONTE_CHROME;
  const cands = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
  ];
  for (const c of cands) { try { if (c && fs.existsSync(c)) return c; } catch {} }
  try { return playwright.chromium.executablePath(); } catch { return ''; }
}

function getJSON(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let b = '';
      res.on('data', c => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

// ---------- código que roda DENTRO da página do site ----------
// Lê as respostas da IA e os cartões de ferramenta que a extensão desenha.
function snapshotNaPagina(cfg) {
  const vis = el => !!(el && (el.offsetParent !== null || el.getClientRects().length));
  let nodes = [];
  try { nodes = Array.from(document.querySelectorAll(cfg.respostas)); } catch { nodes = []; }
  nodes = nodes.filter(el =>
    vis(el) &&
    !el.parentElement?.closest(cfg.respostas) &&
    !el.closest('[class*="think" i], [class*="reasoning" i]') &&
    !el.closest('#mcp-sidebar-shadow-host'));

  const textoDe = root => {
    const clone = root.cloneNode(true);
    clone.querySelectorAll('.function-block').forEach((fb, j) => fb.replaceWith(document.createTextNode(`\n[[ferramenta:${j}]]\n`)));
    clone.querySelectorAll('.mcp-local-confirm, button, svg, style, script').forEach(e => e.remove());
    // blocos jsonl originais (a extensão os esconde e desenha o cartão no lugar)
    clone.querySelectorAll('pre, code').forEach(e => { if (/"function_call_(start|end)"|function_result/.test(e.textContent || '')) e.remove(); });
    clone.querySelectorAll('br').forEach(e => e.replaceWith('\n'));
    clone.querySelectorAll('p, li, pre, h1, h2, h3, h4, h5, h6, tr, blockquote').forEach(e => e.append('\n'));
    clone.querySelectorAll('li').forEach(e => e.prepend('• '));
    clone.querySelectorAll('pre').forEach(e => { e.prepend('```\n'); e.append('```\n'); });
    return (clone.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  };

  const msgs = nodes.map(el => {
    const tools = Array.from(el.querySelectorAll('.function-block')).map(fb => {
      const nome = (fb.querySelector('.function-name-text')?.textContent || '').trim();
      const params = Array.from(fb.querySelectorAll('.param-value')).map(p => ({
        k: p.getAttribute('data-param-name') || '',
        v: (p.textContent || '').slice(0, 600),
      }));
      const c = fb.classList;
      let estado = 'gerando';
      if (c.contains('exec-success')) estado = 'ok';
      else if (c.contains('exec-error')) estado = 'erro';
      else if (c.contains('exec-running')) estado = 'executando';
      else if (fb.querySelector('.mcp-local-confirm')) estado = /limite/i.test(fb.querySelector('.mcp-local-confirm').textContent) ? 'limite' : 'confirmar';
      else if (c.contains('function-complete')) estado = 'aguardando';
      let resultado = '';
      const r = fb.querySelector('.function-result-success .result-pre, .function-result-success, .function-result-error');
      if (r) resultado = (r.textContent || '').trim().slice(0, 500);
      return { nome, params, estado, resultado };
    });
    return { texto: textoDe(el), tools };
  });

  const composer = document.querySelector(cfg.composer);
  const temComposer = !!composer && vis(composer);
  const titulo = document.title || '';
  const corpo = (document.body?.innerText || '').slice(0, 3000);
  // só conta captcha VISÍVEL e grande (o DeepSeek, por exemplo, mantém um frame invisível carregado)
  const frameVisivel = Array.from(document.querySelectorAll('iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="captcha"], #challenge-form'))
    .some(f => { const r = f.getBoundingClientRect(); const st = getComputedStyle(f); return r.width > 120 && r.height > 60 && st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0'; });
  const cloudflare =
    frameVisivel ||
    (!temComposer && (/just a moment|um momento/i.test(titulo) || /verify you are human|verifique se você é humano|confirme que você é humano/i.test(corpo)));
  return { msgs, composer: temComposer, cloudflare, url: location.href, titulo };
}

// Preferências da extensão MCP Local que a página do chat controla (mesmos nomes da extensão)
const PREFS_PADRAO = {
  autoInsert: true, autoSubmit: true, autoExecute: true, autoInstructions: true,
  confirmRiskyTools: true, safeFolders: ['C:\\Users\\Main\\Desktop\\MCP'], maxAutoRounds: 20,
  autoInsertDelay: 1, autoSubmitDelay: 1, autoExecuteDelay: 0,
  customInstructionsEnabled: false, customInstructions: '',
};
function limparPrefs(p) {
  const o = {};
  for (const [k, v0] of Object.entries(PREFS_PADRAO)) {
    if (!(k in (p || {}))) continue;
    const v = p[k];
    if (typeof v0 === 'boolean') o[k] = !!v;
    else if (typeof v0 === 'number') { const n = Number(v); if (Number.isFinite(n)) o[k] = Math.max(0, Math.min(k === 'maxAutoRounds' ? 200 : 60, k === 'maxAutoRounds' ? Math.round(n) || 1 : n)); }
    else if (Array.isArray(v0)) o[k] = (Array.isArray(v) ? v : String(v || '').split(/\r?\n/)).map(x => String(x).trim()).filter(Boolean).slice(0, 50);
    else o[k] = String(v ?? '').slice(0, 20000);
  }
  return o;
}

class Ponte {
  constructor({ pasta, extensao, log }) {
    this.pasta = pasta;
    this.perfil = path.join(pasta, 'perfil-ponte');
    this.extensao = extensao;
    this.log = log || console.log;
    this.proc = null;
    this.browser = null;
    this.ctx = null;
    this.cdp = null;
    this.paginas = new Map();      // site -> Page
    this.sites = {};                // site -> { status, motivo }
    this.conversas = {};            // site -> { usuario: [{texto, em}], ultimoTexto, mudouEm }
    this.janelaVisivel = false;
    this.janelaFixa = false;  // o usuário pediu para ver a janela: não esconder sozinho
    this.iniciando = null;
    this.falhas = {};               // site -> leituras seguidas que falharam
    this.ultimoErro = {};           // site -> { msg, em } (para não lotar o log)
    this.estadoEmCurso = {};        // site -> Promise (evita várias leituras ao mesmo tempo)
    this.arqPrefs = path.join(pasta, 'config-extensao.json');
    try { this.prefs = { ...PREFS_PADRAO, ...limparPrefs(JSON.parse(fs.readFileSync(this.arqPrefs, 'utf8'))) }; } catch { this.prefs = { ...PREFS_PADRAO }; }

    for (const id of Object.keys(SITES)) this.sites[id] = { status: 'desconectado', motivo: '' };
  }

  // ---------- configurações da extensão ----------
  lerPrefs() { return { ...this.prefs }; }

  async salvarPrefs(mudancas) {
    this.prefs = { ...this.prefs, ...limparPrefs(mudancas) };
    fs.writeFileSync(this.arqPrefs, JSON.stringify(this.prefs, null, 2));
    const aplicados = [];
    for (const site of this.paginas.keys()) {
      try { if (await this.aplicarPrefs(site)) aplicados.push(SITES[site].nome); } catch (e) { this.log(`Ponte: configurações no ${site}: ${e.message}`); }
    }
    if (aplicados.length) this.log('Ponte: configurações aplicadas em ' + aplicados.join(', '));
    return { prefs: this.lerPrefs(), aplicados };
  }

  /** Grava as preferências no armazenamento da extensão dentro do site e recarrega a página se mudou algo. */
  async aplicarPrefs(site) {
    const p = this.paginas.get(site);
    if (!p || p.isClosed() || !/^https?:/.test(p.url())) return false;
    const mudou = await comTempo(p.evaluate(prefs => {
      const K = 'mcp-super-assistant-ui-store';
      let o = {};
      try { o = JSON.parse(localStorage.getItem(K) || '{}') || {}; } catch { o = {}; }
      o.state = o.state || {};
      const antes = o.state.preferences || {};
      const depois = { ...antes, ...prefs };
      if (JSON.stringify(antes) === JSON.stringify(depois)) return false;
      o.state.preferences = depois;
      if (o.version === undefined) o.version = 0;
      localStorage.setItem(K, JSON.stringify(o));
      localStorage.setItem('mcpDelaySettings', JSON.stringify({ autoInsertDelay: prefs.autoInsertDelay, autoSubmitDelay: prefs.autoSubmitDelay, autoExecuteDelay: prefs.autoExecuteDelay }));
      return true;
    }, this.prefs), 8000, 'Gravar configurações');
    if (!mudou) return false;
    // a extensão só lê as preferências ao carregar: recarrega quando a IA não estiver respondendo
    const c = this.conversas[site];
    for (let i = 0; i < 60 && c && Date.now() - c.mudouEm < 2500; i++) await esperar(1000);
    await comTempo(p.reload({ waitUntil: 'domcontentloaded' }), 30000, 'Recarregar').catch(() => {});
    await esperar(1500);
    return true;
  }

  disponivel() {
    if (!playwright) return { ok: false, motivo: 'Playwright não instalado. Rode o instalar-ponte.bat.' };
    try {
      const exe = acharNavegador();
      if (!exe || !fs.existsSync(exe)) return { ok: false, motivo: 'Navegador não encontrado. Rode o instalar-ponte.bat.' };
    } catch (e) { return { ok: false, motivo: e.message }; }
    if (!fs.existsSync(path.join(this.extensao, 'manifest.json'))) return { ok: false, motivo: 'Extensão não encontrada em ' + this.extensao };
    return { ok: true };
  }

  aberto() { return !!(this.browser && this.browser.isConnected()); }

  async iniciar() {
    if (this.aberto()) return;
    if (this.iniciando) return this.iniciando;
    this.iniciando = (async () => {
      const d = this.disponivel();
      if (!d.ok) throw new Error(d.motivo);
      const exe = acharNavegador();
      fs.mkdirSync(this.perfil, { recursive: true });
      const args = [
        `--user-data-dir=${this.perfil}`,
        `--remote-debugging-port=${CDP_PORT}`,
        '--enable-unsafe-extension-debugging',
        // tira o "Chrome está sendo controlado por software automatizado"
        '--disable-blink-features=AutomationControlled',
        '--disable-features=AutomationControlled',
        `--disable-extensions-except=${this.extensao}`,
        `--load-extension=${this.extensao}`,
        '--no-first-run', '--no-default-browser-check',
        '--no-service-autorun', '--password-store=basic',
        // não deixar o Chrome "dormir" a aba quando a janela está escondida
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
        `--window-position=${FORA_DA_TELA.left},${FORA_DA_TELA.top}`, `--window-size=${FORA_DA_TELA.width},${FORA_DA_TELA.height}`,
        'about:blank',
      ];
      // proxy opcional via PONTE_PROXY (ex.: http://user:senha@host:porta ou socks5://host:porta)
      if (process.env.PONTE_PROXY) args.unshift(`--proxy-server=${process.env.PONTE_PROXY}`);
      if (process.env.PONTE_HEADLESS) args.unshift('--headless=new');
      this.log('Ponte: abrindo o navegador da ponte…');
      const proc = spawn(exe, args, { stdio: 'ignore' });
      this.proc = proc;
      proc.on('exit', () => {
        if (this.proc !== proc) return; // um navegador antigo fechando não derruba o novo
        this.browser = null; this.ctx = null; this.paginas.clear();
        for (const id of Object.keys(this.sites)) this.sites[id] = { status: 'desconectado', motivo: '' };
        this.janelaVisivel = false; this.janelaFixa = false;
        this.log('Ponte: navegador fechado (clique em Conectar para abrir de novo — o login continua salvo)');
      });

      let ok = false;
      for (let i = 0; i < 60 && !ok; i++) {
        try { await getJSON(`http://127.0.0.1:${CDP_PORT}/json/version`); ok = true; } catch { await esperar(250); }
      }
      if (!ok) throw new Error('O navegador da ponte não respondeu.');
      this.browser = await comTempo(playwright.chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`), 30000, 'Conectar ao navegador da ponte');
      this.browser.on('disconnected', () => { this.browser = null; this.ctx = null; this.paginas.clear(); });
      this.ctx = this.browser.contexts()[0];
      // reforço: mesmo com o parâmetro do Chrome, garante webdriver=false em toda página
      try {
        await this.ctx.addInitScript(() => {
          try { Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true }); } catch {}
        });
      } catch {}
      this.cdp = await this.browser.newBrowserCDPSession();
      // Chrome recente ignora --load-extension: carrega a extensão pelo protocolo de depuração
      try { await this.cdp.send('Extensions.loadUnpacked', { path: this.extensao }); } catch (e) { this.log('Ponte: extensão via CDP: ' + e.message); }
      if (process.env.PONTE_TESTE_HTML) {
        const html = fs.readFileSync(process.env.PONTE_TESTE_HTML, 'utf8');
        await this.ctx.route('https://chat.deepseek.com/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: html }));
      }
      this.log('Ponte: navegador pronto');
    })();
    try { await this.iniciando; } finally { this.iniciando = null; }
  }

  async fechar() {
    try { await this.browser?.close(); } catch {}
    try { this.proc?.kill(); } catch {}
    this.browser = null; this.ctx = null; this.paginas.clear();
    for (const id of Object.keys(this.sites)) this.sites[id] = { status: 'desconectado', motivo: '' };
  }

  async pagina(site) {
    if (!SITES[site]) throw new Error('Site desconhecido: ' + site);
    await this.iniciar();
    let p = this.paginas.get(site);
    if (p && !p.isClosed()) return p;
    const usadas = [...this.paginas.values()];
    const host = hostDe(SITES[site].url);
    const jaAberta = this.ctx.pages().find(x => !x.isClosed() && hostDe(x.url()) === host && !usadas.includes(x));
    if (jaAberta) { this.paginas.set(site, jaAberta); return jaAberta; }
    const vazia = this.ctx.pages().find(x => x.url() === 'about:blank' && !usadas.includes(x));
    p = vazia || (await this.ctx.newPage());
    this.paginas.set(site, p);
    await p.goto(SITES[site].url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => this.log(`Ponte: ${site}: ${e.message}`));
    return p;
  }

  async janela(mostrar, site, fixa) {
    if (!this.aberto() || (site && !this.paginas.get(site))) {
      if (!mostrar || !site) return;
      await this.pagina(site); // reabre o navegador/aba
    }
    if (fixa !== undefined) this.janelaFixa = !!fixa;
    const p = site ? this.paginas.get(site) : [...this.paginas.values()][0];
    if (!p) return;
    try {
      const s = await this.ctx.newCDPSession(p);
      const { targetInfo } = await s.send('Target.getTargetInfo');
      const { windowId } = await this.cdp.send('Browser.getWindowForTarget', { targetId: targetInfo.targetId });
      await this.cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await this.cdp.send('Browser.setWindowBounds', { windowId, bounds: mostrar ? NA_TELA : FORA_DA_TELA });
      await s.send('Page.bringToFront').catch(() => {});
      await s.detach().catch(() => {});
      this.janelaVisivel = mostrar;
    } catch (e) { this.log('Ponte: janela: ' + e.message); }
  }

  async snapshot(site) {
    const p = this.paginas.get(site);
    if (!p || p.isClosed()) return null;
    try {
      const snap = await comTempo(p.evaluate(snapshotNaPagina, { composer: SITES[site].composer, respostas: SITES[site].respostas }), 8000, 'Ler a página');
      this.falhas[site] = 0;
      return snap;
    } catch (e) {
      const n = (this.falhas[site] = (this.falhas[site] || 0) + 1);
      const ult = this.ultimoErro[site];
      if (!ult || ult.msg !== e.message || Date.now() - ult.em > 30000) {
        this.ultimoErro[site] = { msg: e.message, em: Date.now() };
        this.log(`Ponte: ${SITES[site].nome}: falha ao ler a página (${n}x): ${String(e.message).split(String.fromCharCode(10))[0].slice(0, 200)}`);
      }
      if (n === 3) {
        this.log(`Ponte: ${SITES[site].nome}: a página não responde, recarregando…`);
        await comTempo(p.reload({ waitUntil: 'domcontentloaded' }), 20000, 'Recarregar').catch(() => {});
      } else if (n >= 6) {
        this.falhas[site] = 0;
        this.log(`Ponte: ${SITES[site].nome}: ainda travada, trocando por uma aba nova…`);
        this.paginas.delete(site);
        p.close().catch(() => {});
        const nova = await comTempo(this.ctx.newPage(), 10000, 'Abrir aba').catch(() => null);
        if (nova) {
          this.paginas.set(site, nova);
          await nova.goto(SITES[site].url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => this.log(`Ponte: ${site}: ${e.message}`));
        }
      }
      return null; // página navegando ou travada
    }
  }

  /** Atualiza o status do site (pronto / precisa de você) e mostra a janela quando precisa. */
  async verificar(site) {
    const snap = await this.snapshot(site);
    const st = this.sites[site];
    if (!snap) {
      if (st.status === 'abrindo' || st.status === 'desconectado') st.status = 'abrindo';
      if ((this.falhas[site] || 0) >= 3) st.motivo = 'A página não está respondendo, tentando recuperar…';
      return snap;
    }
    let precisa = '';
    if (snap.cloudflare) precisa = 'Verificação anti-robô: resolva na janela que abriu.';
    else if (SITES[site].login.test(snap.url) || !snap.composer) precisa = 'Faça login na janela que abriu.';
    if (precisa) {
      if (st.status !== 'precisa_voce') { this.log(`Ponte: ${SITES[site].nome} precisa de você (${precisa})`); await this.janela(true, site); }
      st.status = 'precisa_voce'; st.motivo = precisa;
    } else {
      if (st.status === 'precisa_voce' && this.janelaVisivel && !this.janelaFixa) await this.janela(false, site);
      st.status = 'pronto'; st.motivo = '';
    }
    return snap;
  }

  async conectar(site) {
    this.sites[site] = { status: 'abrindo', motivo: '' };
    await this.pagina(site);
    await esperar(2500);
    await this.verificar(site);
    if (this.sites[site].status === 'pronto') { try { await this.aplicarPrefs(site); await this.verificar(site); } catch (e) { this.log('Ponte: configurações: ' + e.message); } }
    return this.sites[site];
  }

  conversa(site) {
    if (!this.conversas[site]) this.conversas[site] = { usuario: [], ultimoTexto: '', mudouEm: 0 };
    return this.conversas[site];
  }

  async novaConversa(site) {
    const p = await this.pagina(site);
    this.conversas[site] = { usuario: [], ultimoTexto: '', mudouEm: 0 };
    await p.goto(SITES[site].novo, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await esperar(1500);
    await this.verificar(site);
  }

  /** Retoma uma conversa salva abrindo o endereço dela no site. */
  async abrirUrl(site, url) {
    if (!SITES[site]) throw new Error('Site desconhecido: ' + site);
    const host = new URL(SITES[site].url).host;
    if (!url || hostDe(url) !== host) return this.novaConversa(site);
    const p = await this.pagina(site);
    this.conversas[site] = { usuario: [], ultimoTexto: '', mudouEm: 0 };
    if (p.url() !== url) await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => this.log(`Ponte: ${site}: ${e.message}`));
    await esperar(1500);
    await this.verificar(site);
    this.log(`Ponte: conversa retomada no ${SITES[site].nome}`);
  }

  async enviar(site, texto, novo) {
    if (novo) await this.novaConversa(site);
    const p = await this.pagina(site);
    let snap = null;
    for (let i = 0; i < 40; i++) { // até ~20 s para a página ficar pronta
      snap = await this.verificar(site);
      if (snap && snap.composer && this.sites[site].status === 'pronto') break;
      await esperar(500);
    }
    if (!snap || this.sites[site].status !== 'pronto') throw new Error(this.sites[site].motivo || 'O site não ficou pronto.');
    const conv = this.conversa(site);
    conv.usuario.push({ texto, em: snap.msgs.length });
    // a aba ativa não é "congelada" pelo Chrome
    try { const s = await comTempo(this.ctx.newCDPSession(p), 5000, 'Trazer a aba'); await s.send('Page.bringToFront').catch(() => {}); await s.detach().catch(() => {}); } catch (e) { this.log('Ponte: ' + e.message); }
    const sel = SITES[site].composer.split(',').map(x => x.trim());
    let caixa = null;
    for (const s2 of sel) { const l = p.locator(s2).last(); if (await l.isVisible().catch(() => false)) { caixa = l; break; } }
    if (!caixa) throw new Error('Não achei a caixa de mensagem do site.');
    // clique humano: move o mouse para dentro da caixa antes de clicar
    try {
      const bb = await caixa.boundingBox();
      if (bb) await p.mouse.move(bb.x + bb.width * (0.2 + Math.random() * 0.6), bb.y + bb.height * (0.2 + Math.random() * 0.6), { steps: 6 });
    } catch {}
    await caixa.click({ timeout: 10000 });
    await esperar(60 + Math.random() * 120);
    // digitação: texto curto e ASCII vai tecla a tecla (eventos confiáveis); longo vai em blocos
    const ascii = /^[\x00-\x7F]*$/.test(texto);
    if (ascii && texto.length <= 700) {
      await p.keyboard.type(texto, { delay: 12 + Math.random() * 22 });
    } else {
      for (let i = 0; i < texto.length; i += 180) {
        await p.keyboard.insertText(texto.slice(i, i + 180));
        await esperar(20 + Math.random() * 40);
      }
    }
    await esperar(120 + Math.random() * 400); // pausa de humano antes do Enter
    await p.keyboard.press('Enter'); // a extensão intercepta e coloca as instruções no 1º envio do chat
    conv.mudouEm = Date.now();
    this.log(`Ponte: mensagem enviada ao ${SITES[site].nome}`);
  }

  async executar(site, msgIdx, toolIdx) {
    const p = this.paginas.get(site);
    if (!p) throw new Error('Site não conectado');
    const ok = await p.evaluate(({ cfg, msgIdx, toolIdx }) => {
      const vis = el => !!(el && (el.offsetParent !== null || el.getClientRects().length));
      const nodes = Array.from(document.querySelectorAll(cfg.respostas)).filter(el =>
        vis(el) && !el.parentElement?.closest(cfg.respostas) && !el.closest('[class*="think" i], [class*="reasoning" i]') && !el.closest('#mcp-sidebar-shadow-host'));
      const fb = nodes[msgIdx]?.querySelectorAll('.function-block')[toolIdx];
      const btn = fb?.querySelector('.execute-button');
      if (!btn) return false;
      btn.click();
      return true;
    }, { cfg: { respostas: SITES[site].respostas }, msgIdx, toolIdx });
    if (!ok) throw new Error('Não achei o botão Executar dessa ferramenta.');
    this.log(`Ponte: execução confirmada pelo usuário (${SITES[site].nome})`);
  }

  /** Estado para a página do chat. */
  estado(site) {
    const k = site || '';
    if (!this.estadoEmCurso[k]) this.estadoEmCurso[k] = this._estado(site).finally(() => { delete this.estadoEmCurso[k]; });
    return this.estadoEmCurso[k];
  }

  async _estado(site) {
    const d = this.disponivel();
    const out = { disponivel: d.ok, motivo: d.motivo || '', navegador: this.aberto() ? 'aberto' : 'fechado', janelaVisivel: this.janelaVisivel, sites: {}, conversa: null };
    for (const [id, cfg] of Object.entries(SITES)) out.sites[id] = { nome: cfg.nome, ...this.sites[id] };
    if (!site || !this.paginas.get(site)) return out;
    const snap = await this.verificar(site);
    if (!snap) { out.conversa = { itens: [], escrevendo: false, executando: false }; return out; }
    const conv = this.conversa(site);
    // usuário navegou/abriu outra conversa na janela: recomeça o espelho
    if (conv.usuario.some(u => u.em > snap.msgs.length)) conv.usuario = [];
    const ultimo = snap.msgs.length ? snap.msgs[snap.msgs.length - 1].texto + JSON.stringify(snap.msgs[snap.msgs.length - 1].tools.map(t => t.estado)) : '';
    if (ultimo !== conv.ultimoTexto) { conv.ultimoTexto = ultimo; conv.mudouEm = Date.now(); }
    const itens = [];
    let ui = 0;
    snap.msgs.forEach((m, i) => {
      while (ui < conv.usuario.length && conv.usuario[ui].em <= i) itens.push({ tipo: 'usuario', texto: conv.usuario[ui++].texto });
      itens.push({ tipo: 'ia', indice: i, texto: m.texto, ferramentas: m.tools });
    });
    while (ui < conv.usuario.length) itens.push({ tipo: 'usuario', texto: conv.usuario[ui++].texto });
    const executando = snap.msgs.some(m => m.tools.some(t => t.estado === 'executando'));
    const esperandoResposta = conv.usuario.length > 0 && itens[itens.length - 1]?.tipo === 'usuario';
    out.conversa = {
      itens,
      escrevendo: Date.now() - conv.mudouEm < 2000 || esperandoResposta,
      executando,
      url: snap.url,
    };
    return out;
  }
}

module.exports = { Ponte, SITES };
