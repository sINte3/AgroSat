// TASK_271 browser qualification: the agronomy-plan approval control follows
// AGR-01 (TASK_268). Only an active agronomist of the plan's enterprise who
// did not create the plan gets an enabled "Согласовать"; everyone else keeps
// their other actions and sees why. The production build is served on
// loopback; /api is answered by a deterministic fixture that applies the
// TASK_268 approval rules, and every non-loopback request is answered locally
// without leaving the machine (and recorded).
//
//   node scripts/test-task271-approval-browser.mjs [evidence-directory]
//   TASK271_SKIP_BUILD=1 reuses dist/. TASK271_APP_ROOT qualifies another
//   checkout (for example the base) with the same flows;
//   TASK271_CONTINUE_ON_FAILURE reports every flow instead of stopping.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The preview proxy would inherit server.proxy (localhost:8000); point it at a
// closed loopback port as well as disabling it below.
process.env.VITE_DEV_API_TARGET = 'http://127.0.0.1:9';

const { chromium } = await import('playwright');
const { build, preview } = await import('vite');
const { default: axe } = await import('axe-core');
const { chromiumExecutable } = await import('./lib/browser.mjs');

const root = process.env.TASK271_APP_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const continueOnFailure = Boolean(process.env.TASK271_CONTINUE_ON_FAILURE);
const evidenceDirectory = process.argv[2] || process.env.TASK271_EVIDENCE_DIR || '';
const configFile = path.join(root, 'vite.config.js');
if (!process.env.TASK271_SKIP_BUILD) await build({ configFile, root, logLevel: 'error' });
const server = await preview({ configFile, root, logLevel: 'error', preview: { port: 4281, strictPort: false, host: '127.0.0.1', proxy: {} } });
const baseUrl = server.resolvedUrls.local[0].replace(/\/$/, '');
const origin = new URL(baseUrl).origin;
const browser = await chromium.launch({
  headless: true,
  executablePath: chromiumExecutable(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
});
if (evidenceDirectory) await mkdir(evidenceDirectory, { recursive: true });

const APPROVAL_RULE = 'План утверждает другой уполномоченный агроном предприятия, а не автор плана.';
const NO_APPROVER = 'Сейчас в предприятии нет активного агронома, который может согласовать этот план.';
const CREATOR_NOTE = 'Вы автор этого плана и не можете согласовать его сами. Его утверждает другой уполномоченный агроном предприятия.';
const ENTERPRISE_NOTE = `План относится к другому предприятию. ${APPROVAL_RULE}`;
const UNKNOWN_NOTE = 'Не удалось подтвердить автора плана или вашу учётную запись, поэтому согласование недоступно. Обновите карточку.';
const SUCCESS = 'Изменение сохранено в журнале.';
const CONFLICT = 'Данные изменились. Ваш черновик сохранён; обновите карточку и сравните версии.';
const DEFAULT_REASON = 'Проверено агрономом';
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,64}$/;

// ─── Synthetic identities and plans ──────────────────────────────────────────
const person = (id, role, enterprise_id, full_name) => ({ id, email: `u${id}@agrosat.test`, full_name, phone: null, role, enterprise_id, is_active: true });
const USERS = Object.freeze({
  manager: person(11, 'manager', 7, 'Менеджер Тест'),
  admin: person(1, 'admin', null, 'Администратор Тест'),
  viewer: person(31, 'viewer', 7, 'Наблюдатель Тест'),
  creator: person(21, 'agronomist', 7, 'Агроном А'),
  independent: person(22, 'agronomist', 7, 'Агроном Б'),
  otherEnterprise: person(41, 'agronomist', 9, 'Агроном В'),
  manager9: person(51, 'manager', 9, 'Менеджер 9'),
  noId: (({ id, ...rest }) => rest)(person(23, 'agronomist', 7, 'Агроном без id')),
});
// Active managers and agronomists of each enterprise (the detail's `assignees`).
const STAFF = {
  7: [USERS.manager, USERS.creator, USERS.independent],
  9: [USERS.otherEnterprise, USERS.manager9],
};
const FIELD_POLYGON = { type: 'Polygon', coordinates: [[[64.4, 39.8], [64.41, 39.8], [64.41, 39.81], [64.4, 39.81], [64.4, 39.8]]] };
const FUTURE = new Date(Date.now() + 3 * 86400000).toISOString();
const work = (planId, assignee) => ({
  id: planId * 10 + 1, plan_id: planId, cycle: 1, category: 'reinspection', instruction: 'Повторный осмотр северного края', status: 'planned',
  assigned_to_id: assignee.id, assignee_name: assignee.full_name, due_at: FUTURE, planned_start_at: null, version: 1, work_geometry: null,
});
function seedPlans() {
  const plan = (id, { enterprise_id = 7, status = 'draft', version = 2, created_by_id, withWork = true }) => ({
    id, enterprise_id, status, version, created_by_id, inspection_id: 400 + id, field_id: 7, field_name: `Поле ${id}`,
    work_items: withWork ? [work(id, STAFF[enterprise_id][0])] : [],
  });
  return new Map([
    [101, plan(101, { created_by_id: 11, version: 3 })], // manager-created draft
    [102, plan(102, { created_by_id: 21 })], // agronomist-created draft
    [103, plan(103, { created_by_id: 21, status: 'rework', version: 5 })],
    [104, plan(104, { created_by_id: 21, withWork: false })], // no work yet
    [105, plan(105, { created_by_id: undefined })], // creator missing from the response
    [107, plan(107, { created_by_id: 21, status: 'approved', version: 4 })],
    [201, plan(201, { enterprise_id: 9, created_by_id: 41 })], // single-agronomist enterprise
  ]);
}

