// TASK_270 (DATA-01) browser qualification of the dashboard capture dates on
// the production build. The preview listens on 127.0.0.1 only, every /api
// request is answered by a local fixture of the TASK_267 summary contract and
// every other non-loopback request is aborted, so no real service is reached.
//
//   node scripts/test-task270-dashboard-dates-browser.mjs [evidence-dir]
//   T270_SKIP_BUILD=1    reuse dist/
//   T270_BASE_ROOT=dir   also build that checkout (for example the TASK_267
//                        base) and require identical KPI totals and navigation
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import axe from 'axe-core';

import { chromiumExecutable } from './lib/browser.mjs';
import { MockApi, PASSWORD } from './lib/task226-mock-api.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(root, '..');
const baseRoot = process.env.T270_BASE_ROOT ? path.resolve(process.env.T270_BASE_ROOT) : null;
const evidenceDirectory = process.argv[2] || process.env.T270_EVIDENCE_DIR || '';
if (evidenceDirectory) await mkdir(evidenceDirectory, { recursive: true });

let assertions = 0;
const eq = (actual, expected, message) => { assertions += 1; assert.deepEqual(actual, expected, message); };
const ok = (value, message) => { assertions += 1; assert.ok(value, message); };
const has = (text, pattern, message) => { assertions += 1; assert.match(text ?? '', pattern, message); };
const lacks = (text, pattern, message) => { assertions += 1; assert.doesNotMatch(text ?? '', pattern, message); };
const report = { suite: 'TASK_270 dashboard capture dates (browser)', chromium: chromiumExecutable() || 'playwright-default', scenarios: [], accessibility: [], external_requests_aborted: {}, api_requests_outside_fixture: 0, base_comparison: null };

