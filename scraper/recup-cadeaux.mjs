// Récupère les cadeaux TikTok (nom, prix, icône) depuis StreamToEarn
// et les range dans images/ + images/cadeaux.json.
// Tourne sur les serveurs GitHub (GitHub Actions).
import { chromium } from 'playwright';
import fs from 'node:fs/promises';

const SOURCE = 'https://streamtoearn.io/gifts';
const SOURCE_FR = 'https://streamtoearn.io/fr/gifts?region=FR';
const OUT = 'images';
const FORCE = process.env.FORCE === '1';
const debug = { date: new Date().toISOString(), source: SOURCE, jsonUrls: [], jsonGifts: 0, domImages: 0, domSample: [], used: '', total: 0, downloaded: 0, skipped: 0, failed: [] };

// Identifiant d'une icône TikTok (le code dans son adresse)
const keyOf = u => { try { return new URL(u).pathname.split('/').pop().split('~')[0].replace(/\.(png|webp|jpe?g|gif)$/i, ''); } catch { return u; } };
const slug = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'cadeau';

const NAME_KEYS = ['name', 'giftName', 'gift_name', 'title', 'label', 'describe'];
const IMG_KEYS = ['image', 'icon', 'img', 'imageUrl', 'image_url', 'iconUrl', 'icon_url', 'picture', 'url_list', 'src', 'thumbnail'];
const COST_KEYS = ['diamond_count', 'diamondCount', 'coins', 'coin', 'cost', 'price', 'diamonds', 'value'];
const isImgUrl = v => typeof v === 'string' && (/^(https?:)?\/\/.+\.(png|webp|jpe?g|gif)(\?|~|$)/i.test(v) || /tiktokcdn|byteimg|ibyteimg/.test(v));

function pickName(o) { for (const k of NAME_KEYS) if (typeof o[k] === 'string' && o[k].trim()) return o[k].trim(); return null; }
function pickImage(o) {
  const c = [];
  const walk = (v, d) => {
    if (d > 3) return;
    if (isImgUrl(v)) c.push(v);
    else if (Array.isArray(v)) v.forEach(x => walk(x, d + 1));
    else if (v && typeof v === 'object') Object.values(v).forEach(x => walk(x, d + 1));
  };
  for (const k of IMG_KEYS) if (o[k] !== undefined) walk(o[k], 0);
  if (!c.length) walk(o, 0);
  return c[0] || null;
}
function pickCost(o) { for (const k of COST_KEYS) { const n = Number(o[k]); if (o[k] !== null && o[k] !== '' && Number.isFinite(n)) return n; } return null; }

function findGiftArrays(obj, found = [], depth = 0) {
  if (depth > 12) return found;
  if (Array.isArray(obj)) {
    const items = obj.filter(o => o && typeof o === 'object' && !Array.isArray(o));
    if (items.length >= 5) {
      const sample = items.slice(0, 20);
      if (sample.filter(o => pickName(o) && pickImage(o)).length >= sample.length * 0.6) found.push(items);
    }
    obj.forEach(v => findGiftArrays(v, found, depth + 1));
  } else if (obj && typeof obj === 'object') Object.values(obj).forEach(v => findGiftArrays(v, found, depth + 1));
  return found;
}

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1400, height: 1000 },
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  locale: 'fr-FR'
});
const page = await ctx.newPage();
const jsonGifts = [];
page.on('response', async r => {
  try {
    if (!(r.headers()['content-type'] || '').includes('json')) return;
    const data = await r.json();
    debug.jsonUrls.push(r.url());
    for (const a of findGiftArrays(data)) jsonGifts.push(...a);
  } catch { }
});

await page.goto(SOURCE, { waitUntil: 'networkidle', timeout: 90000 }).catch(e => debug.gotoError = String(e));
let lastH = 0;
for (let i = 0; i < 120; i++) {
  const h = await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); return document.body.scrollHeight; });
  await page.waitForTimeout(700);
  if (h === lastH && i > 5) break;
  lastH = h;
}
await page.waitForTimeout(2000);

// Données intégrées dans la page (Next.js / Nuxt)
for (const txt of await page.$$eval('script#__NEXT_DATA__, script[type="application/json"]', s => s.map(x => x.textContent))) {
  try { for (const a of findGiftArrays(JSON.parse(txt))) jsonGifts.push(...a); } catch { }
}
debug.jsonGifts = jsonGifts.length;

