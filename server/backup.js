import { backup } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

const KEEP = 30;
const NAME = /^drawings-\d{4}-\d{2}-\d{2}\.sqlite$/;

// Writes one backup per calendar day and keeps the newest 30.
export async function backupIfDue(db, dir) {
  mkdirSync(dir, { recursive: true });
  const day = new Date().toLocaleDateString('sv'); // YYYY-MM-DD, local time
  const target = path.join(dir, `drawings-${day}.sqlite`);
  if (existsSync(target)) return null;
  const partial = `${target}.partial`;
  rmSync(partial, { force: true });
  await backup(db.raw, partial);
  renameSync(partial, target);
  const old = readdirSync(dir).filter((f) => NAME.test(f)).sort().slice(0, -KEEP);
  for (const f of old) rmSync(path.join(dir, f));
  return target;
}

export function startDailyBackup(db, dir) {
  const run = () =>
    backupIfDue(db, dir)
      .then((file) => file && console.log(`Backup saved: ${file}`))
      .catch((err) => console.error('BACKUP FAILED:', err.message));
  run();
  return setInterval(run, 15 * 60_000);
}
