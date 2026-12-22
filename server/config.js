import { mkdirSync } from 'node:fs';
import path from 'node:path';

const dataDir = process.env.DATA_DIR ?? path.resolve(import.meta.dirname, '../data');
mkdirSync(dataDir, { recursive: true });

export const DB_FILE = path.join(dataDir, 'drawings.sqlite');
export const BACKUP_DIR = process.env.BACKUP_DIR ?? 'D:\\Backups\\my-excalidraw';
export const PORT = Number(process.env.PORT ?? 3210);
