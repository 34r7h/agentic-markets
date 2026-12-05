// Key FILE paths only. Keys live in ~/.config/proofpay-ethglobal/blox-<role>.key (chmod 600) and are never printed.
import os from 'node:os';
import path from 'node:path';
export const KEY_DIR = process.env.BLOX_KEY_DIR || path.join(os.homedir(), '.config', 'proofpay-ethglobal');
export const keyFile = (role) => process.env[`BLOX_${role.toUpperCase()}_KEY_FILE`] || path.join(KEY_DIR, `blox-${role}.key`);
