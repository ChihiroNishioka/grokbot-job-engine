import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page, type Route } from '@playwright/test';

const token = 'dummy-dashboard-token-00000000000000000000000000000000';
const jobId = 'J-000001';
const safeJob = {
  job_id: jobId, status: 'queued', status_label: '承認待ち', requester: '家族A', created_at: '2026-11-14T00:00:00.000Z',
  attempts: 0, max_attempts: 3, allowed_capabilities: ['booking'], reason_code: 'needs_review',
  expected: { status: 'queued', policy_decision: 'hold', attempts: 0, updated_at: 1794600000000 },
  request_present: true, result_present: false, error_code: null,
  can_approve: true, can_reject: true, can_retry: false,
};
const retryJob = {
  ...safeJob,
  job_id: 'J-000002', status: 'failed', status_label: '失敗', attempts: 1,
  expected: { status: 'failed', policy_decision: 'allow', attempts: 1, updated_at: 1794600001000 },
  can_approve: false, can_reject: false, can_retry: true,
};
const emptyOverview = {
  period: 'today', dimension: 'status',
  cards: {
    today: { total: 0, previous: 0, difference: 0, percent: null },
    week: { total: 0, previous: 0, difference: 0, percent: null },
    month: { total: 0, previous: 0, difference: 0, percent: null },
  },
  series: [], buckets: [], jobs: [], tokens: '未記録', bot_metrics: [],
};
type JsonResponse = { status?: number; body: unknown };
type ActionRequest = { jobId: string; action_id: string; action: string };
type RevealRequest = { jobId: string; action_id: string; part: string };
type UiMock = {
  setOverviewResponse: (handler: () => Promise<JsonResponse>) => void;
  setActionNeedsReauth: (value: boolean) => void;
  setRevealNeedsReauth: (value: boolean) => void;
  setSessionExpired: (value: boolean) => void;
  setActionResponse: (value: JsonResponse | null) => void;
  actionRequests: ActionRequest[];
  revealRequests: RevealRequest[];
};

function response(route: Route, value: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
}

async function mockApp(page: Page): Promise<UiMock> {
  let approvalsAvailable = true;
  let failuresAvailable = true;
  let overviewResponse: () => Promise<JsonResponse> = async () => ({ body: emptyOverview });
  let actionNeedsReauth = false;
  let actionReauthUsed = false;
  let revealNeedsReauth = false;
  let revealReauthUsed = false;
  let actionResponse: JsonResponse | null = null;
  let sessionExpired = false;
  const actionRequests: ActionRequest[] = [];
  const revealRequests: RevealRequest[] = [];
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/api/session' && sessionExpired) {
      return response(route, { error: { code: 'UNAUTHORIZED' } }, 401);
    }
    if (request.method() === 'GET' && url.pathname === '/api/overview') {
      const result = await overviewResponse();
      return response(route, result.body, result.status ?? 200);
    }
    if (request.method() === 'GET' && url.pathname === '/api/inbox/approvals') return response(route, { jobs: approvalsAvailable ? [safeJob] : [] });
    if (request.method() === 'GET' && url.pathname === '/api/inbox/failures') return response(route, { jobs: failuresAvailable ? [retryJob] : [] });
    if (request.method() === 'GET' && /^\/api\/jobs\/J-\d{6,}$/.test(url.pathname)) {
      return response(route, { job: url.pathname.endsWith(jobId) ? safeJob : retryJob });
    }
    if (request.method() === 'GET' && /^\/api\/jobs\/J-\d{6,}\/trace$/.test(url.pathname)) return response(route, { events: [], runs: [] });
    if (request.method() === 'POST' && /^\/api\/jobs\/J-\d{6,}\/actions$/.test(url.pathname)) {
      const body = request.postDataJSON() as Omit<ActionRequest, 'jobId'>;
      const targetJobId = url.pathname.split('/')[3] ?? '';
      actionRequests.push({ jobId: targetJobId, ...body });
      if (actionNeedsReauth && !actionReauthUsed) {
        actionReauthUsed = true;
        return response(route, { error: { code: 'REAUTH_REQUIRED', message: '再ログインが必要です。' } }, 403);
      }
      if (actionResponse) return response(route, actionResponse.body, actionResponse.status ?? 200);
      if (body.action === 'approve' || body.action === 'reject') approvalsAvailable = false;
      if (body.action === 'retry') failuresAvailable = false;
      return response(route, { outcome: 'applied' });
    }
    if (request.method() === 'POST' && /^\/api\/jobs\/J-\d{6,}\/reveal$/.test(url.pathname)) {
      const body = request.postDataJSON() as Omit<RevealRequest, 'jobId'>;
      const targetJobId = url.pathname.split('/')[3] ?? '';
      revealRequests.push({ jobId: targetJobId, ...body });
      if (revealNeedsReauth && !revealReauthUsed) {
        revealReauthUsed = true;
        return response(route, { error: { code: 'REAUTH_REQUIRED', message: '再ログインが必要です。' } }, 403);
      }
      return response(route, { part: body.part, text: '本文 <em>ダミー</em>' });
    }
    return route.continue();
  });
  return {
    setOverviewResponse: handler => { overviewResponse = handler; },
    setActionNeedsReauth: value => { actionNeedsReauth = value; actionReauthUsed = false; },
    setRevealNeedsReauth: value => { revealNeedsReauth = value; revealReauthUsed = false; },
    setSessionExpired: value => { sessionExpired = value; },
    setActionResponse: value => { actionResponse = value; },
    actionRequests,
    revealRequests,
  };
}

