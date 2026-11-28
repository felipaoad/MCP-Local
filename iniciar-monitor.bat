@echo off
rem Reinicia so o chat/monitor (porta 3007), sem janela.
start "" /min powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0servico.ps1" -Acao monitor
