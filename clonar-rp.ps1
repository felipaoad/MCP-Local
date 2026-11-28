$ErrorActionPreference = 'Continue'
$base = 'https://www.rplighting.com.br'
$dest = 'C:\Users\Main\Desktop\MCP\Teste'
$ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

New-Item -ItemType Directory -Force -Path $dest | Out-Null

$paginas = @('/', '/quem-somos/', '/portfolio/', '/portfolio/festivais/', '/portfolio/shows-internacionais/', '/portfolio/teatro-broadway/', '/portfolio/tv-broadcast/', '/portfolio/games-esportes/', '/portfolio/shows-nacionais/', '/portfolio/corporativo/', '/portfolio/extras/', '/privacidade/', '/en/')

$htmlBaixados = @{}

foreach ($p in $paginas) {
    $url = $base + $p
    Write-Host "Baixando: $url"
    try {
        $content = curl.exe -sL -A $ua $url
        $htmlBaixados[$p] = ($content -join "`n")
    } catch {
        Write-Host "ERRO em $url : $_"
    }
}

# Coletar todos os assets referenciados em TODAS as paginas
$todosAssets = New-Object System.Collections.Generic.HashSet[string]
$allHtml = ($htmlBaixados.Values -join "`n")
# padroes de src/href absolutos
$matches1 = [regex]::Matches($allHtml, '(?:src|href|poster)="(/[^"#?]+)"')
foreach ($m in $matches1) { [void]$todosAssets.Add($m.Groups[1].Value) }
# srcset (imagens responsivas)
$matches2 = [regex]::Matches($allHtml, 'srcset="([^"]+)"')
foreach ($m in $matches2) {
    $partes = $m.Groups[1].Value -split ','
    foreach ($pt in $partes) {
        $u = ($pt.Trim() -split '\s+')[0]
        if ($u -like '/*') { [void]$todosAssets.Add($u) }
    }
}
# urls em CSS inline url(/...)
$matches3 = [regex]::Matches($allHtml, 'url\((/[^)"\']+)\)')
foreach ($m in $matches3) { [void]$todosAssets.Add($m.Groups[1].Value) }

# remover paginas HTML da lista de assets
$assetsFinal = $todosAssets | Where-Object { $_ -notmatch '/$' -and $_ -notmatch '\.html$' }

Write-Host "`n=== Assets encontrados: $($assetsFinal.Count) ==="
$assetsFinal | ForEach-Object { Write-Host $_ }

# baixar cada asset
foreach ($a in $assetsFinal) {
    $rel = $a.TrimStart('/')
    $target = Join-Path $dest ($rel -replace '/', '\')
    $parent = Split-Path $target -Parent
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    $url = $base + $a
    Write-Host "Asset: $url"
    curl.exe -sL -A $ua $url -o $target
}

# Processar e salvar paginas HTML com paths relativos
function Get-RelPath($fromPage, $absolutePath) {
    # calcula caminho relativo a partir do diretorio da pagina
    # ex: pagina '/quem-somos/' -> dir depth 1 -> assets '/' = '../'
    $trim = $fromPage.TrimStart('/').TrimEnd('/')
    $depth = if ($trim -eq '') { 0 } else { ($trim -split '/').Count }
    $up = if ($depth -eq 0) { './' } else { ('../' * $depth) }
    return ($up + $absolutePath.TrimStart('/'))
}

foreach ($p in $paginas) {
    $html = $htmlBaixados[$p]
    if (-not $html) { continue }

    # calcular caminho de saida
    if ($p -eq '/') {
        $outFile = Join-Path $dest 'index.html'
    } else {
        $relOut = $p.Trim('/')
        $outDir = Join-Path $dest ($relOut -replace '/', '\')
        New-Item -ItemType Directory -Force -Path $outDir | Out-Null
        $outFile = Join-Path $outDir 'index.html'
    }

    # dentro de paginas internas, /en/ deve ser linkado como ../en/ a partir de /quem-somos/
    # e para links de navegacao entre paginas, converter /xxx/ para relativo
    $pageTrim = $p.TrimStart('/').TrimEnd('/')
    $depth = if ($pageTrim -eq '') { 0 } else { ($pageTrim -split '/').Count }
    $up = ('../' * $depth)

    # Reescrita: substituir href="/xxx" por href="relativo" (incluindo links de navegacao e assets)
    # Cuidado: nao mexer em href externos (http/https/mailto), nem em "#ancora"

    # funcao de substituicao
    $script:up = $up
    $novo = [regex]::Replace($html, '(?<=href=")(/[^"#][^"]*)', {
        param($m)
        $v = $m.Groups[1].Value
        return $script:up + $v.TrimStart('/')
    })
    $novo = [regex]::Replace($novo, '(?<=src=")(/[^"]+)', {
        param($m)
        $v = $m.Groups[1].Value
        return $script:up + $v.TrimStart('/')
    })
    $novo = [regex]::Replace($novo, '(?<=poster=")(/[^"]+)', {
        param($m)
        $v = $m.Groups[1].Value
        return $script:up + $v.TrimStart('/')
    })
    # srcset
    $novo = [regex]::Replace($novo, '(?<=srcset=")([^"]+)', {
        param($m)
        $val = $m.Groups[1].Value
        $partes = $val -split ','
        $res = foreach ($pt in $partes) {
            $pieces = $pt.Trim() -split '\s+', 2
            $u = $pieces[0]
            if ($u -like '/*') {
                $novoU = $script:up + $u.TrimStart('/')
                if ($pieces.Count -gt 1) { "$novoU $($pieces[1])" } else { $novoU }
            } else { $pt.Trim() }
        }
        return ($res -join ', ')
    })

    # Remover canonicals/hreflang absolutos? Nao, manter como o original (mas com absolute links, ok)

    Set-Content -Path $outFile -Value $novo -Encoding UTF8 -NoNewline
    Write-Host "Salvo: $outFile"
}

# Baixar fontes do Google (opcional) - o CSS do Google e referenciado por <link>
# Vamos baixar o CSS do google e as fontes woff2 para funcionamento offline
$googleCssUrl = 'https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,500..900&family=Azeret+Mono:wght@400;500&family=Work+Sans:wght@400;500;600&display=swap'
$fontDir = Join-Path $dest 'fonts'
New-Item -ItemType Directory -Force -Path $fontDir | Out-Null
$cssFonts = curl.exe -sL -A 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' $googleCssUrl
$cssFontsTxt = ($cssFonts -join "`n")
Set-Content -Path (Join-Path $fontDir 'google-fonts.css') -Value $cssFontsTxt -Encoding UTF8

# extrair URLs de fontes e baixar
$fontUrls = [regex]::Matches($cssFontsTxt, 'url\((https://[^)]+)\)') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
$localFontCss = $cssFontsTxt
$i = 0
foreach ($fu in $fontUrls) {
    $i++
    $ext = if ($fu -match '\.woff2') { 'woff2' } elseif ($fu -match '\.woff') { 'woff' } else { 'ttf' }
    $localName = "font$i.$ext"
    $localPath = Join-Path $fontDir $localName
    curl.exe -sL $fu -o $localPath
    $localFontCss = $localFontCss.Replace($fu, $localName)
}
Set-Content -Path (Join-Path $fontDir 'google-fonts.css') -Value $localFontCss -Encoding UTF8

Write-Host "`n=== CLONE CONCLUIDO ==="
Get-ChildItem -Path $dest -Recurse | Select-Object FullName, Length | Format-Table -AutoSize
