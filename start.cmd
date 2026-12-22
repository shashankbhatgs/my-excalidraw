@echo off
rem Uses its own Node version, so your default one can stay as it is.
cd /d "%~dp0"
"%NVM_HOME%\v26.15.1\node.exe" server\index.js
pause
