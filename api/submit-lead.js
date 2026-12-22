const { randomUUID } = require('node:crypto');

const clean = (value, limit = 200) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const service = 'Kitchen';

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Buffer.byteLength(JSON.stringify(body)) > 16384) {
      return res.status(400).json({ error: 'Invalid lead' });
    }
    const name = clean(body.name), email = clean(body.email, 254).toLowerCase();
    const phone = clean(body.phone, 50), zip = clean(body.zip, 10);
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        (zip && !/^\d{5}(-\d{4})?$/.test(zip))) {
      return res.status(400).json({ error: 'Invalid contact details' });
    }
    const submissionId = uuid.test(body.submissionId || '') ? body.submissionId : randomUUID();
    const attribution = Object.fromEntries(['utm_source','utm_medium','utm_campaign','utm_content','utm_term','gclid','fbclid'].map(k => [k, clean(body.attribution?.[k],500)]).filter(([,v]) => v));
    const lead = { name, email, phone, zip, service, submissionId,
      budget: clean(body.budget), timeline: clean(body.timeline),
      projectType: clean(body.projectType,300),
      matters: Array.isArray(body.matters) ? body.matters.slice(0,15).map(v => clean(v)).filter(Boolean) : clean(body.matters,1000),
      attribution };
    const endpoint = process.env.JOBFLOW_LEAD_INTAKE_URL;
    const token = process.env.JOBFLOW_LEAD_INTAKE_SECRET;
    let crmSaved = false;
    if (endpoint && token) {
      try {
        const result = await fetch(endpoint, {
          method: 'POST', headers: {'Content-Type':'application/json','Authorization':'Bearer '+token},
          body: JSON.stringify(lead), signal: AbortSignal.timeout(3000)
        });
        const data = await result.json();
        crmSaved = result.ok && data.success === true && data.submissionId === submissionId;
      } catch { console.error('JobFlow delivery failed'); }
      if (!crmSaved) console.error('JobFlow intake not confirmed');
    }
    let emailSent = false;
    const resendApiKey = process.env.RESEND_API_KEY;
    if (resendApiKey) {
      const rows = [
        ['Full Name',name], ['Phone Number',phone], ['Email Address',email], ['ZIP Code',zip],
        ['Investment Range',lead.budget], ['Timeline',lead.timeline], ['Project Scope',lead.projectType],
        ['What Matters Most',Array.isArray(lead.matters) ? lead.matters.join(', ') : lead.matters],
        ['Attribution',JSON.stringify(attribution)], ['Submission ID',submissionId]
      ];
      const text = 'NEW '+service.toUpperCase()+' PROJECT LEAD\nJobFlow: '+(crmSaved?'Saved':'NOT CONFIRMED — enter/reconcile manually')+'\n\n'+rows.map(([k,v])=>k+': '+(v||'N/A')).join('\n');
      const html = '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden"><h2 style="background:#152844;color:white;padding:20px;margin:0">New '+service+' Project Lead</h2><div style="padding:24px"><p><strong>JobFlow:</strong> '+(crmSaved?'Saved':'Not confirmed — reconcile manually')+'</p><table style="width:100%;border-collapse:collapse">'+rows.map(([k,v])=>'<tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;font-weight:bold">'+escapeHtml(k)+'</td><td style="padding:10px;border-bottom:1px solid #e2e8f0">'+escapeHtml(v||'N/A')+'</td></tr>').join('')+'</table></div></div>';
      try {
        const result = await fetch('https://api.resend.com/emails', {
          method: 'POST', headers: {'Content-Type':'application/json','Authorization':'Bearer '+resendApiKey},
          body: JSON.stringify({
            from: process.env.SENDER_EMAIL || 'DM Leads <onboarding@resend.dev>',
            to: ['planning@dmhomeimprovementllc.com'], reply_to: email,
            subject: (crmSaved?'':'[CHECK JOBFLOW] ')+'New '+service+' Lead: '+name.replace(/[\r\n]/g,' '),
            text, html
          }), signal: AbortSignal.timeout(4000)
        });
        emailSent = result.ok;
      } catch { console.error('Lead email delivery failed'); }
    }
    if (!emailSent) console.error('Lead email not confirmed');
    if (!crmSaved && !emailSent) return res.status(503).json({ error: 'Unable to submit right now. Please retry.' });
    return res.status(200).json({ success: true });
  } catch { return res.status(400).json({ error: 'Invalid submission' }); }
};