async function screenshot(page: Page, name: string) {
  const directory = process.env.SCREENSHOT_DIR ?? tmpdir();
  mkdirSync(directory, { recursive: true });
  const width = page.viewportSize()?.width ?? 'unknown';
  const title = test.info().title.replace(/[^A-Za-z0-9-]+/g, '-');
  await page.screenshot({ path: join(directory, `dashboard-${width}-${title}-${name}.png`), fullPage: true });
}

async function expectNoHorizontalOverflow(page: Page) {
  const widths = await page.evaluate(() => ({ client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  expect(widths.scroll).toBeLessThanOrEqual(widths.client);
}

async function login(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'ログイン' })).toBeVisible();
  await page.locator('#login-token').fill(token);
  await page.getByRole('button', { name: 'ログイン' }).click();
  await expect(page.getByRole('heading', { name: '概況' })).toBeVisible();
}

for (const width of [1280, 390]) {
  test(`D31 and D32 dashboard states at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const mock = await mockApp(page);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'ログイン' })).toBeVisible();
    await screenshot(page, 'login');
    await expectNoHorizontalOverflow(page);
    await page.locator('#login-token').fill(token);
    await page.getByRole('button', { name: 'ログイン' }).click();
    await expect(page.getByRole('heading', { name: '概況' })).toBeVisible();
    await expect(page.locator('.period-tabs').first().getByRole('button', { name: '今日' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('該当するジョブはありません')).toBeVisible();
    await screenshot(page, 'empty');
    await expectNoHorizontalOverflow(page);

    let release: (() => void) | undefined;
    const gate = new Promise<JsonResponse>(resolve => { release = () => resolve({ body: emptyOverview }); });
    mock.setOverviewResponse(() => gate);
    await page.locator('.period-tabs').first().getByRole('button', { name: '今週' }).click();
    await expect(page.getByText('読み込み中')).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(1);
    await screenshot(page, 'loading');
    await expectNoHorizontalOverflow(page);
    release?.();
    await expect(page.getByText('該当するジョブはありません')).toBeVisible();

    mock.setOverviewResponse(async () => ({ status: 500, body: { error: { code: 'INTERNAL', message: '更新できません' } } }));
    await page.locator('.period-tabs').first().getByRole('button', { name: '今月' }).click();
    await expect(page.getByText('更新できません')).toBeVisible();
    await expect(page.getByRole('button', { name: '再試行' })).toBeVisible();
    await screenshot(page, 'error');
    await expectNoHorizontalOverflow(page);
    mock.setOverviewResponse(async () => ({ body: emptyOverview }));
    await page.getByRole('button', { name: '再試行' }).click();
    await expect(page.getByText('該当するジョブはありません')).toBeVisible();

    await page.getByRole('button', { name: '承認待ち' }).click();
    await expect(page.getByRole('heading', { name: '承認待ち' })).toBeVisible();
    await expect(page.getByText(jobId)).toBeVisible();
    await screenshot(page, 'approvals');
    await expectNoHorizontalOverflow(page);
    await page.getByRole('button', { name: '失敗' }).click();
    await expect(page.getByRole('heading', { name: '失敗' })).toBeVisible();
    await expect(page.getByText(retryJob.job_id)).toBeVisible();
    await screenshot(page, 'failures');
    await expectNoHorizontalOverflow(page);
    await page.getByRole('button', { name: retryJob.job_id }).click();
    await expect(page.getByRole('heading', { name: `ジョブ ${retryJob.job_id}` })).toBeVisible();
    await screenshot(page, 'detail');
    await expectNoHorizontalOverflow(page);
    await page.getByRole('button', { name: '本文を表示' }).click();
    await expect(page.getByText('本文 <em>ダミー</em>', { exact: true })).toBeVisible();
    await expect(page.locator('main em')).toHaveCount(0);
    await screenshot(page, 'reveal');
    await expectNoHorizontalOverflow(page);
  });
}

test('D31 failed overview refresh leaves mutations unavailable', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const mock = await mockApp(page);
  await login(page);
  mock.setOverviewResponse(async () => ({ status: 500, body: { error: { code: 'INTERNAL', message: '更新できません' } } }));
  await page.locator('.period-tabs').first().getByRole('button', { name: '今週' }).click();
  await expect(page.getByText('更新できません')).toBeVisible();
  await expect(page.getByRole('button', { name: '承認する' })).toHaveCount(0);
});

const nonEmptyOverview = {
  ...emptyOverview,
  cards: {
    today: { total: 2, previous: 1, difference: 1, percent: 100 },
    week: { total: 2, previous: 1, difference: 1, percent: 100 },
    month: { total: 2, previous: 1, difference: 1, percent: 100 },
  },
  series: [
    { id: 'status:承認待ち', label: '承認待ち', color: '#d6a51d' },
    { id: 'status:失敗', label: '失敗', color: '#c43d3d' },
  ],
  buckets: [{
    start: 1794600000000, end: 1794603600000, includeEnd: false, label: '00:00',
    counts: { 'status:承認待ち': 1, 'status:失敗': 1 }, previous_total: 1,
    jobs: [{ series_id: 'status:承認待ち', job: safeJob }, { series_id: 'status:失敗', job: retryJob }],
  }],
  jobs: [safeJob, retryJob],
};

for (const width of [1280, 390]) {
  test(`D14 chart renders current and previous counts at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const mock = await mockApp(page);
    mock.setOverviewResponse(async () => ({ body: nonEmptyOverview }));
    await login(page);
    await expect(page.locator('.bar-segment')).toHaveCount(2);
    await expect(page.locator('.previous-line')).toHaveCount(1);
    await expect(page.locator('.bar-segment').first()).toBeVisible();
    await expect(page.locator('.previous-line').first()).toBeVisible();
    await expect(page.getByText('更新できません')).toHaveCount(0);
    const approvalLegend = page.locator('.legend-button').filter({ hasText: '承認待ち' });
    await approvalLegend.click();
    await expect(approvalLegend).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.job-open')).toHaveCount(1);
    await approvalLegend.click();
    await expect(approvalLegend).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.job-open')).toHaveCount(2);
    await expectNoHorizontalOverflow(page);
  });
}

