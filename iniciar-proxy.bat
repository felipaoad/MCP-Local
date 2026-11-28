@echo off
rem Reinicia so o proxy MCP (porta 3006), sem janela.
start "" /min powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0servico.ps1" -Acao proxy
