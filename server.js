const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');
console.log('DEBUG DATABASE_URL présent ?', !!process.env.DATABASE_URL, 'longueur:', (process.env.DATABASE_URL || '').length);
const { Pool } = require('pg');
const { Resend } = require('resend');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

// Code PIN d'administration : uniquement via la variable d'environnement INFO_PIN (Railway).
// Sans variable définie, toutes les fonctions de gestion restent verrouillées.
function pinOk(pin) {
  const expected = process.env.INFO_PIN;
  if (!expected || typeof pin !== 'string' || !pin) return false;
  const a = crypto.createHash('sha256').update(pin).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}
if (!process.env.INFO_PIN) console.warn('⚠️ INFO_PIN non défini : les fonctions de gestion sont verrouillées.');

const stripe = process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY, { apiVersion: '2026-06-24.dahlia' }) : null;
const STRIPE_PRICE_ID = process.env.STRIPE_PRICE_ID;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

const app = express();
app.use(cors());

// ── Webhook Stripe : nécessite le corps brut (non parsé en JSON) pour vérifier la signature — doit être déclaré AVANT express.json() ──
app.post('/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) return res.status(503).send('Stripe non configuré');
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    return res.status(400).send(`Erreur de signature webhook : ${e.message}`);
  }
  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const userId = session.client_reference_id;
      const customerId = session.customer;
      const subscriptionId = session.subscription;
      if (pool && userId) {
        await pool.query(
          'UPDATE users SET stripe_customer_id = $1, stripe_subscription_id = $2, subscription_status = $3 WHERE id = $4',
          [customerId, subscriptionId, 'active', userId]
        );
      }
    } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const subscription = event.data.object;
      const status = subscription.status === 'active' ? 'active' : (event.type === 'customer.subscription.deleted' ? 'cancelled' : subscription.status);
      const periodEnd = subscription.current_period_end ? new Date(subscription.current_period_end * 1000) : null;
      if (pool) {
        await pool.query(
          'UPDATE users SET subscription_status = $1, subscription_current_period_end = $2 WHERE stripe_subscription_id = $3',
          [status, periodEnd, subscription.id]
        );
      }
    }
    res.json({ received: true });
  } catch (e) {
    console.error('Erreur traitement webhook Stripe:', e.message);
    res.status(500).send('Erreur serveur');
  }
});

app.use(express.json({ limit: '10mb' }));

const GOOGLE_KEY = process.env.GOOGLE_API_KEY;
const AZURE_KEY = process.env.AZURE_SPEECH_KEY;
const AZURE_REGION = 'northeurope';
const PORT = process.env.PORT || 3000;