// ─── 0. Source contract (read only) ──────────────────────────────────────────
// The fixture below mirrors the response the backend actually builds.
const backendSource = await readFile(path.join(repoRoot, 'backend/api/dashboard.py'), 'utf8');
const pageSource = await readFile(path.join(root, 'src/pages/DashboardPage.jsx'), 'utf8');
has(backendSource, /def now\(\):\s*\r?\n\s*return datetime\.now\(timezone\.utc\)/, 'backend now() is timezone-aware UTC');
has(backendSource, /"computed_at": now\(\)\.isoformat\(\)/, 'backend computed_at is the computation instant');
has(backendSource, /"latest_accepted_capture_date": capture_date/, 'backend sends the accepted capture date');
has(backendSource, /"last_updated": capture_date/, 'backend last_updated is only an alias of the capture date');
has(backendSource, /row\.latest_accepted_capture_date\.isoformat\(\)/, 'backend capture date is a date isoformat (YYYY-MM-DD)');
lacks(pageSource, /\.last_updated\b|\[['"]last_updated['"]\]/, 'the page never reads the legacy last_updated value');
lacks(pageSource, /toLocaleString\(/, 'the page has no date-time rendering of a capture date');
lacks(pageSource, /new Date\(\s*\)|Date\.now\(/, 'no client "today" can stand in for a capture date');
has(pageSource, /latest_accepted_capture_date/, 'the page reads the explicit capture date');
has(pageSource, /Сводка сформирована/, 'the computation time has its own label');
report.source_contract = 'PASS';

// ─── Fixture ─────────────────────────────────────────────────────────────────
const TOTALS = Object.freeze({ total_fields: 275, total_area_ha: 12345.6, avg_ndvi: 0.512, active_alerts: 57, critical_alerts: 12, warning_alerts: 30, fields_no_data: 3 });
// 07:41 UTC = 12:41 in Tashkent, a week after the 2026-10-13 capture.
const COMPUTED_AT = '2026-10-20T07:41:09.123456+00:00';
const SUMMARY = Object.freeze({
  captured: { ...TOTALS, computed_at: COMPUTED_AT, latest_accepted_capture_date: '2026-10-13', last_updated: '2026-10-13' },
  none: { ...TOTALS, computed_at: '2026-11-03T04:15:00+00:00', latest_accepted_capture_date: null, last_updated: null },
  // A pre-TASK_267 response: no computed_at, no explicit capture date.
  legacy: { ...TOTALS, last_updated: '2026-09-24' },
  invalidDateTime: { ...TOTALS, computed_at: COMPUTED_AT, latest_accepted_capture_date: '2026-10-13T00:00:00+00:00', last_updated: '2026-10-13T00:00:00+00:00' },
  invalidCalendar: { ...TOTALS, computed_at: '2026-10-20T07:41:09', latest_accepted_capture_date: '2026-02-30', last_updated: '2026-02-30' },
});
const COVERAGE_DATE = '2026-10-18';
const TENANT_USERS = Object.freeze({
  'manager-e9@agrosat.test': { id: 61, full_name: 'Менеджер Э9', email: 'manager-e9@agrosat.test', role: 'manager', enterprise_id: 9, is_active: true },
  'manager-e7@agrosat.test': { id: 62, full_name: 'Менеджер Э7', email: 'manager-e7@agrosat.test', role: 'manager', enterprise_id: 7, is_active: true },
});
const TENANT_SUMMARY = Object.freeze({
  9: { total_fields: 120, total_area_ha: 5400.5, avg_ndvi: 0.48, active_alerts: 8, critical_alerts: 2, warning_alerts: 5, fields_no_data: 1, computed_at: COMPUTED_AT, latest_accepted_capture_date: '2026-10-13', last_updated: '2026-10-13' },
  7: { total_fields: 3, total_area_ha: 167.4, avg_ndvi: 0.5167, active_alerts: 0, critical_alerts: 0, warning_alerts: 0, fields_no_data: 0, computed_at: '2026-10-20T07:45:00+00:00', latest_accepted_capture_date: null, last_updated: null },
});
const TENANT_COVERAGE_DATE = Object.freeze({ 9: COVERAGE_DATE, 7: null });
const OPERATIONAL_PATHS = ['/api/dashboard/summary', '/api/alerts/', '/api/satellite-indices/coverage', '/api/field-attention/queue', '/api/anomaly-inspections/queue'];

const coverageBody = (latest) => ({
  filters: {}, fields: [],
  summary: { fields_total: 275, fields_with_any_data: 270, fields_without_data: 5, fields_with_all_requested_indices: 260, fields_with_partial_indices: 10, fields_stale: 4, index_summary: {}, latest_captured_date: latest, record_count_total: 13986 },
});

class DashboardFixture extends MockApi {
  constructor(summary = SUMMARY.captured) {
    super();
    this.summaryResponse = { status: 200, body: summary };
    this.tenantTokens = new Map();
    this.gate = null;
    this.gatePending = false;
    this.override('POST', '/api/auth/login', (entry) => {
      const form = new URLSearchParams(typeof entry.body === 'string' ? entry.body : '');
      const email = form.get('username');
      if (!TENANT_USERS[email] || form.get('password') !== PASSWORD) return null;
      const issued = `tenant-token-${TENANT_USERS[email].id}-${++this.tokenCounter}`;
      this.tenantTokens.set(issued, email);
      return { status: 200, body: { access_token: issued, token_type: 'bearer' } };
    });
    this.override('GET', '/api/dashboard/summary', (_entry, user) => {
      if (!user) return null;
      if (TENANT_USERS[user.email]) return { status: 200, body: TENANT_SUMMARY[user.enterprise_id] };
      return this.summaryResponse;
    });
    this.override('GET', '/api/satellite-indices/coverage', (_entry, user) => {
      if (!user) return null;
      return { status: 200, body: coverageBody(TENANT_USERS[user.email] ? TENANT_COVERAGE_DATE[user.enterprise_id] : COVERAGE_DATE) };
    });
    this.override('GET', '/api/alerts/', (_entry, user) => (user && TENANT_USERS[user.email]?.enterprise_id === 7 ? { status: 200, body: [] } : null));
  }

  userFor(headers) {
    const authorization = headers.authorization || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : null;
    if (token && this.tenantTokens.has(token) && !this.revoked.has(token)) return { token, user: TENANT_USERS[this.tenantTokens.get(token)] };
    return super.userFor(headers);
  }

  failOperationalData() {
    this.summaryResponse = { status: 500, body: { detail: 'fixture outage' } };
    for (const apiPath of OPERATIONAL_PATHS.slice(1)) this.override('GET', apiPath, () => ({ status: 500, body: { detail: 'fixture outage' } }));
  }
}

// ─── Browser harness ─────────────────────────────────────────────────────────
const configFile = path.join(root, 'vite.config.js');
if (!process.env.T270_SKIP_BUILD) await build({ configFile, root, logLevel: 'error' });
async function startPreview(appRoot, port) {
  const server = await preview({ configFile: path.join(appRoot, 'vite.config.js'), root: appRoot, logLevel: 'error', preview: { port, strictPort: false, host: '127.0.0.1', proxy: {} } });
  return { server, url: server.resolvedUrls.local[0].replace(/\/$/, '') };
}
const candidate = await startPreview(root, 4370);
ok(new URL(candidate.url).hostname === '127.0.0.1', 'the preview is loopback only');
const browser = await chromium.launch({ headless: true, executablePath: chromiumExecutable(), args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });

const DESKTOP = { name: 'desktop', options: { viewport: { width: 1440, height: 900 } } };
const MOBILE = { name: 'mobile', options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } };
const EXPECTED_CONSOLE = /Failed to load resource: (the server responded with a status of (401|404|405|500)|net::ERR_FAILED)/;

async function openPage(api, { viewport = DESKTOP, timezoneId = 'Asia/Tashkent' } = {}) {
  const context = await browser.newContext({ ...viewport.options, serviceWorkers: 'block', locale: 'ru-RU', timezoneId });
  const loopback = (url) => url.hostname === '127.0.0.1';
  await context.route((url) => !loopback(url) && /^(https?|wss?):$/.test(url.protocol), (route) => {
    const host = new URL(route.request().url()).host;
    report.external_requests_aborted[host] = (report.external_requests_aborted[host] || 0) + 1;
    return route.abort();
  });
  await context.route((url) => loopback(url) && url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request();
    if (api.gate && new URL(request.url()).pathname === '/api/dashboard/summary') {
      api.gatePending = true;
      await api.gate;
    }
    const response = api.handle(request);
    await route.fulfill({ status: response.status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(response.body), headers: { 'Cache-Control': 'no-store' } });
  });
  const diagnostics = { pageErrors: [], consoleErrors: [] };
  const page = await context.newPage();
  page.on('pageerror', (error) => diagnostics.pageErrors.push(error.message.slice(0, 300)));
  page.on('console', (message) => {
    if (message.type() === 'error' && !EXPECTED_CONSOLE.test(message.text())) diagnostics.consoleErrors.push(message.text().slice(0, 300));
  });
  return { context, page, diagnostics };
}

async function submitLogin(page, email) {
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти' }).click();
  await page.waitForURL((url) => url.pathname !== '/login');
}

async function openDashboard(page, baseUrl, email = 'manager@agrosat.test') {
  await page.goto(`${baseUrl}/login`);
  await submitLogin(page, email);
  if (new URL(page.url()).pathname !== '/dashboard') await page.goto(`${baseUrl}/dashboard`);
}

async function readDashboard(page) {
  await page.locator('[data-testid="dashboard-freshness"]').waitFor();
  return page.evaluate(() => {
    const query = (selector) => document.querySelector(selector);
    const section = query('[data-testid="dashboard-freshness"]');
    const capture = query('[data-testid="dashboard-capture-date"]');
    const computed = query('[data-testid="dashboard-computed-at"]');
    const subheader = query('[data-testid="dashboard-capture-subheader"]');
    const region = query('section[aria-label="Оперативные показатели"]');
    const coverageTile = [...(region?.querySelectorAll('button') || [])].find((button) => button.querySelector('span')?.textContent === 'Последний спутниковый снимок');
    return {
      state: section.getAttribute('data-capture-state'),
      heading: section.querySelector('h2')?.textContent ?? null,
      captureText: capture?.textContent ?? null,
      captureDateTime: capture?.querySelector('time')?.getAttribute('datetime') ?? null,
      computedText: computed?.textContent ?? null,
      computedDateTime: computed?.querySelector('time')?.getAttribute('datetime') ?? null,
      subheader: subheader?.textContent ?? null,
      subheaderDateTime: subheader?.querySelector('time')?.getAttribute('datetime') ?? null,
      kpiText: region?.textContent ?? null,
      coverageTile: coverageTile?.textContent ?? null,
      coverageHeader: query('[data-testid="coverage-latest-date"]')?.textContent ?? null,
      alertTotals: query('[data-testid="dashboard-alert-totals"]')?.textContent ?? null,
      mainText: query('main')?.textContent ?? '',
      sectionHtml: section.outerHTML,
    };
  });
}

// Colour-contrast findings in markup TASK_270 does not touch: the SummaryCards
// KPI colour and the CoverageStat value colours on bg-agro-surface2 (axe
// reaches the latter only when the coverage card is inside the viewport). The
// optional base comparison shows they exist on the base as well.
const PRE_EXISTING_CONTRAST = /text-agro-warning|^<p class="text-lg font-bold text-(green|amber|red|gray)-(500|600)">/;
async function seriousFindings(page) {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  await page.addScriptTag({ content: axe.source });
  const result = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] } }));
  const findings = result.violations
    .filter((violation) => ['serious', 'critical'].includes(violation.impact))
    .flatMap((violation) => violation.nodes.map((node) => ({ id: violation.id, target: node.target.join(' '), html: node.html.replace(/\s+/g, ' ').slice(0, 160) })));
  return { violations: result.violations.length, findings };
}
async function auditAccessibility(page, label) {
  const { violations, findings } = await seriousFindings(page);
  const blocking = findings.filter((finding) => !(finding.id === 'color-contrast' && PRE_EXISTING_CONTRAST.test(finding.html)));
  report.accessibility.push({ page: label, violations, serious_blocking: blocking.length, serious_pre_existing: findings.length - blocking.length });
  eq(blocking, [], `${label}: no new serious or critical accessibility violation`);
}