class Fixture {
  constructor() {
    this.plans = seedPlans();
    this.requests = [];
    this.unhandled = [];
    this.overrides = new Map();
  }

  tokenFor(user) { return `t271-${user.id ?? 'noid'}-${user.role}`; }
  userFor(headers) {
    const authorization = headers.authorization || '';
    return Object.values(USERS).find((user) => `Bearer ${this.tokenFor(user)}` === authorization) || null;
  }
  override(method, pathname, handler) { this.overrides.set(`${method} ${pathname}`, handler); }
  approvals() { return this.requests.filter((request) => request.method === 'POST' && /\/transition$/.test(request.path) && request.body?.operation === 'approve'); }

  detail(plan) {
    const body = {
      id: plan.id, inspection_id: plan.inspection_id, enterprise_id: plan.enterprise_id, field_id: plan.field_id, candidate_id: null, alert_id: null,
      supersedes_id: null, decision: 'Проверить полив и состояние растений', objective: 'Цель', expected_outcome: 'Ожидаемый результат',
      priority: 'high', policy_version: 'r3-f-v1', input_snapshot: {}, recommendation: { explanation: 'Рекомендация фикстуры', confidence: 'low', limitations: ['Нужна проверка агронома.'] },
      status: plan.status, verification_status: null, cycle: 1, version: plan.version, created_at: '2026-11-01T06:00:00+00:00',
      approved_by_id: plan.approved_by_id ?? null, field_name: plan.field_name, enterprise_name: `Предприятие ${plan.enterprise_id}`,
      field_geometry: FIELD_POLYGON, inspection: null, finding: null, work_items: plan.work_items, photos: [], timeline: [],
      inspection_timeline: [], verifications: [], assignees: STAFF[plan.enterprise_id].map(({ id, full_name, role }) => ({ id, full_name, role })),
    };
    if (plan.created_by_id !== undefined) body.created_by_id = plan.created_by_id;
    return body;
  }

  visible(user, plan) { return user.role === 'admin' || user.enterprise_id === plan.enterprise_id; }

  // TASK_268 begin_command + transition('approve'), in the backend's order.
  transition(user, plan, body) {
    if (user.role === 'viewer') return [403, { detail: 'Viewer is read-only' }];
    if (!this.visible(user, plan)) return [404, { detail: 'Plan not found' }];
    if (body?.operation === 'approve') {
      if (user.role !== 'agronomist') return [403, { detail: 'Only an agronomist can approve a plan' }];
      if (user.id === plan.created_by_id) return [403, { detail: 'The plan creator cannot approve their own plan' }];
      if (!STAFF[plan.enterprise_id].some((member) => member.id === user.id && member.role === 'agronomist')) return [403, { detail: 'Only an active agronomist of this enterprise can approve a plan' }];
    }
    if (plan.version !== body?.expected_version) return [409, { detail: 'Version conflict: reload the case and review your retained draft' }];
    if (body?.operation !== 'approve') return [422, { detail: 'Unsupported transition' }];
    if (!['draft', 'rework'].includes(plan.status)) return [409, { detail: 'Plan cannot be approved in this state' }];
    if (!plan.work_items.length || plan.work_items.some((item) => item.status !== 'planned' || !item.assigned_to_id || !item.due_at)) return [409, { detail: 'Approval requires assigned work with deadlines' }];
    plan.status = 'approved'; plan.version += 1; plan.approved_by_id = user.id;
    return [200, { plan_id: plan.id, status: plan.status, version: plan.version }];
  }

