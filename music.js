'use strict';
// Makedoo Music — relais minimal vers l'API publique de pCloud (liste d'un dossier partagé + lien de lecture).
// Utilisé seulement si le navigateur ne peut pas appeler pCloud directement.
module.exports = function registerMusic(app, deps) {
  const BASES = deps.pcloudBases || ['https://eapi.pcloud.com', 'https://api.pcloud.com'];
  const okCode = (c) => typeof c === 'string' && /^[A-Za-z0-9]{20,100}$/.test(c);
  const okId = (x) => typeof x === 'string' && /^\d{1,20}$/.test(x);
  // pCloud vérifie l'origine (Referer) des demandes de lien : on se présente comme la page publique du partage.
  const refererFor = (base, code) =>
    `https://${/eapi\./.test(base) ? 'e' : 'u'}.pcloud.link/publink/show?code=${code}`;
  async function call(base, fn, params) {
    const qs = new URLSearchParams(params).toString();
    const r = await deps.fetch(`${base}/${fn}?${qs}`, { headers: { Referer: refererFor(base, params.code) } });
    return r.json();
  }
  app.get('/music/list', async (req, res) => {
    const code = req.query.code;
    if (!okCode(code)) return res.status(400).json({ error: 'code invalide' });
    let last = { result: -1, error: 'injoignable' };
    for (const base of BASES) {
      try {
        const j = await call(base, 'showpublink', { code });
        if (j && j.result === 0) return res.json({ base, ...j });
        last = j || last;
      } catch (e) { last = { result: -1, error: 'injoignable' }; }
    }
    res.status(502).json(last);
  });
  app.get('/music/link', async (req, res) => {
    const { code, fileid } = req.query;
    if (!okCode(code) || !okId(fileid)) return res.status(400).json({ error: 'paramètres invalides' });
    const bases = BASES.includes(req.query.base) ? [req.query.base] : BASES;
    let last = { result: -1, error: 'injoignable' };
    for (const base of bases) {
      try {
        const j = await call(base, 'getpublinkdownload', { code, fileid });
        if (j && j.result === 0) return res.json(j);
        last = j || last;
      } catch (e) {}
    }
    res.status(502).json(last);
  });
};