async function openJob(page: Page, pageName: '承認待ち' | '失敗', id: string) {
  await page.getByRole('button', { name: pageName }).click();
  await expect(page.getByRole('heading', { name: pageName })).toBeVisible();
  await page.getByRole('button', { name: id }).click();
  await expect(page.getByRole('heading', { name: `ジョブ ${id}` })).toBeVisible();
}

async function completeReauthentication(page: Page) {
  await page.locator('#reauth-token').fill(token);
  await page.getByRole('button', { name: '再ログイン' }).click();
}

for (const width of [1280, 390]) {
  test(`D21 cancelled approval is not replayed after reauthentication at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const mock = await mockApp(page);
    mock.setRevealNeedsReauth(true);
    await login(page);
    await page.getByRole('button', { name: '承認待ち' }).click();
    await page.getByRole('button', { name: '承認する' }).click();
    await expect(page.getByRole('dialog', { name: '承認の確認' })).toBeVisible();
    await screenshot(page, 'approval-confirm');
    await expectNoHorizontalOverflow(page);
    await page.getByRole('button', { name: '戻る' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(mock.actionRequests).toHaveLength(0);
    await openJob(page, '承認待ち', jobId);
    await page.getByRole('button', { name: '本文を表示' }).click();
    await expect(page.getByRole('dialog', { name: '再ログインが必要です' })).toBeVisible();
    await screenshot(page, 'reauth');
    await expectNoHorizontalOverflow(page);
    await completeReauthentication(page);
    await expect(page.getByText('本文 <em>ダミー</em>', { exact: true })).toBeVisible();
    await expect(mock.actionRequests).toHaveLength(0);
    await expect(mock.revealRequests).toHaveLength(2);
    await expectNoHorizontalOverflow(page);
  });

  test(`D23 cancelled retry is not replayed after Escape and reauthentication at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const mock = await mockApp(page);
    mock.setRevealNeedsReauth(true);
    await login(page);
    await page.getByRole('button', { name: '失敗' }).click();
    await page.getByRole('button', { name: '再実行する' }).click();
    await expect(page.getByRole('dialog', { name: '再実行の確認' })).toBeVisible();
    await screenshot(page, 'retry-confirm');
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(mock.actionRequests).toHaveLength(0);
    await openJob(page, '失敗', retryJob.job_id);
    await page.getByRole('button', { name: '本文を表示' }).click();
    await expect(page.getByRole('dialog', { name: '再ログインが必要です' })).toBeVisible();
    await completeReauthentication(page);
    await expect(page.getByText('本文 <em>ダミー</em>', { exact: true })).toBeVisible();
    await expect(mock.actionRequests).toHaveLength(0);
    await expect(mock.revealRequests).toHaveLength(2);
    await expectNoHorizontalOverflow(page);
  });

  test(`D04 expired API session returns to login at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const mock = await mockApp(page);
    await login(page);
    mock.setOverviewResponse(async () => ({ status: 401, body: { error: { code: 'UNAUTHORIZED' } } }));
    await page.getByRole('button', { name: '更新' }).click();
    await expect(page.getByRole('heading', { name: 'ログイン' })).toBeVisible();
    await expect(page.locator('#owner-view')).toBeHidden();
  });

  test(`D04 session expiry during reauthentication returns to login at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const mock = await mockApp(page);
    mock.setActionNeedsReauth(true);
    await login(page);
    await page.getByRole('button', { name: '承認待ち' }).click();
    await page.getByRole('button', { name: '承認する' }).click();
    await page.getByRole('button', { name: '実行する' }).click();
    await expect(page.locator('#reauth-dialog')).toBeVisible();
    mock.setSessionExpired(true);
    await page.route('**/reauth', route => response(route, { error: { code: 'UNAUTHORIZED' } }, 401));
    await completeReauthentication(page);
    await expect(page.getByRole('heading', { name: 'ログイン' })).toBeVisible();
    await expect(page.locator('#owner-view')).toBeHidden();
  });

  if (width === 390) {
    test('D32 mobile account shows owner identity and logout', async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await mockApp(page);
      await login(page);
      await expect(page.locator('.mobile-account .owner-label')).toBeVisible();
      await expect(page.getByRole('button', { name: 'ログアウト' })).toBeVisible();
      await screenshot(page, 'mobile-account');
      await expectNoHorizontalOverflow(page);
      await page.getByRole('button', { name: 'ログアウト' }).click();
      await expect(page.getByRole('heading', { name: 'ログイン' })).toBeVisible();
    });
  }

  test(`D21 confirmed approval resumes once and refreshes the inbox at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const mock = await mockApp(page);
    mock.setActionNeedsReauth(true);
    await login(page);
    await page.getByRole('button', { name: '承認待ち' }).click();
    await expect(page.getByRole('button', { name: '却下する' })).toBeVisible();
    await page.getByRole('button', { name: '却下する' }).click();
    await expect(page.getByRole('dialog', { name: '却下の確認' })).toBeVisible();
    await page.getByRole('button', { name: '戻る' }).click();
    await page.getByRole('button', { name: '承認する' }).click();
    const confirmation = page.getByRole('dialog', { name: '承認の確認' });
    await expect(confirmation).toBeVisible();
    await expect(confirmation.getByText('booking')).toBeVisible();
    await screenshot(page, 'approval-confirm');
    await expectNoHorizontalOverflow(page);
    await page.getByRole('button', { name: '実行する' }).click();
    await expect(page.getByRole('dialog', { name: '再ログインが必要です' })).toBeVisible();
    await screenshot(page, 'reauth');
    await expectNoHorizontalOverflow(page);
    await completeReauthentication(page);
    await expect(page.getByText('該当するジョブはありません')).toBeVisible();
    await expect(mock.actionRequests).toHaveLength(2);
    expect(mock.actionRequests.map(item => item.action)).toEqual(['approve', 'approve']);
    expect(mock.actionRequests[1]?.action_id).toBe(mock.actionRequests[0]?.action_id);
    await screenshot(page, 'approval-updated');
    await expectNoHorizontalOverflow(page);
  });

  test(`D21 failed approval is not replayed after its dialog closes at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const mock = await mockApp(page);
    mock.setActionResponse({ status: 500, body: { error: { code: 'INTERNAL', message: '操作できませんでした。' } } });
    mock.setRevealNeedsReauth(true);
    await login(page);
    await page.getByRole('button', { name: '承認待ち' }).click();
    await page.getByRole('button', { name: '承認する' }).click();
    await page.getByRole('button', { name: '実行する' }).click();
    await expect(page.getByText('操作できませんでした。')).toBeVisible();
    await expect(mock.actionRequests).toHaveLength(1);
    await page.getByRole('button', { name: '戻る' }).click();
    await openJob(page, '承認待ち', jobId);
    await page.getByRole('button', { name: '本文を表示' }).click();
    await expect(page.getByRole('dialog', { name: '再ログインが必要です' })).toBeVisible();
    await completeReauthentication(page);
    await expect(page.getByText('本文 <em>ダミー</em>', { exact: true })).toBeVisible();
    await expect(mock.actionRequests).toHaveLength(1);
    await expectNoHorizontalOverflow(page);
  });
}
