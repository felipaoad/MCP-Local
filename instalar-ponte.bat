@echo off
title Instalar a Ponte (MCP Local)
cd /d "%~dp0"
where node >nul 2>nul || (echo [ERRO] Node.js nao encontrado. & pause & exit /b 1)
echo Instalando o Playwright (uma vez so)...
call npm install --no-audit --no-fund || (echo [ERRO] npm install falhou & pause & exit /b 1)
echo.
echo Baixando o Chromium da ponte (~150 MB, uma vez so)...
call npx playwright install chromium || (echo [ERRO] download do Chromium falhou & pause & exit /b 1)
echo.
echo Pronto! Agora feche e abra de novo o iniciar-tudo.bat e acesse http://localhost:3007
pause
