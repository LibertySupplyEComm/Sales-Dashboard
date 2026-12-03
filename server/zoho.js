'use strict';
/**
 * Minimal Zoho Books API client: OAuth refresh-token flow, request throttling,
 * retry on rate limits, and pagination helpers.
 */
const config = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ZohoClient {
  constructor(opts = config.zoho) {
    this.opts = opts;
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.lastRequestAt = 0;
    this.queue = Promise.resolve();
    this.requestCount = 0;
  }

  async refreshAccessToken() {
    const params = new URLSearchParams({
      refresh_token: this.opts.refreshToken,
      client_id: this.opts.clientId,
      client_secret: this.opts.clientSecret,
      grant_type: 'refresh_token',
    });
    const res = await fetch(`${this.opts.accountsUrl}/oauth/v2/token?${params}`, { method: 'POST' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) {
      throw new Error(`Zoho token refresh failed: ${body.error || res.status}`);
    }
    this.accessToken = body.access_token;
    // Refresh a few minutes early.
    this.tokenExpiresAt = Date.now() + ((body.expires_in || 3600) - 300) * 1000;
  }

  async token() {
    if (!this.accessToken || Date.now() >= this.tokenExpiresAt) await this.refreshAccessToken();
    return this.accessToken;
  }

  /** Serialise requests so we never exceed the per-minute limit. */
  get(path, query = {}) {
    const run = () => this._get(path, query);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async _get(path, query, attempt = 0) {
    const wait = this.lastRequestAt + this.opts.minRequestIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();

    const qs = new URLSearchParams({ organization_id: this.opts.orgId, ...query });
    const url = `${this.opts.apiUrl}${path}?${qs}`;
    const res = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${await this.token()}` } });
    this.requestCount++;

    if (res.status === 401 && attempt < 2) {
      this.accessToken = null;
      return this._get(path, query, attempt + 1);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      const backoff = res.status === 429 ? 60000 : 5000 * (attempt + 1);
      console.warn(`[zoho] ${res.status} on ${path}; retrying in ${backoff / 1000}s`);
      await sleep(backoff);
      return this._get(path, query, attempt + 1);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || (body.code !== undefined && body.code !== 0)) {
      throw new Error(`Zoho GET ${path} failed (${res.status}): ${body.message || 'unknown error'}`);
    }
    return body;
  }

  /** Fetch every page of a list endpoint. `key` is the array property in the response. */
  async listAll(path, key, query = {}, onPage) {
    const out = [];
    for (let page = 1; ; page++) {
      const body = await this.get(path, { ...query, page, per_page: 200 });
      const rows = body[key] || [];
      out.push(...rows);
      if (onPage) onPage(out.length);
      if (!body.page_context || !body.page_context.has_more_page) break;
    }
    return out;
  }
}

module.exports = { ZohoClient };
