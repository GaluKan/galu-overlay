// Galu Overlay : gestion des accès (essai gratuit, abonnement Stripe, offres, codes, parrainage)
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const { defineString } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');

initializeApp();
const db = getFirestore();
setGlobalOptions({ region: 'europe-west1', maxInstances: 5 });

const STRIPE_SECRET = defineString('STRIPE_SECRET');
const STRIPE_WEBHOOK_SECRET = defineString('STRIPE_WEBHOOK_SECRET');
const STRIPE_PRICE = defineString('STRIPE_PRICE');
const STRIPE_COUPON_FILLEUL = defineString('STRIPE_COUPON_FILLEUL', { default: '' });
const SITE_URL = defineString('SITE_URL', { default: 'https://galukan.github.io/galu-overlay/' });

const JOUR = 24 * 3600 * 1000;
const ESSAI_JOURS = 7;
const MOIS_PARRAIN_JOURS = 30;
const PRIX_CENTIMES = 499;

let _stripe = null;
const stripe = () => (_stripe ||= require('stripe')(STRIPE_SECRET.value()));
const userRef = uid => db.doc(`users/${uid}`);
const needAuth = req => { if (!req.auth) throw new HttpsError('unauthenticated', 'Connecte-toi d\'abord.'); return req.auth.uid; };
const toMs = t => (t && t.toMillis ? t.toMillis() : t ? Number(t) : 0);
const finEffective = a => Math.max(toMs(a?.fin), toMs(a?.bonusFin));

// Code de parrainage lisible (6 caractères, sans 0/O/1/I)
function codeAleatoire(n = 6) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: n }, () => abc[Math.floor(Math.random() * abc.length)]).join('');
}
async function assurerCodeParrain(uid, data) {
  if (data.codeParrain) return data.codeParrain;
  for (let i = 0; i < 10; i++) {
    const code = codeAleatoire();
    const ref = db.doc(`codesParrain/${code}`);
    const ok = await db.runTransaction(async tx => {
      if ((await tx.get(ref)).exists) return false;
      tx.set(ref, { uid, cree: FieldValue.serverTimestamp() });
      tx.set(userRef(uid), { codeParrain: code }, { merge: true });
      return true;
    });
    if (ok) return code;
  }
  throw new HttpsError('internal', 'Impossible de créer le code de parrainage.');
}

// Ajoute des jours « bonus » (codes cadeaux, parrainage) sans toucher à l'abonnement Stripe
async function ajouterJours(uid, jours, raison) {
  await db.runTransaction(async tx => {
    const snap = await tx.get(userRef(uid));
    const a = (snap.exists && snap.data().acces) || {};
    const base = Math.max(Date.now(), finEffective(a));
    tx.set(userRef(uid), {
      acces: { ...a, type: a.type || 'offert', bonusFin: Timestamp.fromMillis(base + jours * JOUR) },
      historique: FieldValue.arrayUnion({ quand: Date.now(), jours, raison })
    }, { merge: true });
  });
}

// 1) Appelé à chaque connexion : crée l'essai gratuit (une seule fois), le code de parrainage, enregistre le parrain
exports.monAcces = onCall(async req => {
  const uid = needAuth(req);
  const user = await getAuth().getUser(uid);
  const ref = userRef(uid);
  let data = (await ref.get()).data() || {};
  const maj = { profil: { nom: user.displayName || '', email: user.email || '', photo: user.photoURL || '', vu: Date.now() } };
  if (!data.acces) {
    const debut = Date.parse(user.metadata.creationTime) || Date.now();
    maj.acces = { type: 'essai', fin: Timestamp.fromMillis(debut + ESSAI_JOURS * JOUR) };
  }
  // Parrainage : seulement si la personne n'a jamais payé et n'a pas déjà un parrain
  const code = String(req.data?.parrain || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code && !data.parrainDe && !data.stripeCustomerId) {
    const p = await db.doc(`codesParrain/${code}`).get();
    if (p.exists && p.data().uid !== uid) maj.parrainDe = p.data().uid;
  }
  await ref.set(maj, { merge: true });
  data = { ...data, ...maj };
  const codeParrain = await assurerCodeParrain(uid, data);
  return { acces: serialiser(data.acces), codeParrain, parrain: !!data.parrainDe };
});
const serialiser = a => a ? { ...a, fin: toMs(a.fin) || null, bonusFin: toMs(a.bonusFin) || null } : null;

// 2) Démarre un paiement Stripe (abonnement 4,99 €/mois)
exports.creerPaiement = onCall(async req => {
  const uid = needAuth(req);
  const ref = userRef(uid);
  const data = (await ref.get()).data() || {};
  let customer = data.stripeCustomerId;
  if (!customer) {
    const user = await getAuth().getUser(uid);
    customer = (await stripe().customers.create({ email: user.email || undefined, name: user.displayName || undefined, metadata: { uid } })).id;
    await ref.set({ stripeCustomerId: customer }, { merge: true });
  }
  const filleul = data.parrainDe && !data.dejaAbonne && STRIPE_COUPON_FILLEUL.value();
  const session = await stripe().checkout.sessions.create({
    mode: 'subscription',
    customer,
    client_reference_id: uid,
    line_items: [{ price: STRIPE_PRICE.value(), quantity: 1 }],
    subscription_data: { metadata: { uid } },
    success_url: SITE_URL.value() + '?paiement=ok',
    cancel_url: SITE_URL.value() + '?paiement=annule',
    locale: 'fr',
    ...(filleul ? { discounts: [{ coupon: STRIPE_COUPON_FILLEUL.value() }] } : { allow_promotion_codes: true })
  });
  return { url: session.url };
});