const DATA_DIR = '/app/data';
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const COUNTER_FILE = path.join(DATA_DIR, 'visits.json');
const INFO_FILE = path.join(DATA_DIR, 'info-text.json');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Appelle l'API Google Translate avec retry/backoff sur "rate limit exceeded".
// q peut être une string ou un tableau de strings.
async function googleTranslate(q, source, target, { retries = 5, baseDelay = 1200 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const response = await fetch(
      `https://translation.googleapis.com/language/translate/v2?key=${GOOGLE_KEY}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q, source, target, format: 'text' }) }
    );
    const data = await response.json();
    if (data.data?.translations) return data;
    const msg = data.error?.message || '';
    const isRateLimit = /rate limit/i.test(msg) || response.status === 429;
    if (isRateLimit && attempt < retries) {
      await sleep(baseDelay * Math.pow(2, attempt)); // 800ms, 1.6s, 3.2s
      continue;
    }
    return data; // erreur définitive (autre que rate limit, ou tentatives épuisées)
  }
}

// ── Comptes utilisateurs : base de données, email, sessions ─────
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }) : null;
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const JWT_SECRET = process.env.JWT_SECRET || 'makedoo-dev-secret-a-changer';
const EMAIL_FROM = process.env.EMAIL_FROM || 'Makedoo <onboarding@resend.dev>';
const APP_URL = process.env.APP_URL || 'https://morellmarc.github.io/makedoo-v3';
const ADMIN_NOTIFY_EMAIL = process.env.ADMIN_NOTIFY_EMAIL || 'marc.morell@gmail.com';

// ── Localisation des emails et pages Stripe selon la langue d'interface ──
// Les 17 langues de l'app ; les codes Stripe correspondent la plupart du temps,
// sauf mk/sq/sr non supportés par Stripe : repli sur l'anglais (jamais le français).
const STRIPE_LOCALE_MAP = {
  fr: 'fr', en: 'en', es: 'es', de: 'de', it: 'it', tr: 'tr', bg: 'bg', el: 'el',
  pt: 'pt', ro: 'ro', hu: 'hu', pl: 'pl', nl: 'nl', ru: 'ru', mk: 'en', sq: 'en', sr: 'en'
};
function toStripeLocale(lang) {
  return STRIPE_LOCALE_MAP[lang] || 'en';
}

// Contenu de l'email du lien magique, dans les 17 langues d'interface (repli sur l'anglais si langue inconnue).
const MAGIC_LINK_EMAILS = {
  fr: { subject: 'Votre lien de connexion Makedoo', greeting: 'Bonjour,', body: 'Cliquez sur ce lien pour vous connecter à Makedoo (valable {hours} heures) :', ignore: "Si vous n'êtes pas à l'origine de cette demande, ignorez cet email." },
  en: { subject: 'Your Makedoo login link', greeting: 'Hello,', body: 'Click this link to log in to Makedoo (valid for {hours} hours):', ignore: 'If you did not request this, please ignore this email.' },
  mk: { subject: 'Вашиот линк за најавување на Makedoo', greeting: 'Здраво,', body: 'Кликнете на овој линк за да се најавите на Makedoo (важи {hours} часа):', ignore: 'Ако не сте го побарале ова, игнорирајте го овој е-маил.' },
  es: { subject: 'Tu enlace de acceso a Makedoo', greeting: 'Hola,', body: 'Haz clic en este enlace para acceder a Makedoo (válido durante {hours} horas):', ignore: 'Si no has solicitado esto, ignora este correo.' },
  de: { subject: 'Ihr Makedoo-Anmeldelink', greeting: 'Hallo,', body: 'Klicken Sie auf diesen Link, um sich bei Makedoo anzumelden (gültig für {hours} Stunden):', ignore: 'Wenn Sie dies nicht angefordert haben, ignorieren Sie diese E-Mail.' },
  it: { subject: 'Il tuo link di accesso a Makedoo', greeting: 'Ciao,', body: 'Clicca su questo link per accedere a Makedoo (valido per {hours} ore):', ignore: 'Se non hai richiesto questo, ignora questa email.' },
  tr: { subject: 'Makedoo giriş bağlantınız', greeting: 'Merhaba,', body: "Makedoo'ya giriş yapmak için bu bağlantıya tıklayın ({hours} saat geçerlidir):", ignore: 'Bunu siz talep etmediyseniz, bu e-postayı yok sayın.' },
  sq: { subject: 'Lidhja juaj e hyrjes në Makedoo', greeting: 'Përshëndetje,', body: 'Klikoni këtë lidhje për t\'u kyçur në Makedoo (e vlefshme për {hours} orë):', ignore: 'Nëse nuk e keni kërkuar këtë, injoroni këtë email.' },
  sr: { subject: 'Ваш линк за пријаву на Makedoo', greeting: 'Здраво,', body: 'Кликните на овај линк да се пријавите на Makedoo (важи {hours} сати):', ignore: 'Ако ово нисте затражили, игноришите овај имејл.' },
  bg: { subject: 'Вашият линк за вход в Makedoo', greeting: 'Здравейте,', body: 'Кликнете върху този линк, за да влезете в Makedoo (валиден {hours} часа):', ignore: 'Ако не сте поискали това, игнорирайте този имейл.' },
  el: { subject: 'Ο σύνδεσμος σύνδεσής σας στο Makedoo', greeting: 'Γεια σας,', body: 'Κάντε κλικ σε αυτόν τον σύνδεσμο για να συνδεθείτε στο Makedoo (ισχύει για {hours} ώρες):', ignore: 'Αν δεν το ζητήσατε εσείς, αγνοήστε αυτό το email.' },
  pt: { subject: 'O seu link de acesso ao Makedoo', greeting: 'Olá,', body: 'Clique neste link para entrar no Makedoo (válido por {hours} horas):', ignore: 'Se não foi você que solicitou isto, ignore este email.' },
  ro: { subject: 'Linkul dvs. de conectare Makedoo', greeting: 'Bună,', body: 'Faceți clic pe acest link pentru a vă conecta la Makedoo (valabil {hours} ore):', ignore: 'Dacă nu ați solicitat acest lucru, ignorați acest email.' },
  hu: { subject: 'Makedoo bejelentkezési linkje', greeting: 'Üdvözöljük,', body: 'Kattintson erre a linkre a Makedoo-ba való bejelentkezéshez ({hours} óráig érvényes):', ignore: 'Ha nem Ön kérte ezt, hagyja figyelmen kívül ezt az e-mailt.' },
  pl: { subject: 'Twój link logowania do Makedoo', greeting: 'Cześć,', body: 'Kliknij ten link, aby zalogować się do Makedoo (ważny przez {hours} godzin):', ignore: 'Jeśli to nie Ty poprosiłeś o to, zignoruj tę wiadomość.' },
  nl: { subject: 'Uw Makedoo-inloglink', greeting: 'Hallo,', body: 'Klik op deze link om in te loggen bij Makedoo (geldig voor {hours} uur):', ignore: 'Als u dit niet heeft aangevraagd, negeer dan deze e-mail.' },
  ru: { subject: 'Ваша ссылка для входа в Makedoo', greeting: 'Здравствуйте,', body: 'Перейдите по этой ссылке, чтобы войти в Makedoo (действительна {hours} часов):', ignore: 'Если вы не запрашивали это, проигнорируйте это письмо.' }
};
function buildMagicLinkEmail(lang, link, hours) {
  const t = MAGIC_LINK_EMAILS[lang] || MAGIC_LINK_EMAILS.en;
  return {
    subject: t.subject,
    html: `<p>${t.greeting}</p><p>${t.body.replace('{hours}', hours)}</p><p><a href="${link}">${link}</a></p><p>${t.ignore}</p>`
  };
}

// ── Essai gratuit paramétrable ────────────────────────────────
// Nombre de jours d'accès complet offerts à partir de la création du compte.
// Modifiable à tout moment via la variable Railway TRIAL_DAYS (ex: 30), sans toucher au code.
const TRIAL_DAYS = parseInt(process.env.TRIAL_DAYS || '30', 10);
function computeAccess(user) {
  const trialEnd = new Date(new Date(user.created_at).getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
  const inTrial = new Date() < trialEnd;
  const subscribed = user.subscription_status === 'active';
  return {
    hasAccess: subscribed || inTrial,
    trialEndsAt: trialEnd.toISOString(),
    inTrial: inTrial && !subscribed
  };
}

async function initDb() {
  if (!pool) { console.log('⚠️ DATABASE_URL non configuré — comptes utilisateurs désactivés'); return; }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        stripe_customer_id TEXT,
        stripe_subscription_id TEXT,
        subscription_status TEXT DEFAULT 'none',
        subscription_current_period_end TIMESTAMPTZ
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS magic_tokens (
        token TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        used BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    console.log('✅ Base de données initialisée');
  } catch (e) {
    console.error('Erreur initialisation DB:', e.message);
  }
}
initDb();

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Non connecté' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.userId = payload.userId;
    req.userEmail = payload.email;
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Session invalide ou expirée' });
  }
}

// Voix Azure Neural par langue
const AZURE_VOICES = {
  'mk-MK': 'mk-MK-AleksandarNeural',
  'sq-AL': 'sq-AL-IlirNeural',
  'sr-RS': 'sr-RS-NicholasNeural',
  'bg-BG': 'bg-BG-BorislavNeural',
  'tr-TR': 'tr-TR-AhmetNeural',
  'el-GR': 'el-GR-AthinaNeural',
  'nl-NL': 'nl-NL-ColetteNeural',
  'fr-FR': 'fr-FR-DeniseNeural',
  'en-US': 'en-US-JennyNeural',
  'de-DE': 'de-DE-KatjaNeural',
  'es-ES': 'es-ES-ElviraNeural',
  'it-IT': 'it-IT-ElsaNeural',
  'ar-XA': 'ar-EG-SalmaNeural',
  'pt-PT': 'pt-PT-RaquelNeural',
  'ru-RU': 'ru-RU-SvetlanaNeural',
  'pl-PL': 'pl-PL-AgnieszkaNeural',
  'uk-UA': 'uk-UA-PolinaNeural',
  'ro-RO': 'ro-RO-AlinaNeural',
  'hu-HU': 'hu-HU-NoemiNeural',
  'cs-CZ': 'cs-CZ-VlastaNeural',
  'sk-SK': 'sk-SK-ViktoriaNeural',
  'sl-SI': 'sl-SI-PetraNeural',
  'hr-HR': 'hr-HR-GabrijelaNeural',
  'bs-BA': 'bs-BA-VesnaNeural',
  'sv-SE': 'sv-SE-SofieNeural',
  'da-DK': 'da-DK-ChristelNeural',
  'nb-NO': 'nb-NO-PernilleNeural',
  'fi-FI': 'fi-FI-SelmaNeural',
  'is-IS': 'is-IS-GudrunNeural',
  'et-EE': 'et-EE-AnuNeural',
  'lv-LV': 'lv-LV-EveritaNeural',
  'lt-LT': 'lt-LT-OnaNeural',
  'ka-GE': 'ka-GE-EkaNeural',
  'hy-AM': 'hy-AM-AnahitNeural',
  'ca-ES': 'ca-ES-JoanaNeural',
  'cy-GB': 'cy-GB-NiaNeural',
  'ga-IE': 'ga-IE-OrlaNeural',
  'mt-MT': 'mt-MT-GraceNeural',
  'zh-CN': 'zh-CN-XiaoxiaoNeural',
  'ja-JP': 'ja-JP-NanamiNeural',
  'th-TH': 'th-TH-PremwadeeNeural',
  'km-KH': 'km-KH-SreymomNeural',
  'id-ID': 'id-ID-GadisNeural',
  'vi-VN': 'vi-VN-HoaiMyNeural',
  'lo-LA': 'lo-LA-KeomanyNeural',
};

// ── Santé ─────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'makedoo-api', version: '2.0.0', tts: 'azure+google' });
});

// ── Info publique sur la durée d'essai gratuit (affichée avant connexion) ──
app.get('/trial-info', (req, res) => {
  res.json({ trialDays: TRIAL_DAYS });
});

// ── Compteur de visites ──────────────────────────────────────────
function readVisits() {
  try { return JSON.parse(fs.readFileSync(COUNTER_FILE, 'utf8')); }
  catch (e) { return { count: 0 }; }
}
function writeVisits(data) {
  try { fs.writeFileSync(COUNTER_FILE, JSON.stringify(data)); } catch (e) {}
}

app.get('/visit', (req, res) => {
  const data = readVisits();
  data.count = (data.count || 0) + 1;
  data.lastVisit = new Date().toISOString();
  writeVisits(data);
  res.json({ count: data.count });
});

app.get('/visit/count', (req, res) => {
  res.json(readVisits());
});

// ── Message d'info éditable (écran d'accueil) ──────────────────────
app.get('/info-text', (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8'));
    res.json(data);
  } catch (e) {
    res.json({ text1: '', text2: '', text3: '', text4: '', text5: '', byLang: {}, updated: null });
  }
});

app.post('/info-text', async (req, res) => {
  try {
    const { text = '', pin = '', sourceLang = 'fr' } = req.body;
    if (!pinOk(pin)) {
      return res.status(403).json({ error: 'PIN incorrect' });
    }
    const UI_LANGS = ['fr','en','mk','es','de','it','tr','sq','sr','bg','el','pt','ro','hu','pl','nl','ru'];
    const lines = text.split('\n');
    const byLang = { [sourceLang]: { text } };

    // Traduction automatique vers toutes les langues d'interface, ligne par ligne (préserve les sauts de paragraphe)
    // Traitement SÉQUENTIEL (pas Promise.all) pour ne pas dépasser le quota "requêtes/seconde" de la clé Google.
    const targets = UI_LANGS.filter(l => l !== sourceLang);
    const nonEmpty = lines.map((l, i) => ({ i, l })).filter(x => x.l.trim());
    for (const target of targets) {
      if (!nonEmpty.length) { byLang[target] = { text: '' }; continue; }
      try {
        const data = await googleTranslate(nonEmpty.map(x => x.l), sourceLang, target);
        const translatedLines = [...lines];
        if (data.data?.translations) {
          nonEmpty.forEach((x, idx) => { translatedLines[x.i] = data.data.translations[idx].translatedText; });
        } else {
          console.error(`[info-text] Échec traduction vers "${target}":`, data.error?.message || JSON.stringify(data));
        }
        byLang[target] = { text: translatedLines.join('\n'), error: data.data ? undefined : (data.error?.message || 'Échec traduction') };
      } catch (e) {
        console.error(`[info-text] Exception traduction vers "${target}":`, e.message);
        byLang[target] = { text: '', error: e.message };
      }
      await sleep(500); // espacement entre chaque langue, en plus du retry interne
    }

    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8')); } catch (e) {}
    const data = { byLang, sourceLang, updated: new Date().toISOString(), youtubeLinks: existing.youtubeLinks || {}, pdfLinks: existing.pdfLinks || {}, audioLinks: existing.audioLinks || {}, videoLinks: existing.videoLinks || {}, amazonAuthorUrl: existing.amazonAuthorUrl || '', amazonAuthorUrls: existing.amazonAuthorUrls || {} };
    fs.writeFileSync(INFO_FILE, JSON.stringify(data));
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: 'Erreur sauvegarde' });
  }
});

app.post('/info-youtube-link', (req, res) => {
  try {
    const { lang = '', url = '', pin = '' } = req.body;
    if (!pinOk(pin)) {
      return res.status(403).json({ error: 'PIN incorrect' });
    }
    const UI_LANGS = ['fr','en','mk','es','de','it','tr','sq','sr','bg','el','pt','ro','hu','pl','nl','ru'];
    if (!UI_LANGS.includes(lang)) return res.status(400).json({ error: 'Langue invalide' });
    if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Le lien doit être une URL valide (http/https)' });
    let data = { byLang: {}, sourceLang: 'fr', updated: '' };
    try { data = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8')); } catch (e) {}
    if (!data.youtubeLinks) data.youtubeLinks = {};
    if (url.trim()) { data.youtubeLinks[lang] = url.trim(); } else { delete data.youtubeLinks[lang]; }
    fs.writeFileSync(INFO_FILE, JSON.stringify(data));
    res.json({ ok: true, youtubeLinks: data.youtubeLinks });
  } catch (e) {
    res.status(500).json({ error: 'Erreur sauvegarde' });
  }
});

// Livre de la bibliothèque associé au bouton "PDF Tuto" de l'écran d'accueil (un livre par langue d'interface)
app.post('/info-pdf-link', (req, res) => {
  try {
    const { lang = '', bookId = '', pin = '' } = req.body;
    if (!pinOk(pin)) {
      return res.status(403).json({ error: 'PIN incorrect' });
    }
    const UI_LANGS = ['fr','en','mk','es','de','it','tr','sq','sr','bg','el','pt','ro','hu','pl','nl','ru'];
    if (!UI_LANGS.includes(lang)) return res.status(400).json({ error: 'Langue invalide' });
    let data = { byLang: {}, sourceLang: 'fr', updated: '' };
    try { data = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8')); } catch (e) {}
    if (!data.pdfLinks) data.pdfLinks = {};
    if (bookId.trim()) { data.pdfLinks[lang] = bookId.trim(); } else { delete data.pdfLinks[lang]; }
    fs.writeFileSync(INFO_FILE, JSON.stringify(data));
    res.json({ ok: true, pdfLinks: data.pdfLinks });
  } catch (e) {
    res.status(500).json({ error: 'Erreur sauvegarde' });
  }
});

// Sélection de l'écran d'accueil : un texte (pdf), un audio, une vidéo de la bibliothèque par langue d'interface
app.post('/info-link', (req, res) => {
  try {
    const { kind = '', lang = '', id = '', pin = '' } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    const FIELD = { pdf: 'pdfLinks', audio: 'audioLinks', video: 'videoLinks' }[kind];
    if (!FIELD) return res.status(400).json({ error: 'Type invalide' });
    const UI_LANGS = ['fr','en','mk','es','de','it','tr','sq','sr','bg','el','pt','ro','hu','pl','nl','ru'];
    if (!UI_LANGS.includes(lang)) return res.status(400).json({ error: 'Langue invalide' });
    let data = { byLang: {}, sourceLang: 'fr', updated: '' };
    try { data = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8')); } catch (e) {}
    if (!data[FIELD]) data[FIELD] = {};
    if (String(id).trim()) data[FIELD][lang] = String(id).trim(); else delete data[FIELD][lang];
    fs.writeFileSync(INFO_FILE, JSON.stringify(data));
    res.json({ ok: true, links: data[FIELD] });
  } catch (e) { res.status(500).json({ error: 'Erreur sauvegarde' }); }
});

// Liens "Mes livres sur Amazon" (inventaire des textes) : un lien pour l'interface en français, un pour toutes les autres langues (vide = pas de bouton)
app.post('/info-amazon-link', (req, res) => {
  try {
    const { fr = '', en = '', pin = '' } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    const urls = {};
    for (const [k, val] of [['fr', fr], ['en', en]]) {
      const clean = String(val).trim().slice(0, 600);
      if (clean && !/^https?:\/\//i.test(clean)) return res.status(400).json({ error: 'Les liens doivent être des URL valides (http/https)' });
      if (clean) urls[k] = clean;
    }
    let data = { byLang: {}, sourceLang: 'fr', updated: '' };
    try { data = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8')); } catch (e) {}
    data.amazonAuthorUrls = urls;
    delete data.amazonAuthorUrl; // ancien lien unique, remplacé
    fs.writeFileSync(INFO_FILE, JSON.stringify(data));
    res.json({ ok: true, amazonAuthorUrls: urls });
  } catch (e) { res.status(500).json({ error: 'Erreur sauvegarde' }); }
});

// ── Authentification par lien magique ────────────────────────────
const MAGIC_LINK_VALID_HOURS = 12;
// Notifie l'administrateur (fire-and-forget) à chaque demande de lien de connexion —
// ne doit jamais faire échouer la connexion de l'utilisateur si l'envoi rate
async function notifyAdminOfLoginRequest(email, isNewUser) {
  if (!resend || !ADMIN_NOTIFY_EMAIL) return;
  try {
    await resend.emails.send({
      from: EMAIL_FROM,
      to: ADMIN_NOTIFY_EMAIL,
      subject: (isNewUser ? '🆕 Nouvel utilisateur Makedoo : ' : '🔑 Connexion Makedoo : ') + email,
      html: `<p>${isNewUser ? 'Nouvelle inscription' : 'Demande de connexion (utilisateur existant)'} sur Makedoo.</p>
             <p><strong>Email :</strong> ${email}<br>
             <strong>Date :</strong> ${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Skopje' })}</p>`
    });
  } catch (e) {
    console.log('⚠️ Échec notification admin:', e.message);
  }
}

