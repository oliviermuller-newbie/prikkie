// Bouwt dist/prikkie-demo.html: de echte app met een nep-API in de browser.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const html = readFileSync('public/index.html', 'utf8');
const slots = readFileSync('src/slots.js', 'utf8').replace(/^export /gm, '');
const demo = readFileSync('scripts/demo-api.js', 'utf8');
const fonts = '<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Gabarito:wght@700;800&family=Schibsted+Grotesk:wght@400;500;600;700&display=swap" rel="stylesheet">';
let out = html.replace(/<!--FONTS-->[\s\S]*?<!--\/FONTS-->/, '').replace('<!--FONTS-->', '');
out = out.replace('<meta name="description"', fonts + '\n<meta name="description"');
out = out.replace('<!--DEMO-->', `<script>window.PRIKKIE_DEMO = true;\n{\n${slots}\nObject.assign(window,{suggestSlots,slotBoard,isDone,rankBoard,decideAutoBook,todayLocal,addDays});\n}</script>\n<script>${demo}</script>`);
mkdirSync('dist', { recursive: true });
writeFileSync('dist/prikkie-demo.html', out);
console.log('dist/prikkie-demo.html', out.length, 'bytes');