// Plan B : lecture de la page affichée
const dom = await page.evaluate(() => {
  const out = [];
  document.querySelectorAll('img').forEach(img => {
    const src = img.currentSrc || img.src || img.getAttribute('data-src') || '';
    if (!src || src.startsWith('data:')) return;
    let el = img, txt = '';
    for (let i = 0; i < 5 && el.parentElement; i++) { el = el.parentElement; txt = (el.innerText || '').trim(); if (txt && txt.length < 140) break; }
    out.push({ src, alt: img.alt || '', text: txt });
  });
  return out;
});
debug.domImages = dom.length;
debug.domSample = dom.slice(0, 15);
debug.pageTitle = await page.title();
debug.htmlStart = (await page.content()).slice(0, 3000);

let gifts = [];
// 1) Cartes de cadeaux de la page : <img alt="Rose TikTok gift"> + prix en dessous
const cards = dom.filter(d => / TikTok gift$/i.test(d.alt));
if (cards.length) {
  debug.used = 'dom-alt';
  gifts = cards.map(d => {
    const nom = d.alt.replace(/ TikTok gift$/i, '').trim();
    const nums = d.text.split('\n').map(l => l.replace(/[\s,.\u202f]/g, '')).filter(l => /^\d+$/.test(l));
    return { nom, pieces: nums.length ? Number(nums[nums.length - 1]) : null, url: d.src };
  });
} else if (jsonGifts.some(o => pickCost(o) !== null)) {
  // 2) Données JSON contenant un prix
  debug.used = 'json';
  gifts = jsonGifts.filter(o => pickCost(o) !== null).map(o => ({ nom: pickName(o), pieces: pickCost(o), url: pickImage(o) }));
} else {
  // 3) Dernier recours : images hébergées chez TikTok
  debug.used = 'dom';
  gifts = dom.filter(d => /tiktokcdn|byteimg|webcast/i.test(d.src)).map(d => {
    const lines = d.text.split('\n').map(s => s.trim()).filter(Boolean);
    const nom = d.alt || lines.find(l => /[a-zà-ÿ]/i.test(l) && l.length < 60) || '';
    const num = (d.text.replace(/[\s,.](?=\d{3}\b)/g, '').match(/\d+/) || [])[0];
    return { nom, pieces: num ? Number(num) : null, url: d.src };
  });
}

// Nettoyage + dédoublonnage
const seen = new Set(), list = [];
for (const g of gifts) {
  if (!g.nom || !g.url) continue;
  g.url = new URL(g.url, SOURCE).href;
  const key = g.nom.toLowerCase();
  if (seen.has(key)) continue;
  seen.add(key); list.push(g);
}
debug.total = list.length;

await fs.mkdir(OUT, { recursive: true });
let old = [];
try { old = JSON.parse(await fs.readFile(`${OUT}/cadeaux.json`, 'utf8')); } catch { }
const oldByName = new Map(old.map(o => [o.nom.toLowerCase(), o]));
const used = new Set(old.map(o => o.fichier));
const result = [];

const EXT = { 'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/svg+xml': 'svg' };
async function handle(g) {
  const prev = oldByName.get(g.nom.toLowerCase());
  if (prev && !FORCE) {
    try { await fs.access(`${OUT}/${prev.fichier}`); result.push({ ...prev, pieces: g.pieces ?? prev.pieces, cle: keyOf(g.url) }); debug.skipped++; return; } catch { }
  }
  try {
    const r = await ctx.request.get(g.url, { headers: { Referer: 'https://streamtoearn.io/' }, timeout: 30000 });
    if (!r.ok()) throw new Error('HTTP ' + r.status());
    const ext = EXT[(r.headers()['content-type'] || '').split(';')[0]] || (g.url.match(/\.(png|webp|jpe?g|gif)/i)?.[1] || 'png').replace('jpeg', 'jpg');
    let base = slug(g.nom), name = `${base}.${ext}`, n = 2;
    while (used.has(name) && prev?.fichier !== name) name = `${base}-${n++}.${ext}`;
    used.add(name);
    await fs.writeFile(`${OUT}/${name}`, await r.body());
    result.push({ nom: g.nom, pieces: g.pieces, fichier: name, cle: keyOf(g.url) });
    debug.downloaded++;
  } catch (e) { debug.failed.push({ nom: g.nom, url: g.url, err: String(e).slice(0, 120) }); }
}
const queue = [...list];
await Promise.all(Array.from({ length: 8 }, async () => { while (queue.length) await handle(queue.shift()); }));

result.sort((a, b) => (a.pieces ?? 1e9) - (b.pieces ?? 1e9) || a.nom.localeCompare(b.nom, 'fr'));
if (result.length) await fs.writeFile(`${OUT}/cadeaux.json`, JSON.stringify(result, null, 1));

