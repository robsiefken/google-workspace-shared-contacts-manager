import { describe, expect, it } from 'vitest';
import { XMLParser } from 'fast-xml-parser';
import type { ContactFields } from '../src/contacts';
import {
  GoogleApiError,
  GoogleContactsClient,
  buildContactEntryXml,
  buildUpdatedContactXml,
  extractGoogleErrorDetail,
  parseContactEntry,
  parseContactsFeed,
  resolveGoogleConfig,
  type FetchLike,
  type GoogleClientConfig,
} from '../src/google';
import type { Env } from '../src/types';

const stripParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
});

const asArray = <T,>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

const BASE = 'https://www.google.com/m8/feeds/contacts/example.com/full';
const SELF_URL = `${BASE}/123`;
const OLD_EDIT_URL = `${BASE}/123/1`;
const FRESH_EDIT_URL = `${BASE}/123/2`;
const RESPONSE_EDIT_URL = `${BASE}/123/3`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const SAMPLE_ENTRY = `<?xml version="1.0" encoding="UTF-8"?>
<entry xmlns="http://www.w3.org/2005/Atom"
       xmlns:gd="http://schemas.google.com/g/2005"
       xmlns:gContact="http://schemas.google.com/contact/2008">
  <id>https://www.google.com/m8/feeds/contacts/example.com/base/123</id>
  <updated>2026-01-01T00:00:00.000Z</updated>
  <category scheme="http://schemas.google.com/g/2005#kind" term="http://schemas.google.com/contact/2008#contact"/>
  <title type="text">Ada Lovelace</title>
  <gd:name>
    <gd:givenName>Ada</gd:givenName>
    <gd:familyName>Lovelace</gd:familyName>
    <gd:fullName>Ada Lovelace</gd:fullName>
  </gd:name>
  <gd:organization rel="http://schemas.google.com/g/2005#work">
    <gd:orgName>Acme Corp</gd:orgName>
    <gd:orgTitle>Engineer</gd:orgTitle>
    <gd:orgDepartment>Research</gd:orgDepartment>
  </gd:organization>
  <gd:email rel="http://schemas.google.com/g/2005#work" address="ada@old.example" primary="true" displayName="Ada Lovelace"/>
  <gd:email rel="http://schemas.google.com/g/2005#home" address="ada@home.example"/>
  <gd:phoneNumber rel="http://schemas.google.com/g/2005#work" primary="true">555-0100</gd:phoneNumber>
  <atom:content type="text">Keep this note</atom:content>
  <link rel="self" type="application/atom+xml" href="${SELF_URL}"/>
  <link rel="edit" type="application/atom+xml" href="${FRESH_EDIT_URL}"/>
  <gContact:groupMembershipInfo deleted="false" href="https://www.google.com/m8/feeds/groups/example.com/base/group-1"/>
</entry>`;

const UPDATED_RESPONSE = `<?xml version="1.0" encoding="UTF-8"?>
<entry xmlns="http://www.w3.org/2005/Atom" xmlns:gd="http://schemas.google.com/g/2005">
  <id>https://www.google.com/m8/feeds/contacts/example.com/base/123</id>
  <title type="text">Grace Hopper</title>
  <gd:name>
    <gd:givenName>Grace</gd:givenName>
    <gd:familyName>Hopper</gd:familyName>
    <gd:fullName>Grace Hopper</gd:fullName>
  </gd:name>
  <gd:organization rel="http://schemas.google.com/g/2005#work">
    <gd:orgName>Acme Corp</gd:orgName>
    <gd:orgDepartment>Platform</gd:orgDepartment>
  </gd:organization>
  <gd:email rel="http://schemas.google.com/g/2005#work" primary="true" address="grace@new.example" displayName="Grace Hopper"/>
  <link rel="self" type="application/atom+xml" href="${SELF_URL}"/>
  <link rel="edit" type="application/atom+xml" href="${RESPONSE_EDIT_URL}"/>
</entry>`;

const EMPTY_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:openSearch="http://a9.com/-/spec/opensearchrss/1.0/" xmlns:gd="http://schemas.google.com/g/2005">
  <id>${BASE}</id>
  <title type="text">example.com's Contacts</title>
  <openSearch:totalResults>0</openSearch:totalResults>