  handle(request) {
    const url = new URL(request.url());
    const method = request.method();
    const headers = request.headers();
    let body = null;
    const raw = request.postData();
    if (raw) { try { body = JSON.parse(raw); } catch { body = raw; } }
    const user = this.userFor(headers);
    const entry = { method, path: url.pathname, search: url.search, body, userId: user?.id ?? null, idempotencyKey: headers['idempotency-key'] || null };
    this.requests.push(entry);
    const reply = (status, payload) => ({ status, body: payload });
    const override = this.overrides.get(`${method} ${url.pathname}`);
    if (override) { const result = override(entry, user); if (result) return result; }
    if (!user) return reply(401, { detail: 'Не удалось подтвердить учетные данные' });
    if (url.pathname === '/api/auth/me') return reply(200, user);
    if (url.pathname === '/api/enterprises/' || url.pathname === '/api/enterprises') return reply(200, [{ id: 7, name: 'Предприятие 7' }, { id: 9, name: 'Предприятие 9' }]);
    const plans = [...this.plans.values()].filter((plan) => this.visible(user, plan));
    if (url.pathname === '/api/agronomy-plans/queue') {
      return reply(200, { items: plans.map((plan) => ({ id: plan.id, inspection_id: plan.inspection_id, enterprise_id: plan.enterprise_id, field_id: plan.field_id, priority: 'high', status: plan.status, version: plan.version, verification_status: null, field_name: plan.field_name, enterprise_name: `Предприятие ${plan.enterprise_id}` })), total: plans.length, limit: 50, offset: 0 });
    }
    if (url.pathname === '/api/agronomy-plans/summary') return reply(200, { open: plans.length, overdue: 0, pending_verification: 0, improved: 0, ineffective: 0 });
    const detailMatch = url.pathname.match(/^\/api\/agronomy-plans\/(\d+)$/);
    if (detailMatch && method === 'GET') {
      const plan = this.plans.get(Number(detailMatch[1]));
      return plan && this.visible(user, plan) ? reply(200, this.detail(plan)) : reply(404, { detail: 'Plan not found' });
    }
    const transitionMatch = url.pathname.match(/^\/api\/agronomy-plans\/(\d+)\/transition$/);
    if (transitionMatch && method === 'POST') {
      const plan = this.plans.get(Number(transitionMatch[1]));
      if (!plan) return reply(404, { detail: 'Plan not found' });
      const [status, payload] = this.transition(user, plan, body);
      return reply(status, payload);
    }
    this.unhandled.push(`${method} ${url.pathname}`);
    return method === 'GET' ? reply(404, { detail: 'Fixture route not found' }) : reply(405, { detail: 'Fixture write not allowed' });
  }
}

// ─── Browser plumbing ────────────────────────────────────────────────────────
const report = { base_url: baseUrl, chromium: chromiumExecutable() || 'playwright-default', flows: [], external_requests_answered_locally: [], accessibility: [] };
const EXPECTED_CONSOLE = /Failed to load resource: the server responded with a status of (401|403|404|409)|Failed to load resource: net::ERR_INTERNET_DISCONNECTED/;

