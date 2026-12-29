// Runs automatically after Netlify accepts a form submission (event function).
// Sends website enquiries and cost estimate requests to HubSpot as a contact plus a deal at "New enquiry".
// Vendor and bench applications are ignored on purpose (supply side, not sales).
//
// Needs one environment variable in Netlify: HUBSPOT_TOKEN
// (a HubSpot private app access token with contacts and deals read/write scopes).
// Optional: HUBSPOT_PIPELINE (default "Plant setup"), HUBSPOT_STAGE (default "New enquiry").

const API = 'https://api.hubapi.com';

async function hs(path, token, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`HubSpot ${init.method || 'GET'} ${path} failed: ${res.status} ${body && body.message ? body.message : text.slice(0, 200)}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

// Names of properties HubSpot rejected in a 400 response (missing property or invalid option).
export function rejectedProps(body) {
  const names = new Set();
  for (const er of (body && body.errors) || []) {
    for (const n of [].concat((er.context && er.context.propertyName) || [])) names.add(n);
  }
  const msg = String((body && body.message) || '');
  for (const m of msg.matchAll(/"name":"([A-Za-z0-9_]+)"/g)) names.add(m[1]);
  for (const m of msg.matchAll(/Property \\?"([A-Za-z0-9_]+)\\?" does not exist/g)) names.add(m[1]);
  return [...names];
}

// Create or update. On a 400, drop only the rejected properties and retry;
// if that still fails, retry with standard properties only.
async function withFallback(fn, props, standardKeys) {
  try {
    return await fn(props);
  } catch (e) {
    if (e.status !== 400) throw e;
    const bad = rejectedProps(e.body).filter((k) => !standardKeys.includes(k));
    console.warn('HubSpot rejected properties:', bad.join(', ') || 'unknown', e.message);
    if (bad.length) {
      const trimmed = Object.fromEntries(Object.entries(props).filter(([k]) => !bad.includes(k)));
      try {
        return await fn(trimmed);
      } catch (e2) {
        if (e2.status !== 400) throw e2;
        console.warn('Still rejected, retrying with standard properties only:', e2.message);
      }
    }
    const core = Object.fromEntries(Object.entries(props).filter(([k]) => standardKeys.includes(k)));
    return fn(core);
  }
}

export function normalisePhone(raw = '') {
  const digits = String(raw).replace(/[^0-9+]/g, '');
  if (/^\+/.test(digits)) return digits;
  if (/^91\d{10}$/.test(digits)) return '+' + digits;
  if (/^0\d{10}$/.test(digits)) return '+91' + digits.slice(1);
  if (/^\d{10}$/.test(digits)) return '+91' + digits;
  return digits;
}

export function splitName(name = '') {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { firstname: parts[0] || 'Website enquiry', lastname: '' };
  return { firstname: parts.slice(0, -1).join(' '), lastname: parts[parts.length - 1] };
}

// Fill the deal's "Service" dropdown (internal name: service) from the form's area.
// Option values are read from HubSpot and matched by label; every form option is
// also mapped by value below, in case the token cannot read property definitions.
const KNOWN_SERVICE = {
  // Enquiry form "area" option (lower case) -> HubSpot Service internal value
  'plant or facility setup': 'shed_to_production',
  'capex or project pmo': 'capex_pmo',
  'growth and diversification (msme)': 'msme_growth',
  'defence licensing and tenders': 'defence_market_entry',
  'hiring for a plant or team': 'hiring_plant_team',
  'market research or feasibility': 'market_research_feasibility',
  'go to market and finding buyers': 'go_to_market_buyers',
  'fundraising and governance': 'other',
  'business setup and revenue': 'other',
  'process improvement': 'other',
  'not sure yet': 'other',
};
export async function serviceValue(token, area) {
  const key = String(area || '').trim().toLowerCase();
  if (!key) return null;
  try {
    const prop = await hs('/crm/v3/properties/deals/service', token);
    const opt = (prop.options || []).find((o) => String(o.label).trim().toLowerCase() === key || String(o.value).toLowerCase() === key);
    if (opt) return opt.value;
  } catch (e) {
    console.warn('Could not read the Service property:', e.message);
  }
  return KNOWN_SERVICE[key] || null;
}

async function findPipeline(token, pipelineName, stageName) {
  const { results = [] } = await hs('/crm/v3/pipelines/deals', token);
  const norm = (s) => String(s || '').trim().toLowerCase();
  const pipeline = results.find((p) => norm(p.label) === norm(pipelineName)) || results[0];
  if (!pipeline) return {};
  const stage = (pipeline.stages || []).find((s) => norm(s.label) === norm(stageName))
    || [...(pipeline.stages || [])].sort((a, b) => a.displayOrder - b.displayOrder)[0];
  return { pipeline: pipeline.id, dealstage: stage && stage.id };
}

async function findContactBy(token, propertyName, value) {
  if (!value) return null;
  const body = {
    filterGroups: [{ filters: [{ propertyName, operator: 'EQ', value }] }],
    properties: ['firstname', 'lastname', 'phone', 'email'],
    limit: 1,
  };
  const r = await hs('/crm/v3/objects/contacts/search', token, { method: 'POST', body: JSON.stringify(body) });
  return r && r.results && r.results[0] ? r.results[0] : null;
}

// kind 'enquiry' is the main form; kind 'estimate' is "Email me this estimate" on the cost estimator.
export async function sendEnquiry(data, token, opts = {}) {
  const kind = opts.kind || 'enquiry';
  const phone = normalisePhone(data.phone);
  const email = String(data.email || '').trim().toLowerCase();
  const source = String(data.source || 'direct').slice(0, 200);
  const area = String(data.area || (kind === 'estimate' ? 'Plant or facility setup' : 'Not sure yet'));
  const estimate = String(data.estimate || '').trim().slice(0, 2000);
  const company = String(data.company || '').trim();
  const message = String(data.message || '').trim();

  const contactProps = {
    ...splitName(data.name),
    phone,
    email,
    company,
    lifecyclestage: 'lead',
    hs_lead_status: 'NEW',
    lead_source_detail: source,
    // Internal values of the "Lead method" dropdown options.
    lead_method: kind === 'estimate' ? 'tool_estimate' : 'enquiry_form',
  };
  const contactStd = ['firstname', 'lastname', 'phone', 'email', 'company', 'lifecyclestage', 'hs_lead_status'];

  let contact = (await findContactBy(token, 'email', email)) || (await findContactBy(token, 'phone', phone));
  if (contact) {
    // Do not overwrite lifecycle on returning contacts; just refresh details.
    const { lifecyclestage, hs_lead_status, ...rest } = contactProps;
    // Only send fields that have a value, so blanks never overwrite existing data.
    const upd = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== '' && v != null));
    await withFallback(
      (p) => hs(`/crm/v3/objects/contacts/${contact.id}`, token, { method: 'PATCH', body: JSON.stringify({ properties: p }) }),
      upd, contactStd,
    );
  } else {
    contact = await withFallback(
      (p) => hs('/crm/v3/objects/contacts', token, { method: 'POST', body: JSON.stringify({ properties: p }) }),
      Object.fromEntries(Object.entries(contactProps).filter(([, v]) => v !== '' && v != null)), contactStd,
    );
  }

  const { pipeline, dealstage } = await findPipeline(token, opts.pipelineName || 'Plant setup', opts.stageName || 'New enquiry');
  const who = company || String(data.name || 'Website enquiry').trim();
  const description = [
    kind === 'estimate' ? 'Requested: email of the plant setup cost estimate (reply within one working day)' : null,
    `Area: ${area}`,
    `Source: ${source}`,
    phone ? `Phone: ${phone}` : null,
    email ? `Email: ${email}` : null,
    message ? `Message: ${message}` : null,
    estimate ? `Estimate: ${estimate}` : null,
  ].filter(Boolean).join('\n');

  const service = await serviceValue(token, area);
  const dealProps = { dealname: `${who} · ${kind === 'estimate' ? 'Cost estimate' : area}`.slice(0, 250), description, ...(pipeline ? { pipeline } : {}), ...(dealstage ? { dealstage } : {}), ...(service ? { service } : {}) };
  const deal = await withFallback(
    (p) => hs('/crm/v3/objects/deals', token, {
      method: 'POST',
      body: JSON.stringify({
        properties: p,
        associations: [{ to: { id: contact.id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }] }],
      }),
    }),
    dealProps,
    ['dealname', 'description', 'pipeline', 'dealstage'],
  );
  return { contactId: contact.id, dealId: deal.id };
}

// Classic handler format, which Netlify supports for event-triggered functions.
export const handler = async (event) => {
  let payload;
  try {
    const body = JSON.parse(event.body || '{}');
    payload = body.payload || body;
  } catch {
    return { statusCode: 400, body: 'Bad payload' };
  }
  const kinds = { enquiry: 'enquiry', estimate: 'estimate' };
  const kind = payload && kinds[payload.form_name];
  if (!kind) return { statusCode: 200, body: 'Ignored' };

  const token = process.env.HUBSPOT_TOKEN;
  if (!token) {
    console.error('HUBSPOT_TOKEN is not set; enquiry kept in Netlify Forms only.');
    return { statusCode: 200, body: 'No token' };
  }
  try {
    const r = await sendEnquiry(payload.data || {}, token, {
      pipelineName: process.env.HUBSPOT_PIPELINE,
      stageName: process.env.HUBSPOT_STAGE,
      kind,
    });
    console.log('Sent enquiry to HubSpot', r);
    return { statusCode: 200, body: 'OK' };
  } catch (e) {
    // The submission is still saved in Netlify Forms and emailed as before.
    console.error(e.message, e.body ? JSON.stringify(e.body).slice(0, 500) : '');
    return { statusCode: 200, body: 'HubSpot error' };
  }
};
