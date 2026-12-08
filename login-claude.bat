@echo off
rem One-time login so the helper can use Claude to find where videos were filmed (no API key needed).
for /f "delims=" %%F in ('dir /b /s /o-d "%LOCALAPPDATA%\Claude-Data\claude.exe" 2^>nul') do (set "CLAUDE=%%F" & goto found)
echo Could not find Claude Code. Make sure the Claude desktop app is installed. & pause & exit /b 1
:found
echo A Claude window will open. Type /login, sign in with your Claude account in the browser, then type /exit.
"%CLAUDE%"
pause