async function openPage(viewport, fixture, user, { cachedUser = null, abortAuthMe = false } = {}) {
  const context = await browser.newContext({ ...viewport.options, serviceWorkers: 'block', locale: 'ru-RU', timezoneId: 'Asia/Tashkent' });
  await context.addInitScript(({ token, cached }) => {
    localStorage.setItem('agrosat_token', token);
    if (cached) localStorage.setItem('agrosat_user', cached);
  }, { token: fixture.tokenFor(user), cached: cachedUser ? JSON.stringify(cachedUser) : null });
  const diagnostics = { pageErrors: [], consoleErrors: [], failedRequests: [] };
  await context.route(() => true, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      // Never leaves the machine: answered here with an empty body.
      report.external_requests_answered_locally.push(`${url.origin}${url.pathname}`);
      await route.fulfill({ status: 200, contentType: request.resourceType() === 'stylesheet' ? 'text/css' : 'text/plain', body: '' });
      return;
    }
    if (!url.pathname.startsWith('/api/')) { await route.continue(); return; }
    if (abortAuthMe && url.pathname === '/api/auth/me') { await route.abort('internetdisconnected'); return; }
    const response = fixture.handle(request);
    await route.fulfill({ status: response.status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(response.body), headers: { 'Cache-Control': 'no-store' } });
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => diagnostics.pageErrors.push(error.message.slice(0, 300)));
  page.on('console', (message) => {
    if (message.type() === 'error' && !EXPECTED_CONSOLE.test(message.text())) diagnostics.consoleErrors.push(message.text().slice(0, 300));
  });
  page.on('requestfailed', (request) => {
    if (!(abortAuthMe && new URL(request.url()).pathname === '/api/auth/me')) diagnostics.failedRequests.push(`${request.url()} ${request.failure()?.errorText || ''}`);
  });
  return { context, page, diagnostics };
}

async function openPlan(page, planId, { expectDetail = true } = {}) {
  await page.goto(`${baseUrl}/agronomy-plans/${planId}`);
  await page.getByRole('heading', { name: 'Меры и контроль' }).first().waitFor();
  if (expectDetail) await page.locator('section[aria-labelledby="agronomy-title"] h2', { hasText: `план #${planId}` }).waitFor();
}

function approvalDom(page) {
  return page.evaluate(() => {
    const section = document.querySelector('section[aria-labelledby="agronomy-title"]');
    const buttons = [...section.querySelectorAll('button')];
    const approve = buttons.filter((button) => button.textContent.trim() === 'Согласовать');
    const note = section.querySelector('[data-testid="plan-approval-note"]');
    const heading = [...section.querySelectorAll('h2')].find((h2) => /план #\d+/.test(h2.textContent));
    const has = (selector, text) => [...section.querySelectorAll(selector)].some((node) => node.textContent.trim().startsWith(text));
    return {
      approve_buttons_in_dom: approve.length,
      approve_enabled: approve.filter((button) => !button.disabled).length,
      approve_described_by: approve[0]?.getAttribute('aria-describedby') || null,
      note: note ? note.textContent : null,
      note_id: note?.id || null,
      note_state: note?.dataset.approvalState || null,
      plan_status: heading?.parentElement?.parentElement?.querySelector('.badge')?.textContent || null,
      notice: section.querySelector('[role="status"]')?.textContent || null,
      add_work_form: has('h3', 'Добавить работу'),
      reason_field: has('label', 'Основание действия'),
      create_draft: buttons.some((button) => button.textContent.trim() === 'Создать черновик'),
      enterprise_filter: has('label', 'Предприятие'),
      start_work: buttons.some((button) => button.textContent.trim() === 'Начать'),
      plan_not_loaded: has('p', 'План не загружен.'),
    };
  });
}

const noHorizontalOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);

async function audit(page, label, viewport) {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  await page.addScriptTag({ content: axe.source });
  const result = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] } }));
  const serious = result.violations.filter((violation) => ['serious', 'critical'].includes(violation.impact))
    .flatMap((violation) => violation.nodes.map((node) => ({ id: violation.id, target: node.target.join(' '), html: node.html.replace(/\s+/g, ' ').slice(0, 160) })));
  report.accessibility.push({ page: label, viewport, violations: result.violations.length, serious_or_critical: serious });
  assert.deepEqual(serious, [], `${label}/${viewport}: serious or critical accessibility violations`);
}

async function capture(page, name, viewport) {
  if (!evidenceDirectory) return null;
  const anchor = page.locator('[data-testid="plan-approval-note"]');
  if (await anchor.count()) await anchor.scrollIntoViewIfNeeded();
  else {
    const fallback = page.getByRole('heading', { name: 'Хронология' });
    if (await fallback.count()) await fallback.scrollIntoViewIfNeeded();
  }
  const file = `${name}_${viewport}.png`;
  await page.screenshot({ path: path.join(evidenceDirectory, file) });
  return file;
}