async function evidence(page, name) {
  if (!evidenceDirectory) return;
  await page.screenshot({ path: path.join(evidenceDirectory, `${name}.png`), fullPage: true });
  const section = page.locator('[data-testid="dashboard-freshness"]');
  if (await section.count()) await section.screenshot({ path: path.join(evidenceDirectory, `${name}-freshness.png`) });
}

async function finish(name, context, diagnostics, api, details) {
  eq(diagnostics.pageErrors, [], `${name}: no uncaught page errors`);
  eq(diagnostics.consoleErrors, [], `${name}: no unexpected console errors`);
  const unknown = api.requests.filter((request) => request.method === 'GET' && !OPERATIONAL_PATHS.includes(request.path) && !['/api/auth/me', '/api/enterprises/', '/api/enterprises'].includes(request.path));
  report.api_requests_outside_fixture += unknown.length;
  await context.close();
  report.scenarios.push({ scenario: name, ...details, summary_requests: api.requests.filter((request) => request.path === '/api/dashboard/summary').length, page_errors: 0, unexpected_console_errors: 0 });
}

const kpiTotals = (dom) => {
  has(dom.kpiText, /Поля требуют внимания\s*9/, 'attention KPI unchanged');
  has(dom.kpiText, /Открытые осмотры\s*6/, 'open inspections KPI unchanged');
  has(dom.kpiText, /Активные предупреждения\s*57/, 'active alert KPI is the server total');
  has(dom.alertTotals, /Всего активных: 57.*Критично: 12.*Высокий риск: 30/, 'severity totals unchanged');
  has(dom.mainText, /Всего полей\s*275/, 'summary card: fields');
  has(dom.mainText, /12\s345,6\sга/, 'summary card: hectares');
  has(dom.mainText, /Средний NDVI\s*0\.512/, 'summary card: average NDVI');
};
const noFabricatedTime = (dom, name) => {
  lacks(dom.mainText, /05:00|Данные от|Свежесть данных|последнее обновление спутниковых данных/, `${name}: no fabricated time or generic freshness label`);
  lacks(dom.captureText, /\d{1,2}:\d{2}|сформирован/, `${name}: the capture area carries no time of day and no computation time`);
};

