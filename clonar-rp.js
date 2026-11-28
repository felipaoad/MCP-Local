const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const BASE = 'https://www.rplighting.com.br';
const DEST = 'C:\\Users\\Main\\Desktop\\MCP\\Teste';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const paginas = [
  '/', '/quem-somos/', '/portfolio/',
  '/portfolio/festivais/', '/portfolio/shows-internacionais/',
  '/portfolio/teatro-broadway/', '/portfolio/tv-broadcast/',
  '/portfolio/games-esportes/', '/portfolio/shows-nacionais/',
  '/portfolio/corporativo/', '/portfolio/extras/',
  '/privacidade/', '/en/'
];

function fetchUrl(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, {
      headers: { 'User-Agent': UA, 'Accept': '*/*' }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const next = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, url).href;
        res.resume();
        return fetchUrl(next, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode + ' for ' + url));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.setTimeout(60000, () => { req.destroy(new Error('timeout')); });
  });
}

function saveFile(relPath, buffer) {
  const full = path.join(DEST, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buffer);
}

(async () => {
  fs.mkdirSync(DEST, { recursive: true });

  const htmls = {};
  for (const p of paginas) {
    const url = BASE + p;
    process.stdout.write('Baixando pagina: ' + url + '\n');
    try {
      htmls[p] = (await fetchUrl(url)).toString('utf8');
    } catch (e) {
      console.error('ERRO pagina ' + url + ': ' + e.message);
    }
  }

  // Extrair assets
  const assetSet = new Set();
  const allHtml = Object.values(htmls).join('\n');
  const reAttr = /(?:src|href|poster)="(\/[^"#?]+)"/g;
  let m;
  while ((m = reAttr.exec(allHtml))) assetSet.add(m[1]);

  const reSrcset = /srcset="([^"]+)"/g;
  while ((m = reSrcset.exec(allHtml))) {
    for (const part of m[1].split(',')) {
      const u = part.trim().split(/\s+/)[0];
      if (u && u.startsWith('/')) assetSet.add(u);
    }
  }

  const reCssUrl = /url\((['"]?)(\/[^)'"\s]+)\1\)/g;
  while ((m = reCssUrl.exec(allHtml))) assetSet.add(m[2]);

  // Filtrar paginas
  const assets = [...assetSet].filter(u => !u.endsWith('/') && !u.endsWith('.html'));
  console.log('\nAssets encontrados: ' + assets.length);

  for (const a of assets) {
    try {
      const buf = await fetchUrl(BASE + a);
      saveFile(a.replace(/^\/+/, ''), buf);
      console.log('OK ' + a + ' (' + buf.length + 'b)');
    } catch (e) {
      console.error('ERRO asset ' + a + ': ' + e.message);
    }
  }

  // Gravar HTMLs com paths relativos
  for (const p of paginas) {
    const html = htmls[p];
    if (!html) continue;
    const trim = p.replace(/^\/+|\/+$/g, '');
    const depth = trim === '' ? 0 : trim.split('/').length;
    const up = depth === 0 ? '' : '../'.repeat(depth);

    let novo = html;

    // href e src e poster absolutos
    novo = novo.replace(/((?:href|src|poster)=")(\/[^"#][^"]*)/g, (all, pre, url) => pre + up + url.slice(1));

    // srcset
    novo = novo.replace(/srcset="([^"]+)"/g, (all, val) => {
      const out = val.split(',').map(part => {
        const pieces = part.trim().split(/\s+/);
        if (pieces[0] && pieces[0].startsWith('/')) {
          pieces[0] = up + pieces[0].slice(1);
        }
        return pieces.join(' ');
      }).join(', ');
      return 'srcset="' + out + '"';
    });

    // url(/...) no inline style
    novo = novo.replace(/url\((['"]?)\/([^)'"\s]+)\1\)/g, (all, q, p2) => 'url(' + q + up + p2 + q + ')');

    let outFile;
    if (p === '/') outFile = 'index.html';
    else outFile = trim + '/index.html';

    saveFile(outFile, novo);
    console.log('HTML salvo: ' + outFile);
  }

  // Fontes Google
  try {
    const gCss = (await fetchUrl('https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,500..900&family=Azeret+Mono:wght@400;500&family=Work+Sans:wght@400;500;600&display=swap')).toString('utf8');
    let cssOut = gCss;
    const fontRe = /url\((https:\/\/[^)]+)\)/g;
    let i = 0;
    let fm;
    const tasks = [];
    while ((fm = fontRe.exec(gCss))) {
      const url = fm[1];
      i++;
      const ext = (url.match(/\.(woff2|woff|ttf)/) || [])[1] || 'woff2';
      const name = 'font' + i + '.' + ext;
      cssOut = cssOut.split(url).join(name);
      tasks.push({ url, name });
    }
    for (const t of tasks) {
      try {
        const buf = await fetchUrl(t.url);
        saveFile('fonts/' + t.name, buf);
        console.log('Fonte OK: ' + t.name);
      } catch (e) {
        console.error('ERRO fonte ' + t.name + ': ' + e.message);
      }
    }
    saveFile('fonts/google-fonts.css', cssOut);
  } catch (e) {
    console.error('Erro ao baixar fontes: ' + e.message);
  }

  console.log('\n=== CONCLUIDO ===');
})();