async function finish(name, viewport, { context, page, diagnostics }, fixture, dom, extra = {}) {
  const screenshot = await capture(page, name, viewport.name);
  await context.close();
  assert.deepEqual(diagnostics.pageErrors, [], `${name}/${viewport.name}: page errors`);
  assert.deepEqual(diagnostics.consoleErrors, [], `${name}/${viewport.name}: console errors`);
  assert.deepEqual(diagnostics.failedRequests, [], `${name}/${viewport.name}: failed requests`);
  report.flows.push({ flow: name, viewport: viewport.name, dom, approve_requests: fixture.approvals().map(({ userId, body, idempotencyKey }) => ({ userId, body, idempotency_key_ok: IDEMPOTENCY_KEY.test(idempotencyKey || '') })), unhandled_fixture_paths: [...new Set(fixture.unhandled)], screenshot, ...extra });
}

function assertWithheld(dom, note, label) {
  assert.equal(dom.approve_buttons_in_dom, 0, `${label}: no approval control in the DOM`);
  assert.equal(dom.note, note, `${label}: explanatory note`);
  assert.equal(dom.note_state, 'withheld', `${label}: note state`);
}

// ─── Flows ───────────────────────────────────────────────────────────────────
// Ineligible roles on a plan that is otherwise approvable (draft, assigned and
// scheduled work): no control, an explanation, every other action unchanged.
async function managerCreatorFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.manager);
  await openPlan(session.page, 101);
  const dom = await approvalDom(session.page);
  assertWithheld(dom, APPROVAL_RULE, 'manager creator');
  assert.equal(dom.add_work_form, true, 'manager keeps adding work');
  assert.equal(dom.reason_field, true, 'manager keeps the reason field');
  assert.equal(dom.create_draft, true, 'manager keeps draft creation');
  assert.equal(dom.enterprise_filter, false, 'enterprise filter stays admin-only');
  assert.equal(fixture.approvals().length, 0);
  await finish('manager_creator', viewport, session, fixture, dom);
}

async function adminFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.admin);
  await openPlan(session.page, 101);
  const dom = await approvalDom(session.page);
  assertWithheld(dom, APPROVAL_RULE, 'admin');
  assert.equal(dom.add_work_form, true);
  assert.equal(dom.reason_field, true);
  assert.equal(dom.create_draft, true);
  assert.equal(dom.enterprise_filter, true, 'admin keeps the enterprise filter');
  assert.equal(fixture.approvals().length, 0);
  await finish('admin', viewport, session, fixture, dom);
}

async function viewerFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.viewer);
  await openPlan(session.page, 101);
  const dom = await approvalDom(session.page);
  assert.equal(dom.approve_buttons_in_dom, 0);
  assert.equal(dom.note, null, 'viewer visibility unchanged: no action area, no note');
  assert.equal(dom.add_work_form, false);
  assert.equal(dom.reason_field, false);
  assert.equal(dom.create_draft, false);
  assert.equal(fixture.approvals().length, 0);
  await finish('viewer', viewport, session, fixture, dom);
}

async function agronomistCreatorFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.creator);
  await openPlan(session.page, 102);
  const dom = await approvalDom(session.page);
  assertWithheld(dom, CREATOR_NOTE, 'agronomist creator');
  assert.equal(dom.add_work_form, true, 'the creator keeps editing work');
  assert.equal(dom.reason_field, true);
  assert.equal(await noHorizontalOverflow(session.page), true);
  await audit(session.page, 'agronomist-creator', viewport.name);
  assert.equal(fixture.approvals().length, 0);
  await finish('agronomist_creator', viewport, session, fixture, dom);
}