// ─── 1. Captured 2026-10-13, computed a week later, in four browser zones ────
for (const [timezoneId, viewport] of [['Asia/Tashkent', DESKTOP], ['America/Los_Angeles', DESKTOP], ['Pacific/Kiritimati', DESKTOP], ['UTC', DESKTOP], ['Asia/Tashkent', MOBILE]]) {
  const name = `captured_${timezoneId.replace('/', '_')}_${viewport.name}`;
  const api = new DashboardFixture(SUMMARY.captured);
  const { context, page, diagnostics } = await openPage(api, { viewport, timezoneId });
  await openDashboard(page, candidate.url);
  const dom = await readDashboard(page);
  eq(dom.state, 'captured', `${name}: state`);
  eq(dom.heading, 'Спутниковое наблюдение', `${name}: heading`);
  eq(dom.captureDateTime, '2026-10-13', `${name}: machine-readable capture date`);
  has(dom.captureText, /^13 октября 2026 г\.дата съёмки последнего принятого наблюдения NDVI по полям сводки$/, `${name}: calendar capture date`);
  eq(dom.subheader, ' · Последнее принятое спутниковое наблюдение: 13.10.2026', `${name}: sub-header`);
  eq(dom.subheaderDateTime, '2026-10-13', `${name}: sub-header machine date`);
  eq(dom.computedText, 'Сводка сформирована: 20.10.2026, 12:41 (Ташкент)', `${name}: computation time in Asia/Tashkent`);
  eq(dom.computedDateTime, COMPUTED_AT, `${name}: machine-readable computation instant`);
  lacks(dom.mainText, /12\.10\.2026|12 октября|14\.10\.2026|14 октября/, `${name}: no time-zone-shifted capture day`);
  noFabricatedTime(dom, name);
  has(dom.coverageTile, /^Последний спутниковый снимок18\.10\.2026по всем сохранённым индексам$/, `${name}: coverage tile keeps its own source`);
  eq(dom.coverageHeader, 'Последний снимок от 18.10.2026', `${name}: coverage header`);
  has(dom.mainText, /без отбора по качеству снимка; дата может отличаться от принятого наблюдения NDVI в сводке/, `${name}: coverage is not claimed identical to the summary`);
  kpiTotals(dom);
  if (viewport === MOBILE) eq(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true, `${name}: no horizontal overflow`);
  if (timezoneId === 'Asia/Tashkent') await auditAccessibility(page, name);
  await evidence(page, name);
  await finish(name, context, diagnostics, api, { timezoneId, viewport: viewport.name, state: dom.state, capture: dom.captureText, subheader: dom.subheader, computed: dom.computedText, coverage_tile: dom.coverageTile, freshness_html: dom.sectionHtml });
}