// 3) Portail Stripe : changer de carte, voir les factures, résilier
exports.portailClient = onCall(async req => {
  const uid = needAuth(req);
  const data = (await userRef(uid).get()).data() || {};
  if (!data.stripeCustomerId) throw new HttpsError('failed-precondition', 'Aucun abonnement pour l\'instant.');
  const s = await stripe().billingPortal.sessions.create({ customer: data.stripeCustomerId, return_url: SITE_URL.value() });
  return { url: s.url };
});

// 4) Codes cadeaux Galu (créés par l'admin dans l'éditeur) : X jours offerts
exports.utiliserCode = onCall(async req => {
  const uid = needAuth(req);
  const code = String(req.data?.code || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!code) throw new HttpsError('invalid-argument', 'Code vide.');
  const cref = db.doc(`codes/${code}`);
  const jours = await db.runTransaction(async tx => {
    const c = await tx.get(cref);
    if (!c.exists || c.data().actif === false) throw new HttpsError('not-found', 'Ce code n\'existe pas.');
    const d = c.data();
    if (d.expire && toMs(d.expire) < Date.now()) throw new HttpsError('failed-precondition', 'Ce code a expiré.');
    if (d.max && (d.utilises || 0) >= d.max) throw new HttpsError('resource-exhausted', 'Ce code a déjà été utilisé le nombre de fois maximum.');
    const u = await tx.get(userRef(uid));
    if (((u.exists && u.data().codesUtilises) || []).includes(code)) throw new HttpsError('already-exists', 'Tu as déjà utilisé ce code.');
    tx.update(cref, { utilises: FieldValue.increment(1) });
    tx.set(userRef(uid), { codesUtilises: FieldValue.arrayUnion(code) }, { merge: true });
    return Number(d.jours) || 0;
  });
  if (jours > 0) await ajouterJours(uid, jours, 'code ' + code);
  const data = (await userRef(uid).get()).data() || {};
  return { jours, acces: serialiser(data.acces) };
});

// 5) Webhook Stripe : met à jour l'accès quand un abonnement démarre, se renouvelle ou s'arrête
exports.stripeWebhook = onRequest(async (req, res) => {
  let event;
  try {
    event = stripe().webhooks.constructEvent(req.rawBody, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET.value());
  } catch (e) {
    console.error('Signature Stripe invalide', e.message);
    res.status(400).send('Signature invalide');
    return;
  }
  try {
    const o = event.data.object;
    if (event.type.startsWith('customer.subscription.')) {
      const uid = o.metadata?.uid || (await uidDuClient(o.customer));
      if (uid) {
        const finPeriode = (o.current_period_end || o.items?.data?.[0]?.current_period_end || 0) * 1000;
        const actif = ['active', 'trialing', 'past_due'].includes(o.status);
        await userRef(uid).set({
          acces: {
            type: 'abonne', statut: o.status, resiliation: !!o.cancel_at_period_end,
            fin: Timestamp.fromMillis(actif ? finPeriode + JOUR : Math.min(finPeriode, Date.now()))
          },
          abonnementId: o.id, dejaAbonne: true
        }, { merge: true });
      }
    }
    if (event.type === 'invoice.paid' && o.billing_reason === 'subscription_create') {
      const uid = await uidDuClient(o.customer);
      if (uid) await recompenserParrain(uid);
    }
    res.json({ recu: true });
  } catch (e) {
    console.error('Erreur webhook', e);
    res.status(500).send('Erreur');
  }
});
async function uidDuClient(customer) {
  const q = await db.collection('users').where('stripeCustomerId', '==', customer).limit(1).get();
  return q.empty ? null : q.docs[0].id;
}
// Le parrain gagne un mois : crédit Stripe s'il est abonné, sinon 30 jours offerts
async function recompenserParrain(filleulUid) {
  const fref = userRef(filleulUid);
  const f = (await fref.get()).data() || {};
  if (!f.parrainDe || f.parrainRecompense) return;
  await fref.set({ parrainRecompense: true }, { merge: true });
  const p = (await userRef(f.parrainDe).get()).data() || {};
  if (p.stripeCustomerId && p.acces?.type === 'abonne' && p.acces?.statut === 'active') {
    await stripe().customers.createBalanceTransaction(p.stripeCustomerId, {
      amount: -PRIX_CENTIMES, currency: 'eur', description: 'Parrainage Galu Overlay : 1 mois offert'
    });
  } else {
    await ajouterJours(f.parrainDe, MOIS_PARRAIN_JOURS, 'parrainage');
  }
}
