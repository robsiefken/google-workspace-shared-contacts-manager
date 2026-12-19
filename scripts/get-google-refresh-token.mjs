#!/usr/bin/env node
// One-time helper: get a Google OAuth refresh token for the Domain Shared Contacts API.
//
// 1. In Google Cloud Console, create an OAuth client ID of type "Web application".
// 2. Add this Authorized redirect URI: http://127.0.0.1:53682/
// 3. Run:
//      GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run oauth:refresh-token
// 4. Open the printed URL in a browser and sign in as a Google Workspace super admin.
//
// The refresh token is printed locally. It is never sent anywhere except Google's token endpoint.

import http from 'node:http';
import { randomBytes } from 'node:crypto';

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const PORT = Number(process.env.OAUTH_PORT || 53682);
const SCOPE = 'https://www.google.com/m8/feeds';
const REDIRECT_URI = `http://127.0.0.1:${PORT}/`;

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first.');
  console.error('Example (Git Bash):');
  console.error('  GOOGLE_CLIENT_ID="..." GOOGLE_CLIENT_SECRET="..." npm run oauth:refresh-token');
  console.error('Example (PowerShell):');
  console.error('  $env:GOOGLE_CLIENT_ID="..."; $env:GOOGLE_CLIENT_SECRET="..."; npm run oauth:refresh-token');
  process.exit(1);
}

if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) {
  console.error('OAUTH_PORT must be a port between 1024 and 65535.');
  process.exit(1);
}

const state = randomBytes(24).toString('hex');
const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
authUrl.searchParams.set('client_id', CLIENT_ID);
authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
authUrl.searchParams.set('response_type', 'code');
authUrl.searchParams.set('scope', SCOPE);
authUrl.searchParams.set('access_type', 'offline');
authUrl.searchParams.set('prompt', 'consent');
authUrl.searchParams.set('state', state);

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function sendPage(res, status, title, message) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f0e8;color:#17231e;font:16px/1.5 system-ui,sans-serif}.card{max-width:520px;margin:24px;padding:28px 30px;background:#fffdf8;border:1px solid #dcd6c8;border-radius:18px;box-shadow:0 22px 48px -28px rgba(23,35,30,.36)}h1{font:700 30px/1.1 Georgia,serif;margin:0 0 10px}p{margin:0;color:#5c6862}code{font-family:ui-monospace,Consolas,monospace;font-size:13px}</style></head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body>
</html>`);
}

let handled = false;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', REDIRECT_URI);
  if (url.pathname !== '/') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found.');
    return;
  }
  if (handled) {
    sendPage(res, 200, 'Already handled', 'This sign-in was already processed. You can close this window.');
    return;
  }

  const googleError = url.searchParams.get('error');
  if (googleError) {
    handled = true;
    sendPage(res, 400, 'Sign-in was cancelled', `Google returned: ${googleError}. Return to the terminal to try again.`);
    console.error(`Google returned an error: ${googleError}`);
    process.exitCode = 1;
    server.close();
    return;
  }

  if (url.searchParams.get('state') !== state) {
    sendPage(res, 400, 'Sign-in could not be verified', 'The state value does not match this request. Return to the terminal and run the helper again.');
    return;
  }

  const code = url.searchParams.get('code');
  if (!code) {
    sendPage(res, 400, 'No authorization code', 'This URL has no authorization code. Start again from the URL printed in the terminal.');
    return;
  }

  handled = true;

  try {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        grant_type: 'authorization_code',
      }).toString(),
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const detail = data.error_description || data.error || `HTTP ${response.status}`;
      throw new Error(String(detail));
    }

    if (!data.refresh_token) {
      sendPage(
        res,
        200,
        'No refresh token was returned',
        'Google did not send a refresh token. Remove the app at myaccount.google.com/permissions, then run this helper again. Check the terminal for details.',
      );
      console.error('Google did not return a refresh token.');
      console.error('Remove the app grant at https://myaccount.google.com/permissions and run this helper again.');
      process.exitCode = 1;
      return;
    }

    sendPage(
      res,
      200,
      'Refresh token created',
      'Return to the terminal to copy the refresh token. You can close this window.',
    );

    console.log('\nSuccess. Copy this value into GOOGLE_REFRESH_TOKEN:\n');
    console.log(data.refresh_token);
    console.log('\nGranted scopes:', data.scope || SCOPE);
    console.log('\nAdd this line to .dev.vars:');
    console.log(`  GOOGLE_REFRESH_TOKEN=${data.refresh_token}`);
    console.log('\nNever commit the refresh token.');
  } catch (error) {
    sendPage(
      res,
      500,
      'Token exchange failed',
      'Google did not accept the authorization code. Return to the terminal for the error, then try again.',
    );
    console.error(`Token exchange failed: ${error instanceof Error ? error.message : String(error)}`);
    console.error('Check that the redirect URI in Google Cloud exactly matches:', REDIRECT_URI);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Set OAUTH_PORT to a free port and update the redirect URI in Google Cloud to match.`);
  } else {
    console.error('Could not start the local sign-in server:', error.message);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('Google OAuth helper for Google Workspace Shared Contacts Manager');
  console.log('---------------------------------------');
  console.log(`Authorized redirect URI (must be saved on the Web application OAuth client):\n  ${REDIRECT_URI}\n`);
  console.log('Open this URL in a browser and sign in as a Google Workspace super admin:\n');
  console.log(authUrl.toString());
  console.log('\nWaiting for Google to redirect back. Press Ctrl+C to stop.');
});
