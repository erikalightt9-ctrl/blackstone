@echo off
rem Keeps the Cloudflare tunnel up. cloudflared gives up and exits when it cannot reach
rem Cloudflare as it starts - after a reboot before the network is ready, or a short internet
rem outage - and Task Scheduler does not count that exit as a failure to restart. So this loop
rem starts it again, every 15 seconds, for as long as it takes.
rem
rem   run-tunnel.cmd <cloudflared.exe> <config.yml> <tunnel.log>
rem
rem Each restart is noted in tunnel-restarts.log beside the tunnel log. ping is the pause:
rem timeout refuses to run without a console, as it has none when started by Task Scheduler.

setlocal
set "CLOUDFLARED=%~1"
set "CONFIG=%~2"
set "LOGFILE=%~3"
set "RESTARTS=%~dp3tunnel-restarts.log"

:run
"%CLOUDFLARED%" --config "%CONFIG%" --logfile "%LOGFILE%" tunnel run
echo %date% %time% tunnel stopped with exit code %errorlevel%, starting it again in 15 seconds>> "%RESTARTS%"
ping -n 16 127.0.0.1 >nul
goto run