// The independent agronomist approves and receives the server's outcome.
async function independentApproveFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.independent);
  const { page } = session;
  await openPlan(page, 102);
  const before = await approvalDom(page);
  assert.equal(before.approve_buttons_in_dom, 1);
  assert.equal(before.approve_enabled, 1);
  assert.equal(before.note, APPROVAL_RULE);
  assert.equal(before.note_state, 'allowed');
  assert.equal(before.approve_described_by, before.note_id, 'the control is described by the rule');
  assert.equal(before.plan_status, 'Черновик');
  assert.equal(await noHorizontalOverflow(page), true);
  await audit(page, 'independent-agronomist', viewport.name);
  const beforeShot = await capture(page, 'independent_before_approve', viewport.name);
  await page.getByRole('button', { name: 'Согласовать', exact: true }).click();
  await page.getByText(SUCCESS).waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-testid="plan-approval-note"]'));
  const after = await approvalDom(page);
  assert.equal(after.plan_status, 'Согласован', 'the reloaded plan shows the server state');
  assert.equal(after.approve_buttons_in_dom, 0);
  assert.equal(after.start_work, true, 'approved work can be started (unchanged)');
  const [request] = fixture.approvals();
  assert.equal(fixture.approvals().length, 1, 'exactly one approval request');
  assert.deepEqual(request.body, { operation: 'approve', expected_version: 2, reason: DEFAULT_REASON });
  assert.equal(request.userId, 22);
  assert.match(request.idempotencyKey, IDEMPOTENCY_KEY);
  await finish('independent_approve', viewport, session, fixture, after, { before, screenshot_before: beforeShot });
}

async function independentReworkFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.independent);
  await openPlan(session.page, 103);
  const dom = await approvalDom(session.page);
  assert.equal(dom.plan_status, 'Доработка');
  assert.equal(dom.approve_buttons_in_dom, 1);
  assert.equal(dom.approve_enabled, 1);
  assert.equal(dom.note_state, 'allowed');
  await session.page.getByRole('button', { name: 'Согласовать', exact: true }).click();
  await session.page.getByText(SUCCESS).waitFor();
  assert.deepEqual(fixture.approvals()[0].body, { operation: 'approve', expected_version: 5, reason: DEFAULT_REASON });
  await finish('independent_rework', viewport, session, fixture, dom);
}

async function independentNoWorkFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.independent);
  await openPlan(session.page, 104);
  const dom = await approvalDom(session.page);
  assert.equal(dom.approve_buttons_in_dom, 1);
  assert.equal(dom.approve_enabled, 0, 'the existing "work required" condition still disables it');
  // The existing reason-length condition still applies too.
  await finish('independent_no_work', viewport, session, fixture, dom);
}

async function independentReasonFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.independent);
  await openPlan(session.page, 102);
  await session.page.getByLabel('Основание действия').fill('abc');
  const dom = await approvalDom(session.page);
  assert.equal(dom.approve_buttons_in_dom, 1);
  assert.equal(dom.approve_enabled, 0, 'a reason shorter than 5 characters still disables it');
  await finish('independent_short_reason', viewport, session, fixture, dom);
}

async function approvedPlanFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.independent);
  await openPlan(session.page, 107);
  const dom = await approvalDom(session.page);
  assert.equal(dom.plan_status, 'Согласован');
  assert.equal(dom.approve_buttons_in_dom, 0);
  assert.equal(dom.note, null, 'no approval note outside draft/rework');
  assert.equal(dom.start_work, true);
  await finish('approved_plan', viewport, session, fixture, dom);
}

// Typed server refusals are surfaced; nothing claims success.
async function serverRefusalFlow(viewport, { name, setup, expectedNotice, expectedStatus }) {
  const fixture = new Fixture();
  setup(fixture);
  const session = await openPage(viewport, fixture, USERS.independent);
  const { page } = session;
  await openPlan(page, 102);
  await page.getByRole('button', { name: 'Согласовать', exact: true }).click();
  await page.locator('section[aria-labelledby="agronomy-title"] [role="status"]').filter({ hasText: expectedNotice }).waitFor();
  // The request has settled once the control is enabled again (busy cleared).
  await page.waitForFunction(() => [...document.querySelectorAll('section[aria-labelledby="agronomy-title"] button')].some((button) => button.textContent.trim() === 'Согласовать' && !button.disabled));
  const dom = await approvalDom(page);
  assert.equal(dom.notice, expectedNotice);
  assert.notEqual(dom.notice, SUCCESS);
  assert.equal(dom.plan_status, 'Черновик', 'the plan is not shown as approved');
  assert.equal(fixture.approvals().length, 1);
  const extra = { server_status: expectedStatus };
  if (evidenceDirectory) {
    // The page shows its notice above the plan list, away from the control.
    await page.locator('section[aria-labelledby="agronomy-title"] [role="status"]').first().scrollIntoViewIfNeeded();
    extra.screenshot_notice = `${name}_notice_${viewport.name}.png`;
    await page.screenshot({ path: path.join(evidenceDirectory, extra.screenshot_notice) });
  }
  if (expectedStatus === 409) {
    extra.local_drafts = await page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('agrosat-offline-scouting');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const database = open.result;
        const all = database.transaction('drafts', 'readonly').objectStore('drafts').getAll();
        all.onsuccess = () => { database.close(); resolve(all.result.map((record) => ({ key: record.key, kind: record.kind, baseVersion: record.baseVersion }))); };
        all.onerror = () => reject(all.error);
      };
    }));
    assert.deepEqual(extra.local_drafts, [{ key: '7:22:agronomy:102', kind: 'agronomy-draft', baseVersion: 2 }], 'the 409 keeps a local draft');
  }
  await finish(name, viewport, session, fixture, dom, extra);
}

