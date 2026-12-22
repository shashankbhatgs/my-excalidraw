import { setPassword } from './auth.js';
import { DB_FILE } from './config.js';
import { openDb } from './db.js';

// Reads a line without showing it on screen.
function ask(label) {
  if (!process.stdin.isTTY) {
    console.error('Run this in a normal terminal window.');
    process.exit(1);
  }
  process.stdout.write(label);
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.resume();
  return new Promise((resolve) => {
    let text = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          process.stdin.off('data', onData);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdout.write('\n');
          return resolve(text);
        }
        if (ch === '\u0003') process.exit(1);
        if (ch === '\b' || ch === '\u007f') text = text.slice(0, -1);
        else if (ch >= ' ') text += ch;
      }
    };
    process.stdin.on('data', onData);
  });
}

const password = await ask('New password (at least 8 characters, hidden): ');
if (password.length < 8) {
  console.error('Too short. Nothing changed.');
  process.exit(1);
}
if ((await ask('Same password again: ')) !== password) {
  console.error('They do not match. Nothing changed.');
  process.exit(1);
}
const db = openDb(DB_FILE);
setPassword(db, password);
db.close();
console.log('Password saved. All devices need to log in again.');
