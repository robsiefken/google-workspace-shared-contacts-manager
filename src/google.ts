import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { cleanEmail, cleanText, displayName, type ContactFields } from './contacts';
import type { Env } from './types';

export const GOOGLE_SCOPE = 'https://www.google.com/m8/feeds';

const WORK_REL = 'http://schemas.google.com/g/2005#work';
const ATOM_NS = 'http://www.w3.org/2005/Atom';
const GD_NS = 'http://schemas.google.com/g/2005';
const DEFAULT_API_BASE = 'https://www.google.com';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MAX_FEED_PAGES = 1000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GoogleApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'GoogleApiError';
    this.status = status;
  }
}

export class GoogleConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleConfigError';
  }
}

export type GoogleMethod = 'oauth_refresh_token' | 'service_account';

export type GoogleAuthConfig =
  | {
      kind: 'refresh_token';
      clientId: string;
      clientSecret: string;
      refreshToken: string;
    }
  | {
      kind: 'service_account';
      clientEmail: string;
      privateKeyPem: string;
      adminEmail: string;
    };

export interface GoogleClientConfig {
  domain: string;
  apiBaseUrl: string;
  tokenUrl: string;
  auth: GoogleAuthConfig;
}

export interface GoogleSetup {
  configured: boolean;
  method: GoogleMethod | null;
  domain: string;
  problems: string[];
}

export interface GoogleContact {
  googleId: string;
  selfUrl: string;
  editUrl: string;
  firstName: string;
  lastName: string;
  email: string;
  department: string;
}

type XmlNode = Record<string, unknown>;

const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function isGoogleDomain(value: string): boolean {
  return DOMAIN_RE.test(value);
}

function nonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRecord(value: unknown): value is XmlNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function parseUrlSetting(
  value: string | undefined,
  fallback: string,
  envName: string,
  problems: string[],
): string {
  const candidate = nonEmpty(value) ? value.trim() : fallback;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      problems.push(`${envName} must use http or https.`);
      return stripTrailingSlash(fallback);
    }
    if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
      problems.push(`${envName} must use https. Plain http is allowed only for localhost.`);
      return stripTrailingSlash(fallback);
    }
    return stripTrailingSlash(candidate);
  } catch {
    problems.push(`${envName} must be a full URL.`);
    return stripTrailingSlash(fallback);
  }
}

/**
 * Read Google settings from the local config.
 * An OAuth refresh token wins when both auth options are complete.
 */
export function resolveGoogleConfig(env: Env): { setup: GoogleSetup; config: GoogleClientConfig | null } {
  const problems: string[] = [];

  const domain = (env.GOOGLE_DOMAIN ?? '').trim().toLowerCase();
  if (!domain) {
    problems.push('Set GOOGLE_DOMAIN to your Google Workspace domain, such as example.com.');
  } else if (!isGoogleDomain(domain)) {
    problems.push('GOOGLE_DOMAIN must be a domain name such as example.com.');
  }

  const refreshKeys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'] as const;
  const serviceKeys = ['GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_PRIVATE_KEY', 'GOOGLE_ADMIN_EMAIL'] as const;

  let auth: GoogleAuthConfig | null = null;
  let method: GoogleMethod | null = null;

  if (refreshKeys.some((key) => nonEmpty(env[key]))) {
    const missing = refreshKeys.filter((key) => !nonEmpty(env[key]));
    if (missing.length > 0) {
      problems.push(`OAuth refresh token setup is incomplete. Missing: ${missing.join(', ')}.`);
    } else {
      auth = {
        kind: 'refresh_token',
        clientId: env.GOOGLE_CLIENT_ID!.trim(),
        clientSecret: env.GOOGLE_CLIENT_SECRET!.trim(),
        refreshToken: env.GOOGLE_REFRESH_TOKEN!.trim(),
      };
      method = 'oauth_refresh_token';
    }
  } else if (serviceKeys.some((key) => nonEmpty(env[key]))) {
    const missing = serviceKeys.filter((key) => !nonEmpty(env[key]));
    if (missing.length > 0) {
      problems.push(`Service account setup is incomplete. Missing: ${missing.join(', ')}.`);
    } else {
      auth = {
        kind: 'service_account',
        clientEmail: env.GOOGLE_SERVICE_ACCOUNT_EMAIL!.trim(),
        privateKeyPem: env.GOOGLE_PRIVATE_KEY!.replace(/\\n/g, '\n'),
        adminEmail: env.GOOGLE_ADMIN_EMAIL!.trim(),
      };
      method = 'service_account';
    }
  } else {
    problems.push(
      'Google credentials are not set. Use the Google setup button or add the OAuth refresh token values or the service account values to .dev.vars.',
    );
  }

  const apiBaseUrl = parseUrlSetting(env.GOOGLE_API_BASE_URL, DEFAULT_API_BASE, 'GOOGLE_API_BASE_URL', problems);
  const tokenUrl = parseUrlSetting(env.GOOGLE_TOKEN_URL, DEFAULT_TOKEN_URL, 'GOOGLE_TOKEN_URL', problems);

  const setup: GoogleSetup = {
    configured: problems.length === 0 && auth !== null && isGoogleDomain(domain),
    method,
    domain,
    problems,
  };

  if (!setup.configured || !auth) return { setup, config: null };
  return { setup, config: { domain, apiBaseUrl, tokenUrl, auth } };
}

