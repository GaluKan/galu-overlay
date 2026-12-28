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

// ===== Cadeaux disponibles par pays (noms en français) =====
// France -> images/france.json (comme avant) ; chaque pays -> images/regions/XX.json ; liste -> images/regions/index.json
const PAYS = {
  FR: 'France', BE: 'Belgique', CH: 'Suisse', CA: 'Canada', LU: 'Luxembourg', MC: 'Monaco',
  MA: 'Maroc', DZ: 'Algérie', TN: 'Tunisie', SN: 'Sénégal', CI: "Côte d'Ivoire", CM: 'Cameroun',
  US: 'États-Unis', GB: 'Royaume-Uni', DE: 'Allemagne', ES: 'Espagne', IT: 'Italie', PT: 'Portugal',
  NL: 'Pays-Bas', PL: 'Pologne', RO: 'Roumanie', TR: 'Turquie', BR: 'Brésil', MX: 'Mexique',
  AR: 'Argentine', SA: 'Arabie saoudite', AE: 'Émirats arabes unis', EG: 'Égypte', JP: 'Japon', KR: 'Corée du Sud',
  ID: 'Indonésie', TH: 'Thaïlande', VN: 'Viêt Nam', PH: 'Philippines', AU: 'Australie', UA: 'Ukraine'
};
const keepRegions = new Set();
const byKey = new Map(result.map(r => [r.cle, r]));
async function scrapeRegion(code) {
  const pg = await ctx.newPage();
  try {
    await pg.goto(`https://streamtoearn.io/fr/gifts?region=${code}`, { waitUntil: 'networkidle', timeout: 90000 }).catch(() => { });
    let h0 = 0;
    for (let i = 0; i < 120; i++) {
      const h = await pg.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); return document.body.scrollHeight; });
      await pg.waitForTimeout(600);
      if (h === h0 && i > 5) break;
      h0 = h;
    }
    await pg.waitForTimeout(1200);
    const dom = await pg.evaluate(() => [...document.querySelectorAll('img')].map(img => {
      const src = img.currentSrc || img.src || '';
      let el = img, txt = '';
      for (let i = 0; i < 5 && el.parentElement; i++) { el = el.parentElement; txt = (el.innerText || '').trim(); if (txt && txt.length < 140) break; }
      return { src, alt: img.alt || '', text: txt };
    }).filter(d => /tiktokcdn|byteimg|webcast/i.test(d.src)));
    const out = [], seenK = new Set();
    for (const d of dom) {
      const lines = d.text.split('\n').map(l => l.trim()).filter(Boolean);
      const nom = d.alt.replace(/\s*(cadeau\s+tiktok|tiktok\s+gift|cadeau|gift)\s*$/i, '').replace(/^(cadeau\s+tiktok)\s*/i, '').trim()
        || lines.find(l => /[a-zà-ÿ]/i.test(l)) || '';
      const nums = lines.map(l => l.replace(/[\s,. ]/g, '')).filter(l => /^\d+$/.test(l));
      const k = keyOf(d.src);
      if (!nom || seenK.has(k)) continue;
      seenK.add(k);
      const cat = byKey.get(k);
      let fichier = cat?.fichier;
      if (!fichier) {
        // Cadeau propre à ce pays : on garde son image (même nom de fichier d'un pays à l'autre)
        const ext0 = 'webp', base = `fr-${slug(nom)}-${k.slice(0, 6)}`;
        for (const e of ['webp', 'png', 'jpg', 'gif']) { try { await fs.access(`${OUT}/${base}.${e}`); fichier = `${base}.${e}`; break; } catch { } }
        if (!fichier) {
          try {
            const r = await ctx.request.get(d.src, { headers: { Referer: 'https://streamtoearn.io/' }, timeout: 30000 });
            if (!r.ok()) throw new Error('HTTP ' + r.status());
            const ext = EXT[(r.headers()['content-type'] || '').split(';')[0]] || ext0;
            fichier = `${base}.${ext}`;
            await fs.writeFile(`${OUT}/${fichier}`, await r.body());
            debug.downloaded++;
          } catch (e) { debug.failed.push({ nom, url: d.src, err: String(e).slice(0, 120) }); continue; }
        }
        byKey.set(k, { fichier });
      }
      keepRegions.add(fichier);
      out.push({ nom, pieces: nums.length ? Number(nums[nums.length - 1]) : (cat?.pieces ?? null), fichier, nomEn: cat?.nom || null });
    }
    return dedoublonne(out).sort((a, b) => (a.pieces ?? 1e9) - (b.pieces ?? 1e9) || a.nom.localeCompare(b.nom, 'fr'));
  } finally { await pg.close().catch(() => { }); }
}
// Doublons : même nom + même prix avec deux images (le site sert parfois deux fois le même cadeau).
// On garde l'image « officielle » (nom-du-cadeau.webp du catalogue), sinon celle dont le nom correspond, sinon la première.
// Doublons : même nom + même prix avec deux images. Règle : on garde la PLUS RÉCENTE
// (celle vue pour la première fois le plus tard, ou jamais vue = nouvelle), l'ancienne image reste sur le disque.
let vusAvant = {};
try { vusAvant = JSON.parse(await fs.readFile(`${OUT}/nouveautes.json`, 'utf8')).vus || {}; } catch { }
const dateVu = f => { const d = vusAvant[f]; return !d ? '9999-99-99' : d === 'ancien' ? '0000-00-00' : d; };
function dedoublonne(liste) {
  const groupes = new Map();
  for (const x of liste) {
    const k = String(x.nom).toLowerCase().replace(/\s+/g, ' ').trim() + '|' + (x.pieces ?? '');
    (groupes.get(k) || groupes.set(k, []).get(k)).push(x);
  }
  return [...groupes.values()].map(g => g.length === 1 ? g[0]
    : [...g].sort((a, b) => dateVu(b.fichier).localeCompare(dateVu(a.fichier)))[0]);
}
// Le catalogue complet aussi
{
  const avant = result.length, propre = dedoublonne(result);
  if (propre.length !== avant) {
    result.length = 0; result.push(...propre);
    result.sort((a, b) => (a.pieces ?? 1e9) - (b.pieces ?? 1e9) || a.nom.localeCompare(b.nom, 'fr'));
    await fs.writeFile(`${OUT}/cadeaux.json`, JSON.stringify(result, null, 1));
  }
  debug.doublonsCatalogue = avant - propre.length;
}
await fs.mkdir(`${OUT}/regions`, { recursive: true });
const index = [];
debug.regions = {};
// Garde-fou : le site renvoie parfois la liste d'un AUTRE pays (ex. France = Algérie/Arabie saoudite).
// On compare avec la liste précédente du même pays : si elle a trop changé, on réessaie, puis on garde l'ancienne.
const noms = l => new Set(l.map(x => x.nom));
const recouvre = (a, b) => { const A = noms(a), B = noms(b); let c = 0; for (const n of B) if (A.has(n)) c++; return B.size ? c / B.size : 1; };
for (const [code, nomPays] of Object.entries(PAYS)) {
  try {
    let precedent = [];
    try { precedent = JSON.parse(await fs.readFile(`${OUT}/regions/${code}.json`, 'utf8')); } catch { }
    let l = await scrapeRegion(code);
    for (let essai = 1; essai <= 2 && precedent.length > 100 && l.length && recouvre(l, precedent) < 0.9; essai++) {
      debug.regions[code + '_essai' + essai] = Math.round(recouvre(l, precedent) * 100) + '% en commun';
      await new Promise(r => setTimeout(r, 8000));
      l = await scrapeRegion(code);
    }
    if (precedent.length > 100 && l.length && recouvre(l, precedent) < 0.9) {
      // toujours suspect (le site mélange les pays) : on garde l'ancienne liste ET on ajoute les nouveaux cadeaux,
      // sauf ceux qui portent clairement le nom d'un autre pays
      const etranger = /uae|ksa|qatar|egypt|morocco|dubai|yalla|habibi|saudi|arabian|bosphorus|tombala|kokina|darbuka|\boud\b|\bnoor\b|desert|dune|camel|harbour bridge/i;
      const k = x => x.nom.toLowerCase().trim() + '|' + x.pieces, deja = new Set(precedent.map(k));
      const ajout = code === 'FR' ? l.filter(x => !deja.has(k(x)) && !etranger.test(x.nom)) : l.filter(x => !deja.has(k(x)));
      l = [...precedent, ...ajout];
      debug.regions[code + '_suspect'] = `liste du site douteuse : ancienne gardée + ${ajout.length} nouveaux`;
    }
    // fusion douce : un cadeau absent cette fois (site incomplet) n'est pas perdu tant qu'il existe au catalogue
    const cles = new Set(l.map(x => x.nom.toLowerCase() + '|' + x.pieces));
    const garde = precedent.filter(x => !cles.has(x.nom.toLowerCase() + '|' + x.pieces) && result.some(r => r.nom === x.nom));
    // en cas de doublon, l'entrée récupérée maintenant (l) passe devant l'ancienne
    l = dedoublonne([...l, ...garde]).sort((a, b) => (a.pieces ?? 1e9) - (b.pieces ?? 1e9) || a.nom.localeCompare(b.nom, 'fr'));
    debug.regions[code] = l.length;
    if (!l.length) continue;
    if (code !== 'FR' && l.length > result.length * 0.9) { debug.regions[code] += ' (ignoré : liste mondiale)'; continue; }
    await fs.writeFile(`${OUT}/regions/${code}.json`, JSON.stringify(l, null, 1));
    if (code === 'FR') { await fs.writeFile(`${OUT}/france.json`, JSON.stringify(l, null, 1)); debug.france = l.length; }
    index.push({ code, nom: nomPays, nb: l.length });
  } catch (e) { debug.regions[code] = 'erreur : ' + String(e).slice(0, 80); }
}
// Si le site ignore le pays demandé, plusieurs pays auront exactement la même liste : on le note pour vérifier
if (index.length) await fs.writeFile(`${OUT}/regions/index.json`, JSON.stringify(index, null, 1));

