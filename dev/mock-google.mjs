// Local stand-in for the Google Domain Shared Contacts API.
// It speaks the same Atom/XML shapes and OAuth token grants as Google, so the
// app can be exercised end to end without a Workspace tenant.
// Run with: npm run mock:google

import crypto from 'node:crypto';
import http from 'node:http';
import { XMLParser } from 'fast-xml-parser';

const PORT = Number(process.env.MOCK_GOOGLE_PORT || 8788);
const HOST = '127.0.0.1';
const DOMAIN = 'example.com';
const BASE = `http://${HOST}:${PORT}`;
const PAGE_SIZE = 2;
const WORK_REL = 'http://schemas.google.com/g/2005#work';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
});

const seedContacts = () => [
  {
    id: 101,
    version: 1,
    firstName: 'Maya',
    lastName: 'Chen',
    email: 'maya.chen@partner.example',
    department: 'Partnerships',
    phone: '+1 555 0101',
    note: 'Strategic partners lead',
  },
  {
    id: 102,
    version: 1,
    firstName: 'Liam',
    lastName: 'Okafor',
    email: 'liam.okafor@vendor.example',
    department: 'Finance',
    phone: '+1 555 0102',
    note: 'Quarterly audit contact',
  },
  {
    id: 103,
    version: 1,
    firstName: 'Fitzgerald',
    lastName: '',
    email: 'fitzgerald@legacy.example',
    department: 'Archives',
    phone: '',
    note: '',
  },
];

const FIRST_CONTACT_ID = 101;

let contacts = [];
let nextId = FIRST_CONTACT_ID;

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function textOf(value) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') return textOf(value['#text']);
  return '';
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

function attr(node, name) {
  if (!node || typeof node !== 'object') return '';
  const key = Object.keys(node).find((candidate) => candidate === `@_${name}`);
  return key ? String(node[key] ?? '') : '';
}

function selfUrl(contact) {
  return `${BASE}/m8/feeds/contacts/${DOMAIN}/full/${contact.id}`;
}

function editUrl(contact) {
  return `${BASE}/m8/feeds/contacts/${DOMAIN}/full/${contact.id}/${contact.version}`;
}

function entryXml(contact) {
  const fullName = [contact.firstName, contact.lastName].filter(Boolean).join(' ') || contact.email;
  const nameParts = [
    contact.firstName ? `<gd:givenName>${escapeXml(contact.firstName)}</gd:givenName>` : '',
    contact.lastName ? `<gd:familyName>${escapeXml(contact.lastName)}</gd:familyName>` : '',
    `<gd:fullName>${escapeXml(fullName)}</gd:fullName>`,
  ].join('');
  const org = contact.department
    ? `<gd:organization rel="${WORK_REL}"><gd:orgName>${escapeXml(contact.department)}</gd:orgName><gd:orgDepartment>${escapeXml(contact.department)}</gd:orgDepartment></gd:organization>`
    : '';
  const phone = contact.phone
    ? `<gd:phoneNumber rel="${WORK_REL}" primary="true">${escapeXml(contact.phone)}</gd:phoneNumber>`
    : '';
  const note = contact.note ? `<atom:content type="text">${escapeXml(contact.note)}</atom:content>` : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<atom:entry xmlns:atom="http://www.w3.org/2005/Atom" xmlns:gd="http://schemas.google.com/g/2005">
  <atom:id>${escapeXml(selfUrl(contact))}</atom:id>
  <atom:updated>2026-01-01T00:00:00.000Z</atom:updated>
  <atom:category scheme="http://schemas.google.com/g/2005#kind" term="http://schemas.google.com/contact/2008#contact"/>
  <atom:title type="text">${escapeXml(fullName)}</atom:title>
  <atom:link rel="self" type="application/atom+xml" href="${escapeXml(selfUrl(contact))}"/>
  <atom:link rel="edit" type="application/atom+xml" href="${escapeXml(editUrl(contact))}"/>
  <gd:name>${nameParts}</gd:name>
  ${org}
  <gd:email rel="${WORK_REL}" primary="true" address="${escapeXml(contact.email)}" displayName="${escapeXml(fullName)}"/>
  ${phone}
  ${note}
</atom:entry>`;
}

function feedXml(items, startIndex, total) {
  const entries = items.map(entryXml).join('\n');
  const nextIndex = startIndex + items.length;
  const nextLink = nextIndex <= total
    ? `<link rel="next" type="application/atom+xml" href="${BASE}/m8/feeds/contacts/${DOMAIN}/full?start-index=${nextIndex}&amp;max-results=${PAGE_SIZE}"/>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:openSearch="http://a9.com/-/spec/opensearchrss/1.0/" xmlns:gd="http://schemas.google.com/g/2005" xmlns:gContact="http://schemas.google.com/contact/2008">
  <id>${BASE}/m8/feeds/contacts/${DOMAIN}/full</id>
  <updated>2026-01-01T00:00:00.000Z</updated>
  <title type="text">${DOMAIN}'s Contacts</title>
  <link rel="self" type="application/atom+xml" href="${BASE}/m8/feeds/contacts/${DOMAIN}/full"/>
  <link rel="edit" type="application/atom+xml" href="${BASE}/m8/feeds/contacts/${DOMAIN}/full"/>
  ${nextLink}
  <openSearch:totalResults>${total}</openSearch:totalResults>
  <openSearch:startIndex>${startIndex}</openSearch:startIndex>
  <openSearch:itemsPerPage>${items.length}</openSearch:itemsPerPage>
  ${entries}
</feed>`;
}

function errorXml(code, reason) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<errors xmlns="http://schemas.google.com/g/2005">
  <error>
    <domain>GData</domain>
    <code>${code}</code>
    <internalReason>${escapeXml(reason)}</internalReason>
  </error>
</errors>`;
}