// ---------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------

const FEED_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
});

const ENTRY_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
});

const XML_BUILDER = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  format: true,
  suppressEmptyNode: false,
  // Keep primary="true" and other boolean-looking attributes as real attributes.
  suppressBooleanAttributes: false,
});

const XML_DECLARATION = { '@_version': '1.0', '@_encoding': 'UTF-8' };

function localNameOf(name: string): string {
  const index = name.indexOf(':');
  return index === -1 ? name : name.slice(index + 1);
}

function prefixOf(name: string): string {
  const index = name.indexOf(':');
  return index === -1 ? '' : name.slice(0, index + 1);
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (isRecord(value)) return textOf(value['#text']);
  return '';
}

function getAttr(node: XmlNode, localName: string): string {
  for (const key of Object.keys(node)) {
    if (!key.startsWith('@_')) continue;
    if (localNameOf(key.slice(2)) !== localName) continue;
    const value = node[key];
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value.trim() : String(value);
  }
  return '';
}

function setAttr(node: XmlNode, localName: string, value: string): void {
  const existing = Object.keys(node).find(
    (key) => key.startsWith('@_') && localNameOf(key.slice(2)) === localName,
  );
  node[existing ?? `@_${localName}`] = value;
}

function childEntries(node: XmlNode, localName: string): Array<[string, unknown]> {
  return Object.keys(node)
    .filter((key) => !key.startsWith('@_') && key !== '#text' && key !== '?xml' && localNameOf(key) === localName)
    .map((key) => [key, node[key]]);
}

function firstChild(node: XmlNode, localName: string): [string, unknown] | undefined {
  return childEntries(node, localName)[0];
}

function localChildValue(node: XmlNode, localName: string): unknown {
  return firstChild(node, localName)?.[1];
}

function setLocalChild(node: XmlNode, localName: string, value: string, fallbackPrefix: string): void {
  const existing = firstChild(node, localName);
  if (value.length === 0) {
    if (existing) delete node[existing[0]];
    return;
  }
  node[existing ? existing[0] : `${fallbackPrefix}${localName}`] = value;
}

function deleteLocalChild(node: XmlNode, localName: string): void {
  for (const [key] of childEntries(node, localName)) delete node[key];
}

function hasElementContent(node: XmlNode): boolean {
  return Object.keys(node).some((key) => !key.startsWith('@_') && key !== '#text' && key !== '?xml');
}

function findNamespacePrefix(entry: XmlNode, uri: string): string | null {
  for (const key of Object.keys(entry)) {
    if (key.startsWith('@_xmlns:') && entry[key] === uri) return `${key.slice(8)}:`;
  }
  if (entry['@_xmlns'] === uri) return '';
  return null;
}

function ensureNamespacePrefix(entry: XmlNode, uri: string, preferred: string): string {
  const existing = findNamespacePrefix(entry, uri);
  if (existing !== null) return existing;
  let prefix = preferred;
  while (entry[`@_xmlns:${prefix}`] !== undefined && entry[`@_xmlns:${prefix}`] !== uri) {
    prefix = `${prefix}x`;
  }
  entry[`@_xmlns:${prefix}`] = uri;
  return `${prefix}:`;
}