// ===== Nouveautés : date à laquelle chaque cadeau a été vu pour la première fois =====
try {
  let nv = { vus: {}, liste: [] };
  try { nv = JSON.parse(await fs.readFile(`${OUT}/nouveautes.json`, 'utf8')); } catch { }
  const premiere = !Object.keys(nv.vus || {}).length; // tout premier passage : rien n'est « nouveau »
  const jour = new Date().toISOString().slice(0, 10);
  const tous = new Map();
  for (const r of result) tous.set(r.fichier, { nom: r.nom, pieces: r.pieces, pays: [] });
  for (const { code } of index) {
    try {
      for (const x of JSON.parse(await fs.readFile(`${OUT}/regions/${code}.json`, 'utf8'))) {
        const e = tous.get(x.fichier) || { nom: x.nom, pieces: x.pieces, pays: [] };
        if (code === 'FR') e.nom = x.nom;
        e.pays.push(code); tous.set(x.fichier, e);
      }
    } catch { }
  }
  for (const k of tous.keys()) if (!nv.vus[k]) nv.vus[k] = premiere ? 'ancien' : jour;
  const limite = new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10); // l'éditeur n'affiche que les 7 derniers jours
  nv.liste = [...tous].filter(([k]) => nv.vus[k] !== 'ancien' && nv.vus[k] >= limite)
    .map(([k, v]) => ({ fichier: k, nom: v.nom, pieces: v.pieces, date: nv.vus[k], pays: v.pays }))
    .sort((a, b) => b.date.localeCompare(a.date) || (a.pieces ?? 1e9) - (b.pieces ?? 1e9));
  debug.nouveautes = nv.liste.length;
  await fs.writeFile(`${OUT}/nouveautes.json`, JSON.stringify(nv));
} catch (e) { debug.nvError = String(e).slice(0, 200); }

// Plus aucune image n'est supprimée : un cadeau retiré du site peut encore servir dans un overlay déjà fait.

debug.jsonUrls = debug.jsonUrls.slice(0, 60);
debug.failed = debug.failed.slice(0, 30);
await fs.writeFile('scraper/debug.json', JSON.stringify(debug, null, 2));
console.log(`Source : ${debug.used} | trouvés : ${debug.total} | France : ${debug.france ?? 0} | pays : ${JSON.stringify(debug.regions)} | téléchargés : ${debug.downloaded} | déjà là : ${debug.skipped} | échecs : ${debug.failed.length}`);
await browser.close();
