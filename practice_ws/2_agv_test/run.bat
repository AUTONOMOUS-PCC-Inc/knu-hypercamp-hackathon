@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo GTP Sim 서버 시작: http://localhost:8080/index.html
start "" http://localhost:8080/index.html
python -m http.server 8080
