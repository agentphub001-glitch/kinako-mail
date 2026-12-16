@echo off
chcp 65001 >nul
cd /d %~dp0
where node >nul 2>nul || (echo Node.js が見つかりません。https://nodejs.org/ja からLTS版をインストールしてください。& pause & exit /b 1)
echo 必要な部品をダウンロードしています。数分かかります...
call npm install
echo 完了しました。「起動.bat」をダブルクリックしてください。
pause
