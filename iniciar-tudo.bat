@echo off
rem Liga o proxy MCP e o chat sem janelas abertas (fecha versoes antigas antes).
where node >nul 2>nul || (echo [ERRO] Node.js nao encontrado no PATH. & pause & exit /b 1)
start "" /min powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0servico.ps1" -Acao tudo -Abrir