</feed>`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function xmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/atom+xml' },
  });
}

function refreshConfig(): GoogleClientConfig {
  return {
    domain: 'example.com',
    apiBaseUrl: 'https://www.google.com',
    tokenUrl: TOKEN_URL,
    auth: { kind: 'refresh_token', clientId: 'client-id', clientSecret: 'client-secret', refreshToken: 'refresh-token' },
  };
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

describe('contact XML', () => {
  it('builds a create entry with name, email and department and keeps attribute values', () => {
    const fields: ContactFields = {
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.com',
      department: 'Research',
    };
    const xml = buildContactEntryXml(fields);
    const entry = stripParser.parse(xml).entry;

    expect(entry.name.givenName).toBe('Ada');
    expect(entry.name.familyName).toBe('Lovelace');
    expect(entry.name.fullName).toBe('Ada Lovelace');
    expect(entry.title['#text']).toBe('Ada Lovelace');
    expect(entry.organization.orgName).toBe('Research');
    expect(entry.organization.orgDepartment).toBe('Research');
    expect(entry.organization['@_rel']).toBe('http://schemas.google.com/g/2005#work');
    expect(entry.email['@_address']).toBe('ada@example.com');
    expect(entry.email['@_primary']).toBe('true');
    expect(entry.email['@_displayName']).toBe('Ada Lovelace');
    expect(entry.category['@_term']).toBe('http://schemas.google.com/contact/2008#contact');
    // A bare `primary` attribute would not mean primary="true" to Google.
    expect(xml).toContain('primary="true"');
  });

  it('escapes XML characters and omits an empty department', () => {
    const xml = buildContactEntryXml({
      first_name: 'Ada & "Bo"',
      last_name: "<Lovelace>",
      email: 'ada@example.com',
      department: '',
    });
    expect(xml).toContain('Ada &amp; &quot;Bo&quot;');
    expect(xml).toContain('&lt;Lovelace&gt;');
    expect(xml).not.toContain('gd:organization');
  });

  it('updates name, primary email and department while keeping all other Google fields', () => {
    const fields: ContactFields = {
      first_name: 'Grace',
      last_name: 'Hopper',
      email: 'grace@new.example',
      department: 'Platform',
    };
    const xml = buildUpdatedContactXml(SAMPLE_ENTRY, fields);
    const entry = stripParser.parse(xml).entry;

    expect(entry.name.givenName).toBe('Grace');
    expect(entry.name.familyName).toBe('Hopper');
    expect(entry.name.fullName).toBe('Grace Hopper');
    expect(entry.title['#text']).toBe('Grace Hopper');

    const emails = asArray(entry.email);
    expect(emails).toHaveLength(2);
    const primary = emails.find((email) => email['@_primary'] === 'true');
    const home = emails.find((email) => email['@_rel'] === 'http://schemas.google.com/g/2005#home');
    expect(primary['@_address']).toBe('grace@new.example');
    expect(primary['@_displayName']).toBe('Grace Hopper');
    expect(home['@_address']).toBe('ada@home.example');
    expect(home['@_primary']).toBeUndefined();

    expect(entry.organization.orgName).toBe('Acme Corp');
    expect(entry.organization.orgDepartment).toBe('Platform');
    expect(entry.organization.orgTitle).toBe('Engineer');

    expect(entry.phoneNumber['#text']).toBe('555-0100');
    expect(entry.content['#text']).toBe('Keep this note');
    expect(entry.groupMembershipInfo['@_href']).toBe('https://www.google.com/m8/feeds/groups/example.com/base/group-1');
    expect(entry.id).toBe('https://www.google.com/m8/feeds/contacts/example.com/base/123');
    expect(xml).toContain('primary="true"');
  });

  it('keeps a real company name when the department is cleared', () => {
    const withDepartment = buildUpdatedContactXml(SAMPLE_ENTRY, {
      first_name: 'Grace',
      last_name: 'Hopper',
      email: 'grace@new.example',
      department: 'Platform',
    });
    const cleared = buildUpdatedContactXml(withDepartment, {
      first_name: 'Grace',
      last_name: 'Hopper',
      email: 'grace@new.example',
      department: '',
    });
    const entry = stripParser.parse(cleared).entry;

    // Acme Corp was the company, not the department, so it stays.
    expect(entry.organization.orgName).toBe('Acme Corp');
    expect(entry.organization.orgDepartment).toBeUndefined();
    expect(entry.organization.orgTitle).toBe('Engineer');
    expect(parseContactEntry(cleared).department).toBe('');
  });

  it('removes the organization when its name was only a copy of the department', () => {
    const created = buildContactEntryXml({
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.com',
      department: 'Research',
    });
    const moved = buildUpdatedContactXml(created, {
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.com',
      department: 'Support',
    });
    expect(stripParser.parse(moved).entry.organization.orgName).toBe('Support');
    expect(stripParser.parse(moved).entry.organization.orgDepartment).toBe('Support');

    const cleared = buildUpdatedContactXml(moved, {
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.com',
      department: '',
    });
    expect(stripParser.parse(cleared).entry.organization).toBeUndefined();
  });

  it('rejects an XML document that is not a contact entry', () => {
    expect(() => buildUpdatedContactXml('<feed xmlns="http://www.w3.org/2005/Atom"/>', {
      first_name: 'Ada',
      last_name: '',
      email: 'ada@example.com',
      department: '',
    })).toThrow(GoogleApiError);
  });
});

describe('feed parsing', () => {
  const feedXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:openSearch="http://a9.com/-/spec/opensearchrss/1.0/" xmlns:gd="http://schemas.google.com/g/2005">
  <id>${BASE}</id>
  <link rel="next" type="application/atom+xml" href="https://www.google.com/m8/feeds/contacts/example.com/full?start-index=3"/>
  <entry>
    <id>https://www.google.com/m8/feeds/contacts/example.com/base/1</id>
    <title type="text">Maya Chen</title>
    <gd:name><gd:givenName>Maya</gd:givenName><gd:familyName>Chen</gd:familyName><gd:fullName>Maya Chen</gd:fullName></gd:name>
    <gd:organization rel="http://schemas.google.com/g/2005#home"><gd:orgName>Side Project</gd:orgName></gd:organization>
    <gd:organization rel="http://schemas.google.com/g/2005#work"><gd:orgName>Acme</gd:orgName><gd:orgDepartment>Partnerships</gd:orgDepartment></gd:organization>
    <gd:email rel="http://schemas.google.com/g/2005#home" address="maya@home.example"/>
    <gd:email rel="http://schemas.google.com/g/2005#work" address="Maya.Chen@Partner.Example" primary="true"/>
    <link rel="self" type="application/atom+xml" href="${BASE}/1"/>
    <link rel="edit" type="application/atom+xml" href="${BASE}/1/7"/>
  </entry>
  <entry>
    <id>https://www.google.com/m8/feeds/contacts/example.com/base/2</id>
    <title type="text">Fitzgerald</title>
    <gd:name><gd:fullName>Fitzgerald</gd:fullName></gd:name>
    <gd:organization rel="http://schemas.google.com/g/2005#work"><gd:orgName>Legacy Ltd</gd:orgName></gd:organization>
    <gd:email rel="http://schemas.google.com/g/2005#home" address="fitzgerald@legacy.example"/>
    <link rel="self" type="application/atom+xml" href="${BASE}/2"/>
    <link rel="edit" type="application/atom+xml" href="${BASE}/2/3"/>
  </entry>
</feed>`;

  it('parses contacts, primary email, work department, name fallbacks and the next link', () => {
    const parsed = parseContactsFeed(feedXml);
    expect(parsed.nextUrl).toBe(`${BASE}?start-index=3`);
    expect(parsed.contacts).toHaveLength(2);

    const [maya, fitzgerald] = parsed.contacts;
    expect(maya).toMatchObject({
      googleId: 'https://www.google.com/m8/feeds/contacts/example.com/base/1',
      selfUrl: `${BASE}/1`,
      editUrl: `${BASE}/1/7`,
      firstName: 'Maya',
      lastName: 'Chen',
      email: 'maya.chen@partner.example',
      department: 'Partnerships',
    });
    // A company name alone (orgName without orgDepartment) is not a department.
    expect(fitzgerald).toMatchObject({
      firstName: 'Fitzgerald',
      lastName: '',
      email: 'fitzgerald@legacy.example',
      department: '',
    });
  });

  it('returns an empty list for an empty feed', () => {
    expect(parseContactsFeed(EMPTY_FEED)).toEqual({ contacts: [], nextUrl: null });
  });

  it('rejects a response that is not an Atom feed', () => {
    expect(() => parseContactsFeed('<html><body>Sign in</body></html>')).toThrow(GoogleApiError);
    expect(() => parseContactsFeed('not xml at all <<<')).toThrow(GoogleApiError);
  });

  it('extracts contacts from an entry that has only a full name and an email local part fallback', () => {
    const entry = parseContactEntry(`
      <entry xmlns="http://www.w3.org/2005/Atom" xmlns:gd="http://schemas.google.com/g/2005">
        <id>https://www.google.com/m8/feeds/contacts/example.com/base/9</id>
        <title type="text">Dana A.</title>
        <gd:name><gd:fullName>Dana A.</gd:fullName></gd:name>
        <gd:email rel="http://schemas.google.com/g/2005#work" address="dana@example.com"/>
        <link rel="self" href="${BASE}/9"/>
        <link rel="edit" href="${BASE}/9/1"/>
      </entry>`);
    expect(entry.firstName).toBe('Dana');
    expect(entry.lastName).toBe('A.');
    expect(entry.department).toBe('');
  });
});

