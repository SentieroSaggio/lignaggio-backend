'use strict';

// Only verified, successful purchases reach the outbox. No historical scans.
const crypto = require('crypto');
const { isPermanentSmtpFailure } = require('./smtp');
const { BUNDLES } = require('./reportBlocks');
const { quizOf } = require('./quizReminders');
const guides = {
  lin: { base: 'https://www.lignaggio.it/', title: 'Matrice del Lignaggio', item: 'la tua guida di Lignaggio' },
  str: { base: 'https://www.lignaggio.it/quiz-strega/', title: 'Archetipi della Strega', item: 'il tuo dossier di Strega' },
};
const hashes = require('./guideHashes.json');

function orderFor(pi) {
  if (!pi || pi.status !== 'succeeded' || pi.invoice || !/^pi_[a-zA-Z0-9_]{6,}$/.test(pi.id)) return;
  const md = pi.metadata || {};
  const price = String(md.selected_price || '').replace(',', '.');
  const email = String(pi.receipt_email || md.email || '').trim();
  if (email.length > 254 || !/^[^\s,;:<>"@\\()[\]]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(email)) return;
  if (pi.currency !== 'eur' || !pi.amount_received || pi.amount_received !== Math.round(Number(price) * 100)) return;
  if (md.calculation_id) {
    if (md.product || !Object.hasOwn(BUNDLES, price) || !/^[a-zA-Z0-9_-]+$/.test(md.calculation_id)) return;
    return { key: 'couple:' + md.calculation_id, quiz: 'couple', id: md.calculation_id, price, email };
  }
  if (!Object.hasOwn(guides, md.quiz) || !/^[1-9]$/.test(md.arch)) return;
  if (md.product === 'second_guide') {
    if (!md.parent_pi || price !== '2.99') return;
  } else if (md.product || quizOf({ selected_price: price }) !== md.quiz) return;
  return { key: pi.id, quiz: md.quiz, id: pi.id, arch: Number(md.arch), price, email };
}

function checkPdf(data) {
  if (!Buffer.isBuffer(data) || data.subarray(0, 5).toString() !== '%PDF-' ||
      !data.subarray(-1024).includes('%%EOF')) throw new Error('Invalid PDF');
}

async function guideMessage(job, fetchFile = fetch) {
  const guide = guides[job.quiz];
  const url = new URL('download.php', guide.base);
  url.searchParams.set('arch', job.arch);
  url.searchParams.set('pi', job.id);
  const response = await fetchFile(url, { signal: AbortSignal.timeout(85000), redirect: 'error' });
  if (!response.ok || !/^application\/pdf\b/i.test(response.headers.get('content-type') || '')) {
    throw new Error('PDF download unavailable');
  }
  const content = Buffer.from(await response.arrayBuffer());
  checkPdf(content);
  // Check both the quiz and archetype, including when a server returns 200 with a wrong file.
  if (crypto.createHash('sha256').update(content).digest('hex') !== hashes[job.quiz][job.arch]) {
    throw new Error('Guide checksum mismatch');
  }
  return {
    to: job.email, fromName: guide.title,
    subject: guide.title + ' · Archetipo ' + job.arch + ' in PDF',
    html: '<div style="font:16px/1.6 Arial;color:#272139"><p>Ciao,</p><p>in allegato trovi ' +
      guide.item + ' per l’archetipo ' + job.arch + '. Puoi salvare il PDF sul telefono e rileggerlo quando vuoi.</p>' +
      '<p>Se hai difficoltà ad aprire il file, scrivici a <a href="mailto:support@lignaggio.it">support@lignaggio.it</a>.</p>' +
      '<p>Il team di Lignaggio</p></div>',
    attachments: [{ filename: (job.quiz === 'lin' ? 'Lignaggio' : 'Strega') + '-Archetipo-' + job.arch + '.pdf', content, contentType: 'application/pdf' }]
  };
}

function createQueue(sql, deliver, now = Date.now) {
  sql.exec("CREATE TABLE IF NOT EXISTS pdf_outbox (id TEXT PRIMARY KEY, payload TEXT, state TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0); CREATE INDEX IF NOT EXISTS pdf_due ON pdf_outbox(state,due)");
  const insert = sql.prepare("INSERT OR IGNORE INTO pdf_outbox (id,payload,state,due) VALUES (?,?,'pending',?)");
  const pick = sql.prepare("SELECT * FROM pdf_outbox WHERE state='pending' AND due<=? ORDER BY due LIMIT 1");
  const lease = sql.prepare("UPDATE pdf_outbox SET due=?, attempts=attempts+1 WHERE id=? AND due<=? AND state='pending'");
  const finish = sql.prepare("UPDATE pdf_outbox SET state=?, due=?, payload=CASE WHEN ?='sent' THEN NULL ELSE payload END WHERE id=? AND attempts=?");
  const exists = sql.prepare("SELECT 1 FROM pdf_outbox WHERE id=?");
  let running = false;
  async function flush() {
    if (running) return;
    running = true;
    try {
      for (let i=0; i<10; i++) {
        const row = pick.get(now());
        if (!row) break;
        if (!lease.run(now()+900000, row.id, now()).changes) continue;
        let state = 'sent', due = 0;
        try {
          await deliver(JSON.parse(row.payload));
        } catch (e) {
          state = isPermanentSmtpFailure(e) || row.attempts >= 9 ? 'failed' : 'pending';
          due = now() + Math.min(3600000, 30000 * 2 ** row.attempts);
          console.error('[guide-delivery]', state, 'attempt', row.attempts+1, e.code || 'delivery_error');
        }
        finish.run(state, due, state, row.id, row.attempts+1);
      }
    } finally { running = false; }
  }
  return {
    enqueue(pi) {
      const job = orderFor(pi);
      if (!job) return false;
      return !!insert.run(job.key, JSON.stringify(job), now()).changes;
    },
    hasCouple(id) { return !!exists.get('couple:' + id); },
    flush
  };
}
module.exports = { createQueue, orderFor, guideMessage, checkPdf };
