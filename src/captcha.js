'use strict';

// Optional CAPTCHA solving for Discord's hCaptcha challenges.
// Enabled only when CAPTCHA_API_KEY is set. Supports 2captcha (default) and CapMonster Cloud.

const TWO_CAPTCHA_BASE = 'https://2captcha.com';
const CAPMONSTER_BASE = 'https://api.capmonster.cloud';
const DISCORD_PAGE_URL = 'https://discord.com';
const NOT_READY = 'CAPCHA_NOT_READY';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function solverError(provider, message) {
  return new Error(`CAPTCHA solver failed (${provider}): ${message}`);
}

async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(`HTTP ${res.status}${data ? `: ${JSON.stringify(data).slice(0, 200)}` : ''}`);
  return data;
}

async function getJson(url) {
  const res = await fetch(url, { method: 'GET' });
  const data = await readJson(res);
  if (!res.ok) throw new Error(`HTTP ${res.status}${data ? `: ${JSON.stringify(data).slice(0, 200)}` : ''}`);
  return data;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(`HTTP ${res.status}${data ? `: ${JSON.stringify(data).slice(0, 200)}` : ''}`);
  return data;
}

class TwoCaptchaSolver {
  constructor(apiKey, { timeoutMs, pollMs }) {
    this.name = '2captcha';
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.pollMs = pollMs;
  }

  async solve(captcha, userAgent) {
    const sitekey = captcha?.captcha_sitekey;
    if (!sitekey) throw solverError(this.name, 'Discord did not provide a captcha sitekey.');

    const params = new URLSearchParams({
      key: this.apiKey,
      method: 'hcaptcha',
      sitekey,
      pageurl: DISCORD_PAGE_URL,
      useragent: userAgent || '',
      json: '1',
      invisible: '1',
    });
    if (captcha.captcha_rqdata) params.set('data', captcha.captcha_rqdata);

    let created;
    try {
      created = await postForm(`${TWO_CAPTCHA_BASE}/in.php`, params);
    } catch (err) {
      throw solverError(this.name, `could not create a task (${err.message})`);
    }
    if (!created || created.status !== 1 || !created.request) {
      throw solverError(this.name, created?.request || 'could not create a task');
    }

    const taskId = created.request;
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      await sleep(this.pollMs);
      const query = new URLSearchParams({ key: this.apiKey, action: 'get', id: taskId, json: '1' });
      let result;
      try {
        result = await getJson(`${TWO_CAPTCHA_BASE}/res.php?${query}`);
      } catch (err) {
        throw solverError(this.name, `could not fetch the result (${err.message})`);
      }
      if (result?.status === 1 && result.request) return result.request;
      if (result?.request && result.request !== NOT_READY) {
        throw solverError(this.name, result.request);
      }
    }
    throw solverError(this.name, `timed out after ${Math.round(this.timeoutMs / 1000)}s`);
  }
}

class CapMonsterSolver {
  constructor(apiKey, { timeoutMs, pollMs }) {
    this.name = 'capmonster';
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.pollMs = pollMs;
  }

  async solve(captcha, userAgent) {
    const sitekey = captcha?.captcha_sitekey;
    if (!sitekey) throw solverError(this.name, 'Discord did not provide a captcha sitekey.');

    const task = {
      type: 'HCaptchaTaskProxyless',
      websiteURL: DISCORD_PAGE_URL,
      websiteKey: sitekey,
    };
    if (userAgent) task.userAgent = userAgent;
    if (captcha.captcha_rqdata) task.data = captcha.captcha_rqdata;

    let created;
    try {
      created = await postJson(`${CAPMONSTER_BASE}/createTask`, { clientKey: this.apiKey, task });
    } catch (err) {
      throw solverError(this.name, `could not create a task (${err.message})`);
    }
    if (created?.errorId) {
      throw solverError(this.name, created.errorDescription || created.errorCode || 'could not create a task');
    }
    if (!created?.taskId) throw solverError(this.name, 'no task id returned');

    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      await sleep(this.pollMs);
      let result;
      try {
        result = await postJson(`${CAPMONSTER_BASE}/getTaskResult`, { clientKey: this.apiKey, taskId: created.taskId });
      } catch (err) {
        throw solverError(this.name, `could not fetch the result (${err.message})`);
      }
      if (result?.errorId) {
        throw solverError(this.name, result.errorDescription || result.errorCode || 'task failed');
      }
      if (result?.status === 'ready') {
        const solution = result.solution || {};
        const token = solution.gRecaptchaResponse || solution.token || solution.respKey;
        if (token) return token;
        throw solverError(this.name, 'task finished without a token');
      }
    }
    throw solverError(this.name, `timed out after ${Math.round(this.timeoutMs / 1000)}s`);
  }
}

function createCaptchaSolver({ apiKey, provider = '2captcha', timeoutMs = 180_000, pollMs = 5_000 } = {}) {
  if (!apiKey) return null;

  const name = String(provider).trim().toLowerCase().replace(/\.(com|cloud)$/, '');
  let solver;
  if (name === '2captcha' || name === 'twocaptcha') {
    solver = new TwoCaptchaSolver(apiKey, { timeoutMs, pollMs });
  } else if (name === 'capmonster') {
    solver = new CapMonsterSolver(apiKey, { timeoutMs, pollMs });
  } else {
    throw new Error(`Unknown CAPTCHA_PROVIDER "${provider}". Use "2captcha" or "capmonster".`);
  }

  console.log(`[captcha] auto-solver enabled: ${solver.name} (timeout ${Math.round(timeoutMs / 1000)}s, poll ${Math.round(pollMs / 1000)}s).`);
  return (captcha, userAgent) => solver.solve(captcha, userAgent);
}

module.exports = { createCaptchaSolver };