describe('Google configuration', () => {
  const emptyEnv = {} as Env;

  it('reports missing settings instead of pretending Google is configured', () => {
    const { config, setup } = resolveGoogleConfig(emptyEnv);
    expect(config).toBeNull();
    expect(setup.configured).toBe(false);
    expect(setup.method).toBeNull();
    expect(setup.problems.join(' ')).toContain('GOOGLE_DOMAIN');
    expect(setup.problems.join(' ')).toContain('Google credentials are not set');
  });

  it('accepts a complete OAuth refresh token setup', () => {
    const { config, setup } = resolveGoogleConfig({
      GOOGLE_DOMAIN: 'Example.com',
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      GOOGLE_REFRESH_TOKEN: 'refresh',
    } as Env);
    expect(setup).toMatchObject({ configured: true, method: 'oauth_refresh_token', domain: 'example.com', problems: [] });
    expect(config).toMatchObject({
      domain: 'example.com',
      apiBaseUrl: 'https://www.google.com',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      auth: { kind: 'refresh_token', clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' },
    });
  });

  it('reports exactly which OAuth values are missing', () => {
    const { config, setup } = resolveGoogleConfig({
      GOOGLE_DOMAIN: 'example.com',
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
    } as Env);
    expect(config).toBeNull();
    expect(setup.configured).toBe(false);
    expect(setup.problems.join(' ')).toContain('GOOGLE_REFRESH_TOKEN');
    expect(setup.problems.join(' ')).not.toContain('GOOGLE_CLIENT_ID');
  });

  it('accepts a service account and unescapes newlines in the private key', () => {
    const { config, setup } = resolveGoogleConfig({
      GOOGLE_DOMAIN: 'example.com',
      GOOGLE_SERVICE_ACCOUNT_EMAIL: 'robot@project.iam.gserviceaccount.com',
      GOOGLE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n',
      GOOGLE_ADMIN_EMAIL: 'admin@example.com',
    } as Env);
    expect(setup).toMatchObject({ configured: true, method: 'service_account' });
    expect(config?.auth).toEqual({
      kind: 'service_account',
      clientEmail: 'robot@project.iam.gserviceaccount.com',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
      adminEmail: 'admin@example.com',
    });
  });

  it('prefers OAuth when both auth options are complete', () => {
    const { setup } = resolveGoogleConfig({
      GOOGLE_DOMAIN: 'example.com',
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      GOOGLE_REFRESH_TOKEN: 'refresh',
      GOOGLE_SERVICE_ACCOUNT_EMAIL: 'robot@project.iam.gserviceaccount.com',
      GOOGLE_PRIVATE_KEY: 'key',
      GOOGLE_ADMIN_EMAIL: 'admin@example.com',
    } as Env);
    expect(setup.method).toBe('oauth_refresh_token');
  });

  it('rejects a domain written as a URL', () => {
    const { config, setup } = resolveGoogleConfig({
      GOOGLE_DOMAIN: 'https://example.com',
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      GOOGLE_REFRESH_TOKEN: 'refresh',
    } as Env);
    expect(config).toBeNull();
    expect(setup.problems.join(' ')).toContain('GOOGLE_DOMAIN must be a domain name');
  });

  it('allows plain http API URLs only for localhost', () => {
    const baseEnv = {
      GOOGLE_DOMAIN: 'example.com',
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      GOOGLE_REFRESH_TOKEN: 'refresh',
    } as Env;
    const local = resolveGoogleConfig({
      ...baseEnv,
      GOOGLE_API_BASE_URL: 'http://127.0.0.1:8788',
      GOOGLE_TOKEN_URL: 'http://localhost:8788/token',
    } as Env);
    expect(local.config).toMatchObject({ apiBaseUrl: 'http://127.0.0.1:8788', tokenUrl: 'http://localhost:8788/token' });

    const remote = resolveGoogleConfig({
      ...baseEnv,
      GOOGLE_API_BASE_URL: 'http://google.example',
    } as Env);
    expect(remote.config).toBeNull();
    expect(remote.setup.problems.join(' ')).toContain('GOOGLE_API_BASE_URL must use https');
  });
});

describe('GoogleContactsClient', () => {
  it('exchanges the refresh token once, follows next links and sends GData headers', async () => {
    const page1 = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:gd="http://schemas.google.com/g/2005">
        <link rel="next" href="${BASE}/page-2"/>
        <entry>
          <id>${BASE}/1</id>
          <title type="text">Maya Chen</title>
          <gd:name><gd:givenName>Maya</gd:givenName><gd:familyName>Chen</gd:familyName></gd:name>
          <gd:email rel="http://schemas.google.com/g/2005#work" primary="true" address="maya@partner.example"/>
          <link rel="self" href="${BASE}/1"/><link rel="edit" href="${BASE}/1/1"/>
        </entry>
      </feed>`;
    const page2 = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:gd="http://schemas.google.com/g/2005">
        <entry>
          <id>${BASE}/2</id>
          <title type="text">Liam Okafor</title>
          <gd:name><gd:givenName>Liam</gd:givenName><gd:familyName>Okafor</gd:familyName></gd:name>
          <gd:email rel="http://schemas.google.com/g/2005#work" primary="true" address="liam@vendor.example"/>
          <link rel="self" href="${BASE}/2"/><link rel="edit" href="${BASE}/2/1"/>
        </entry>
      </feed>`;

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch: FetchLike = async (url, init) => {
      calls.push({ url, init });
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'test-token', expires_in: 3600 });
      if (url === `${BASE}?max-results=500`) return xmlResponse(page1);
      if (url === `${BASE}/page-2`) return xmlResponse(page2);
      return xmlResponse('', 500);
    };

    const client = new GoogleContactsClient(refreshConfig(), fakeFetch);
    const contacts = await client.listContacts();

    expect(contacts.map((contact) => contact.email)).toEqual(['maya@partner.example', 'liam@vendor.example']);
    expect(calls.map((call) => call.url)).toEqual([TOKEN_URL, `${BASE}?max-results=500`, `${BASE}/page-2`]);

    const tokenBody = new URLSearchParams(String(calls[0].init?.body));
    expect(calls[0].init?.method).toBe('POST');
    expect(tokenBody.get('grant_type')).toBe('refresh_token');
    expect(tokenBody.get('client_id')).toBe('client-id');
    expect(tokenBody.get('client_secret')).toBe('client-secret');
    expect(tokenBody.get('refresh_token')).toBe('refresh-token');

    for (const call of calls.slice(1)) {
      const headers = new Headers(call.init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer test-token');
      expect(headers.get('GData-Version')).toBe('3.0');
    }
  });

  it('reads one feed page and follows the returned next link as a cursor', async () => {
    const page1 = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:gd="http://schemas.google.com/g/2005">
        <link rel="next" href="${BASE}/page-2"/>
        <entry>
          <id>${BASE}/1</id>
          <gd:email primary="true" address="one@example.com"/>
          <link rel="self" href="${BASE}/1"/><link rel="edit" href="${BASE}/1/1"/>
        </entry>
      </feed>`;
    const page2 = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:gd="http://schemas.google.com/g/2005">
        <entry>
          <id>${BASE}/2</id>
          <gd:email primary="true" address="two@example.com"/>
          <link rel="self" href="${BASE}/2"/><link rel="edit" href="${BASE}/2/1"/>
        </entry>
      </feed>`;

    const calls: string[] = [];
    const fakeFetch: FetchLike = async (url) => {
      calls.push(url);
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'test-token' });
      if (url === `${BASE}?max-results=100`) return xmlResponse(page1);
      if (url === `${BASE}/page-2`) return xmlResponse(page2);
      return xmlResponse('', 500);
    };

    const client = new GoogleContactsClient(refreshConfig(), fakeFetch);
    const first = await client.listContactsPage();
    expect(first.contacts.map((contact) => contact.email)).toEqual(['one@example.com']);
    expect(first.nextUrl).toBe(`${BASE}/page-2`);

    const second = await client.listContactsPage(first.nextUrl);
    expect(second.contacts.map((contact) => contact.email)).toEqual(['two@example.com']);
    expect(second.nextUrl).toBeNull();
    expect(calls).toEqual([TOKEN_URL, `${BASE}?max-results=100`, `${BASE}/page-2`]);
  });

  it('updates by loading the fresh entry and PUTting to the fresh edit link from it', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch: FetchLike = async (url, init) => {
      calls.push({ url, init });
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'test-token' });
      if (url === SELF_URL && (init?.method ?? 'GET') === 'GET') return xmlResponse(SAMPLE_ENTRY);
      if (url === FRESH_EDIT_URL && init?.method === 'PUT') return xmlResponse(UPDATED_RESPONSE);
      return xmlResponse('', 500);
    };

    const fields: ContactFields = {
      first_name: 'Grace',
      last_name: 'Hopper',
      email: 'grace@new.example',
      department: 'Platform',
    };
    const client = new GoogleContactsClient(refreshConfig(), fakeFetch);
    const result = await client.updateContact(fields, SELF_URL, OLD_EDIT_URL);

    expect(calls.map((call) => `${call.init?.method ?? 'GET'} ${call.url}`)).toEqual([
      `POST ${TOKEN_URL}`,
      `GET ${SELF_URL}`,
      `PUT ${FRESH_EDIT_URL}`,
    ]);
    const putCall = calls[2];
    const putHeaders = new Headers(putCall.init?.headers);
    expect(putHeaders.get('Content-Type')).toContain('application/atom+xml');
    expect(putHeaders.get('GData-Version')).toBe('3.0');

    const sent = stripParser.parse(String(putCall.init?.body)).entry;
    expect(sent.name.givenName).toBe('Grace');
    expect(sent.name.familyName).toBe('Hopper');
    expect(sent.organization.orgDepartment).toBe('Platform');
    expect(sent.organization.orgName).toBe('Acme Corp');
    expect(asArray(sent.email).find((email) => email['@_primary'] === 'true')['@_address']).toBe('grace@new.example');
    expect(sent.phoneNumber['#text']).toBe('555-0100');
    expect(sent.content['#text']).toBe('Keep this note');

    expect(result.editUrl).toBe(RESPONSE_EDIT_URL);
    expect(result.email).toBe('grace@new.example');
    expect(result.googleId).toBe('https://www.google.com/m8/feeds/contacts/example.com/base/123');
  });

  it('reloads a stale edit link and retries a delete once', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch: FetchLike = async (url, init) => {
      calls.push({ url, init });
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'test-token' });
      if (url === OLD_EDIT_URL && init?.method === 'DELETE') {
        return xmlResponse('<errors><error><code>412</code><internalReason>Version mismatch</internalReason></error></errors>', 412);
      }
      if (url === SELF_URL && (init?.method ?? 'GET') === 'GET') return xmlResponse(SAMPLE_ENTRY);
      if (url === FRESH_EDIT_URL && init?.method === 'DELETE') return new Response('', { status: 200 });
      return new Response('', { status: 500 });
    };

    const client = new GoogleContactsClient(refreshConfig(), fakeFetch);
    await client.deleteContact(OLD_EDIT_URL, SELF_URL);

    expect(calls.map((call) => `${call.init?.method ?? 'GET'} ${call.url}`)).toEqual([
      `POST ${TOKEN_URL}`,
      `DELETE ${OLD_EDIT_URL}`,
      `GET ${SELF_URL}`,
      `DELETE ${FRESH_EDIT_URL}`,
    ]);
  });

  it('does not retry a delete that failed for another reason', async () => {
    const calls: string[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'test-token' });
      return xmlResponse('<errors><error><code>404</code><internalReason>Not found</internalReason></error></errors>', 404);
    };

    const client = new GoogleContactsClient(refreshConfig(), fakeFetch);
    await expect(client.deleteContact(OLD_EDIT_URL, SELF_URL)).rejects.toMatchObject({ status: 404 });
    expect(calls).toEqual([`POST ${TOKEN_URL}`, `DELETE ${OLD_EDIT_URL}`]);
  });

  it('surfaces Google permission errors with the reason and a scope hint', async () => {
    const fakeFetch: FetchLike = async (url) => {
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'test-token' });
      return xmlResponse(
        '<errors xmlns="http://schemas.google.com/g/2005"><error><domain>GData</domain><code>403</code><internalReason>Domain shared contacts is not enabled</internalReason></error></errors>',
        403,
      );
    };
    const client = new GoogleContactsClient(refreshConfig(), fakeFetch);
    const error = await client.listContacts().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GoogleApiError);
    expect((error as GoogleApiError).status).toBe(403);
    expect((error as GoogleApiError).message).toContain('Domain shared contacts is not enabled');
    expect((error as GoogleApiError).message).toContain('https://www.google.com/m8/feeds');
  });

  it('refuses a next link that points away from Google', async () => {
    const calls: string[] = [];
    const fakeFetch: FetchLike = async (url) => {
      calls.push(url);
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'test-token' });
      return xmlResponse(
        `<feed xmlns="http://www.w3.org/2005/Atom"><link rel="next" href="https://evil.example/steal"/></feed>`,
      );
    };
    const client = new GoogleContactsClient(refreshConfig(), fakeFetch);
    await expect(client.listContacts()).rejects.toMatchObject({ status: 502 });
    expect(calls).toEqual([TOKEN_URL, `${BASE}?max-results=500`]);
  });

  it('reports a token endpoint rejection as a token error', async () => {
    const fakeFetch: FetchLike = async () => jsonResponse({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
    const client = new GoogleContactsClient(refreshConfig(), fakeFetch);
    await expect(client.listContacts()).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('Google token request failed (400): invalid_grant: Token has been expired or revoked.'),
    });
  });

  it('signs a service account JWT with the expected claims for domain-wide delegation', async () => {
    const keyPair = (await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )) as unknown as CryptoKeyPair;
    const pkcs8 = new Uint8Array((await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)) as ArrayBuffer);
    let binary = '';
    for (const byte of pkcs8) binary += String.fromCharCode(byte);
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(binary).match(/.{1,64}/g)?.join('\n')}\n-----END PRIVATE KEY-----\n`;

    let assertion = '';
    const fakeFetch: FetchLike = async (url, init) => {
      if (url === TOKEN_URL) {
        assertion = new URLSearchParams(String(init?.body)).get('assertion') ?? '';
        return jsonResponse({ access_token: 'test-token' });
      }
      return xmlResponse(EMPTY_FEED);
    };

    const config: GoogleClientConfig = {
      domain: 'example.com',
      apiBaseUrl: 'https://www.google.com',
      tokenUrl: TOKEN_URL,
      auth: {
        kind: 'service_account',
        clientEmail: 'robot@project.iam.gserviceaccount.com',
        privateKeyPem: pem,
        adminEmail: 'admin@example.com',
      },
    };
    const client = new GoogleContactsClient(config, fakeFetch);
    await expect(client.listContacts()).resolves.toEqual([]);

    const parts = assertion.split('.');
    expect(parts).toHaveLength(3);
    const header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1])));
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload).toMatchObject({
      iss: 'robot@project.iam.gserviceaccount.com',
      sub: 'admin@example.com',
      scope: 'https://www.google.com/m8/feeds',
      aud: TOKEN_URL,
    });
    expect(payload.exp - payload.iat).toBe(3600);

    const signatureValid = await crypto.subtle.verify(
      { name: 'RSASSA-PKCS1-v1_5' },
      keyPair.publicKey,
      base64UrlToBytes(parts[2]) as BufferSource,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    expect(signatureValid).toBe(true);
  });

  it('explains common Google error bodies in a short form', () => {
    expect(extractGoogleErrorDetail('{"error":"invalid_grant","error_description":"Bad Request"}')).toBe('invalid_grant: Bad Request');
    expect(extractGoogleErrorDetail('<errors><error><code>409</code><internalReason>Contact already exists</internalReason></error></errors>')).toBe('Contact already exists');
    expect(extractGoogleErrorDetail('', 'fallback')).toBe('fallback');
  });
});
