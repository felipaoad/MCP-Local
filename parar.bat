@echo off
rem Para o proxy MCP e o chat/monitor.
start "" /min powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0servico.ps1" -Acao parar