const refusals = [
  {
    name: 'server_403_independent',
    // The server still refuses (for example the account was deactivated after login).
    setup: (fixture) => fixture.override('POST', '/api/agronomy-plans/102/transition', () => ({ status: 403, body: { detail: 'Only an active agronomist of this enterprise can approve a plan' } })),
    expectedNotice: 'Only an active agronomist of this enterprise can approve a plan', expectedStatus: 403,
  },
  {
    name: 'server_409_version_conflict',
    // Another user changed the plan after it was loaded: the server's version moves on.
    setup: (fixture) => fixture.override('POST', '/api/agronomy-plans/102/transition', () => { fixture.plans.get(102).version = 3; return null; }),
    expectedNotice: CONFLICT, expectedStatus: 409,
  },
  {
    name: 'server_404_plan_gone',
    setup: (fixture) => fixture.override('POST', '/api/agronomy-plans/102/transition', () => ({ status: 404, body: { detail: 'Plan not found' } })),
    expectedNotice: 'Plan not found', expectedStatus: 404,
  },
];

// Missing or inconsistent identity data fails closed.
async function missingCreatorFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.independent);
  await openPlan(session.page, 105);
  const dom = await approvalDom(session.page);
  assertWithheld(dom, UNKNOWN_NOTE, 'missing created_by_id');
  assert.equal(dom.add_work_form, true);
  await finish('missing_created_by_id', viewport, session, fixture, dom);
}

async function missingUserIdFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.noId);
  await openPlan(session.page, 102);
  const dom = await approvalDom(session.page);
  assertWithheld(dom, UNKNOWN_NOTE, 'missing user id');
  await finish('missing_user_id', viewport, session, fixture, dom);
}

async function otherEnterpriseFlow(viewport) {
  // Realistic: the tenant boundary answers 404 for another enterprise's plan.
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.otherEnterprise);
  await openPlan(session.page, 102, { expectDetail: false });
  await session.page.getByText('План не загружен.').waitFor();
  const dom = await approvalDom(session.page);
  assert.equal(dom.plan_not_loaded, true);
  assert.equal(dom.approve_buttons_in_dom, 0);
  assert.equal(dom.notice, 'Plan not found');
  await finish('other_enterprise_404', viewport, session, fixture, dom);
}

async function inconsistentEnterpriseFlow(viewport) {
  // Synthetic: a detail of enterprise 7 reaches an agronomist of enterprise 9.
  const fixture = new Fixture();
  fixture.override('GET', '/api/agronomy-plans/102', () => ({ status: 200, body: fixture.detail(fixture.plans.get(102)) }));
  const session = await openPage(viewport, fixture, USERS.otherEnterprise);
  await openPlan(session.page, 102);
  const dom = await approvalDom(session.page);
  assertWithheld(dom, ENTERPRISE_NOTE, 'other enterprise');
  await finish('other_enterprise_detail', viewport, session, fixture, dom);
}

// One agronomist in the enterprise: nobody can approve their plan, and the page says so.
async function singleAgronomistFlow(viewport) {
  const fixture = new Fixture();
  const creator = await openPage(viewport, fixture, USERS.otherEnterprise);
  await openPlan(creator.page, 201);
  const creatorDom = await approvalDom(creator.page);
  assertWithheld(creatorDom, `${CREATOR_NOTE} ${NO_APPROVER}`, 'single-agronomist creator');
  await finish('single_agronomist_creator', viewport, creator, fixture, creatorDom);
  const managerFixture = new Fixture();
  const manager = await openPage(viewport, managerFixture, USERS.manager9);
  await openPlan(manager.page, 201);
  const managerDom = await approvalDom(manager.page);
  assertWithheld(managerDom, `${APPROVAL_RULE} ${NO_APPROVER}`, 'single-agronomist manager');
  assert.equal(managerDom.add_work_form, true);
  await finish('single_agronomist_manager', viewport, manager, managerFixture, managerDom);
}