function extractContactFromEntry(entry: XmlNode): GoogleContact | null {
  const googleId = cleanText(textOf(entry.id));
  const links = toArray(entry.link).filter(isRecord);
  const selfLink = links.find((link) => getAttr(link, 'rel') === 'self');
  const editLink = links.find((link) => getAttr(link, 'rel') === 'edit');
  const editUrl = editLink ? cleanText(getAttr(editLink, 'href')) : '';
  const selfUrl = selfLink ? cleanText(getAttr(selfLink, 'href')) : editUrl;

  if (!googleId || !editUrl) return null;

  const nameNode = isRecord(entry.name) ? entry.name : {};
  const fullName = cleanText(textOf(nameNode.fullName) || textOf(entry.title));
  let firstName = cleanText(textOf(nameNode.givenName));
  let lastName = cleanText(textOf(nameNode.familyName));

  if (!firstName && !lastName && fullName) {
    const parts = fullName.split(/\s+/).filter(Boolean);
    if (parts.length === 1) {
      firstName = parts[0];
    } else {
      lastName = parts.pop() ?? '';
      firstName = parts.join(' ');
    }
  }

  const emailNodes = toArray(entry.email).filter(isRecord);
  const emailNode =
    emailNodes.find((node) => getAttr(node, 'primary').toLowerCase() === 'true') ??
    emailNodes.find((node) => getAttr(node, 'rel') === WORK_REL) ??
    emailNodes[0];
  const email = emailNode ? cleanEmail(getAttr(emailNode, 'address')) : '';

  if (!firstName && !lastName && email) {
    const local = email.split('@')[0] ?? '';
    firstName = cleanText(local.replace(/[._-]+/g, ' '));
  }

  const organizations = toArray(entry.organization).filter(isRecord);
  const organization =
    organizations.find((node) => getAttr(node, 'rel') === WORK_REL) ?? organizations[0];
  // Department is stored in gd:orgDepartment. A company name alone (gd:orgName)
  // is not a department, so a cleared department stays cleared after a re-import.
  const department = organization ? cleanText(textOf(organization.orgDepartment)) : '';

  return {
    googleId,
    selfUrl,
    editUrl,
    firstName,
    lastName,
    email,
    department,
  };
}

/** Build the Atom entry for a new shared contact. */
export function buildContactEntryXml(fields: ContactFields): string {
  const fullName = displayName(fields) || fields.email;

  const nameNode: XmlNode = {};
  if (fields.first_name) nameNode['gd:givenName'] = fields.first_name;
  if (fields.last_name) nameNode['gd:familyName'] = fields.last_name;
  nameNode['gd:fullName'] = fullName;

  const entry: XmlNode = {
    '@_xmlns:atom': ATOM_NS,
    '@_xmlns:gd': GD_NS,
    'atom:category': {
      '@_scheme': 'http://schemas.google.com/g/2005#kind',
      '@_term': 'http://schemas.google.com/contact/2008#contact',
    },
    'atom:title': { '@_type': 'text', '#text': fullName },
    'gd:name': nameNode,
  };

  if (fields.department) {
    entry['gd:organization'] = {
      '@_rel': WORK_REL,
      'gd:orgName': fields.department,
      'gd:orgDepartment': fields.department,
    };
  }

  entry['gd:email'] = {
    '@_rel': WORK_REL,
    '@_primary': 'true',
    '@_address': fields.email,
    '@_displayName': fullName,
  };

  return XML_BUILDER.build({ '?xml': XML_DECLARATION, 'atom:entry': entry });
}

/**
 * Update only the managed fields (name, work/primary email, department) in an entry
 * retrieved from Google. All other XML, such as phones, notes and links, is kept.
 */
