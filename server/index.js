import { networkInterfaces } from 'node:os';
import { createApp } from './app.js';
import { hasPassword } from './auth.js';
import { startDailyBackup } from './backup.js';
import { BACKUP_DIR, DB_FILE, PORT } from './config.js';
import { openDb } from './db.js';

const db = openDb(DB_FILE);
if (!hasPassword(db)) {
  console.error('No password set yet. Run set-password.cmd first.');
  process.exit(1);
}

const app = createApp(db);
app.server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Is the server already running?` : err);
  process.exit(1);
});
// IPv4 only: home IPv6 addresses can be reachable from the internet.
app.server.listen(PORT, '0.0.0.0', () => {
  console.log(`On this laptop:  http://localhost:${PORT}`);
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const a of addresses) {
      if (a.family === 'IPv4' && !a.internal) console.log(`Other devices:   http://${a.address}:${PORT}  (${name})`);
    }
  }
  startDailyBackup(db, BACKUP_DIR);
});

const stop = () => {
  db.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
