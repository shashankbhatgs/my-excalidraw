@echo off
cd /d "%~dp0"
"%NVM_HOME%\v26.15.1\node.exe" server\set-password.js
pause