export function buildUpdatedContactXml(existingXml: string, fields: ContactFields): string {
  let parsed: XmlNode;
  try {
    parsed = ENTRY_PARSER.parse(existingXml) as XmlNode;
  } catch {
    throw new GoogleApiError('Google returned a contact entry that could not be read.', 502);
  }

  const rootKey = Object.keys(parsed).find((key) => key !== '?xml' && isRecord(parsed[key]));
  if (!rootKey || localNameOf(rootKey) !== 'entry') {
    throw new GoogleApiError('Google returned an unexpected contact entry.', 502);
  }
  const entry = parsed[rootKey] as XmlNode;

  const gdPrefix = ensureNamespacePrefix(entry, GD_NS, 'gd');
  const atomPrefix = prefixOf(rootKey) || ensureNamespacePrefix(entry, ATOM_NS, 'atom');
  const fullName = displayName(fields) || fields.email;

  // Name
  const nameEntry = firstChild(entry, 'name');
  let nameNode: XmlNode;
  if (nameEntry && isRecord(nameEntry[1])) {
    nameNode = nameEntry[1];
  } else {
    nameNode = {};
    entry[nameEntry ? nameEntry[0] : `${gdPrefix}name`] = nameNode;
  }
  const namePrefix = nameEntry ? prefixOf(nameEntry[0]) : gdPrefix;
  setLocalChild(nameNode, 'givenName', fields.first_name, namePrefix);
  setLocalChild(nameNode, 'familyName', fields.last_name, namePrefix);
  setLocalChild(nameNode, 'fullName', fullName, namePrefix);

  // Title shows the contact name in Google Contacts.
  const titleEntry = firstChild(entry, 'title');
  const titleKey = titleEntry ? titleEntry[0] : `${atomPrefix}title`;
  if (titleEntry && isRecord(titleEntry[1])) {
    const titleNode = titleEntry[1];
    titleNode['#text'] = fullName;
    if (!getAttr(titleNode, 'type')) setAttr(titleNode, 'type', 'text');
    entry[titleKey] = titleNode;
  } else {
    entry[titleKey] = { '@_type': 'text', '#text': fullName };
  }

  // Primary email address
  const emailEntry = firstChild(entry, 'email');
  const emailKey = emailEntry ? emailEntry[0] : `${gdPrefix}email`;
  const emailNodes = emailEntry ? toArray(emailEntry[1]).filter(isRecord) : [];
  let emailNode =
    emailNodes.find((node) => getAttr(node, 'primary').toLowerCase() === 'true') ??
    emailNodes.find((node) => getAttr(node, 'rel') === WORK_REL) ??
    emailNodes[0];
  if (!emailNode) {
    emailNode = {};
    emailNodes.push(emailNode);
  }
  setAttr(emailNode, 'address', fields.email);
  setAttr(emailNode, 'primary', 'true');
  setAttr(emailNode, 'displayName', fullName);
  if (!getAttr(emailNode, 'rel')) setAttr(emailNode, 'rel', WORK_REL);
  entry[emailKey] = emailNodes.length === 1 ? emailNodes[0] : emailNodes;

  // Department, stored in the work organization. Keep the company name when it differs.
  const orgEntry = firstChild(entry, 'organization');
  const orgKey = orgEntry ? orgEntry[0] : `${gdPrefix}organization`;
  let organizations = orgEntry ? toArray(orgEntry[1]).filter(isRecord) : [];

  if (fields.department) {
    let organization =
      organizations.find((node) => getAttr(node, 'rel') === WORK_REL) ?? organizations[0];
    if (!organization) {
      organization = {};
      setAttr(organization, 'rel', WORK_REL);
      organizations.push(organization);
    }
    const existingName = cleanText(textOf(localChildValue(organization, 'orgName')));
    const existingDepartment = cleanText(textOf(localChildValue(organization, 'orgDepartment')));

    // Fill a new organization's company field, or keep it in step when it only mirrors the department.
    if (!existingName || (existingDepartment && existingName === existingDepartment)) {
      setLocalChild(organization, 'orgName', fields.department, gdPrefix);
    }
    setLocalChild(organization, 'orgDepartment', fields.department, gdPrefix);
  } else {
    for (const organization of organizations) {
      const existingName = cleanText(textOf(localChildValue(organization, 'orgName')));
      const existingDepartment = cleanText(textOf(localChildValue(organization, 'orgDepartment')));

      deleteLocalChild(organization, 'orgDepartment');
      // If the company field was only a copy of the department, clear it too.
      if (existingName && existingDepartment && existingName === existingDepartment) {
        deleteLocalChild(organization, 'orgName');
      }
    }
    organizations = organizations.filter(hasElementContent);
  }

  if (organizations.length > 0) {
    entry[orgKey] = organizations.length === 1 ? organizations[0] : organizations;
  } else if (orgEntry) {
    delete entry[orgKey];
  }

  return XML_BUILDER.build({ '?xml': XML_DECLARATION, [rootKey]: entry });
}

