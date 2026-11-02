// TASK_269 (UX-01): on phones nothing may paint over the scrolled inspection
// detail. Qualifies the production build against the deterministic fixture API
// at 390×844 and 320×568, and pins the wider sticky layout as unchanged.
//
//   node scripts/test-inspection-mobile-header-browser.mjs [evidence-directory]
//
// INSPECTION_HEADER_SKIP_BUILD=1 reuses dist. The browser resolves loopback only
// and /api never reaches the preview server, so no request leaves this machine.
// Chromium cannot draw a soft keyboard, so both keyboard models are emulated:
// a shrunken viewport (resizes-content) and a covered bottom band (resizes-visual).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build, preview } from 'vite';

import { PNG_BYTES, chromiumExecutable } from './lib/browser.mjs';
import { MockApi, PASSWORD } from './lib/task226-mock-api.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidenceDirectory = process.argv[2] || '';
const configFile = path.join(root, 'vite.config.js');
if (!process.env.INSPECTION_HEADER_SKIP_BUILD) await build({ configFile, root, logLevel: 'error' });
const server = await preview({ configFile, root, logLevel: 'error', preview: { port: 4279, strictPort: false, host: '127.0.0.1', proxy: {} } });
const baseUrl = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await chromium.launch({
  headless: true,
  executablePath: chromiumExecutable(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
});

const PHONES = [
  { name: '390x844', width: 390, height: 844, keyboard: 336 },
  { name: '320x568', width: 320, height: 568, keyboard: 253 },
];
const WIDE = [{ width: 640, height: 900 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }];
const SCROLLER = 'article[aria-labelledby="inspection-detail-title"]';
const TARGET_SIZE_PX = 44;
const FIELDS = ['Время осмотра (Ташкент)', 'Причина', 'Выраженность', 'Долгота', 'Широта', 'Единица площади', 'Затронутая площадь', 'Наблюдения', 'Рекомендованное действие'];

const checks = [];
const report = { base_url: baseUrl, chromium: chromiumExecutable() || 'playwright-default', keyboard_models: ['resizes-content (viewport shrink)', 'resizes-visual (bottom band)'], phones: {}, wide: [], foreign_requests: [] };

function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `  ${JSON.stringify(detail).slice(0, 600)}`}`);
}

async function shot(page, name) {
  if (!evidenceDirectory) return;
  await mkdir(evidenceDirectory, { recursive: true });
  await page.screenshot({ path: path.join(evidenceDirectory, `${name}.png`) });
}

// A <label> wraps its control, so a select's option text is part of the label name.
const fieldOf = (section, label) => section.locator('label', { hasText: label }).locator('input, select, textarea');

function fixtureApi() {
  const api = new MockApi();
  api.savedFindings.set(41, {
    inspected_at: '2026-09-21T10:30:00+05:00', cause: 'water_stress', other_explanation: null, severity: 'moderate',
    affected_area_ha: 1.5, affected_area_pct: null, observations: 'Листья подвяли на северной стороне поля.', recommended_action: 'Проверить полив на участке.',
  });
  const rich = (base) => ({
    ...base,
    field_name: 'Поле 7 · северный массив хлопчатника у канала',
    priority: 'urgent',
    source: { ...base.source, kind: 'pixel_ndvi', acquired_at: '2026-09-20T06:10:00+00:00', index_name: 'ndvi', sampled_value: 0.214, point: { type: 'Point', coordinates: [64.405, 39.805] }, reason: 'Снижение NDVI относительно предыдущего снимка: проверить состояние посевов и полив на участке.' },
    photos: [1, 2].map((id) => ({ id, original_filename: `field-photo-${id}.jpg`, byte_size: 204800, sha256: 'a'.repeat(64) })),
    timeline: Array.from({ length: 6 }, (_, index) => ({ id: index + 1, event_type: 'inspection_updated', actor_name: 'Агроном А', entity_version: index + 1, occurred_at: '2026-09-21T06:30:00+00:00', event_metadata: {} })),
  });
  api.override('GET', '/api/anomaly-inspections/41', (entry, user) => (user ? { status: 200, body: rich(api.inspection(41, user)) } : null));
  api.override('POST', '/api/anomaly-inspections/41/submit', (entry, user) => ({ status: 200, body: api.inspection(41, user) }));
  api.override('POST', '/api/anomaly-inspections/42/start', (entry, user) => ({ status: 200, body: api.inspection(42, user) }));
  return api;
}

async function openDetail(viewport, { api = fixtureApi(), id = 41 } = {}) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 2,
    isMobile: viewport.width < 640, hasTouch: viewport.width < 640,
    serviceWorkers: 'block', locale: 'ru-RU', timezoneId: 'Asia/Tashkent',
  });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') {
      report.foreign_requests.push(`${url.origin}${url.pathname}`);
      await route.abort();
    } else if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const response = api.handle(route.request());
      await route.fulfill({ status: response.status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(response.body), headers: { 'Cache-Control': 'no-store' } });
    } else {
      await route.continue();
    }
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message.slice(0, 300)));
  await page.goto(`${baseUrl}/login`);
  await page.locator('#login-email').fill('agro-a@agrosat.test');
  await page.locator('#login-password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти' }).click();
  await page.waitForURL((url) => url.pathname !== '/login');
  await page.goto(`${baseUrl}/inspections/${id}`);
  await page.getByRole('heading', { name: 'Результаты выезда' }).waitFor();
  return { api, context, page, pageErrors };
}

// Runs in the page. An element counts as covered only when a hit test at a visible
// point of it lands on an overlay, so it reports real paint order, not assumed geometry.
function overlayHits(element, selector, bandBottom = window.innerHeight) {
  const scroller = document.querySelector(selector);
  const port = scroller.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  const top = Math.max(box.top, port.top);
  const bottom = Math.min(box.bottom, port.bottom, bandBottom);
  if (bottom <= top) return null;
  const overlayOf = (hit) => {
    if (hit.closest('main > header')) return 'app-header';
    if (hit.closest(`${selector} > header`)) return 'inspection-header';
    for (let node = hit; node && node !== scroller; node = node.parentElement) {
      if (getComputedStyle(node).position === 'sticky') return 'action-bar';
    }
    return null;
  };
  const columns = [box.left + 4, (box.left + box.right) / 2, box.right - 4];
  const rows = {};
  for (let y = top + 0.5; y < bottom; y += 2) {
    for (const x of columns) {
      const hit = document.elementFromPoint(x, y);
      if (!hit || element.contains(hit) || hit.contains(element)) continue;
      const overlay = overlayOf(hit);
      if (overlay) (rows[overlay] ||= new Set()).add(y);
    }
  }
  return Object.fromEntries(Object.entries(rows).map(([overlay, covered]) => [overlay, covered.size * 2]));
}

function auditInPage(selector) {
  const scroller = document.querySelector(selector);
  const name = (element) => (element.getAttribute('aria-label') || element.closest('label')?.textContent || element.textContent || element.tagName).trim().replace(/\s+/g, ' ').slice(0, 44);
  const targets = [...scroller.querySelectorAll('h2,h3,p,label,input:not(.sr-only),select,textarea,button,canvas,[role="alert"],[role="status"]')]
    .filter((element) => !element.closest(`${selector} > header`));
  const covered = [];
  for (const element of targets) {
    const hits = window.__overlayHits(element, selector);
    for (const [by, px] of Object.entries(hits || {})) covered.push({ target: `${element.tagName.toLowerCase()}: ${name(element)}`, by, px });
  }
  return { scrollTop: Math.round(scroller.scrollTop), max: scroller.scrollHeight - scroller.clientHeight, covered };
}

const installHelpers = (page) => page.evaluate(`window.__overlayHits = ${overlayHits.toString()}`);

async function scrollTo(page, position) {
  await page.evaluate(async ([selector, value]) => {
    document.querySelector(selector).scrollTop = value;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, [SCROLLER, position]);
}

const audit = (page) => page.evaluate(auditInPage, SCROLLER);
const maxScroll = (page) => page.evaluate((selector) => { const element = document.querySelector(selector); return element.scrollHeight - element.clientHeight; }, SCROLLER);

async function waitForWrite(api, pathPrefix) {
  for (let attempt = 0; attempt < 100 && !api.writes(pathPrefix).length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  return api.writes(pathPrefix);
}

function headerCovers(covered) { return covered.filter((item) => item.by !== 'action-bar'); }

async function scrollFlow(viewport, summary) {
  const { context, page, pageErrors } = await openDetail(viewport);
  await installHelpers(page);
  const max = await maxScroll(page);
  summary.scroll_range_px = max;
  summary.positions = {};
  for (const [label, position] of [['top', 0], ['middle', Math.round(max / 2)], ['bottom', max]]) {
    await scrollTo(page, position);
    const result = await audit(page);
    summary.positions[label] = { scroll_top: result.scrollTop, covered: result.covered };
    await shot(page, `${viewport.name}-${label}`);
    check(`${viewport.name} ${label}: no header paints over content`, headerCovers(result.covered).length === 0, headerCovers(result.covered).slice(0, 6));
  }
  const worst = new Map();
  for (let position = 0; position <= max; position += 24) {
    await scrollTo(page, position);
    for (const item of (await audit(page)).covered) {
      const key = `${item.by} > ${item.target}`;
      worst.set(key, Math.max(worst.get(key) || 0, item.px));
    }
  }
  summary.sweep_covered = Object.fromEntries(worst);
  const headerSweep = [...worst.keys()].filter((key) => !key.startsWith('action-bar'));
  check(`${viewport.name} full sweep (24px steps): no header paints over content`, headerSweep.length === 0, headerSweep.slice(0, 8));

  const clearOfActionBar = await page.evaluate(async (selector) => {
    const scroller = document.querySelector(selector);
    const results = {};
    for (const element of [scroller.querySelector('canvas'), scroller.querySelector('#source-heading ~ p')]) {
      scroller.scrollTop += element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      results[element.tagName.toLowerCase()] = window.__overlayHits(element, selector);
    }
    return results;
  }, SCROLLER);
  summary.scrolled_clear_of_action_bar = clearOfActionBar;
  check(`${viewport.name} what the pinned action bar overlaps can be scrolled clear`, Object.values(clearOfActionBar).every((hits) => hits && !Object.keys(hits).length), clearOfActionBar);

  const layout = await page.evaluate((selector) => {
    const article = document.querySelector(selector);
    const header = article.querySelector(':scope > header');
    return {
      header_position: getComputedStyle(header).position,
      header_height: Math.round(header.getBoundingClientRect().height),
      app_header_bottom: Math.round(document.querySelector('main > header').firstElementChild.getBoundingClientRect().bottom),
      scrollport_top: Math.round(article.getBoundingClientRect().top),
      horizontal_overflow_px: article.scrollWidth - article.clientWidth,
      page_overflow_px: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  }, SCROLLER);
  summary.layout = layout;
  check(`${viewport.name} scrolled content starts below the app header`, layout.scrollport_top >= layout.app_header_bottom, layout);
  check(`${viewport.name} no horizontal overflow`, layout.horizontal_overflow_px <= 0 && layout.page_overflow_px <= 0, layout);
  check(`${viewport.name} no page errors`, pageErrors.length === 0, pageErrors);
  await context.close();
}

function focusState(selector) {
  const active = document.activeElement;
  if (!active || !document.querySelector(selector).contains(active)) return null;
  const element = active.classList.contains('sr-only') ? active.closest('label') : active;
  const port = document.querySelector(selector).getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return {
    target: `${active.tagName.toLowerCase()}: ${(element.closest('label')?.textContent || element.textContent || element.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40)}`,
    hits: window.__overlayHits(element, selector),
    fully_inside: box.top >= port.top - 0.5 && box.bottom <= Math.min(port.bottom, window.innerHeight) + 0.5,
    clipped_px: { top: Math.round(Math.max(0, port.top - box.top)), bottom: Math.round(Math.max(0, box.bottom - Math.min(port.bottom, window.innerHeight))), height: Math.round(box.height) },
    caret: active.selectionStart ?? null,
    shell_scrolled_px: Math.round(document.querySelector('main').scrollTop),
  };
}

async function focusFlow(viewport, summary) {
  const { context, page } = await openDetail(viewport);
  await installHelpers(page);
  const walk = async (key, seed) => {
    await page.evaluate(seed, SCROLLER);
    const problems = [];
    const seen = new Set();
    for (let step = 0; step < 90; step += 1) {
      await page.keyboard.press(key);
      const state = await page.evaluate(focusState, SCROLLER);
      if (!state) continue;
      seen.add(state.target);
      const headerHits = Object.keys(state.hits || {}).filter((by) => by !== 'action-bar');
      if (!state.fully_inside || headerHits.length || state.shell_scrolled_px) problems.push(state);
    }
    return { visited: seen.size, problems };
  };
  const forward = await walk('Tab', (selector) => document.querySelector(`${selector} button`).focus());
  const backward = await walk('Shift+Tab', (selector) => {
    const scroller = document.querySelector(selector);
    [...scroller.querySelectorAll('button:not([disabled])')].at(-1).focus();
  });
  summary.keyboard_tab = { forward, backward };
  check(`${viewport.name} Tab forward: focused controls stay visible`, forward.visited > 10 && forward.problems.length === 0, { visited: forward.visited, problems: forward.problems.slice(0, 6) });
  check(`${viewport.name} Shift+Tab back: focused controls stay visible`, backward.visited > 10 && backward.problems.length === 0, { visited: backward.visited, problems: backward.problems.slice(0, 6) });
  await context.close();

  const tapped = await openDetail(viewport);
  const photoLabel = tapped.page.locator('label', { hasText: 'Добавить фото' });
  await photoLabel.scrollIntoViewIfNeeded();
  const [chooser] = await Promise.all([tapped.page.waitForEvent('filechooser'), photoLabel.tap()]);
  const shellScrolled = await tapped.page.evaluate(() => Math.round(document.querySelector('main').scrollTop));
  summary.photo_label_tap = { opens_file_chooser: Boolean(chooser), shell_scrolled_px: shellScrolled };
  check(`${viewport.name} tapping the photo label opens the chooser without moving the shell`, Boolean(chooser) && shellScrolled === 0, summary.photo_label_tap);
  await tapped.context.close();
}

async function softKeyboardFlow(viewport, summary) {
  const { context, page } = await openDetail(viewport);
  await installHelpers(page);
  const finding = page.locator('section', { has: page.getByRole('heading', { name: 'Результаты выезда' }) });

  // resizes-visual: the page keeps its size and the keyboard covers the bottom band.
  const bandBottom = viewport.height - viewport.keyboard;
  const overlay = [];
  for (const label of FIELDS) {
    const field = fieldOf(finding, label);
    await field.focus();
    const state = await field.evaluate((element, [selector, band]) => {
      const scroller = document.querySelector(selector);
      const header = scroller.querySelector(':scope > header');
      const clearTop = getComputedStyle(header).position === 'sticky' ? header.getBoundingClientRect().bottom : scroller.getBoundingClientRect().top;
      scroller.scrollTop += element.getBoundingClientRect().top - clearTop - 8;
      const box = element.getBoundingClientRect();
      return { bottom: Math.round(box.bottom), hits: window.__overlayHits(element, selector, band), fits: box.bottom <= band };
    }, [SCROLLER, bandBottom]);
    if (!state.fits || Object.keys(state.hits || {}).some((by) => by !== 'action-bar')) overlay.push({ label, ...state });
  }
  summary.keyboard_overlay = { band_bottom_px: bandBottom, problems: overlay };
  check(`${viewport.name} keyboard covering ${viewport.keyboard}px: every field can sit above it`, overlay.length === 0, overlay.slice(0, 6));

  // resizes-content: the viewport shrinks while a field keeps focus, in both scroll directions.
  await page.setViewportSize({ width: viewport.width, height: bandBottom });
  const resized = [];
  for (const label of [...FIELDS].reverse().concat(FIELDS)) {
    await fieldOf(finding, label).focus();
    const state = await page.evaluate(focusState, SCROLLER);
    if (!state?.fully_inside || Object.keys(state.hits || {}).some((by) => by !== 'action-bar')) resized.push({ label, ...state });
  }
  await fieldOf(finding, 'Наблюдения').click();
  await page.keyboard.type(' Дополнено с клавиатуры.');
  const typed = await page.evaluate(focusState, SCROLLER);
  await shot(page, `${viewport.name}-keyboard-focused-input`);
  summary.keyboard_resized = { viewport_height_px: bandBottom, problems: resized, while_typing: typed };
  check(`${viewport.name} viewport shrunk to ${bandBottom}px: focused fields stay visible`, resized.length === 0, resized.slice(0, 6));
  check(`${viewport.name} typing keeps the field visible`, typed?.fully_inside && !Object.keys(typed.hits || {}).length, typed);
  await context.close();
}

async function validationFlow(viewport, summary) {
  const { api, context, page } = await openDetail(viewport);
  await installHelpers(page);
  const finding = page.locator('section', { has: page.getByRole('heading', { name: 'Результаты выезда' }) });

  await fieldOf(finding, 'Наблюдения').fill('');
  await finding.getByRole('button', { name: 'Сохранить на сервере' }).click();
  const native = await page.evaluate(focusState, SCROLLER);
  await shot(page, `${viewport.name}-validation-required`);
  check(`${viewport.name} required field: focus lands on a visible invalid field`, /Наблюдения/.test(native?.target || '') && native.fully_inside && !Object.keys(native.hits || {}).length, native);
  check(`${viewport.name} required field: nothing was sent`, api.writes('/api/anomaly-inspections/41/finding').length === 0);
  await fieldOf(finding, 'Наблюдения').fill('Листья подвяли на северной стороне поля.');

  api.override('PUT', '/api/anomaly-inspections/41/finding', () => ({ status: 422, body: { detail: 'invalid' } }));
  await finding.getByRole('button', { name: 'Сохранить на сервере' }).click();
  const alert = finding.getByRole('alert');
  await alert.waitFor();
  const notice = await alert.evaluate((element, selector) => {
    const port = document.querySelector(selector).getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { text: element.textContent, hits: window.__overlayHits(element, selector), fully_inside: box.top >= port.top - 0.5 && box.bottom <= port.bottom + 0.5 };
  }, SCROLLER);
  await shot(page, `${viewport.name}-validation-server-notice`);
  check(`${viewport.name} server error notice is visible and uncovered`, notice.fully_inside && !Object.keys(notice.hits || {}).length, notice);
  api.clearOverride('PUT', '/api/anomaly-inspections/41/finding');

  api.override('POST', '/api/anomaly-inspections/41/submit', () => ({ status: 409, body: { detail: 'stale' } }));
  await scrollTo(page, 0);
  await page.getByRole('button', { name: 'Отправить на проверку' }).click();
  const workflow = page.locator(`${SCROLLER} > div > p[role="alert"]`);
  await workflow.waitFor();
  const shownAtOnce = await workflow.evaluate((element, selector) => {
    const port = document.querySelector(selector).getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { inside: box.top >= port.top && box.bottom <= port.bottom, hits: window.__overlayHits(element, selector) };
  }, SCROLLER);
  await workflow.scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  const afterScroll = await workflow.evaluate((element, selector) => window.__overlayHits(element, selector), SCROLLER);
  await shot(page, `${viewport.name}-validation-workflow-notice`);
  summary.workflow_notice = { visible_without_scrolling: shownAtOnce, after_scroll_hits: afterScroll };
  check(`${viewport.name} workflow error notice is reachable and uncovered`, afterScroll && !Object.keys(afterScroll).length, { shownAtOnce, afterScroll });
  await context.close();
}

async function tapTargetFlow(viewport, summary) {
  const { context, page } = await openDetail(viewport);
  const small = await page.evaluate(([limit]) => [...document.querySelectorAll('main a[href], main button, main select, main textarea, main input:not(.sr-only), main label:has(input[type="file"])')]
    .filter((element) => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden')
    .map((element) => { const box = element.getBoundingClientRect(); return { target: (element.textContent || element.getAttribute('aria-label') || element.tagName).trim().slice(0, 36), width: Math.round(box.width * 10) / 10, height: Math.round(box.height * 10) / 10 }; })
    .filter((item) => item.width < limit || item.height < limit), [TARGET_SIZE_PX]);
  summary.small_tap_targets = small;
  check(`${viewport.name} tap targets are at least ${TARGET_SIZE_PX}px`, small.length === 0, small);
  await context.close();
}

async function preservationFlow(viewport) {
  const { api, context, page, pageErrors } = await openDetail(viewport);
  const finding = page.locator('section', { has: page.getByRole('heading', { name: 'Результаты выезда' }) });
  const badge = (text) => finding.getByRole('status').filter({ hasText: text }).waitFor();
  const putCount = () => api.writes('/api/anomaly-inspections/41/finding').length;

  await badge('Синхронизировано');
  await finding.getByRole('button', { name: 'Сохранить локально' }).click();
  await badge('Сохранено локально');
  check(`${viewport.name} saveLocal shows the local badge and sends nothing`, putCount() === 0);
  await finding.getByRole('button', { name: 'Сохранить на сервере' }).click();
  await badge('Синхронизировано');
  check(`${viewport.name} save sends the finding once`, putCount() === 1, { puts: putCount() });

  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await finding.getByRole('button', { name: 'Сохранить на сервере' }).click();
  await badge('Ожидает синхронизации');
  check(`${viewport.name} offline save queues pending_sync without a request`, putCount() === 1, { puts: putCount() });
  await shot(page, `${viewport.name}-pending-sync-badge`);

  const photos = page.locator('section', { has: page.getByRole('heading', { name: 'Фотофиксация' }) });
  await photos.locator('input[type="file"]').setInputFiles({ name: 'offline.jpg', mimeType: 'image/jpeg', buffer: PNG_BYTES });
  await photos.getByRole('alert').filter({ hasText: 'Фото не хранится офлайн' }).waitFor();
  check(`${viewport.name} offline photo is refused and never stored`, api.writes('/api/anomaly-inspections/41/photos').length === 0);

  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await badge('Синхронизировано');
  const synced = api.writes('/api/anomaly-inspections/41/finding').at(-1);
  check(`${viewport.name} reconnect synchronizes the pending draft`, putCount() >= 2 && synced.body?.sync_state === 'pending_sync', { puts: putCount(), sync_state: synced?.body?.sync_state });

  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await finding.getByRole('button', { name: 'Сохранить на сервере' }).click();
  await badge('Ожидает синхронизации');
  api.override('PUT', '/api/anomaly-inspections/41/finding', () => ({ status: 409, body: { detail: 'stale' } }));
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await badge('Конфликт');
  const conflict = await finding.getByRole('status').textContent();
  check(`${viewport.name} version conflict shows the conflict badge`, conflict === 'Конфликт: серверная версия новее', conflict);
  api.clearOverride('PUT', '/api/anomaly-inspections/41/finding');

  await page.getByRole('button', { name: 'Отправить на проверку' }).click();
  const submitted = await waitForWrite(api, '/api/anomaly-inspections/41/submit');
  check(`${viewport.name} submit button posts the version`, submitted.length === 1 && submitted[0].body?.expected_version === 4, submitted.map((item) => item.body));
  check(`${viewport.name} preservation flow has no page errors`, pageErrors.length === 0, pageErrors);
  await context.close();

  const assigned = await openDetail(viewport, { id: 42 });
  await assigned.page.getByRole('button', { name: 'Начать осмотр' }).click();
  const started = await waitForWrite(assigned.api, '/api/anomaly-inspections/42/start');
  check(`${viewport.name} start button posts the version`, started.length === 1 && started[0].body?.expected_version === 4, started.map((item) => item.body));
  await assigned.context.close();
}

async function wideFlow(viewport) {
  const { context, page } = await openDetail(viewport);
  await scrollTo(page, 420);
  const layout = await page.evaluate((selector) => {
    const article = document.querySelector(selector);
    const header = article.querySelector(':scope > header');
    const style = getComputedStyle(header);
    const articleStyle = getComputedStyle(article);
    return {
      width: window.innerWidth,
      position: style.position, top: style.top, z_index: style.zIndex, background: style.backgroundColor, backdrop: style.backdropFilter,
      pinned_at: Math.round(header.getBoundingClientRect().top),
      article_padding_top: articleStyle.paddingTop, article_margin_top: articleStyle.marginTop, article_scroll_padding_top: articleStyle.scrollPaddingTop,
      article_fills_main: Math.round(article.getBoundingClientRect().height) === Math.round(document.querySelector('main').getBoundingClientRect().height),
    };
  }, SCROLLER);
  report.wide.push(layout);
  await shot(page, `wide-${viewport.width}x${viewport.height}-scrolled`);
  check(`${viewport.width}x${viewport.height} keeps the sticky header layout`, layout.position === 'sticky' && layout.top === '64px' && layout.z_index === '20'
    && layout.article_padding_top === '64px' && layout.article_margin_top === '0px' && ['auto', '0px'].includes(layout.article_scroll_padding_top) && layout.article_fills_main, layout);
  await context.close();
}

let failure = null;
try {
  for (const viewport of PHONES) {
    const summary = {};
    report.phones[viewport.name] = summary;
    await scrollFlow(viewport, summary);
    await focusFlow(viewport, summary);
    await softKeyboardFlow(viewport, summary);
    await validationFlow(viewport, summary);
    await tapTargetFlow(viewport, summary);
    await preservationFlow(viewport);
  }
  for (const viewport of WIDE) await wideFlow(viewport);
} catch (error) {
  failure = error;
  check('flow completed', false, String(error?.stack || error).slice(0, 500));
} finally {
  await browser.close();
  await server.close();
}

const foreign = [...new Set(report.foreign_requests)];
report.foreign_requests = foreign;
check('only the font stylesheet asked to leave loopback, and it was refused', foreign.every((url) => url.startsWith('https://fonts.googleapis.com/')), foreign);
const failed = checks.filter((item) => !item.ok);
report.checks = { total: checks.length, passed: checks.length - failed.length, failed };
if (evidenceDirectory) {
  await mkdir(evidenceDirectory, { recursive: true });
  await writeFile(path.join(evidenceDirectory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}
console.log(JSON.stringify({ total: checks.length, passed: checks.length - failed.length, failed: failed.length }));
process.exit(failed.length || failure ? 1 : 0);
