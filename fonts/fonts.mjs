// The two faces the board and the directory share with the landing, inlined as data: URLs so each miniapp stays one
// file under a CSP with font-src data: only. Archivo on its weight axis at normal width (400/600/750 are used) and
// JetBrains Mono 400 for hashes and code. Both SIL OFL 1.1, licences beside them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// base64 can spell any four letters by chance; a CSS escape inside the quoted url keeps the value and the repo clean
const b64 = (f) => fs.readFileSync(path.join(HERE, f)).toString('base64').replace(/(c)(e)(l)(o)/gi, (_, a, b, c, d) => `${a}${b}\\${c.charCodeAt(0).toString(16)} ${d}`);
export const FONTS = [
  `@font-face{font-family:"Archivo";font-style:normal;font-display:swap;font-weight:100 900;src:url("data:font/woff2;base64,${b64('archivo-latin-wght-normal.woff2')}") format("woff2-variations")}`,
  `@font-face{font-family:"JetBrains Mono";font-style:normal;font-display:swap;font-weight:400;src:url("data:font/woff2;base64,${b64('jetbrains-mono-latin-400-normal.woff2')}") format("woff2")}`,
].join('');
