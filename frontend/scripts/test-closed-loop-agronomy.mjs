import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = file => readFileSync(resolve(root, file), 'utf8');
const page = read('src/pages/AgronomyPlansPage.jsx');
const map = read('src/components/Agronomy/AgronomyCaseMap.jsx');
const api = read('src/api/closedLoopAgronomy.js');
const app = read('src/App.jsx');
const roles = read('src/config/roleAccess.js');
const offline = read('src/offline/offlineScoutingStore.js');
const vocabulary = read('src/config/canonicalLifecycle.js');
const schedule = read('src/utils/workSchedule.js');

for (const value of ['open','overdue','pending_verification','improved','ineffective']) assert.ok(page.includes(value));
// One canonical verification vocabulary (TASK_225) shared by every page.
for (const value of ['PENDING_DATA','IMPROVED','NO_MATERIAL_CHANGE','WORSENED','QUALITY_BLOCKED','PROVIDER_DEGRADED']) assert.ok(vocabulary.includes(value));
assert.ok(page.includes('VERIFICATION_STATUS') && page.includes('planStatusLabel') && page.includes('planStatusTone'));
for (const value of ['createAgronomyDraft','addAgronomyWork','transitionAgronomyWork','reevaluateAgronomyPlan']) assert.ok(page.includes(value) && api.includes(value));
assert.ok(app.includes("'/agronomy-plans': 'agronomy-plans'") && app.includes('<AgronomyPlansPage'));
assert.ok(roles.includes("'agronomy-plans'") && page.includes("user?.role !== 'viewer'"));
assert.ok(offline.includes('saveAgronomyDraft') && offline.includes('FORBIDDEN_KEY'));
assert.ok(map.includes("map.off('load'") && map.includes('removeLayer') && map.includes('removeSource') && map.includes('removeControl') && map.includes('controller.abort()') && map.includes('map.remove()'));
assert.ok(page.includes('min-h-11') && page.includes('role="status"') && page.includes('overflow-y-auto'));
// TASK_226 C12: raw datetime text in state, converted only on submit.
assert.ok(!/new Date\(e\.target\.value\)/.test(page) && !/toISOString\(\)/.test(page));
assert.ok(page.includes('validateWorkSchedule(work)') && page.includes("setWorkField('dueInput', e.target.value)"));
assert.ok(schedule.includes('parseTashkentDateTimeInput'));
assert.ok(page.includes("queueState === 'error'") && page.includes('Отсутствие строк здесь не означает отсутствие планов'));
// TASK_271 (AGR-01): the approval control is offered only to an independent
// agronomist; missing identity data fails closed; the server stays final.
assert.ok(page.includes("user.role !== 'agronomist'") && page.includes('userId === creatorId') && page.includes('detail?.created_by_id'));
assert.ok(page.includes('knownId(user.enterprise_id) !== planEnterpriseId') && page.includes("user?.is_active !== true"));
assert.ok(page.includes('План утверждает другой уполномоченный агроном предприятия, а не автор плана.'));
assert.equal(page.match(/>Согласовать</g)?.length, 1, 'one approval control');
assert.ok(/approval\.allowed && <button[^\n]*?onClick=\{\(\)=>act\('approve'\)\}>Согласовать</.test(page), 'the control renders only when allowed');
assert.ok(page.includes("operation === 'approve' && !approvalAccess(user, detail).allowed) return;"), 'act() re-checks before sending');
assert.ok(page.includes("import { addAgronomyWork, createAgronomyDraft, getAgronomyPlan, getAgronomySummary, listAgronomyPlans, reevaluateAgronomyPlan, transitionAgronomyPlan, transitionAgronomyWork } from '../api/closedLoopAgronomy';"), 'no extra API call decides approval');
console.log(JSON.stringify({ status: 'PASS', suite: 'TASK_220 frontend contract (TASK_226 alignment, TASK_271 AGR-01)', assertions: 38 }));