// ===== Cadeaux disponibles en France (noms en français) =====
const keepFr = new Set();
try {
  const p2 = await ctx.newPage();
  await p2.goto(SOURCE_FR, { waitUntil: 'networkidle', timeout: 90000 }).catch(e => debug.frGotoError = String(e));
  let h0 = 0;
  for (let i = 0; i < 120; i++) {
    const h = await p2.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); return document.body.scrollHeight; });
    await p2.waitForTimeout(700);
    if (h === h0 && i > 5) break;
    h0 = h;
  }
  await p2.waitForTimeout(1500);
  const frDom = await p2.evaluate(() => [...document.querySelectorAll('img')].map(img => {
    const src = img.currentSrc || img.src || '';
    let el = img, txt = '';
    for (let i = 0; i < 5 && el.parentElement; i++) { el = el.parentElement; txt = (el.innerText || '').trim(); if (txt && txt.length < 140) break; }
    return { src, alt: img.alt || '', text: txt };
  }).filter(d => /tiktokcdn|byteimg|webcast/i.test(d.src)));
  debug.frImages = frDom.length;
  debug.frSample = frDom.slice(0, 8);
  const byKey = new Map(result.map(r => [r.cle, r]));
  const fr = [], seenFr = new Set();
  for (const d of frDom) {
    const lines = d.text.split('\n').map(l => l.trim()).filter(Boolean);
    let nom = d.alt.replace(/\s*(cadeau\s+tiktok|tiktok\s+gift|cadeau|gift)\s*$/i, '').replace(/^(cadeau\s+tiktok)\s*/i, '').trim()
      || lines.find(l => /[a-zà-ÿ]/i.test(l)) || '';
    const nums = lines.map(l => l.replace(/[\s,. ]/g, '')).filter(l => /^\d+$/.test(l));
    const k = keyOf(d.src);
    if (!nom || seenFr.has(k)) continue;
    seenFr.add(k);
    const cat = byKey.get(k);
    let fichier = cat?.fichier;
    if (!fichier) {
      try {
        const r = await ctx.request.get(d.src, { headers: { Referer: 'https://streamtoearn.io/' }, timeout: 30000 });
        if (!r.ok()) throw new Error('HTTP ' + r.status());
        const ext = EXT[(r.headers()['content-type'] || '').split(';')[0]] || 'webp';
        fichier = `fr-${slug(nom)}-${k.slice(0, 6)}.${ext}`;
        await fs.writeFile(`${OUT}/${fichier}`, await r.body());
      } catch (e) { debug.failed.push({ nom, url: d.src, err: String(e).slice(0, 120) }); continue; }
    }
    keepFr.add(fichier);
    fr.push({ nom, pieces: nums.length ? Number(nums[nums.length - 1]) : (cat?.pieces ?? null), fichier, nomEn: cat?.nom || null });
  }
  fr.sort((a, b) => (a.pieces ?? 1e9) - (b.pieces ?? 1e9) || a.nom.localeCompare(b.nom, 'fr'));
  debug.france = fr.length;
  if (fr.length) await fs.writeFile(`${OUT}/france.json`, JSON.stringify(fr, null, 1));
} catch (e) { debug.frError = String(e).slice(0, 200); }

// Nettoyage : ne touche jamais à mes-cadeaux.json, france.json ni au dossier perso/
if (result.length) {
  const keep = new Set(result.map(r => r.fichier).concat('cadeaux.json', 'mes-cadeaux.json', 'france.json', ...keepFr));
  try { JSON.parse(await fs.readFile(`${OUT}/mes-cadeaux.json`, 'utf8')).forEach(m => keep.add(m.fichier)); } catch { }
  try { JSON.parse(await fs.readFile(`${OUT}/france.json`, 'utf8')).forEach(m => keep.add(m.fichier)); } catch { }
  for (const e of await fs.readdir(OUT, { withFileTypes: true })) {
    if (!e.isFile() || keep.has(e.name)) continue;
    await fs.unlink(`${OUT}/${e.name}`); debug.removed = (debug.removed || 0) + 1;
  }
}
debug.jsonUrls = debug.jsonUrls.slice(0, 60);
debug.failed = debug.failed.slice(0, 30);
await fs.writeFile('scraper/debug.json', JSON.stringify(debug, null, 2));
console.log(`Source : ${debug.used} | trouvés : ${debug.total} | France : ${debug.france ?? 0} | téléchargés : ${debug.downloaded} | déjà là : ${debug.skipped} | échecs : ${debug.failed.length}`);
await browser.close();