export interface ParsedFeed {
  contacts: GoogleContact[];
  nextUrl: string | null;
}

/** Parse one page of Google's Atom contacts feed. */
export function parseContactsFeed(xml: string): ParsedFeed {
  let parsed: XmlNode;
  try {
    parsed = FEED_PARSER.parse(xml) as XmlNode;
  } catch {
    throw new GoogleApiError('Google returned contacts that could not be read.', 502);
  }

  if (!isRecord(parsed.feed)) {
    throw new GoogleApiError('Google returned an unexpected contacts feed.', 502);
  }
  const feed = parsed.feed;

  const contacts: GoogleContact[] = [];
  for (const rawEntry of toArray(feed.entry)) {
    if (!isRecord(rawEntry)) continue;
    const contact = extractContactFromEntry(rawEntry);
    if (contact) contacts.push(contact);
  }

  const nextLink = toArray(feed.link)
    .filter(isRecord)
    .find((link) => getAttr(link, 'rel') === 'next');
  const nextUrl = nextLink ? cleanText(getAttr(nextLink, 'href')) : '';

  return { contacts, nextUrl: nextUrl || null };
}

/** Parse a single contact entry returned by Google. */
export function parseContactEntry(xml: string): GoogleContact {
  let parsed: XmlNode;
  try {
    parsed = FEED_PARSER.parse(xml) as XmlNode;
  } catch {
    throw new GoogleApiError('Google returned a contact entry that could not be read.', 502);
  }
  if (!isRecord(parsed.entry)) {
    throw new GoogleApiError('Google returned an unexpected contact entry.', 502);
  }
  const contact = extractContactFromEntry(parsed.entry);
  if (!contact) {
    throw new GoogleApiError('Google returned a contact entry without an id or edit link.', 502);
  }
  return contact;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stripTags(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Pull a short, readable message from a Google JSON or XML error body. */
export function extractGoogleErrorDetail(body: string, fallback = 'Unknown error'): string {
  const trimmed = body.trim();
  if (!trimmed) return fallback;

  try {
    const json = JSON.parse(trimmed) as Record<string, unknown>;
    const error = json.error;
    if (typeof error === 'string') {
      const description = json.error_description;
      return cleanText(description ? `${error}: ${String(description)}` : error).slice(0, 300) || fallback;
    }
    if (isRecord(error) && typeof error.message === 'string') {
      return cleanText(error.message).slice(0, 300) || fallback;
    }
    if (typeof json.message === 'string') {
      return cleanText(json.message).slice(0, 300) || fallback;
    }
  } catch {
    // Not JSON. Try XML below.
  }

  for (const tag of ['internalReason', 'message', 'title']) {
    const match = trimmed.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    if (match) {
      const detail = stripTags(match[1]);
      if (detail) return detail.slice(0, 300);
    }
  }

  const detail = stripTags(trimmed).slice(0, 300);
  return detail || fallback;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem: string): ArrayBuffer {
  const match = pem.match(/-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/);
  if (!match) {
    throw new GoogleConfigError(
      'GOOGLE_PRIVATE_KEY must be a PKCS#8 PEM key. Paste the private_key value from the service account JSON file, including the BEGIN PRIVATE KEY lines.',
    );
  }
  const base64 = match[1].replace(/\s+/g, '');
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new GoogleConfigError('GOOGLE_PRIVATE_KEY is not valid base64 PEM data.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class GoogleContactsClient {
  private readonly config: GoogleClientConfig;
  private readonly fetchImpl: FetchLike;
  private readonly allowedOrigins: Set<string>;
  private accessTokenPromise: Promise<string> | null = null;

  constructor(config: GoogleClientConfig, fetchImpl?: FetchLike) {
    this.config = config;
    // Global fetch must be called without a custom `this`.
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
    this.allowedOrigins = new Set([new URL(config.apiBaseUrl).origin, new URL(DEFAULT_API_BASE).origin]);
  }

  private async send(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      throw new GoogleApiError(`Could not reach Google: ${errorMessage(error)}`, 0);
    }
  }

  private async getAccessToken(): Promise<string> {
    if (!this.accessTokenPromise) {
      this.accessTokenPromise = this.requestAccessToken().catch((error) => {
        this.accessTokenPromise = null;
        throw error;
      });
    }
    return this.accessTokenPromise;
  }

  private async requestAccessToken(): Promise<string> {
    const { auth, tokenUrl } = this.config;
    let body: URLSearchParams;

    if (auth.kind === 'refresh_token') {
      body = new URLSearchParams({
        client_id: auth.clientId,
        client_secret: auth.clientSecret,
        refresh_token: auth.refreshToken,
        grant_type: 'refresh_token',
      });
    } else {
      const assertion = await this.signServiceAccountJwt(auth, tokenUrl);
      body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      });
    }

    const response = await this.send(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
    });
    const text = await response.text();

    if (!response.ok) {
      const detail = extractGoogleErrorDetail(text, 'Token request failed');
      throw new GoogleApiError(`Google token request failed (${response.status}): ${detail}`, response.status);
    }

    let token = '';
    try {
      const data = JSON.parse(text) as { access_token?: unknown };
      if (typeof data.access_token === 'string') token = data.access_token;
    } catch {
      // Handled below.
    }
    if (!token) throw new GoogleApiError('Google token request returned no access token.', 502);
    return token;
  }

  private async signServiceAccountJwt(
    auth: Extract<GoogleAuthConfig, { kind: 'service_account' }>,
    audience: string,
  ): Promise<string> {
    const encoder = new TextEncoder();
    const now = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(
      encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
    );
    const payload = base64UrlEncode(
      encoder.encode(
        JSON.stringify({
          iss: auth.clientEmail,
          sub: auth.adminEmail,
          scope: GOOGLE_SCOPE,
          aud: audience,
          iat: now,
          exp: now + 3600,
        }),
      ),
    );

    let key: CryptoKey;
    try {
      key = await crypto.subtle.importKey(
        'pkcs8',
        pemToDer(auth.privateKeyPem),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    } catch (error) {
      if (error instanceof GoogleConfigError) throw error;
      throw new GoogleConfigError(
        'GOOGLE_PRIVATE_KEY could not be loaded. Use the PKCS#8 private_key from the service account JSON file.',
      );
    }

    const signature = await crypto.subtle.sign(
      { name: 'RSASSA-PKCS1-v1_5' },
      key,
      encoder.encode(`${header}.${payload}`),
    );
    return `${header}.${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
  }

  private ensureAllowedUrl(url: string): string {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new GoogleApiError('Google returned an invalid link.', 502);
    }
    if (!this.allowedOrigins.has(parsed.origin)) {
      throw new GoogleApiError('Google returned a link outside the Google API host.', 502);
    }
    return parsed.toString();
  }

  private async apiError(response: Response, method: string): Promise<GoogleApiError> {
    const body = await response.text().catch(() => '');
    const detail = extractGoogleErrorDetail(body, response.statusText || 'Request failed');
    const status = response.status;

    let prefix: string;
    if (status === 401) prefix = 'Google rejected the sign-in';
    else if (status === 403) prefix = 'Google refused the request';
    else if (status === 404 || status === 410) prefix = 'The contact was not found in Google';
    else if (status === 409 || status === 412) prefix = 'The contact changed in Google during the update';
    else if (status === 429) prefix = 'Google rate limit reached';
    else prefix = `Google request (${method}) failed`;

    let hint = '';
    if (status === 401 || status === 403) {
      hint =
        ' Check that the Domain Shared Contacts API is on, the credentials include the https://www.google.com/m8/feeds scope, and the signed-in user is a Google Workspace super admin.';
    }
    return new GoogleApiError(`${prefix} (${status}): ${detail}.${hint}`, status);
  }

  private async authorizedFetch(url: string, init: RequestInit = {}): Promise<Response> {
    const target = this.ensureAllowedUrl(url);
    const token = await this.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    headers.set('GData-Version', '3.0');
    const method = (init.method ?? 'GET').toUpperCase();

    const response = await this.send(target, { ...init, headers });
    if (!response.ok) throw await this.apiError(response, method);
    return response;
  }

  private contactsUrl(): string {
    return `${this.config.apiBaseUrl}/m8/feeds/contacts/${encodeURIComponent(this.config.domain)}/full`;
  }

  /** Read one page of the domain shared contacts feed. Pass the previous page's nextUrl to continue. */
  async listContactsPage(pageUrl?: string | null, maxResults = 100): Promise<ParsedFeed> {
    const url = pageUrl || `${this.contactsUrl()}?max-results=${encodeURIComponent(String(maxResults))}`;
    const response = await this.authorizedFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/atom+xml' },
    });
    return parseContactsFeed(await response.text());
  }

  /** Read all pages of the domain shared contacts feed. */
  async listContacts(): Promise<GoogleContact[]> {
    const contacts: GoogleContact[] = [];
    const seenUrls = new Set<string>();
    let url: string | null = `${this.contactsUrl()}?max-results=500`;

    for (let page = 0; url; page += 1) {
      if (page >= MAX_FEED_PAGES) {
        throw new GoogleApiError('The Google shared contacts feed has too many pages to finish.', 502);
      }
      if (seenUrls.has(url)) {
        throw new GoogleApiError('Google returned the same contacts page twice.', 502);
      }
      seenUrls.add(url);

      const response = await this.authorizedFetch(url, {
        method: 'GET',
        headers: { Accept: 'application/atom+xml' },
      });
      const parsed = parseContactsFeed(await response.text());
      contacts.push(...parsed.contacts);
      url = parsed.nextUrl;
    }

    return contacts;
  }

  async createContact(fields: ContactFields): Promise<GoogleContact> {
    const response = await this.authorizedFetch(this.contactsUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/atom+xml; charset=UTF-8',
        Accept: 'application/atom+xml',
      },
      body: buildContactEntryXml(fields),
    });
    return parseContactEntry(await response.text());
  }

  /**
   * Fetch the current entry, change only the managed fields, then PUT it to the
   * edit link from that fresh entry. This keeps Google's full XML and version.
   */
  async updateContact(fields: ContactFields, selfUrl: string, editUrl: string): Promise<GoogleContact> {
    const getUrl = selfUrl || editUrl;
    if (!getUrl) throw new GoogleApiError('This contact has no Google link to update.', 502);

    const currentResponse = await this.authorizedFetch(getUrl, {
      method: 'GET',
      headers: { Accept: 'application/atom+xml' },
    });
    const existingXml = await currentResponse.text();
    const current = parseContactEntry(existingXml);
    const body = buildUpdatedContactXml(existingXml, fields);

    const putResponse = await this.authorizedFetch(current.editUrl || editUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/atom+xml; charset=UTF-8',
        Accept: 'application/atom+xml',
      },
      body,
    });
    const responseText = await putResponse.text();
    if (responseText.trim()) return parseContactEntry(responseText);

    return {
      ...current,
      firstName: fields.first_name,
      lastName: fields.last_name,
      email: fields.email,
      department: fields.department,
    };
  }

  /**
   * Delete the contact. If the edit link is stale (409/412), load the current
   * entry from selfUrl and delete it with the fresh edit link.
   */
  async deleteContact(editUrl: string, selfUrl: string): Promise<void> {
    if (!editUrl) throw new GoogleApiError('This contact has no Google edit link to delete.', 502);
    try {
      const response = await this.authorizedFetch(editUrl, { method: 'DELETE' });
      await response.body?.cancel().catch(() => undefined);
      return;
    } catch (error) {
      if (!(error instanceof GoogleApiError) || (error.status !== 409 && error.status !== 412)) throw error;
      if (!selfUrl) throw error;
    }

    const currentResponse = await this.authorizedFetch(selfUrl, {
      method: 'GET',
      headers: { Accept: 'application/atom+xml' },
    });
    const current = parseContactEntry(await currentResponse.text());
    const retryResponse = await this.authorizedFetch(current.editUrl, { method: 'DELETE' });
    await retryResponse.body?.cancel().catch(() => undefined);
  }
}