app.post('/auth/request-link', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Comptes utilisateurs non disponibles' });
  try {
    const { email, lang } = req.body;
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Adresse email invalide' });
    }
    const normalizedEmail = email.trim().toLowerCase();
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + MAGIC_LINK_VALID_HOURS * 60 * 60 * 1000);
    await pool.query(
      'INSERT INTO magic_tokens (token, email, expires_at) VALUES ($1, $2, $3)',
      [token, normalizedEmail, expiresAt]
    );
    const link = `${APP_URL}/?authtoken=${token}`;
    if (resend) {
      const { subject, html } = buildMagicLinkEmail(lang, link, MAGIC_LINK_VALID_HOURS);
      await resend.emails.send({
        from: EMAIL_FROM,
        to: normalizedEmail,
        subject,
        html
      });
    } else {
      console.log('⚠️ RESEND_API_KEY non configuré — lien (dev only):', link);
    }
    // Notification admin — ne bloque pas la réponse à l'utilisateur si elle échoue ou tarde
    pool.query('SELECT 1 FROM users WHERE email = $1', [normalizedEmail])
      .then(r => notifyAdminOfLoginRequest(normalizedEmail, r.rows.length === 0))
      .catch(() => notifyAdminOfLoginRequest(normalizedEmail, false));
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/auth/verify', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Comptes utilisateurs non disponibles' });
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'Lien invalide' });
    const result = await pool.query('SELECT * FROM magic_tokens WHERE token = $1', [token]);
    const record = result.rows[0];
    if (!record) return res.status(400).json({ error: 'Lien invalide' });
    if (record.used) return res.status(400).json({ error: 'Ce lien a déjà été utilisé' });
    if (new Date(record.expires_at) < new Date()) return res.status(400).json({ error: 'Ce lien a expiré' });
    await pool.query('UPDATE magic_tokens SET used = TRUE WHERE token = $1', [token]);

    let userResult = await pool.query('SELECT * FROM users WHERE email = $1', [record.email]);
    let user = userResult.rows[0];
    if (!user) {
      const insertResult = await pool.query('INSERT INTO users (email) VALUES ($1) RETURNING *', [record.email]);
      user = insertResult.rows[0];
    }
    const jwtToken = jwt.sign({ userId: user.id, email: user.email }, JWT_SECRET, { expiresIn: '90d' });
    const access = computeAccess(user);
    res.json({
      ok: true,
      jwt: jwtToken,
      email: user.email,
      subscriptionStatus: user.subscription_status,
      ...access
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/auth/me', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT email, created_at, subscription_status, subscription_current_period_end FROM users WHERE id = $1', [req.userId]);
    const user = result.rows[0];
    if (!user) return res.status(404).json({ error: 'Utilisateur introuvable' });
    const access = computeAccess(user);
    res.json({
      email: user.email,
      subscriptionStatus: user.subscription_status,
      subscriptionEnd: user.subscription_current_period_end,
      ...access
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Paiement Stripe ────────────────────────────────────────────
// Détecte l'erreur Stripe typique quand un identifiant (client, etc.) a été créé dans l'autre
// mode (test/live) que celui de la clé actuellement utilisée.
function isTestLiveMismatch(e) {
  return typeof e.message === 'string' && /similar object exists in (test|live) mode/i.test(e.message);
}

app.post('/create-checkout-session', requireAuth, async (req, res) => {
  if (!stripe || !STRIPE_PRICE_ID) return res.status(503).json({ error: 'Paiement non configuré' });
  try {
    const userResult = await pool.query('SELECT * FROM users WHERE id = $1', [req.userId]);
    const user = userResult.rows[0];
    if (!user) return res.status(404).json({ error: 'Utilisateur introuvable' });
    const stripeLocale = toStripeLocale(req.body.lang);

    const sessionParams = {
      mode: 'subscription',
      line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
      client_reference_id: String(user.id),
      success_url: `${APP_URL}/?subscription=success`,
      cancel_url: `${APP_URL}/?subscription=cancelled`,
      locale: stripeLocale,
    };
    if (user.stripe_customer_id) {
      // Client existant : on aligne sa préférence de langue sur celle demandée maintenant,
      // pour que les futurs emails/factures Stripe la suivent aussi.
      try {
        await stripe.customers.update(user.stripe_customer_id, { preferred_locales: [stripeLocale] });
      } catch (e) { /* non bloquant */ }
      sessionParams.customer = user.stripe_customer_id;
    } else {
      // Nouveau client : on le crée nous-mêmes avec sa langue préférée, pour que les emails
      // de reçu/facture Stripe suivent aussi cette langue (pas seulement la page de paiement).
      const customer = await stripe.customers.create({ email: user.email, preferred_locales: [stripeLocale] });
      sessionParams.customer = customer.id;
    }
    let session;
    try {
      session = await stripe.checkout.sessions.create(sessionParams);
    } catch (e) {
      // L'identifiant client stocké appartient à l'autre mode (test/live) — on l'oublie et on repart avec l'email
      if (isTestLiveMismatch(e) && sessionParams.customer) {
        await pool.query('UPDATE users SET stripe_customer_id = NULL WHERE id = $1', [user.id]);
        delete sessionParams.customer;
        sessionParams.customer_email = user.email;
        session = await stripe.checkout.sessions.create(sessionParams);
      } else {
        throw e;
      }
    }
    res.json({ url: session.url });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/create-portal-session', requireAuth, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Paiement non configuré' });
  try {
    const userResult = await pool.query('SELECT stripe_customer_id FROM users WHERE id = $1', [req.userId]);
    const user = userResult.rows[0];
    if (!user || !user.stripe_customer_id) return res.status(400).json({ error: 'Aucun abonnement associé' });
    const stripeLocale = toStripeLocale(req.body.lang);
    try {
      const portalSession = await stripe.billingPortal.sessions.create({
        customer: user.stripe_customer_id,
        return_url: `${APP_URL}/`,
        locale: stripeLocale,
      });
      res.json({ url: portalSession.url });
    } catch (e) {
      if (isTestLiveMismatch(e)) {
        // Abonnement de test obsolète : on nettoie la base et on invite à se réabonner proprement
        await pool.query(
          'UPDATE users SET stripe_customer_id = NULL, stripe_subscription_id = NULL, subscription_status = $1 WHERE id = $2',
          ['none', req.userId]
        );
        return res.status(400).json({ error: 'Votre ancien abonnement de test n\'est plus valide. Merci de vous réabonner.' });
      }
      throw e;
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Traduction (Google) ────────────────────────────────────────
app.post('/translate', async (req, res) => {
  try {
    const { text, source, target } = req.body;
    if (!text || !source || !target) return res.status(400).json({ error: 'Paramètres manquants' });
    const data = await googleTranslate(text, source, target);
    if (!data.data?.translations) {
      console.error(`[translate] Échec ${source}->${target}:`, data.error?.message || JSON.stringify(data));
      return res.status(500).json({ error: data.error?.message || 'Échec traduction' });
    }
    res.json({ translated: data.data.translations[0].translatedText });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── TTS Azure ─────────────────────────────────────────────────
async function azureTTS(text, languageCode, speakingRate, voiceOverride) {
  const voice = voiceOverride || AZURE_VOICES[languageCode] || 'en-US-JennyNeural';
  const rate = speakingRate < 1 ? '-10%' : '+0%';
  const ssml = `<speak version='1.0' xml:lang='${languageCode}'>
    <voice name='${voice}'>
      <silence type='leading' value='0ms'/>
      <prosody rate='${rate}'>${text}</prosody>
    </voice>
  </speak>`;
  const response = await fetch(
    `https://${AZURE_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`,
    { method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': AZURE_KEY,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-16khz-128kbitrate-mono-mp3',
      },
      body: ssml }
  );
  if (!response.ok) throw new Error(`Azure TTS error: ${response.status}`);
  const buffer = await response.buffer();
  return buffer.toString('base64');
}

// ── TTS Google (fallback) ──────────────────────────────────────
async function googleTTS(text, languageCode, speakingRate) {
  const response = await fetch(
    `https://texttospeech.googleapis.com/v1/text:synthesize?key=${GOOGLE_KEY}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode, ssmlGender: 'FEMALE' },
        audioConfig: { audioEncoding: 'MP3', speakingRate }
      }) }
  );
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  return data.audioContent;
}

// ── TTS endpoint ───────────────────────────────────────────────
app.post('/tts', async (req, res) => {
  try {
    const { text, languageCode, speakingRate = 0.85, voice } = req.body;
    if (!text || !languageCode) return res.status(400).json({ error: 'Paramètres manquants' });

    // Langues Azure : MK, SQ, SR, BG, TR, EL + toutes si clé Azure dispo
    const azureLangs = ['mk-MK','sq-AL','sr-RS','bg-BG','tr-TR','el-GR'];
    let audioContent;

    if (AZURE_KEY && (voice || azureLangs.includes(languageCode) || AZURE_VOICES[languageCode])) {
      try {
        audioContent = await azureTTS(text, languageCode, speakingRate, voice);
      } catch (e) {
        console.log('Azure fallback to Google:', e.message);
        audioContent = await googleTTS(text, languageCode, speakingRate);
      }
    } else {
      audioContent = await googleTTS(text, languageCode, speakingRate);
    }
    res.json({ audioContent });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── STT Azure ─────────────────────────────────────────────────
async function azureSTT(audioBase64, languageCode, contentType) {
  const audioBuffer = Buffer.from(audioBase64, 'base64');
  const url = `https://${AZURE_REGION}.stt.speech.microsoft.com/speech/recognition/interactive/cognitiveservices/v1?language=${languageCode}&format=detailed`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': AZURE_KEY,
      'Content-Type': contentType || 'audio/webm;codecs=opus',
      'Accept': 'application/json'
    },
    body: audioBuffer
  });
  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    throw new Error(`Azure STT error: ${response.status} — ${errBody.slice(0, 200)}`);
  }
  const data = await response.json();
  if (data.RecognitionStatus !== 'Success') throw new Error('Azure STT: ' + data.RecognitionStatus);
  const transcript = data.DisplayText || data.NBest?.[0]?.Display || data.NBest?.[0]?.Lexical || '';
  if (!transcript) throw new Error('Azure STT: empty transcript — raw: ' + JSON.stringify(data).slice(0, 300));
  return transcript;
}

// ── Appel Google Speech-to-Text (synchrone) — factorisé pour être réutilisé par /stt et /stt-file ─
async function googleSTTRecognize(base64Audio, languageCode, encoding = 'WEBM_OPUS', sampleRateHertz = 48000) {
  const response = await fetch(
    `https://speech.googleapis.com/v1/speech:recognize?key=${GOOGLE_KEY}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: { encoding, sampleRateHertz, languageCode, enableAutomaticPunctuation: true, model: 'default' },
        audio: { content: base64Audio }
      }) }
  );
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  // Un tronçon peut contenir plusieurs "results" (plusieurs pauses détectées par Google) — on les recolle
  return (data.results || []).map(r => r.alternatives?.[0]?.transcript || '').filter(Boolean).join(' ');
}

// ── STT (Azure prioritaire pour certaines langues, sinon Google) ─
app.post('/stt', async (req, res) => {
  try {
    const { audio, languageCode, mimeType, encoding, sampleRateHertz = 48000 } = req.body;
    if (!audio || !languageCode) return res.status(400).json({ error: 'Paramètres manquants' });

    // Le conteneur WebM des navigateurs est encodé en Opus, avec ou sans la mention explicite
    const googleEncoding = encoding || 'WEBM_OPUS';
    const rawContentType = mimeType || 'audio/webm;codecs=opus';
    const azureContentType = rawContentType.replace(/;\s*codecs=/i, '; codecs=');

    // Langues où Azure STT est prioritaire (meilleure précision que Google pour ces langues)
    const azureSTTLangs = []; // Azure STT abandonné pour le MK (échecs répétés, incompatibilité confirmée) — Google seul

    let azureError = null;
    if (AZURE_KEY && azureSTTLangs.includes(languageCode)) {
      try {
        const transcript = await azureSTT(audio, languageCode, azureContentType);
        return res.json({ transcript, engine: 'azure' });
      } catch (e) {
        azureError = e.message;
        console.log('Azure STT fallback to Google:', e.message);
      }
    }

    const transcript = await googleSTTRecognize(audio, languageCode, googleEncoding, sampleRateHertz);
    res.json({ transcript, engine: 'google', azureError });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── STT sur fichier importé (mp3/wav/…) — découpage sur silences + STT tronçon par tronçon ─
const multer = require('multer');
const { execFile } = require('child_process');
const util = require('util');
const os = require('os');
const execFileAsync = util.promisify(execFile);
const ffmpegPath = require('ffmpeg-static');

const STT_FILE_TMP_ROOT = path.join(os.tmpdir(), 'makedoo-sttfile');
if (!fs.existsSync(STT_FILE_TMP_ROOT)) fs.mkdirSync(STT_FILE_TMP_ROOT, { recursive: true });

const sttFileUpload = multer({
  dest: STT_FILE_TMP_ROOT,
  limits: { fileSize: 100 * 1024 * 1024 } // 100 Mo — large marge pour ~90 min de mp3
});

const sttFileSessions = new Map(); // sessionId -> { wavPath, boundaries, languageCode, tmpDir, createdAt }

function cleanupSttFileSession(sessionId) {
  const s = sttFileSessions.get(sessionId);
  if (!s) return;
  try { fs.rmSync(s.tmpDir, { recursive: true, force: true }); } catch (e) {}
  sttFileSessions.delete(sessionId);
}
// Purge des sessions abandonnées (fichier temp orphelin si le client ne va jamais au bout)
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sttFileSessions) {
    if (now - s.createdAt > 45 * 60 * 1000) cleanupSttFileSession(id);
  }
}, 5 * 60 * 1000).unref();

// Convertit n'importe quel fichier audio en WAV mono 16kHz PCM16 (format le plus fiable pour Google STT)
async function normalizeToWav(inputPath, outputPath) {
  await execFileAsync(ffmpegPath, ['-y', '-i', inputPath, '-ac', '1', '-ar', '16000', '-f', 'wav', outputPath], { maxBuffer: 1024 * 1024 * 20 });
}

// Lit la durée totale (en secondes) depuis les logs ffmpeg
async function getAudioDuration(wavPath) {
  let stderr = '';
  try {
    const r = await execFileAsync(ffmpegPath, ['-i', wavPath, '-f', 'null', '-'], { maxBuffer: 1024 * 1024 * 20 });
    stderr = r.stderr || '';
  } catch (e) {
    stderr = e.stderr || '';
  }
  const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
  if (!m) return 0;
  return (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
}

// Détecte les silences (pauses de parole) pour caler les coupures dessus plutôt qu'en plein mot
async function detectSilences(wavPath, noiseDb = '-30dB', minDur = 0.4) {
  let stderr = '';
  try {
    const r = await execFileAsync(ffmpegPath, ['-i', wavPath, '-af', `silencedetect=noise=${noiseDb}:d=${minDur}`, '-f', 'null', '-'], { maxBuffer: 1024 * 1024 * 40 });
    stderr = r.stderr || '';
  } catch (e) {
    stderr = e.stderr || '';
  }
  const starts = [...stderr.matchAll(/silence_start:\s*([\d.]+)/g)].map(m => parseFloat(m[1]));
  const ends = [...stderr.matchAll(/silence_end:\s*([\d.]+)/g)].map(m => parseFloat(m[1]));
  const silences = [];
  for (let i = 0; i < Math.min(starts.length, ends.length); i++) {
    silences.push({ mid: (starts[i] + ends[i]) / 2 });
  }
  return silences;
}

// Calcule les bornes de tronçons (~48s visées), calées sur le silence le plus proche si possible
function computeChunkBoundaries(duration, silences, target = 48, maxDrift = 15) {
  const boundaries = [];
  let cursor = 0;
  while (cursor < duration - 0.05) {
    const idealCut = cursor + target;
    if (idealCut >= duration) { boundaries.push({ start: cursor, end: duration }); break; }
    let best = null, bestDist = Infinity;
    for (const s of silences) {
      if (s.mid <= cursor + 5) continue; // évite des tronçons trop courts
      const dist = Math.abs(s.mid - idealCut);
      if (dist < bestDist && dist <= maxDrift) { bestDist = dist; best = s.mid; }
    }
    const cut = best !== null ? best : idealCut; // repli : coupe franche si aucun silence à proximité
    boundaries.push({ start: cursor, end: cut });
    cursor = cut;
  }
  if (!boundaries.length) boundaries.push({ start: 0, end: duration });
  return boundaries;
}

async function extractChunk(wavPath, start, end, outPath) {
  const dur = Math.max(0.15, end - start);
  await execFileAsync(ffmpegPath, ['-y', '-i', wavPath, '-ss', String(start), '-t', String(dur), '-ac', '1', '-ar', '16000', '-f', 'wav', outPath], { maxBuffer: 1024 * 1024 * 10 });
}

// Étape 1 : upload du fichier, normalisation, détection des tronçons — répond vite (pas encore de STT)
app.post('/stt-file/start', sttFileUpload.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Fichier audio manquant' });
  const languageCode = req.body.languageCode || 'fr-FR';
  const sessionId = crypto.randomUUID();
  const tmpDir = path.join(STT_FILE_TMP_ROOT, sessionId);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const wavPath = path.join(tmpDir, 'normalized.wav');
    await normalizeToWav(req.file.path, wavPath);
    fs.unlink(req.file.path, () => {});
    const duration = await getAudioDuration(wavPath);
    if (!duration || duration <= 0) throw new Error('Durée audio introuvable — fichier invalide ?');
    if (duration > 90 * 60) throw new Error('Fichier trop long (maximum 90 minutes)');
    const silences = await detectSilences(wavPath);
    const boundaries = computeChunkBoundaries(duration, silences);
    sttFileSessions.set(sessionId, { wavPath, boundaries, languageCode, tmpDir, createdAt: Date.now() });
    res.json({ sessionId, totalChunks: boundaries.length, duration });
  } catch (e) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    try { if (req.file) fs.unlink(req.file.path, () => {}); } catch (_) {}
    res.status(500).json({ error: e.message });
  }
});

// Étape 2 : le client appelle cette route une fois par tronçon, dans l'ordre — permet une barre de
// progression et évite une requête unique trop longue (risque de timeout pour un fichier de 20+ min)
app.post('/stt-file/chunk', async (req, res) => {
  const { sessionId, index } = req.body;
  const s = sttFileSessions.get(sessionId);
  if (!s) return res.status(404).json({ error: 'Session expirée ou introuvable — réimportez le fichier' });
  const b = s.boundaries[index];
  if (!b) return res.status(400).json({ error: 'Index de tronçon invalide' });
  const chunkPath = path.join(s.tmpDir, `chunk_${index}.wav`);
  try {
    await extractChunk(s.wavPath, b.start, b.end, chunkPath);
    const base64 = fs.readFileSync(chunkPath).toString('base64');
    fs.unlink(chunkPath, () => {});
    const transcript = await googleSTTRecognize(base64, s.languageCode, 'LINEAR16', 16000);
    const isLast = Number(index) === s.boundaries.length - 1;
    if (isLast) cleanupSttFileSession(sessionId);
    res.json({ transcript, index: Number(index), isLast, start: b.start, end: b.end });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Annulation côté utilisateur en cours de route — libère les fichiers temporaires tout de suite
app.post('/stt-file/cancel', (req, res) => {
  cleanupSttFileSession(req.body.sessionId);
  res.json({ ok: true });
});

// ── Makedoo Video Studio (doublage de vidéos) — module séparé : studio.js (à placer à côté de ce fichier) ──
try {
  require('./studio')(app, {
    ffmpegPath, pinOk, fetch,
    googleKey: GOOGLE_KEY, googleTranslate,
    azureKey: AZURE_KEY, azureTTS, googleTTS, AZURE_VOICES,
  });
  console.log('🎬 Makedoo Video Studio actif');
} catch (e) {
  console.error('Video Studio non chargé :', e.message);
}

// ── Publication vers makedoo-library (GitHub) ──────────────────
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_REPO = 'morellmarc/makedoo-library';

app.get('/library-manifest', async (req, res) => {
  try {
    const response = await fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/main/manifest.json?t=${Date.now()}`);
    const data = await response.json();
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/publish-library', async (req, res) => {
  try {
    const { tier = 'gratuit', folder = '', filename = '', session = null, pin = '', newPack = null } = req.body;
    if (!pinOk(pin)) {
      return res.status(403).json({ error: 'PIN incorrect' });
    }
    if (!GITHUB_TOKEN) {
      return res.status(500).json({ error: 'GITHUB_TOKEN non configuré sur le serveur' });
    }
    if (!session || !folder || !filename) {
      return res.status(400).json({ error: 'Paramètres manquants' });
    }
    const safeFolder = folder.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    const safeFile = filename.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    const path = `${tier}/${safeFolder}/${safeFile}.json`;
    const content = Buffer.from(JSON.stringify(session, null, 2)).toString('base64');

    const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${path}`;

    // Vérifier si le fichier existe déjà (pour récupérer son sha et le mettre à jour proprement)
    let sha;
    try {
      const existing = await fetch(url, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
      if (existing.ok) { const data = await existing.json(); sha = data.sha; }
    } catch (e) {}

    const body = { message: `Ajout session Makedoo : ${safeFile}`, content };
    if (sha) body.sha = sha;

    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) return res.status(500).json({ error: data.message || 'Erreur GitHub' });

    // Si c'est un nouveau pack, l'enregistrer dans manifest.json pour qu'il apparaisse dans la bibliothèque
    let manifestWarning = null;
    if (newPack) {
      try {
        const manifestUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/manifest.json`;
        const manifestRes = await fetch(manifestUrl, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
        if (!manifestRes.ok) {
          manifestWarning = `Lecture manifest.json échouée : ${manifestRes.status}`;
        } else {
          const manifestFile = await manifestRes.json();
          const manifestContent = JSON.parse(Buffer.from(manifestFile.content, 'base64').toString('utf8'));
          const alreadyExists = manifestContent.packs.some(p => p.id === safeFolder);
          if (!alreadyExists) {
            manifestContent.packs.push({
              id: safeFolder,
              tier,
              name: newPack.name || safeFolder,
              description: newPack.description || '',
              langPair: newPack.langPair || '',
              path: `${tier}/${safeFolder}`
            });
            manifestContent.updated = new Date().toISOString().split('T')[0];
            const newManifestContent = Buffer.from(JSON.stringify(manifestContent, null, 2)).toString('base64');
            const manifestPutRes = await fetch(manifestUrl, {
              method: 'PUT',
              headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
              body: JSON.stringify({ message: `Nouveau pack : ${safeFolder}`, content: newManifestContent, sha: manifestFile.sha })
            });
            if (!manifestPutRes.ok) {
              const putErr = await manifestPutRes.json().catch(() => ({}));
              manifestWarning = `Écriture manifest.json échouée : ${putErr.message || manifestPutRes.status}`;
            }
          }
        }
      } catch (e) {
        manifestWarning = 'Erreur manifest.json : ' + e.message;
      }
    }

    res.json({ ok: true, path, url: data.content?.html_url, manifestWarning });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DEBUG TEMPORAIRE — à retirer une fois le problème résolu ────
// ── Gestion bibliothèque : lister fichiers d'un pack ────────────
app.get('/library-pack-files', async (req, res) => {
  try {
    const { path } = req.query;
    if (!path) return res.status(400).json({ error: 'path manquant' });
    const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${path}`;
    const response = await fetch(url, { headers: GITHUB_TOKEN ? { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } : {} });
    const data = await response.json();
    if (!response.ok) return res.status(500).json({ error: data.message || 'Erreur GitHub' });
    const files = Array.isArray(data) ? data.filter(f => f.name.endsWith('.json')).map(f => ({ name: f.name, sha: f.sha })) : [];
    res.json({ files });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

async function getManifest() {
  const manifestUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/manifest.json`;
  const manifestRes = await fetch(manifestUrl, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
  if (!manifestRes.ok) throw new Error('Lecture manifest.json échouée : ' + manifestRes.status);
  const manifestFile = await manifestRes.json();
  const manifestContent = JSON.parse(Buffer.from(manifestFile.content, 'base64').toString('utf8'));
  return { manifestUrl, manifestContent, sha: manifestFile.sha };
}
async function putManifest(manifestUrl, manifestContent, sha, message) {
  manifestContent.updated = new Date().toISOString().split('T')[0];
  const newManifestContent = Buffer.from(JSON.stringify(manifestContent, null, 2)).toString('base64');
  const putRes = await fetch(manifestUrl, {
    method: 'PUT',
    headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content: newManifestContent, sha })
  });
  if (!putRes.ok) { const err = await putRes.json().catch(() => ({})); throw new Error('Écriture manifest.json échouée : ' + (err.message || putRes.status)); }
}
async function deleteGithubFile(path, message) {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${path}`;
  const getRes = await fetch(url, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
  if (!getRes.ok) throw new Error('Fichier introuvable : ' + path);
  const fileData = await getRes.json();
  const delRes = await fetch(url, {
    method: 'DELETE',
    headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, sha: fileData.sha })
  });
  if (!delRes.ok) { const err = await delRes.json().catch(() => ({})); throw new Error('Suppression échouée : ' + (err.message || delRes.status)); }
}

// ── Créer un pack vide (sans publier de session) ─────────────────
app.post('/library-create-pack', async (req, res) => {
  try {
    const { id, tier = 'gratuit', name, description = '', langPair = '', pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!id || !name) return res.status(400).json({ error: 'Identifiant et nom requis' });
    const safeId = id.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!safeId) return res.status(400).json({ error: 'Identifiant invalide' });
    const { manifestUrl, manifestContent, sha } = await getManifest();
    if (manifestContent.packs.some(p => p.id === safeId)) return res.status(400).json({ error: 'Ce pack existe déjà' });
    manifestContent.packs.push({ id: safeId, tier, name, description, langPair, path: `${tier}/${safeId}` });
    await putManifest(manifestUrl, manifestContent, sha, `Nouveau pack : ${safeId}`);
    res.json({ ok: true, id: safeId });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── Renommer un pack (nom/description affichés) ─────────────────
app.post('/library-rename-pack', async (req, res) => {
  try {
    const { packId, name, description, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!packId) return res.status(400).json({ error: 'packId manquant' });
    const { manifestUrl, manifestContent, sha } = await getManifest();
    const pack = manifestContent.packs.find(p => p.id === packId);
    if (!pack) return res.status(404).json({ error: 'Pack introuvable' });
    if (name) pack.name = name;
    if (description !== undefined) pack.description = description;
    await putManifest(manifestUrl, manifestContent, sha, `Renommage pack : ${packId}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── Supprimer un pack (manifest + tous ses fichiers) ─────────────
app.post('/library-delete-pack', async (req, res) => {
  try {
    const { packId, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!packId) return res.status(400).json({ error: 'packId manquant' });
    const { manifestUrl, manifestContent, sha } = await getManifest();
    const pack = manifestContent.packs.find(p => p.id === packId);
    if (!pack) return res.status(404).json({ error: 'Pack introuvable' });
    // Supprimer tous les fichiers du dossier
    const listUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${pack.path}`;
    const listRes = await fetch(listUrl, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
    if (listRes.ok) {
      const filesList = await listRes.json();
      if (Array.isArray(filesList)) {
        for (const f of filesList) {
          await deleteGithubFile(`${pack.path}/${f.name}`, `Suppression pack : ${packId}`);
        }
      }
    }
    manifestContent.packs = manifestContent.packs.filter(p => p.id !== packId);
    await putManifest(manifestUrl, manifestContent, sha, `Suppression pack : ${packId}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── Renommer un fichier JSON dans un pack ────────────────────────
app.post('/library-rename-file', async (req, res) => {
  try {
    const { path, newFilename, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!path || !newFilename) return res.status(400).json({ error: 'Paramètres manquants' });
    const safeFile = newFilename.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    const folder = path.substring(0, path.lastIndexOf('/'));
    const newPath = `${folder}/${safeFile}.json`;
    const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${path}`;
    const getRes = await fetch(url, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
    if (!getRes.ok) return res.status(404).json({ error: 'Fichier introuvable' });
    const fileData = await getRes.json();
    const newUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${newPath}`;
    const createRes = await fetch(newUrl, {
      method: 'PUT',
      headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: `Renommage : ${path} → ${newPath}`, content: fileData.content })
    });
    if (!createRes.ok) { const err = await createRes.json().catch(() => ({})); return res.status(500).json({ error: err.message || 'Erreur création' }); }
    await deleteGithubFile(path, `Renommage (ancien fichier) : ${path}`);
    res.json({ ok: true, newPath });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── Supprimer un fichier JSON dans un pack ───────────────────────
app.post('/library-delete-file', async (req, res) => {
  try {
    const { path, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!path) return res.status(400).json({ error: 'path manquant' });
    await deleteGithubFile(path, `Suppression fichier : ${path}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── Audiothèque Makedoo (fichiers MP3 déjà existants) ────────────
app.get('/audio-manifest', async (req, res) => {
  try {
    const response = await fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/main/audio-manifest.json?t=${Date.now()}`);
    if (!response.ok) return res.json({ version: '1.0', updated: null, tracks: [] });
    const data = await response.json();
    res.json(data);
  } catch (e) {
    res.json({ version: '1.0', updated: null, tracks: [] });
  }
});

app.post('/publish-audio', async (req, res) => {
  try {
    const { title = '', lang = 'fr', type = 'livre', category = '', url = '', pin = '' } = req.body;
    const audioMeta = cleanBookSheet(req.body); // auteur et année (facultatifs) ; descriptif et lien Amazon ne concernent que les textes
    if (audioMeta.error) return res.status(400).json({ error: audioMeta.error });
    audioMeta.description = ''; audioMeta.amazon = '';
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré sur le serveur' });
    if (!title || !url || !category) return res.status(400).json({ error: 'Paramètres manquants (titre, catégorie, lien)' });
    if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Le lien doit être une URL valide (http/https)' });

    const safeCategory = category.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');

    // Mise à jour du catalogue audio-manifest.json (le fichier lui-même reste hébergé sur pCloud)
    const manifestUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/audio-manifest.json`;
    let manifestContent = { version: '1.0', updated: '', categories: [], tracks: [] };
    let manifestSha;
    try {
      const manifestRes = await fetch(manifestUrl, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
      if (manifestRes.ok) {
        const manifestFile = await manifestRes.json();
        manifestContent = JSON.parse(Buffer.from(manifestFile.content, 'base64').toString('utf8'));
        manifestSha = manifestFile.sha;
      }
    } catch (e) {}
    if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
    if (!manifestContent.categories.includes(safeCategory)) manifestContent.categories.push(safeCategory);
    const trackId = makeCatalogId(manifestContent.tracks, safeCategory, title, lang);
    manifestContent.tracks = manifestContent.tracks.filter(tr => tr.id !== trackId);
    const newTrack = { id: trackId, title, lang, type, category: safeCategory, url };
    applyBookSheet(newTrack, audioMeta);
    manifestContent.tracks.push(newTrack);
    manifestContent.updated = new Date().toISOString().split('T')[0];
    const newManifestB64 = Buffer.from(JSON.stringify(manifestContent, null, 2)).toString('base64');
    const manifestPutBody = { message: `Catalogue audio : ${title}`, content: newManifestB64 };
    if (manifestSha) manifestPutBody.sha = manifestSha;
    const manifestPutRes = await fetch(manifestUrl, {
      method: 'PUT',
      headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify(manifestPutBody)
    });
    if (!manifestPutRes.ok) {
      const err = await manifestPutRes.json().catch(() => ({}));
      return res.status(500).json({ error: err.message || 'Erreur mise à jour catalogue' });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/audio-categories', async (req, res) => {
  try {
    const response = await fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/main/audio-manifest.json?t=${Date.now()}`);
    if (!response.ok) return res.json({ categories: [] });
    const data = await response.json();
    let categories = Array.isArray(data.categories) ? data.categories.slice() : [];
    const fromTracks = (data.tracks || []).map(t => t.category);
    fromTracks.forEach(c => { if (c && !categories.includes(c)) categories.push(c); });
    categories.sort();
    res.json({ categories });
  } catch (e) {
    res.json({ categories: [] });
  }
});

app.post('/audio-category-create', async (req, res) => {
  try {
    const { name, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!name || !name.trim()) return res.status(400).json({ error: 'Nom manquant' });
    const safeName = name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!safeName) return res.status(400).json({ error: 'Nom invalide' });
    const { manifestUrl, manifestContent, sha } = await getAudioManifest();
    if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
    if (manifestContent.categories.includes(safeName)) return res.status(400).json({ error: 'Catégorie déjà existante' });
    manifestContent.categories.push(safeName);
    await putAudioManifest(manifestUrl, manifestContent, sha, `Nouvelle catégorie audio : ${safeName}`);
    res.json({ ok: true, category: safeName });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

app.post('/audio-category-rename', async (req, res) => {
  try {
    const { oldName, newName, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!oldName || !newName || !newName.trim()) return res.status(400).json({ error: 'Paramètres manquants' });
    const safeNew = newName.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!safeNew) return res.status(400).json({ error: 'Nom invalide' });
    const { manifestUrl, manifestContent, sha } = await getAudioManifest();
    if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
    if (safeNew !== oldName && manifestContent.categories.includes(safeNew)) return res.status(400).json({ error: 'Catégorie déjà existante' });
    manifestContent.categories = manifestContent.categories.filter(c => c !== oldName);
    manifestContent.categories.push(safeNew);
    manifestContent.tracks.forEach(t => { if (t.category === oldName) t.category = safeNew; });
    await putAudioManifest(manifestUrl, manifestContent, sha, `Renommage catégorie audio : ${oldName} → ${safeNew}`);
    res.json({ ok: true, category: safeNew });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

app.post('/audio-category-delete', async (req, res) => {
  try {
    const { name, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!name) return res.status(400).json({ error: 'Nom manquant' });
    const { manifestUrl, manifestContent, sha } = await getAudioManifest();
    const inUse = manifestContent.tracks.some(t => t.category === name);
    if (inUse) return res.status(400).json({ error: 'Catégorie non vide — impossible à supprimer' });
    if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
    manifestContent.categories = manifestContent.categories.filter(c => c !== name);
    await putAudioManifest(manifestUrl, manifestContent, sha, `Suppression catégorie audio : ${name}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

async function getAudioManifest() {
  const manifestUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/audio-manifest.json`;
  const manifestRes = await fetch(manifestUrl, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
  if (!manifestRes.ok) throw new Error('Lecture audio-manifest.json échouée : ' + manifestRes.status);
  const manifestFile = await manifestRes.json();
  const manifestContent = JSON.parse(Buffer.from(manifestFile.content, 'base64').toString('utf8'));
  return { manifestUrl, manifestContent, sha: manifestFile.sha };
}
async function putAudioManifest(manifestUrl, manifestContent, sha, message) {
  manifestContent.updated = new Date().toISOString().split('T')[0];
  const newContent = Buffer.from(JSON.stringify(manifestContent, null, 2)).toString('base64');
  const putRes = await fetch(manifestUrl, {
    method: 'PUT',
    headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content: newContent, sha })
  });
  if (!putRes.ok) { const err = await putRes.json().catch(() => ({})); throw new Error('Écriture audio-manifest.json échouée : ' + (err.message || putRes.status)); }
}

app.post('/audio-delete', async (req, res) => {
  try {
    const { trackId, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!trackId) return res.status(400).json({ error: 'trackId manquant' });
    const { manifestUrl, manifestContent, sha } = await getAudioManifest();
    manifestContent.tracks = manifestContent.tracks.filter(t => t.id !== trackId);
    await putAudioManifest(manifestUrl, manifestContent, sha, `Suppression audio : ${trackId}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

app.post('/audio-rename', async (req, res) => {
  try {
    const { trackId, title, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!trackId || !title) return res.status(400).json({ error: 'Paramètres manquants' });
    const { manifestUrl, manifestContent, sha } = await getAudioManifest();
    const track = manifestContent.tracks.find(t => t.id === trackId);
    if (!track) return res.status(404).json({ error: 'Piste introuvable' });
    track.title = title;
    await putAudioManifest(manifestUrl, manifestContent, sha, `Renommage audio : ${trackId}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── Vidéothèque Makedoo (vidéos YouTube/Vimeo ou fichiers vidéo directs, ex. pCloud) ──
// Catalogue : video-manifest.json dans le dépôt GitHub de la bibliothèque (créé automatiquement à la première publication)
const VIDEO_MANIFEST_RAW = () => `https://raw.githubusercontent.com/${GITHUB_REPO}/main/video-manifest.json?t=${Date.now()}`;
const VIDEO_MANIFEST_API = () => `https://api.github.com/repos/${GITHUB_REPO}/contents/video-manifest.json`;
const isAdminPin = (pin) => pinOk(pin);
const safeCat = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');

async function getVideoManifest() {
  const r = await fetch(VIDEO_MANIFEST_API(), { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
  if (r.status === 404) return { manifestContent: { version: '1.0', updated: '', categories: [], videos: [] }, sha: undefined };
  if (!r.ok) throw new Error('Lecture video-manifest.json échouée : ' + r.status);
  const f = await r.json();
  const manifestContent = JSON.parse(Buffer.from(f.content, 'base64').toString('utf8'));
  if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
  if (!Array.isArray(manifestContent.videos)) manifestContent.videos = [];
  return { manifestContent, sha: f.sha };
}
async function putVideoManifest(manifestContent, sha, message) {
  manifestContent.updated = new Date().toISOString().split('T')[0];
  const body = { message, content: Buffer.from(JSON.stringify(manifestContent, null, 2)).toString('base64') };
  if (sha) body.sha = sha;
  const r = await fetch(VIDEO_MANIFEST_API(), {
    method: 'PUT',
    headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!r.ok) { const err = await r.json().catch(() => ({})); throw new Error('Écriture video-manifest.json échouée : ' + (err.message || r.status)); }
}
// Garde commune des routes d'administration de la vidéothèque
function videoAdmin(handler) {
  return async (req, res) => {
    try {
      if (!isAdminPin((req.body || {}).pin)) return res.status(403).json({ error: 'PIN incorrect' });
      if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
      await handler(req, res);
    } catch (e) { res.status(500).json({ error: e.message }); }
  };
}

app.get('/video-manifest', async (req, res) => {
  try {
    const r = await fetch(VIDEO_MANIFEST_RAW());
    if (!r.ok) return res.json({ version: '1.0', updated: null, videos: [] });
    res.json(await r.json());
  } catch (e) { res.json({ version: '1.0', updated: null, videos: [] }); }
});

app.get('/video-categories', async (req, res) => {
  try {
    const r = await fetch(VIDEO_MANIFEST_RAW());
    if (!r.ok) return res.json({ categories: [] });
    const data = await r.json();
    const categories = Array.isArray(data.categories) ? data.categories.slice() : [];
    (data.videos || []).forEach(v => { if (v.category && !categories.includes(v.category)) categories.push(v.category); });
    categories.sort();
    res.json({ categories });
  } catch (e) { res.json({ categories: [] }); }
});

app.post('/publish-video', videoAdmin(async (req, res) => {
  const { title = '', lang = 'fr', category = '', url = '' } = req.body;
  if (!title.trim() || !url.trim() || !category.trim()) return res.status(400).json({ error: 'Paramètres manquants (titre, catégorie, lien)' });
  if (!/^https?:\/\//i.test(url.trim())) return res.status(400).json({ error: 'Le lien doit être une URL valide (http/https)' });
  const cat = safeCat(category);
  if (!cat) return res.status(400).json({ error: 'Catégorie invalide' });
  const { manifestContent, sha } = await getVideoManifest();
  if (!manifestContent.categories.includes(cat)) manifestContent.categories.push(cat);
  const id = makeCatalogId(manifestContent.videos, cat, title.trim(), lang);
  manifestContent.videos = manifestContent.videos.filter(v => v.id !== id);
  manifestContent.videos.push({ id, title: title.trim(), lang, category: cat, url: url.trim() });
  await putVideoManifest(manifestContent, sha, `Catalogue vidéo : ${title.trim()}`);
  res.json({ ok: true, id });
}));

app.post('/video-update', videoAdmin(async (req, res) => {
  const { id, title, url, lang, category } = req.body;
  if (!id || !title || !title.trim() || !url || !category || !category.trim()) return res.status(400).json({ error: 'Paramètres manquants (titre, lien, catégorie)' });
  if (!/^https?:\/\//i.test(url.trim())) return res.status(400).json({ error: 'Le lien doit être une URL valide (http/https)' });
  const cat = safeCat(category);
  if (!cat) return res.status(400).json({ error: 'Catégorie invalide' });
  const { manifestContent, sha } = await getVideoManifest();
  const item = manifestContent.videos.find(x => x.id === id);
  if (!item) return res.status(404).json({ error: 'Fiche introuvable' });
  item.title = title.trim(); item.url = url.trim(); if (lang) item.lang = lang; item.category = cat;
  if (!manifestContent.categories.includes(cat)) manifestContent.categories.push(cat);
  await putVideoManifest(manifestContent, sha, `Modification vidéo : ${id}`);
  res.json({ ok: true, item });
}));

app.post('/video-delete', videoAdmin(async (req, res) => {
  const { id } = req.body;
  if (!id) return res.status(400).json({ error: 'id manquant' });
  const { manifestContent, sha } = await getVideoManifest();
  manifestContent.videos = manifestContent.videos.filter(v => v.id !== id);
  await putVideoManifest(manifestContent, sha, `Suppression vidéo : ${id}`);
  res.json({ ok: true });
}));

app.post('/video-category-create', videoAdmin(async (req, res) => {
  const name = safeCat(req.body.name);
  if (!name) return res.status(400).json({ error: 'Nom invalide' });
  const { manifestContent, sha } = await getVideoManifest();
  if (manifestContent.categories.includes(name)) return res.status(400).json({ error: 'Catégorie déjà existante' });
  manifestContent.categories.push(name);
  await putVideoManifest(manifestContent, sha, `Nouvelle catégorie vidéo : ${name}`);
  res.json({ ok: true, category: name });
}));

app.post('/video-category-rename', videoAdmin(async (req, res) => {
  const { oldName } = req.body;
  const newName = safeCat(req.body.newName);
  if (!oldName || !newName) return res.status(400).json({ error: 'Paramètres manquants' });
  const { manifestContent, sha } = await getVideoManifest();
  if (newName !== oldName && manifestContent.categories.includes(newName)) return res.status(400).json({ error: 'Catégorie déjà existante' });
  manifestContent.categories = manifestContent.categories.filter(c => c !== oldName);
  manifestContent.categories.push(newName);
  manifestContent.videos.forEach(v => { if (v.category === oldName) v.category = newName; });
  await putVideoManifest(manifestContent, sha, `Renommage catégorie vidéo : ${oldName} → ${newName}`);
  res.json({ ok: true, category: newName });
}));

app.post('/video-category-delete', videoAdmin(async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Nom manquant' });
  const { manifestContent, sha } = await getVideoManifest();
  if (manifestContent.videos.some(v => v.category === name)) return res.status(400).json({ error: 'Catégorie non vide — impossible à supprimer' });
  manifestContent.categories = manifestContent.categories.filter(c => c !== name);
  await putVideoManifest(manifestContent, sha, `Suppression catégorie vidéo : ${name}`);
  res.json({ ok: true });
}));

// ── Bibliothèque de jeux HTML : games-manifest.json (même principe que la vidéothèque) ──
const GAMES_MANIFEST_RAW = () => `https://raw.githubusercontent.com/${GITHUB_REPO}/main/games-manifest.json?t=${Date.now()}`;
const GAMES_MANIFEST_API = () => `https://api.github.com/repos/${GITHUB_REPO}/contents/games-manifest.json`;

async function getGamesManifest() {
  const r = await fetch(GAMES_MANIFEST_API(), { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
  if (r.status === 404) return { manifestContent: { version: '1.0', updated: '', categories: [], games: [] }, sha: undefined };
  if (!r.ok) throw new Error('Lecture games-manifest.json échouée : ' + r.status);
  const f = await r.json();
  const manifestContent = JSON.parse(Buffer.from(f.content, 'base64').toString('utf8'));
  if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
  if (!Array.isArray(manifestContent.games)) manifestContent.games = [];
  return { manifestContent, sha: f.sha };
}
async function putGamesManifest(manifestContent, sha, message) {
  manifestContent.updated = new Date().toISOString().split('T')[0];
  const body = { message, content: Buffer.from(JSON.stringify(manifestContent, null, 2)).toString('base64') };
  if (sha) body.sha = sha;
  const r = await fetch(GAMES_MANIFEST_API(), {
    method: 'PUT',
    headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!r.ok) { const err = await r.json().catch(() => ({})); throw new Error('Écriture games-manifest.json échouée : ' + (err.message || r.status)); }
}
const isHttpUrl = (u) => /^https?:\/\//i.test(String(u || '').trim());
// Valide et nettoie les 3 liens d'un jeu ; renvoie { error } ou { playUrl, downloadUrl, thumbUrl }
function cleanGameLinks(b) {
  const playUrl = String(b.playUrl || '').trim();
  const downloadUrl = String(b.downloadUrl || '').trim();
  const thumbUrl = String(b.thumbUrl || '').trim();
  if (!playUrl && !downloadUrl) return { error: 'Au moins un lien est requis (jouer en ligne ou télécharger)' };
  for (const u of [playUrl, downloadUrl, thumbUrl]) if (u && !isHttpUrl(u)) return { error: 'Les liens doivent être des URL valides (http/https)' };
  return { playUrl, downloadUrl, thumbUrl };
}

app.get('/games-manifest', async (req, res) => {
  try {
    const r = await fetch(GAMES_MANIFEST_RAW());
    if (!r.ok) return res.json({ version: '1.0', updated: null, games: [] });
    res.json(await r.json());
  } catch (e) { res.json({ version: '1.0', updated: null, games: [] }); }
});

app.get('/games-categories', async (req, res) => {
  try {
    const r = await fetch(GAMES_MANIFEST_RAW());
    if (!r.ok) return res.json({ categories: [] });
    const data = await r.json();
    const categories = Array.isArray(data.categories) ? data.categories.slice() : [];
    (data.games || []).forEach(g => { if (g.category && !categories.includes(g.category)) categories.push(g.category); });
    categories.sort();
    res.json({ categories });
  } catch (e) { res.json({ categories: [] }); }
});

app.post('/publish-game', videoAdmin(async (req, res) => {
  const { title = '', lang = 'fr', category = '' } = req.body;
  if (!title.trim() || !category.trim()) return res.status(400).json({ error: 'Paramètres manquants (titre, catégorie)' });
  const links = cleanGameLinks(req.body);
  if (links.error) return res.status(400).json({ error: links.error });
  const cat = safeCat(category);
  if (!cat) return res.status(400).json({ error: 'Catégorie invalide' });
  const { manifestContent, sha } = await getGamesManifest();
  if (!manifestContent.categories.includes(cat)) manifestContent.categories.push(cat);
  const id = makeCatalogId(manifestContent.games, cat, title.trim(), lang);
  manifestContent.games = manifestContent.games.filter(g => g.id !== id);
  manifestContent.games.push({ id, title: title.trim(), lang, category: cat, playUrl: links.playUrl, downloadUrl: links.downloadUrl, thumbUrl: links.thumbUrl });
  await putGamesManifest(manifestContent, sha, `Catalogue jeux : ${title.trim()}`);
  res.json({ ok: true, id });
}));

app.post('/game-update', videoAdmin(async (req, res) => {
  const { id, title, lang, category } = req.body;
  if (!id || !title || !title.trim() || !category || !category.trim()) return res.status(400).json({ error: 'Paramètres manquants (titre, catégorie)' });
  const links = cleanGameLinks(req.body);
  if (links.error) return res.status(400).json({ error: links.error });
  const cat = safeCat(category);
  if (!cat) return res.status(400).json({ error: 'Catégorie invalide' });
  const { manifestContent, sha } = await getGamesManifest();
  const item = manifestContent.games.find(x => x.id === id);
  if (!item) return res.status(404).json({ error: 'Fiche introuvable' });
  item.title = title.trim(); if (lang) item.lang = lang; item.category = cat;
  item.playUrl = links.playUrl; item.downloadUrl = links.downloadUrl; item.thumbUrl = links.thumbUrl;
  if (!manifestContent.categories.includes(cat)) manifestContent.categories.push(cat);
  await putGamesManifest(manifestContent, sha, `Modification jeu : ${id}`);
  res.json({ ok: true, item });
}));

app.post('/game-delete', videoAdmin(async (req, res) => {
  const { id } = req.body;
  if (!id) return res.status(400).json({ error: 'id manquant' });
  const { manifestContent, sha } = await getGamesManifest();
  manifestContent.games = manifestContent.games.filter(g => g.id !== id);
  await putGamesManifest(manifestContent, sha, `Suppression jeu : ${id}`);
  res.json({ ok: true });
}));

app.post('/games-category-create', videoAdmin(async (req, res) => {
  const name = safeCat(req.body.name);
  if (!name) return res.status(400).json({ error: 'Nom invalide' });
  const { manifestContent, sha } = await getGamesManifest();
  if (manifestContent.categories.includes(name)) return res.status(400).json({ error: 'Catégorie déjà existante' });
  manifestContent.categories.push(name);
  await putGamesManifest(manifestContent, sha, `Nouvelle catégorie jeux : ${name}`);
  res.json({ ok: true, category: name });
}));

app.post('/games-category-rename', videoAdmin(async (req, res) => {
  const { oldName } = req.body;
  const newName = safeCat(req.body.newName);
  if (!oldName || !newName) return res.status(400).json({ error: 'Paramètres manquants' });
  const { manifestContent, sha } = await getGamesManifest();
  if (newName !== oldName && manifestContent.categories.includes(newName)) return res.status(400).json({ error: 'Catégorie déjà existante' });
  manifestContent.categories = manifestContent.categories.filter(c => c !== oldName);
  manifestContent.categories.push(newName);
  manifestContent.games.forEach(g => { if (g.category === oldName) g.category = newName; });
  await putGamesManifest(manifestContent, sha, `Renommage catégorie jeux : ${oldName} → ${newName}`);
  res.json({ ok: true, category: newName });
}));

app.post('/games-category-delete', videoAdmin(async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Nom manquant' });
  const { manifestContent, sha } = await getGamesManifest();
  if (manifestContent.games.some(g => g.category === name)) return res.status(400).json({ error: 'Catégorie non vide — impossible à supprimer' });
  manifestContent.categories = manifestContent.categories.filter(c => c !== name);
  await putGamesManifest(manifestContent, sha, `Suppression catégorie jeux : ${name}`);
  res.json({ ok: true });
}));

app.post('/verify-admin-pin', (req, res) => {
  const { pin } = req.body;
  res.json({ ok: pinOk(pin) });
});

// ── Identifiant de fiche (catalogue PDF / audio) ─────────────────
// L'ancien calcul supprimait tout caractère non latin : un titre cyrillique donnait un identifiant vide
// ("biography--mk"), donc deux livres macédoniens de la même catégorie s'écrasaient mutuellement.
const CYR_MAP = { а:'a',б:'b',в:'v',г:'g',д:'d',ѓ:'gj',е:'e',ж:'zh',з:'z',ѕ:'dz',и:'i',ј:'j',к:'k',л:'l',љ:'lj',м:'m',н:'n',њ:'nj',о:'o',п:'p',р:'r',с:'s',т:'t',ќ:'kj',у:'u',ф:'f',х:'h',ц:'c',ч:'ch',џ:'dj',ш:'sh',ы:'y',э:'e',ю:'yu',я:'ya',ё:'e',й:'j',щ:'sht',ъ:'a',ь:'' };
function slugify(str) {
  const base = String(str || '').trim().toLowerCase()
    .replace(/[\u0400-\u04ff]/g, ch => (ch in CYR_MAP ? CYR_MAP[ch] : ''))
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return base;
}
// Même titre+catégorie+langue => même id (republier = mettre à jour) ; titre différent mais id identique => suffixe -2, -3…
function makeCatalogId(list, safeCategory, title, lang) {
  let slug = slugify(title);
  if (!slug) slug = 'texte-' + crypto.createHash('md5').update(String(title)).digest('hex').slice(0, 6);
  const baseId = `${safeCategory}-${slug}-${lang}`;
  let id = baseId, n = 2;
  while (list.some(x => x.id === id && (x.title || '').trim() !== title.trim())) id = `${baseId}-${n++}`;
  return id;
}

// Fiche d'un livre (textes PDF uniquement) : auteur, année, descriptif court, lien Amazon
function cleanBookSheet(body) {
  const clip = (x, n) => String(x == null ? '' : x).trim().slice(0, n);
  const amazon = clip(body.amazon, 600);
  if (amazon && !/^https?:\/\//i.test(amazon)) return { error: 'Le lien Amazon doit être une URL valide (http/https)' };
  const year = clip(body.year, 12);
  if (year && !/^[0-9]{3,4}$/.test(year)) return { error: "L'année doit comporter 3 ou 4 chiffres" };
  return { author: clip(body.author, 160), year, description: clip(body.description, 1200), amazon };
}
function applyBookSheet(item, sheet) {
  ['author', 'year', 'description', 'amazon'].forEach(k => { if (sheet[k]) item[k] = sheet[k]; else delete item[k]; });
}

// ── Bibliothèque de livres PDF (déjà hébergés sur pCloud) ────────
app.get('/pdf-manifest', async (req, res) => {
  try {
    const response = await fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/main/pdf-manifest.json?t=${Date.now()}`);
    if (!response.ok) return res.json({ version: '1.0', updated: null, books: [] });
    const data = await response.json();
    res.json(data);
  } catch (e) {
    res.json({ version: '1.0', updated: null, books: [] });
  }
});

// Proxy de lecture : renvoie un PDF de la bibliothèque (uniquement une URL présente dans le catalogue)
app.get('/pdf-proxy', async (req, res) => {
  try {
    const url = String(req.query.url || '');
    if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'URL invalide' });
    const mRes = await fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/main/pdf-manifest.json?t=${Date.now()}`);
    const manifest = mRes.ok ? await mRes.json() : { books: [] };
    if (!(manifest.books || []).some(b => b.url === url)) return res.status(403).json({ error: 'Livre inconnu' });
    const r = await fetch(url, { redirect: 'follow' });
    if (!r.ok) return res.status(502).json({ error: 'Source indisponible' });
    res.setHeader('Content-Type', 'application/pdf');
    const len = r.headers.get('content-length');
    if (len) res.setHeader('Content-Length', len);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    r.body.pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: 'Erreur proxy' });
  }
});

app.post('/publish-pdf', async (req, res) => {
  try {
    const { title = '', lang = 'fr', type = 'livre', category = '', url = '', pin = '' } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré sur le serveur' });
    if (!title || !url || !category) return res.status(400).json({ error: 'Paramètres manquants (titre, catégorie, lien)' });
    if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Le lien doit être une URL valide (http/https)' });

    const safeCategory = category.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');

    const manifestUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/pdf-manifest.json`;
    let manifestContent = { version: '1.0', updated: '', categories: [], books: [] };
    let manifestSha;
    try {
      const manifestRes = await fetch(manifestUrl, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
      if (manifestRes.ok) {
        const manifestFile = await manifestRes.json();
        manifestContent = JSON.parse(Buffer.from(manifestFile.content, 'base64').toString('utf8'));
        manifestSha = manifestFile.sha;
      }
    } catch (e) {}
    if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
    if (!manifestContent.categories.includes(safeCategory)) manifestContent.categories.push(safeCategory);
    const bookId = makeCatalogId(manifestContent.books, safeCategory, title, lang);
    manifestContent.books = manifestContent.books.filter(b => b.id !== bookId);
    const sheet = cleanBookSheet(req.body);
    if (sheet.error) return res.status(400).json({ error: sheet.error });
    const newBook = { id: bookId, title, lang, type, category: safeCategory, url };
    applyBookSheet(newBook, sheet);
    manifestContent.books.push(newBook);
    manifestContent.updated = new Date().toISOString().split('T')[0];
    const newManifestB64 = Buffer.from(JSON.stringify(manifestContent, null, 2)).toString('base64');
    const manifestPutBody = { message: `Catalogue PDF : ${title}`, content: newManifestB64 };
    if (manifestSha) manifestPutBody.sha = manifestSha;
    const manifestPutRes = await fetch(manifestUrl, {
      method: 'PUT',
      headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify(manifestPutBody)
    });
    if (!manifestPutRes.ok) {
      const err = await manifestPutRes.json().catch(() => ({}));
      return res.status(500).json({ error: err.message || 'Erreur mise à jour catalogue' });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

async function getPdfManifest() {
  const manifestUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/pdf-manifest.json`;
  const manifestRes = await fetch(manifestUrl, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' } });
  if (!manifestRes.ok) throw new Error('Lecture pdf-manifest.json échouée : ' + manifestRes.status);
  const manifestFile = await manifestRes.json();
  const manifestContent = JSON.parse(Buffer.from(manifestFile.content, 'base64').toString('utf8'));
  return { manifestUrl, manifestContent, sha: manifestFile.sha };
}
async function putPdfManifest(manifestUrl, manifestContent, sha, message) {
  manifestContent.updated = new Date().toISOString().split('T')[0];
  const newContent = Buffer.from(JSON.stringify(manifestContent, null, 2)).toString('base64');
  const putRes = await fetch(manifestUrl, {
    method: 'PUT',
    headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content: newContent, sha })
  });
  if (!putRes.ok) { const err = await putRes.json().catch(() => ({})); throw new Error('Écriture pdf-manifest.json échouée : ' + (err.message || putRes.status)); }
}

app.get('/pdf-categories', async (req, res) => {
  try {
    const response = await fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/main/pdf-manifest.json?t=${Date.now()}`);
    if (!response.ok) return res.json({ categories: [] });
    const data = await response.json();
    let categories = Array.isArray(data.categories) ? data.categories.slice() : [];
    const fromBooks = (data.books || []).map(b => b.category);
    fromBooks.forEach(c => { if (c && !categories.includes(c)) categories.push(c); });
    categories.sort();
    res.json({ categories });
  } catch (e) {
    res.json({ categories: [] });
  }
});

app.post('/pdf-category-create', async (req, res) => {
  try {
    const { name, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!name || !name.trim()) return res.status(400).json({ error: 'Nom manquant' });
    const safeName = name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!safeName) return res.status(400).json({ error: 'Nom invalide' });
    const { manifestUrl, manifestContent, sha } = await getPdfManifest();
    if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
    if (manifestContent.categories.includes(safeName)) return res.status(400).json({ error: 'Catégorie déjà existante' });
    manifestContent.categories.push(safeName);
    await putPdfManifest(manifestUrl, manifestContent, sha, `Nouvelle catégorie PDF : ${safeName}`);
    res.json({ ok: true, category: safeName });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

app.post('/pdf-category-rename', async (req, res) => {
  try {
    const { oldName, newName, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!oldName || !newName || !newName.trim()) return res.status(400).json({ error: 'Paramètres manquants' });
    const safeNew = newName.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!safeNew) return res.status(400).json({ error: 'Nom invalide' });
    const { manifestUrl, manifestContent, sha } = await getPdfManifest();
    if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
    if (safeNew !== oldName && manifestContent.categories.includes(safeNew)) return res.status(400).json({ error: 'Catégorie déjà existante' });
    manifestContent.categories = manifestContent.categories.filter(c => c !== oldName);
    manifestContent.categories.push(safeNew);
    manifestContent.books.forEach(b => { if (b.category === oldName) b.category = safeNew; });
    await putPdfManifest(manifestUrl, manifestContent, sha, `Renommage catégorie PDF : ${oldName} → ${safeNew}`);
    res.json({ ok: true, category: safeNew });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

app.post('/pdf-category-delete', async (req, res) => {
  try {
    const { name, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!name) return res.status(400).json({ error: 'Nom manquant' });
    const { manifestUrl, manifestContent, sha } = await getPdfManifest();
    const inUse = manifestContent.books.some(b => b.category === name);
    if (inUse) return res.status(400).json({ error: 'Catégorie non vide — impossible à supprimer' });
    if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
    manifestContent.categories = manifestContent.categories.filter(c => c !== name);
    await putPdfManifest(manifestUrl, manifestContent, sha, `Suppression catégorie PDF : ${name}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

app.post('/pdf-delete', async (req, res) => {
  try {
    const { bookId, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!bookId) return res.status(400).json({ error: 'bookId manquant' });
    const { manifestUrl, manifestContent, sha } = await getPdfManifest();
    manifestContent.books = manifestContent.books.filter(b => b.id !== bookId);
    await putPdfManifest(manifestUrl, manifestContent, sha, `Suppression PDF : ${bookId}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

app.post('/pdf-rename', async (req, res) => {
  try {
    const { bookId, title, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!bookId || !title) return res.status(400).json({ error: 'Paramètres manquants' });
    const { manifestUrl, manifestContent, sha } = await getPdfManifest();
    const book = manifestContent.books.find(b => b.id === bookId);
    if (!book) return res.status(404).json({ error: 'Livre introuvable' });
    book.title = title;
    await putPdfManifest(manifestUrl, manifestContent, sha, `Renommage PDF : ${bookId}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }) }
});

// ── Édition complète d'une fiche (titre, lien, type, langue, catégorie) — textes PDF et audios ──
// L'identifiant (id) reste inchangé même si titre/catégorie/langue changent : il sert seulement de clé stable.
async function updateCatalogItem(kind, req, res) {
  try {
    const { id, title, url, type, lang, category, pin } = req.body;
    if (!pinOk(pin)) return res.status(403).json({ error: 'PIN incorrect' });
    if (!GITHUB_TOKEN) return res.status(500).json({ error: 'GITHUB_TOKEN non configuré' });
    if (!id || !title || !title.trim() || !url || !category || !category.trim()) return res.status(400).json({ error: 'Paramètres manquants (titre, lien, catégorie)' });
    if (!/^https?:\/\//i.test(url.trim())) return res.status(400).json({ error: 'Le lien doit être une URL valide (http/https)' });
    const safeCategory = category.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!safeCategory) return res.status(400).json({ error: 'Catégorie invalide' });
    const isAudio = kind === 'audio';
    const { manifestUrl, manifestContent, sha } = isAudio ? await getAudioManifest() : await getPdfManifest();
    const list = isAudio ? manifestContent.tracks : manifestContent.books;
    const item = list.find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Fiche introuvable' });
    item.title = title.trim();
    item.url = url.trim();
    if (type) item.type = type;
    if (lang) item.lang = lang;
    item.category = safeCategory;
    if (kind === 'pdf' && ['author', 'year', 'description', 'amazon'].some(k => k in req.body)) {
      const sheet = cleanBookSheet(req.body);
      if (sheet.error) return res.status(400).json({ error: sheet.error });
      applyBookSheet(item, sheet);
    }
    if (kind === 'audio' && ['author', 'year'].some(k => k in req.body)) {
      const meta = cleanBookSheet(req.body);
      if (meta.error) return res.status(400).json({ error: meta.error });
      meta.description = ''; meta.amazon = '';
      applyBookSheet(item, meta);
    }
    // Lien du fichier de repères (lecture synchronisée du texte) : audios uniquement
    if (kind === 'audio' && 'syncUrl' in req.body) {
      const sync = String(req.body.syncUrl || '').trim().slice(0, 600);
      if (sync && !/^https?:\/\//i.test(sync)) return res.status(400).json({ error: 'Le lien des repères doit être une URL valide (http/https)' });
      if (sync) item.syncUrl = sync; else delete item.syncUrl;
    }
    if (!Array.isArray(manifestContent.categories)) manifestContent.categories = [];
    if (!manifestContent.categories.includes(safeCategory)) manifestContent.categories.push(safeCategory);
    const msg = `Modification ${isAudio ? 'audio' : 'PDF'} : ${id}`;
    if (isAudio) await putAudioManifest(manifestUrl, manifestContent, sha, msg);
    else await putPdfManifest(manifestUrl, manifestContent, sha, msg);
    res.json({ ok: true, item });
  } catch (e) { res.status(500).json({ error: e.message }) }
}
app.post('/pdf-update', (req, res) => updateCatalogItem('pdf', req, res));
app.post('/audio-update', (req, res) => updateCatalogItem('audio', req, res));

// Relais de lecture des fichiers de repères (pCloud refuse souvent la lecture directe depuis le navigateur) :
// uniquement une URL enregistrée dans le catalogue audio (champ syncUrl), taille limitée.
// Lien public pCloud (page « publink/show?code=… ») -> adresse de téléchargement direct
async function resolvePcloudUrl(url) {
  try {
    const u = new URL(url);
    if (!/pcloud/i.test(u.hostname)) return url;
    const code = u.searchParams.get('code');
    if (!code || !/^[A-Za-z0-9]+$/.test(code)) return url;
    for (const api of ['api.pcloud.com', 'eapi.pcloud.com']) {
      try {
        const r = await fetch(`https://${api}/getpublinkdownload?code=${code}`);
        const j = await r.json();
        if (j.result === 0 && Array.isArray(j.hosts) && j.hosts.length && j.path) return `https://${j.hosts[0]}${j.path}`;
      } catch (e) { /* essaie l'autre région */ }
    }
  } catch (e) { /* URL non analysable : on garde l'originale */ }
  return url;
}

app.get('/audio-sync-proxy', async (req, res) => {
  try {
    const url = String(req.query.url || '');
    if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'URL invalide' });
    const mRes = await fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/main/audio-manifest.json?t=${Date.now()}`);
    const manifest = mRes.ok ? await mRes.json() : { tracks: [] };
    if (!(manifest.tracks || []).some(t => t.syncUrl === url)) return res.status(403).json({ error: 'Fichier inconnu' });
    const direct = await resolvePcloudUrl(url);
    const r = await fetch(direct, { redirect: 'follow' });
    if (!r.ok) return res.status(502).json({ error: 'Source indisponible (' + r.status + ')' });
    const txt = await r.text();
    if (txt.length > 3 * 1024 * 1024) return res.status(413).json({ error: 'Fichier trop volumineux' });
    let data;
    try { data = JSON.parse(txt); } catch (e) {
      const isHtml = /^\s*</.test(txt);
      return res.status(422).json({ error: isHtml ? 'Ce lien ouvre une page web, pas le fichier : utiliser le lien de téléchargement direct' : 'Fichier de repères invalide' });
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json(data);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: 'Erreur relais' });
  }
});

app.get('/debug-github-token', (req, res) => {
  res.json({
    present: !!GITHUB_TOKEN,
    length: GITHUB_TOKEN ? GITHUB_TOKEN.length : 0,
    startsCorrectly: GITHUB_TOKEN ? GITHUB_TOKEN.startsWith('github_pat_') : false
  });
});

app.listen(PORT, () => console.log(`✅ Makedoo API v2 sur port ${PORT}`));
