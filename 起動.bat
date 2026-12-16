@echo off
chcp 65001 >nul
cd /d %~dp0
where node >nul 2>nul || (echo Node.js が見つかりません。https://nodejs.org/ja からLTS版をインストールしてください。& pause & exit /b 1)
if not exist node_modules (echo 先に「セットアップ.bat」を実行してください。& pause & exit /b 1)
call npm start