function parseEntry(xml) {
  const parsed = parser.parse(xml);
  const entry = parsed.entry;
  if (!entry || typeof entry !== 'object') return null;

  const name = entry.name && typeof entry.name === 'object' ? entry.name : {};
  const fullName = textOf(name.fullName) || textOf(entry.title);
  let firstName = textOf(name.givenName);
  let lastName = textOf(name.familyName);
  if (!firstName && !lastName && fullName) {
    const parts = fullName.split(/\s+/).filter(Boolean);
    if (parts.length === 1) firstName = parts[0];
    else {
      lastName = parts.pop() || '';
      firstName = parts.join(' ');
    }
  }

  const emails = toArray(entry.email).filter((node) => node && typeof node === 'object');
  const emailNode = emails.find((node) => attr(node, 'primary') === 'true') || emails[0];
  const email = emailNode ? attr(emailNode, 'address').trim().toLowerCase() : '';

  const orgs = toArray(entry.organization).filter((node) => node && typeof node === 'object');
  const org = orgs.find((node) => attr(node, 'rel') === WORK_REL) || orgs[0];
  const department = org ? textOf(org.orgDepartment) || textOf(org.orgName) : '';

  const phones = toArray(entry.phoneNumber).filter((node) => node && typeof node === 'object');
  const phone = phones.length > 0 ? textOf(phones[0]) : '';
  const note = textOf(entry.content);

  return { firstName, lastName, email, department, phone, note };
}