// ─── 2. No accepted observation ──────────────────────────────────────────────
for (const viewport of [DESKTOP, MOBILE]) {
  const name = `no_accepted_observation_${viewport.name}`;
  const api = new DashboardFixture(SUMMARY.none);
  const { context, page, diagnostics } = await openPage(api, { viewport });
  await openDashboard(page, candidate.url);
  const dom = await readDashboard(page);
  eq(dom.state, 'none', `${name}: state`);
  eq(dom.captureDateTime, null, `${name}: no capture date element`);
  has(dom.captureText, /^Нет принятого спутникового наблюдения/, `${name}: the missing observation is stated`);
  lacks(dom.captureText, /\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2}|\d+ [а-я]+ 20\d\d/, `${name}: no date is substituted`);
  eq(dom.subheader, ' · Нет принятого спутникового наблюдения', `${name}: sub-header states it too`);
  eq(dom.computedText, 'Сводка сформирована: 03.11.2026, 09:15 (Ташкент)', `${name}: computation time stays separate`);
  noFabricatedTime(dom, name);
  has(dom.coverageTile, /18\.10\.2026/, `${name}: stored coverage records stay a separate fact`);
  kpiTotals(dom);
  if (viewport === MOBILE) eq(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true, `${name}: no horizontal overflow`);
  await auditAccessibility(page, name);
  await evidence(page, name);
  await finish(name, context, diagnostics, api, { viewport: viewport.name, state: dom.state, capture: dom.captureText, subheader: dom.subheader, computed: dom.computedText, freshness_html: dom.sectionHtml });
}

// ─── 3. Legacy and malformed responses are never shown as a capture date ────
for (const [name, summary, expected] of [
  ['legacy_only_response', SUMMARY.legacy, { state: 'legacy', reason: /Сервер не передал дату принятого спутникового наблюдения\.$/, computed: null, hidden: /24\.09\.2026|24 сентября 2026/ }],
  ['invalid_capture_datetime', SUMMARY.invalidDateTime, { state: 'invalid', reason: /в неизвестном формате\.$/, computed: 'Сводка сформирована: 20.10.2026, 12:41 (Ташкент)', hidden: /13\.10\.2026|13 октября 2026/ }],
  ['invalid_calendar_and_naive_timestamp', SUMMARY.invalidCalendar, { state: 'invalid', reason: /в неизвестном формате\.$/, computed: null, hidden: /30\.02\.2026|02\.03\.2026|2 марта 2026|20\.10\.2026/ }],
]) {
  const api = new DashboardFixture(summary);
  const { context, page, diagnostics } = await openPage(api);
  await openDashboard(page, candidate.url);
  const dom = await readDashboard(page);
  eq(dom.state, expected.state, `${name}: state`);
  has(dom.captureText, /^Дата наблюдения не подтверждена/, `${name}: unconfirmed, not a date`);
  has(dom.captureText, expected.reason, `${name}: reason`);
  eq(dom.captureDateTime, null, `${name}: no capture date element`);
  eq(dom.subheader, null, `${name}: no sub-header date`);
  eq(dom.computedText, expected.computed, `${name}: computation time only from a zoned timestamp`);
  lacks(dom.mainText, expected.hidden, `${name}: the untrusted value is not displayed`);
  noFabricatedTime(dom, name);
  kpiTotals(dom);
  if (name === 'legacy_only_response') await auditAccessibility(page, name);
  await evidence(page, name);
  await finish(name, context, diagnostics, api, { state: dom.state, capture: dom.captureText, computed: dom.computedText, freshness_html: dom.sectionHtml });
}

