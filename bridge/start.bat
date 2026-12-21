@echo off
rem AI 员工桥服务启动脚本。先在 bridge 目录跑 npm run build 生成 dist\server.js，
rem 再双击这个文件，或用计划任务开机自启（见 README）。
cd /d %~dp0
node dist\server.js
pause
