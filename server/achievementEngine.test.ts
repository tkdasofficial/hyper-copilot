import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeTaskIntent,
  buildInitialAcknowledgement,
  detectAchievementFromEvent,
  type ExecutionEventRecord,
} from './achievementEngine.ts';

test('simple conversational questions do not trigger artificial multi-stage orchestration', () => {
  const intent = analyzeTaskIntent('What is a canonical tag in SEO?');
  assert.equal(intent.isMultiStage, false);
  assert.equal(intent.requiresWebsiteCrawl, false);
  assert.equal(intent.requiresDomainDiagnosis, false);
  assert.equal(intent.requiresRepoInspection, false);
});

test('website audit requests trigger real discovery and crawl agents', () => {
  const intent = analyzeTaskIntent('Audit https://example.com and find all technical SEO problems.');
  assert.equal(intent.isMultiStage, true);
  assert.equal(intent.requiresWebsiteCrawl, true);
  assert.equal(intent.requiresDomainDiagnosis, true);
  assert.equal(intent.extractedWebsiteUrl, 'https://example.com');
  assert.ok(intent.selectedAgents.includes('Website Crawler Agent'));
  const ack = buildInitialAcknowledgement(intent);
  assert.ok(ack.includes('crawl'));
});

test('deployment requests are flagged for human approval safety gating', () => {
  const intent = analyzeTaskIntent('Audit https://example.com and deploy to production on Firebase.');
  assert.equal(intent.requestsDeploymentOrDestructiveAction, true);
  assert.ok(buildInitialAcknowledgement(intent).toLowerCase().includes('confirmation'));
});

test('achievement detection verifies evidence and prevents duplicate emissions', () => {
  const emitted = new Set<string>();
  const emptyCrawl: ExecutionEventRecord = {
    id: 'evt-0',
    taskId: 'task-1',
    eventType: 'crawl_completed',
    actor: 'Website Crawler Agent',
    status: 'completed',
    evidence: { targetUrl: 'https://example.com', pagesCrawled: 0 },
    durationMs: 120,
    createdAt: new Date().toISOString(),
  };
  assert.equal(detectAchievementFromEvent(emptyCrawl, emitted), null);

  const realCrawl: ExecutionEventRecord = {
    id: 'evt-1',
    taskId: 'task-1',
    eventType: 'crawl_completed',
    actor: 'Website Crawler Agent',
    status: 'completed',
    evidence: {
      targetUrl: 'https://example.com',
      pagesCrawled: 4,
      overallScore: 82,
      issueCount: 5,
      criticalCount: 1,
      highCount: 2,
    },
    durationMs: 2400,
    createdAt: new Date().toISOString(),
  };
  const first = detectAchievementFromEvent(realCrawl, emitted);
  assert.ok(first);
  assert.equal(first.category, 'website_intelligence');
  assert.equal(first.verificationStatus, 'verified');
  assert.equal(first.metrics.pagesCrawled, 4);

  // Duplicate event must be suppressed
  const second = detectAchievementFromEvent(realCrawl, emitted);
  assert.equal(second, null);
});

test('tool failures emit honest failure achievement records instead of fake success', () => {
  const emitted = new Set<string>();
  const failEvent: ExecutionEventRecord = {
    id: 'evt-fail',
    taskId: 'task-2',
    eventType: 'tool_failed',
    actor: 'Website Crawler Agent',
    status: 'failed',
    evidence: { tool: 'crawl_website', error: 'Connection timed out' },
    durationMs: 5000,
    createdAt: new Date().toISOString(),
  };
  const ach = detectAchievementFromEvent(failEvent, emitted);
  assert.ok(ach);
  assert.equal(ach.verificationStatus, 'failed');
  assert.equal(ach.complexity, 'error');
});