// A forged device cache does not override the server identity.
async function forgedCacheFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.manager, { cachedUser: USERS.independent });
  await openPlan(session.page, 102);
  const dom = await approvalDom(session.page);
  assertWithheld(dom, APPROVAL_RULE, 'forged cache, server says manager');
  await finish('forged_cache_online', viewport, session, fixture, dom);
}

// Recorded, not hidden: when /auth/me cannot be reached the page runs on the
// device-cached identity (TASK_226 offline design). Forged, it shows the
// control; the server, which knows the token's real user, refuses.
async function forgedCacheOfflineAuthFlow(viewport) {
  const fixture = new Fixture();
  const session = await openPage(viewport, fixture, USERS.manager, { cachedUser: USERS.independent, abortAuthMe: true });
  const { page } = session;
  await openPlan(page, 102);
  const dom = await approvalDom(page);
  const rendered = dom.approve_buttons_in_dom === 1;
  if (rendered) {
    await page.getByRole('button', { name: 'Согласовать', exact: true }).click();
    await page.locator('section[aria-labelledby="agronomy-title"] [role="status"]').filter({ hasText: 'Only an agronomist can approve a plan' }).waitFor();
  }
  const after = await approvalDom(page);
  assert.notEqual(after.notice, SUCCESS);
  assert.equal(after.plan_status, 'Черновик');
  if (rendered) assert.equal(after.notice, 'Only an agronomist can approve a plan');
  await finish('forged_cache_auth_unreachable', viewport, session, fixture, after, { before: dom, control_rendered_from_cached_identity: rendered, server_refused: rendered });
}

const VIEWPORTS = [
  { name: 'desktop', options: { viewport: { width: 1440, height: 900 } } },
  { name: 'mobile', options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
];
const FLOWS = [
  managerCreatorFlow, adminFlow, viewerFlow, agronomistCreatorFlow, independentApproveFlow, independentReworkFlow,
  independentNoWorkFlow, independentReasonFlow, approvedPlanFlow,
  ...refusals.map((refusal) => Object.defineProperty((viewport) => serverRefusalFlow(viewport, refusal), 'name', { value: refusal.name })),
  missingCreatorFlow, missingUserIdFlow, otherEnterpriseFlow, inconsistentEnterpriseFlow, singleAgronomistFlow, forgedCacheFlow, forgedCacheOfflineAuthFlow,
];
const MOBILE_FLOWS = new Set(['managerCreatorFlow', 'viewerFlow', 'agronomistCreatorFlow', 'independentApproveFlow', 'server_403_independent', 'singleAgronomistFlow']);

let passed = 0;
const failures = [];
try {
  for (const viewport of VIEWPORTS) {
    for (const flow of FLOWS) {
      if (viewport.name === 'mobile' && !MOBILE_FLOWS.has(flow.name)) continue;
      try {
        await flow(viewport);
        passed += 1;
        console.log(`PASS ${flow.name} ${viewport.name}`);
      } catch (error) {
        if (!continueOnFailure) throw error;
        const message = String(error?.message || error).split('\n')[0].slice(0, 240);
        failures.push({ flow: flow.name, viewport: viewport.name, message });
        console.log(`FAIL ${flow.name} ${viewport.name} :: ${message}`);
        for (const context of browser.contexts()) await context.close().catch(() => {});
      }
    }
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
}
if (failures.length) {
  console.log(JSON.stringify({ result: 'FAIL_TASK271_APPROVAL_BROWSER', flow_runs_passed: passed, failures }));
  process.exit(1);
}

const externalHosts = [...new Set(report.external_requests_answered_locally.map((value) => new URL(value).host))];
report.result = 'PASS_TASK271_APPROVAL_BROWSER';
report.flow_runs = passed;
report.external_hosts_answered_locally = externalHosts;
if (evidenceDirectory) await writeFile(path.join(evidenceDirectory, 'TASK271_APPROVAL_BROWSER.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ result: report.result, flow_runs: passed, viewports: VIEWPORTS.map((item) => item.name), external_hosts_answered_locally: externalHosts }));