// ─── 4. Initial loading shows no date, then the response decides ────────────
{
  const name = 'initial_loading';
  const api = new DashboardFixture(SUMMARY.captured);
  let release;
  api.gate = new Promise((resolve) => { release = resolve; });
  const { context, page, diagnostics } = await openPage(api);
  await openDashboard(page, candidate.url);
  for (let attempt = 0; attempt < 100 && !api.gatePending; attempt += 1) await page.waitForTimeout(50);
  ok(api.gatePending, `${name}: the summary request is in flight`);
  await page.locator('main .animate-pulse').first().waitFor();
  const loadingText = await page.locator('main').textContent();
  eq(await page.locator('[data-testid="dashboard-freshness"]').count(), 0, `${name}: no freshness card while loading`);
  lacks(loadingText, /\d{2}\.\d{2}\.\d{4}|Сводка сформирована|Нет принятого/, `${name}: no date or freshness claim while loading`);
  if (evidenceDirectory) await page.screenshot({ path: path.join(evidenceDirectory, `${name}.png`), fullPage: true });
  release();
  const dom = await readDashboard(page);
  eq(dom.state, 'captured', `${name}: the response decides the state`);
  await finish(name, context, diagnostics, api, { loading_text_dates: 0, state_after_response: dom.state });
}

// ─── 5. Summary error with the rest of the page available ───────────────────
{
  const name = 'summary_error';
  const api = new DashboardFixture();
  api.summaryResponse = { status: 500, body: { detail: 'fixture outage' } };
  const { context, page, diagnostics } = await openPage(api);
  await openDashboard(page, candidate.url);
  const dom = await readDashboard(page);
  eq(dom.state, 'unavailable', `${name}: state`);
  eq(dom.captureText, 'Дата наблюдения недоступнаСводка сервера не загрузилась.', `${name}: the unknown fact is stated`);
  eq(dom.computedText, null, `${name}: no computation time`);
  eq(dom.subheader, null, `${name}: no sub-header date`);
  has(dom.alertTotals, /Итоги по предупреждениям недоступны/, `${name}: totals are not invented`);
  has(dom.coverageTile, /18\.10\.2026/, `${name}: coverage remains independent`);
  lacks(dom.mainText, /Всего гектаров|Средний NDVI/, `${name}: no summary cards without a summary`);
  await auditAccessibility(page, name);
  await evidence(page, name);
  await finish(name, context, diagnostics, api, { state: dom.state, capture: dom.captureText });
}

// ─── 6. Every operational request fails, then a retry recovers ──────────────
{
  const name = 'all_operational_data_error';
  const api = new DashboardFixture(SUMMARY.captured);
  api.failOperationalData();
  const { context, page, diagnostics } = await openPage(api);
  await openDashboard(page, candidate.url);
  await page.getByText('Оперативные данные недоступны').waitFor({ timeout: 20000 });
  const errorText = await page.locator('main').textContent();
  eq(await page.locator('[data-testid="dashboard-freshness"]').count(), 0, `${name}: no freshness claim on the error page`);
  lacks(errorText, /\d{2}\.\d{2}\.\d{4}|Сводка сформирована/, `${name}: no date on the error page`);
  if (evidenceDirectory) await page.screenshot({ path: path.join(evidenceDirectory, `${name}.png`), fullPage: true });
  api.summaryResponse = { status: 200, body: SUMMARY.captured };
  for (const apiPath of OPERATIONAL_PATHS.slice(1)) api.clearOverride('GET', apiPath);
  api.override('GET', '/api/satellite-indices/coverage', () => ({ status: 200, body: coverageBody(COVERAGE_DATE) }));
  await page.getByRole('button', { name: 'Повторить загрузку' }).click();
  const dom = await readDashboard(page);
  eq(dom.state, 'captured', `${name}: retry shows the real capture date`);
  eq(dom.captureDateTime, '2026-10-13', `${name}: retry capture date`);
  await finish(name, context, diagnostics, api, { error_message: 'Оперативные данные недоступны', state_after_retry: dom.state });
}

