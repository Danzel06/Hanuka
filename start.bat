@echo off
chcp 65001 >nul
rem Зупиняємо старий сервер на порту 3000 і запускаємо новий
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":3000 " ^| findstr LISTENING') do taskkill /F /PID %%p >nul 2>&1
node server.js
pause