function send(res, status, body = '', contentType = 'application/atom+xml; charset=UTF-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendJson(res, status, data) {
  send(res, status, JSON.stringify(data), 'application/json; charset=UTF-8');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function authorized(req) {
  return /^Bearer mock-/.test(req.headers.authorization || '');
}

function findContact(id) {
  return contacts.find((contact) => contact.id === id) || null;
}

function parseContactPath(pathname) {
  const match = pathname.match(/^\/m8\/feeds\/contacts\/([^/]+)\/full(?:\/(\d+)(?:\/(\d+))?)?$/);
  if (!match) return null;
  return { domain: decodeURIComponent(match[1]), id: match[2] ? Number(match[2]) : null, version: match[3] ? Number(match[3]) : null };
}

async function handle(req, res) {
  const url = new URL(req.url, BASE);
  const { pathname } = url;
  const method = req.method || 'GET';

  if (pathname === '/health') {
    sendJson(res, 200, { ok: true, contacts: contacts.length });
    return;
  }

  if (pathname === '/__mock/state' && method === 'GET') {
    sendJson(res, 200, { contacts });
    return;
  }

  if (pathname === '/__mock/reset' && method === 'POST') {
    contacts = [];
    nextId = FIRST_CONTACT_ID;
    sendJson(res, 200, { ok: true, contacts: contacts.length });
    return;
  }

  // Dev helper for checks: load three sample contacts to exercise import and paging.
  if (pathname === '/__mock/seed' && method === 'POST') {
    contacts = seedContacts();
    nextId = Math.max(...contacts.map((contact) => contact.id)) + 1;
    sendJson(res, 200, { ok: true, contacts: contacts.length });
    return;
  }

  // Dev helper: bump a contact's version to simulate an edit made in Google.
  if (pathname === '/__mock/touch' && method === 'POST') {
    let body = {};
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      // Handled as a missing contact below.
    }
    const contact = findContact(Number(body?.id));
    if (!contact) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    contact.version += 1;
    sendJson(res, 200, { ok: true, contact });
    return;
  }

  if (pathname === '/token' && method === 'POST') {
    const body = new URLSearchParams(await readBody(req));
    const grantType = body.get('grant_type');
    if (grantType === 'refresh_token') {
      if (!body.get('client_id') || !body.get('client_secret') || !body.get('refresh_token')) {
        sendJson(res, 400, { error: 'invalid_request', error_description: 'Missing OAuth client values.' });
        return;
      }
    } else if (grantType === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
      const assertion = body.get('assertion') || '';
      if (assertion.split('.').length !== 3) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'The JWT assertion is malformed.' });
        return;
      }
    } else {
      sendJson(res, 400, { error: 'unsupported_grant_type', error_description: 'Unsupported grant type.' });
      return;
    }
    sendJson(res, 200, { access_token: 'mock-access-token', expires_in: 3600, token_type: 'Bearer' });
    return;
  }

  const contactPath = parseContactPath(pathname);
  if (!contactPath) {
    sendJson(res, 404, { error: 'not_found', error_description: 'No mock route for this path.' });
    return;
  }

  if (!authorized(req)) {
    send(res, 401, errorXml(401, 'Invalid Credentials'));
    return;
  }
  if (contactPath.domain !== DOMAIN) {
    send(res, 403, errorXml(403, 'Cannot request contacts belonging to another domain'));
    return;
  }

  // Feed: list and create.
  if (contactPath.id === null) {
    if (method === 'GET') {
      const startIndex = Math.max(1, Number(url.searchParams.get('start-index') || '1'));
      const requested = Number(url.searchParams.get('max-results') || String(PAGE_SIZE));
      const pageSize = Math.max(1, Math.min(PAGE_SIZE, Number.isFinite(requested) ? requested : PAGE_SIZE));
      const sorted = [...contacts].sort((a, b) => a.id - b.id);
      const page = sorted.slice(startIndex - 1, startIndex - 1 + pageSize);
      send(res, 200, feedXml(page, startIndex, sorted.length));
      return;
    }

    if (method === 'POST') {
      const parsed = parseEntry(await readBody(req));
      if (!parsed || !parsed.email || (!parsed.firstName && !parsed.lastName)) {
        send(res, 400, errorXml(400, 'A contact needs a name and an email address.'));
        return;
      }
      if (contacts.some((contact) => contact.email === parsed.email)) {
        send(res, 409, errorXml(409, 'A contact with this email address already exists.'));
        return;
      }
      const contact = { id: nextId, version: 1, ...parsed };
      nextId += 1;
      contacts.push(contact);
      console.log(`[mock-google] created ${contact.email} (id ${contact.id})`);
      send(res, 201, entryXml(contact));
      return;
    }

    send(res, 405, errorXml(405, 'Method not allowed.'));
    return;
  }

  const contact = findContact(contactPath.id);
  if (!contact) {
    send(res, 404, errorXml(404, 'Contact not found.'));
    return;
  }

  if (method === 'GET') {
    send(res, 200, entryXml(contact));
    return;
  }

  if (method === 'PUT') {
    if (contactPath.version !== contact.version) {
      send(res, 412, errorXml(412, 'The contact was changed by another request.'));
      return;
    }
    const parsed = parseEntry(await readBody(req));
    if (!parsed || !parsed.email || (!parsed.firstName && !parsed.lastName)) {
      send(res, 400, errorXml(400, 'A contact needs a name and an email address.'));
      return;
    }
    if (contacts.some((other) => other.id !== contact.id && other.email === parsed.email)) {
      send(res, 409, errorXml(409, 'A contact with this email address already exists.'));
      return;
    }
    Object.assign(contact, parsed, { version: contact.version + 1 });
    console.log(`[mock-google] updated ${contact.email} (id ${contact.id}, version ${contact.version})`);
    send(res, 200, entryXml(contact));
    return;
  }

  if (method === 'DELETE') {
    if (contactPath.version !== contact.version) {
      send(res, 412, errorXml(412, 'The contact was changed by another request.'));
      return;
    }
    contacts = contacts.filter((item) => item.id !== contact.id);
    console.log(`[mock-google] deleted ${contact.email} (id ${contact.id})`);
    send(res, 200, '');
    return;
  }

  send(res, 405, errorXml(405, 'Method not allowed.'));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error('[mock-google] request failed:', error);
    if (!res.headersSent) sendJson(res, 500, { error: 'mock_error', error_description: String(error?.message || error) });
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-google] listening on ${BASE} for domain ${DOMAIN} with ${contacts.length} contacts`);
});