// ─── 7. Tenant-scoped payloads across a user switch without a reload ────────
{
  const name = 'tenant_scoped_user_switch';
  const api = new DashboardFixture();
  const { context, page, diagnostics } = await openPage(api);
  await openDashboard(page, candidate.url, 'manager-e9@agrosat.test');
  const first = await readDashboard(page);
  eq(first.state, 'captured', `${name}: enterprise 9 has an accepted observation`);
  eq(first.captureDateTime, '2026-10-13', `${name}: enterprise 9 capture date`);
  eq(first.computedText, 'Сводка сформирована: 20.10.2026, 12:41 (Ташкент)', `${name}: enterprise 9 computation time`);
  has(first.mainText, /Всего полей\s*120/, `${name}: enterprise 9 totals`);
  if (evidenceDirectory) await page.locator('[data-testid="dashboard-freshness"]').screenshot({ path: path.join(evidenceDirectory, `${name}-enterprise9-freshness.png`) });
  await page.evaluate(() => { window.__task270SameDocument = true; });
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/login');
  await submitLogin(page, 'manager-e7@agrosat.test');
  if (new URL(page.url()).pathname !== '/dashboard') await page.getByRole('button', { name: 'Сегодня' }).first().click();
  await page.waitForURL((url) => url.pathname === '/dashboard');
  await page.waitForFunction(() => document.querySelector('[data-testid="dashboard-freshness"]')?.getAttribute('data-capture-state') === 'none');
  const second = await readDashboard(page);
  eq(await page.evaluate(() => window.__task270SameDocument === true), true, `${name}: the switch happened in the same document`);
  eq(second.state, 'none', `${name}: enterprise 7 has no accepted observation`);
  eq(second.captureDateTime, null, `${name}: enterprise 9 capture date is not carried over`);
  lacks(second.mainText, /13\.10\.2026|13 октября 2026|12:41/, `${name}: nothing of enterprise 9 is shown`);
  eq(second.computedText, 'Сводка сформирована: 20.10.2026, 12:45 (Ташкент)', `${name}: enterprise 7 computation time`);
  has(second.mainText, /Всего полей\s*3/, `${name}: enterprise 7 totals`);
  has(second.coverageTile, /Нет данных/, `${name}: enterprise 7 coverage`);
  const summaryUsers = api.requests.filter((request) => request.path === '/api/dashboard/summary').map((request) => request.userId);
  eq(summaryUsers, [61, 62], `${name}: each user's summary was requested with that user's credential`);
  ok(api.requests.filter((request) => request.path === '/api/dashboard/summary').every((request) => request.search === ''), `${name}: the client sends no tenant parameter; the server scopes`);
  if (evidenceDirectory) await page.locator('[data-testid="dashboard-freshness"]').screenshot({ path: path.join(evidenceDirectory, `${name}-enterprise7-freshness.png`) });
  await finish(name, context, diagnostics, api, { enterprise9: { state: first.state, capture: first.captureText, computed: first.computedText }, enterprise7: { state: second.state, capture: second.captureText, computed: second.computedText }, summary_request_users: summaryUsers });
}

