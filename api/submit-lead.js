const { randomUUID } = require('node:crypto');

const clean = (value, limit = 200) =>
  typeof value === 'string' ? value.trim().slice(0, limit) : '';
const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ZIP_REGEX = /^\d{5}(-\d{4})?$/;
const MAX_PAYLOAD_BYTES = 16384;
const HONEYPOT_FIELDS = ['website', 'company_website', 'hp_field', '_honeypot'];

const SERVICE_NAME = 'Kitchen';
const LEAD_SOURCE = 'landing_page_kitchen';

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 15;
const rateBuckets = new Map();

function checkRateLimit(req) {
  const fwd = req.headers['x-forwarded-for'];
  const ip =
    (typeof fwd === 'string' ? fwd.split(',')[0].trim() : '') ||
    req.headers['x-real-ip'] ||
    'unknown';
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  if (rateBuckets.size > 1000) {
    for (const [k, list] of rateBuckets.entries()) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length === 0) rateBuckets.delete(k);
      else rateBuckets.set(k, fresh);
    }
  }
  const recent = (rateBuckets.get(ip) || []).filter((ts) => ts > cutoff);
  if (recent.length >= RATE_MAX) {
    rateBuckets.set(ip, recent);
    return false;
  }
  recent.push(now);
  rateBuckets.set(ip, recent);
  return true;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!checkRateLimit(req)) {
    return res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
  }

  try {
    const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? null);
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_PAYLOAD_BYTES) {
      return res.status(413).json({ error: 'Payload too large' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Invalid lead' });
    }

    for (const hp of HONEYPOT_FIELDS) {
      if (typeof body[hp] === 'string' && body[hp].trim().length > 0) {
        return res.status(400).json({ error: 'Invalid submission' });
      }
    }

    const name = clean(body.name, 200);
    const email = clean(body.email, 254).toLowerCase();
    const phone = clean(body.phone, 50);
    const phoneDigits = phone.replace(/\D/g, '');
    const city = clean(body.city, 120);
    const zip = clean(body.zip, 10);

    const hasValidEmail = Boolean(email && EMAIL_REGEX.test(email));
    const hasValidPhone = Boolean(phone && phoneDigits.length >= 7 && phoneDigits.length <= 20);

    if (
      !name ||
      (!hasValidEmail && !hasValidPhone) ||
      (email && !hasValidEmail) ||
      (phone && !hasValidPhone) ||
      (zip && !ZIP_REGEX.test(zip))
    ) {
      return res.status(400).json({ error: 'Invalid contact details' });
    }

    const rawSubId = clean(body.submission_id || body.submissionId, 36);
    const submissionId = UUID_REGEX.test(rawSubId) ? rawSubId.toLowerCase() : randomUUID();

    const attribution = Object.fromEntries(
      ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'fbclid']
        .map((k) => [k, clean(body.attribution?.[k] ?? body[k], 300)])
        .filter(([, v]) => v)
    );

    const landingPage =
      clean(body.landing_page || body.landingPage, 500) ||
      clean(req.headers.referer || req.headers.referrer, 500);

    const budgetRange = clean(body.budget_range || body.budget, 200);
    const projectTimeframe = clean(body.project_timeframe || body.timeline, 200);
    const projectType = clean(body.project_type || body.projectType, 300);
    const matters = Array.isArray(body.matters)
      ? body.matters.slice(0, 15).map((v) => clean(v, 200)).filter(Boolean)
      : clean(body.matters, 1000);
    const notes = clean(body.notes || body.message, 5000);

    const questionnaireResponses = {};
    if (projectType) questionnaireResponses.project_type = projectType;
    if (Array.isArray(matters) ? matters.length > 0 : Boolean(matters)) {
      questionnaireResponses.matters = matters;
    }

    const leadPayload = {
      submission_id: submissionId,
      name,
      email: email || undefined,
      phone: phone || undefined,
      city: city || undefined,
      zip: zip || undefined,
      source: LEAD_SOURCE,
      service_requested: SERVICE_NAME,
      budget_range: budgetRange || undefined,
      project_timeframe: projectTimeframe || undefined,
      notes: notes || undefined,
      questionnaire_responses: questionnaireResponses,
      landing_page: landingPage || undefined,
      attribution,
    };

    const endpoint = clean(process.env.JOBFLOW_LEAD_INTAKE_URL, 500);
    const token = clean(
      process.env.WEBSITE_LEAD_WEBHOOK_SECRET || process.env.JOBFLOW_LEAD_INTAKE_SECRET,
      500
    );

    const bypassSecret = clean(process.env.JOBFLOW_VERCEL_BYPASS_SECRET, 200);

    let crmSaved = false;
    if (endpoint && token) {
      try {
        const intakeHeaders = {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
        };
        if (bypassSecret) {
          intakeHeaders['x-vercel-protection-bypass'] = bypassSecret;
        }
        const result = await fetch(endpoint, {
          method: 'POST',
          headers: intakeHeaders,
          body: JSON.stringify(leadPayload),
          signal: AbortSignal.timeout(4500),
        });
        const data = await result.json().catch(() => ({}));
        crmSaved =
          result.ok &&
          data.success === true &&
          typeof data.lead_id === 'string' &&
          UUID_REGEX.test(data.lead_id);
      } catch {
        console.error('JobFlow lead intake request failed');
      }
      if (!crmSaved) {
        console.error('JobFlow lead intake not confirmed');
      }
    }

    // When JobFlow confirms delivery, JobFlow sends the single deduplicated internal email.
    // Only send the landing-page fallback email if JobFlow delivery could not be confirmed.
    let emailSent = false;
    if (!crmSaved) {
      const resendApiKey = clean(process.env.RESEND_API_KEY, 500);
      if (resendApiKey) {
        const rows = [
          ['JobFlow Status', 'NOT CONFIRMED — enter/reconcile manually using Submission ID'],
          ['Submission ID', submissionId],
          ['Full Name', name],
          ['Phone Number', phone],
          ['Email Address', email],
          ['Location', [city, zip].filter(Boolean).join(', ')],
          ['Service Requested', SERVICE_NAME],
          ['Investment Range', budgetRange],
          ['Timeline', projectTimeframe],
          ['Project Scope', projectType],
          ['What Matters Most', Array.isArray(matters) ? matters.join(', ') : matters],
          ['Landing Page', landingPage],
          ['Attribution', Object.keys(attribution).length ? JSON.stringify(attribution) : ''],
          ['Notes', notes],
        ];
        const text =
          `NEW ${SERVICE_NAME.toUpperCase()} PROJECT LEAD [CHECK JOBFLOW]\n` +
          'JobFlow delivery was NOT confirmed. Please check JobFlow by Submission ID and enter manually if missing.\n\n' +
          rows.map(([k, v]) => `${k}: ${v || 'N/A'}`).join('\n');
        const html =
          '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden">' +
          `<h2 style="background:#152844;color:white;padding:20px;margin:0">[CHECK JOBFLOW] New ${SERVICE_NAME} Project Lead</h2>` +
          '<div style="padding:24px"><p style="color:#b45309;font-weight:bold">JobFlow delivery was NOT confirmed — reconcile manually using Submission ID.</p>' +
          '<table style="width:100%;border-collapse:collapse">' +
          rows
            .map(
              ([k, v]) =>
                `<tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;font-weight:bold">${escapeHtml(
                  k
                )}</td><td style="padding:10px;border-bottom:1px solid #e2e8f0">${escapeHtml(
                  v || 'N/A'
                )}</td></tr>`
            )
            .join('') +
          '</table></div></div>';

        const emailPayload = {
          from: process.env.SENDER_EMAIL || 'DM Leads <onboarding@resend.dev>',
          to: ['planning@dmhomeimprovementllc.com'],
          subject: `[CHECK JOBFLOW] New ${SERVICE_NAME} Lead: ${name.replace(/[\r\n]/g, ' ')}`,
          text,
          html,
        };
        if (hasValidEmail) emailPayload.reply_to = email;

        try {
          const result = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + resendApiKey,
            },
            body: JSON.stringify(emailPayload),
            signal: AbortSignal.timeout(4000),
          });
          emailSent = result.ok;
        } catch {
          console.error('Fallback lead email delivery failed');
        }
      }
      if (!emailSent) {
        console.error('Fallback lead email not confirmed');
      }
    }

    if (!crmSaved && !emailSent) {
      return res
        .status(503)
        .json({ error: 'Unable to submit right now. Please retry.' });
    }

    return res.status(200).json({ success: true });
  } catch {
    return res.status(400).json({ error: 'Invalid submission' });
  }
};
