// Bouwt dist/prikkie-claude.html: de werkende Prikkie die in Claude draait
// (AI via Claude, agenda en mail via je Google Calendar- en Gmail-koppeling).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const base = readFileSync('public/index.html', 'utf8');
const styles = [...base.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).filter((s) => !s.includes('@font-face'));
const slots = readFileSync('src/slots.js', 'utf8').replace(/^export /gm, '');
let out = readFileSync('artifact/app.html', 'utf8');
out = out.replace('<!--STYLE-->', `<style>${styles.join('\n')}</style>`).replace('/*SLOTS*/', slots);
mkdirSync('dist', { recursive: true });
writeFileSync('dist/prikkie-claude.html', out);
console.log('dist/prikkie-claude.html', out.length, 'bytes');