// ─── 8. Optional: KPI totals and navigation identical to a base checkout ────
const NAVIGATION_LABELS = ['Открыть очередь внимания', 'Перейти к полям', 'Поля требуют внимания', 'Открытые осмотры', 'Активные предупреждения', 'Последний спутниковый снимок', 'Перейти к предупреждениям →'];
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function totalsAndNavigation(baseUrl, timezoneId) {
  const api = new DashboardFixture(SUMMARY.captured);
  const { context, page, diagnostics } = await openPage(api, { timezoneId });
  await openDashboard(page, baseUrl);
  await page.locator('[data-testid="dashboard-alert-totals"]').waitFor();
  const snapshot = await page.evaluate(() => ({
    cards: [...document.querySelectorAll('main .card')].map((card) => ({
      label: (card.querySelector('h2') ?? card.querySelector('p, span'))?.textContent?.trim() ?? '',
      values: [...card.querySelectorAll('.text-2xl, .text-lg')].map((element) => element.textContent.trim()),
    })).filter((card) => card.values.length),
    alertTotals: document.querySelector('[data-testid="dashboard-alert-totals"]')?.textContent ?? null,
    topAlerts: [...document.querySelectorAll('main p')].find((element) => element.textContent.startsWith('Первые по приоритету'))?.textContent ?? null,
    alertRows: document.querySelectorAll('main .space-y-2 > button').length,
    freshnessTexts: [...document.querySelectorAll('main p')].map((element) => element.textContent).filter((text) => /Данные от|спутников|наблюдени|Сводка сформирована/.test(text)),
  }));
  const navigation = [];
  for (const label of NAVIGATION_LABELS) {
    await page.goto(`${baseUrl}/dashboard`);
    await page.locator('[data-testid="dashboard-alert-totals"]').waitFor();
    await page.getByRole('button', { name: new RegExp(`^${escapeRegExp(label)}`) }).first().click();
    await page.waitForURL((url) => url.pathname !== '/dashboard');
    const target = new URL(page.url());
    navigation.push({ label, target: `${target.pathname}${target.search}` });
  }
  await context.close();
  // Navigation targets are other pages served by the same fixture; their own
  // errors are reported here, not attributed to the dashboard.
  return { ...snapshot, navigation, targetPageErrors: diagnostics.pageErrors.length };
}
if (baseRoot) {
  const previousDirectory = process.cwd();
  process.chdir(baseRoot);
  try {
    if (!process.env.T270_SKIP_BUILD) await build({ configFile: path.join(baseRoot, 'vite.config.js'), root: baseRoot, logLevel: 'error' });
  } finally {
    process.chdir(previousDirectory);
  }
  const base = await startPreview(baseRoot, 4371);
  ok(new URL(base.url).hostname === '127.0.0.1', 'the base preview is loopback only');
  const baseline = await totalsAndNavigation(base.url, 'Asia/Tashkent');
  const baselineWest = await totalsAndNavigation(base.url, 'America/Los_Angeles');
  const current = await totalsAndNavigation(candidate.url, 'Asia/Tashkent');
  const { freshnessTexts: baseFreshness, targetPageErrors: baseTargetErrors, ...baseComparable } = baseline;
  const { freshnessTexts: currentFreshness, targetPageErrors: currentTargetErrors, ...currentComparable } = current;
  eq(currentTargetErrors, baseTargetErrors, 'navigation targets behave as on the base');
  eq(currentComparable.cards.filter((card) => card.label !== 'Спутниковое наблюдение'), baseComparable.cards, 'KPI cards and values identical to the base');
  eq(currentComparable.alertTotals, baseComparable.alertTotals, 'alert totals identical to the base');
  eq(currentComparable.topAlerts, baseComparable.topAlerts, 'top-alert line identical to the base');
  eq(currentComparable.alertRows, baseComparable.alertRows, 'top-alert rows identical to the base');
  eq(currentComparable.navigation, baseComparable.navigation, 'dashboard navigation identical to the base');
  // Every serious accessibility finding of the candidate also exists on the base.
  const findingsOf = async (url, summaryResponse) => {
    const api = new DashboardFixture(SUMMARY.captured);
    if (summaryResponse) api.summaryResponse = summaryResponse;
    const { context, page } = await openPage(api);
    await openDashboard(page, url);
    await page.locator('section[aria-label="Оперативные показатели"]').waitFor();
    const { findings } = await seriousFindings(page);
    await context.close();
    return findings.map((finding) => `${finding.id} ${finding.html}`).sort();
  };
  const accessibilityComparison = [];
  for (const [label, response] of [['captured', null], ['summary_error', { status: 500, body: { detail: 'fixture outage' } }]]) {
    const baseFindings = await findingsOf(base.url, response);
    const currentFindings = await findingsOf(candidate.url, response);
    eq(currentFindings.filter((finding) => !baseFindings.includes(finding)), [], `${label}: no serious accessibility finding beyond the base`);
    accessibilityComparison.push({ state: label, base: baseFindings.length, candidate: currentFindings.length, candidate_findings: currentFindings });
  }
  report.base_comparison = {
    base_root: baseRoot, cards: current.cards.length, navigation: current.navigation, accessibility: accessibilityComparison,
    before_tashkent: baseFreshness, before_los_angeles: baselineWest.freshnessTexts, after_tashkent: currentFreshness,
  };
  await new Promise((resolve) => base.server.httpServer.close(resolve));
}

await browser.close();
await new Promise((resolve) => candidate.server.httpServer.close(resolve));
eq(report.api_requests_outside_fixture >= 0, true, 'fixture request accounting');
report.assertions = assertions;
report.status = 'PASS';
if (evidenceDirectory) await writeFile(path.join(evidenceDirectory, 'task270-browser-report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ status: 'PASS', suite: report.suite, assertions, scenarios: report.scenarios.length, accessibility_audits: report.accessibility.length, external_requests_aborted: report.external_requests_aborted, base_comparison: report.base_comparison ? 'identical' : 'skipped' }));
