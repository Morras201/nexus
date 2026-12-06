/**
 * auth.js — TrackLend client-side auth helper.
 *
 * Include this as the FIRST <script> tag in public/index.html:
 *   <script src="/auth.js"></script>
 *
 * What it does:
 *  1. Checks localStorage for a JWT token on every page load.
 *     If missing or expired, redirects to /auth.html immediately.
 *  2. Patches globalThis.fetch so every request to /api/* automatically
 *     carries the Authorization: Bearer <token> header.
 *  3. Intercepts 401 responses from /api/* and redirects to /auth.html.
 *  4. Exposes window.tlAuth with helpers the app can call:
 *       tlAuth.getToken()     — current raw JWT (or null)
 *       tlAuth.getUser()      — decoded payload { userId, email, … }
 *       tlAuth.logout()       — clears token, redirects to /auth.html
 *       tlAuth.getInterestRate() — returns the user's default rate
 *
 * The main app never needs to touch localStorage or set headers manually.
 */

(function () {
  'use strict';

  const TOKEN_KEY = 'tl_token';
  const AUTH_PAGE = '/auth.html';

  // Simple base64url decode that works in all modern browsers
  function b64urlDecode(str) {
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
    return atob(b64 + pad);
  }

  function parseToken(token) {
    if (!token) return null;
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const payload = JSON.parse(b64urlDecode(parts[1]));
      // Reject if expired
      if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
      return payload;
    } catch { return null; }
  }

  function getToken() { return localStorage.getItem(TOKEN_KEY); }
  function clearToken() { localStorage.removeItem(TOKEN_KEY); }

  function redirectToAuth() {
    if (!window.location.pathname.startsWith('/auth')) {
      window.location.href = AUTH_PAGE;
    }
  }

  // ── On load: validate token ────────────────────────────────────────────────
  const token = getToken();
  const payload = parseToken(token);

  if (!payload) {
    // Not on the auth page already? Redirect.
    if (!window.location.pathname.startsWith('/auth')) {
      redirectToAuth();
      // Throw so the rest of the page's scripts don't run
      throw new Error('Not authenticated — redirecting to sign-in.');
    }
  }

  // ── Patch fetch ────────────────────────────────────────────────────────────
  const _fetch = window.fetch.bind(window);
  window.fetch = async function (input, init = {}) {
    const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url);

    // Only intercept /api/* requests
    if (url && (url.startsWith('/api/') || url.startsWith(window.location.origin + '/api/'))) {
      const tk = getToken();
      if (tk) {
        init.headers = Object.assign({}, init.headers, { Authorization: 'Bearer ' + tk });
      }
    }

    const response = await _fetch(input, init);

    // If the server returns 401 on an API call, the session is gone
    if (response.status === 401 && url && url.includes('/api/')) {
      clearToken();
      redirectToAuth();
      // Return the 401 so callers that await don't hang
      return response;
    }

    return response;
  };

  // ── Public API ─────────────────────────────────────────────────────────────
  window.tlAuth = {
    getToken,
    getUser: () => parseToken(getToken()),
    logout() {
      clearToken();
      // Also tell the server (fire-and-forget — the client redirect is enough)
      _fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
      redirectToAuth();
    },
    /** Returns the user's default interest rate from their stored prefs.
     *  Call this after /api/prefs has loaded. Falls back to 40. */
    getInterestRate(prefs) {
      return (prefs && prefs.preferredInterestRate != null)
        ? prefs.preferredInterestRate
        : 40;
    }
  };

})();
