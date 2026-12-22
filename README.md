# My Excalidraw

Self-hosted Excalidraw for my own devices. This laptop is the server.

- `set-password.cmd` sets the password (and logs every device out)
- `start.cmd` starts the server and prints the address for other devices
- `windows-setup.ps1` (once, as administrator) starts the server with Windows as the scheduled task `MyExcalidraw`,
  restarts it within 5 minutes if it stops, and turns off sleep while plugged in. Its log is `data\server.log`
- Drawings: `data\drawings.sqlite`. Daily backups: `D:\Backups\my-excalidraw`, newest 30 kept
- To restore a backup: stop the server (`Disable-ScheduledTask MyExcalidraw`, then `Stop-ScheduledTask MyExcalidraw`,
  as administrator; `Enable-` and `Start-` bring it back), delete `drawings.sqlite-wal` and `drawings.sqlite-shm` in `data`,
  then copy a backup over `data\drawings.sqlite`

## Development

Needs Node 26 (`nvm use 26.15.1`).

    npm run build          after changing anything in web/ or shared/
    npm test               sync stress test and server tests
    npm run test:browser   two real Chrome windows

## How sync works

Every element has a version number. The higher version wins, and ties go to the lower `versionNonce`
(`shared/merge.js`, the same rule Excalidraw uses). `web/src/sync.js` compares the canvas with what the
server has, sends what is newer here and applies what is newer there. Unsent work is kept in IndexedDB
until the server confirms it. If two devices change the *same* element, one of them wins whole.

## Away from home

Tailscale shares the app with devices signed in to my Tailscale account, and nobody else:
`http://asus-shashank.tail5438f3.ts.net`. Never use `tailscale funnel`, which would make it public.

    tailscale serve --bg --http=80 http://127.0.0.1:3210    turn on (survives restarts)
    tailscale serve --http=80 off                           turn off
