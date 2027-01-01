export type NavModule =
  | 'dashboard'
  | 'agent'
  | 'projects'
  | 'explorer'
  | 'audit'
  | 'keywords'
  | 'serp'
  | 'competitors'
  | 'content'
  | 'technical'
  | 'images'
  | 'codebase'
  | 'editor'
  | 'terminal'
  | 'jobs'
  | 'reports'
  | 'integrations'
  | 'vault'
  | 'monitoring'
  | 'settings';

export type ModelTier = 'fast' | 'general' | 'deep';
export type IssueSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface Project {
  id: string;
  ownerId: string;
  name: string;
  websiteUrl: string;
  description?: string;
  autonomyLevel: number;
  repoUrl?: string;
  lastHealthScore?: number;
  lastCrawlAt?: string;
  crawlMaxPages: number;
  crawlMaxDepth: number;
  crawlDelayMs: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface ExtractedImage {
  src: string;
  alt: string;
  hasAlt: boolean;
  width?: string;
  height?: string;
  loading?: string;
  format: string;
  isModernFormat: boolean;
}

export interface ExtractedLink {
  href: string;
  text: string;
  isInternal: boolean;
  rel?: string;
}

export interface CrawledPage {
  url: string;
  finalUrl: string;
  statusCode: number;
  redirected: boolean;
  responseTimeMs: number;
  contentType: string;
  htmlSizeBytes: number;
  title: string;
  titleLength: number;
  metaDescription: string;
  metaDescriptionLength: number;
  canonical: string;
  robotsMeta: string;
  viewport: string;
  lang: string;
  h1: string[];
  h2Count: number;
  h3Count: number;
  headingOutline: Array<{ level: string; text: string }>;
  wordCount: number;
  openGraph: Record<string, string>;
  twitterCard: Record<string, string>;
  structuredDataTypes: string[];
  structuredDataCount: number;
  structuredDataValid: boolean;
  structuredDataErrors: string[];
  images: ExtractedImage[];
  internalLinks: ExtractedLink[];
  externalLinks: ExtractedLink[];
  scriptCount: number;
  stylesheetCount: number;
  hasHttps: boolean;
  securityHeaders: {
    hsts: boolean;
    csp: boolean;
    xContentTypeOptions: boolean;
    xFrameOptions: boolean;
    referrerPolicy: boolean;
  };
  fetchedAt: string;
  error?: string;
}

export interface SeoIssue {
  id: string;
  severity: IssueSeverity;
  category: 'technical' | 'onpage' | 'content' | 'image' | 'security' | 'indexability';
  title: string;
  description: string;
  affectedUrl: string;
  evidence: string;
  rootCause: string;
  recommendedSolution: string;
  estimatedImpact: 'High' | 'Medium' | 'Low';
  difficulty: 'Easy' | 'Moderate' | 'Complex';
  priority: number;
  status: 'open' | 'verified' | 'ignored';
}

export interface ScoreBreakdown {
  overall: number;
  technical: number;
  onPage: number;
  content: number;
  image: number;
  security: number;
  indexability: number;
  formulaNote: string;
  weights: Record<string, string>;
}

export interface AuditSummary {
  id?: string;
  url: string;
  auditedAt: string;
  pagesAnalyzed: number;
  scores: ScoreBreakdown;
  issues: SeoIssue[];
  counts: Record<IssueSeverity, number>;
  duplicateTitles: string[];
  duplicateDescriptions: string[];
  orphanCandidates: string[];
}

export interface RobotsRules {
  found: boolean;
  rawPreview: string;
  sitemaps: string[];
  disallowedPaths: string[];
  crawlDelay?: number;
}

export interface DomainDiagnostics {
  domain: string;
  url: string;
  checkedAt: string;
  reachable: boolean;
  statusCode?: number;
  finalUrl?: string;
  responseTimeMs?: number;
  serverHeader?: string;
  headers: Record<string, string>;
  securityHeaders: Record<string, boolean>;
  dnsRecords: {
    a: string[];
    aaaa: string[];
    mx: Array<{ exchange: string; priority: number }>;
    ns: string[];
    txt: string[];
    cname: string[];
  };
  tlsInfo?: {
    authorized: boolean;
    protocol?: string | null;
    issuer?: string;
    subject?: string;
    validFrom?: string;
    validTo?: string;
    daysRemaining?: number;
    error?: string;
  };
  robots?: RobotsRules;
  sitemapUrl?: string;
  sitemapUrlCount?: number;
  error?: string;
}

export interface CrawlResult {
  targetUrl: string;
  startedAt: string;
  finishedAt: string;
  robots: RobotsRules;
  sitemapUrl?: string;
  sitemapUrlsFound: number;
  pages: CrawledPage[];
  audit: AuditSummary;
  skippedByRobots: string[];
}

export interface GroundedSource {
  url: string;
  title?: string;
  type: 'web' | 'maps';
  reviewSnippets?: unknown[];
}

export interface AgentActivityEvent {
  id: string;
  timestamp: string;
  tool: string;
  label: string;
  status: 'completed' | 'failed' | 'running';
  detail: string;
  durationMs: number;
}

export type ChatMessageType =
  | 'normal'
  | 'initial_ack'
  | 'achievement'
  | 'error_recovery'
  | 'approval_request'
  | 'final_report';

export interface ArchiveDownloadArtifact {
  kind: 'zip' | 'file';
  archiveId: string;
  filename: string;
  path?: string;
  url: string;
  sizeBytes?: number;
  revision?: number;
  label: string;
}

export interface ArchiveOpResult {
  op: string;
  path?: string;
  from?: string;
  to?: string;
  ok: boolean;
  message: string;
  linesAdded?: number;
  linesRemoved?: number;
}

export interface ActiveZipMeta {
  archiveId: string;
  name: string;
  extractedCount: number;
  binaryCount?: number;
  revision?: number;
  changeCount?: number;
  canUndo?: boolean;
  framework: string;
  isCodebase: boolean;
  healthScore: number;
  issueCount: number;
  excludedSecretsCount: number;
}

export type DynamicActionKind = 'download' | 'view_code' | 'open_preview';

export interface DynamicResponseAction {
  id: string;
  kind: DynamicActionKind;
  label: string;
  url?: string;
  filename?: string;
  path?: string;
  archiveId?: string;
  buildId?: string;
  command?: string;
  language?: string;
  contentPreview?: string;
  variant?: 'primary' | 'secondary';
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  messageType?: ChatMessageType;
  taskId?: string;
  achievementTitle?: string;
  modelUsed?: string;
  events?: AgentActivityEvent[];
  sources?: GroundedSource[];
  approvalRequired?: {
    action: string;
    reason: string;
    approved?: boolean;
  };
  attachmentName?: string;
  attachmentSubtitle?: string;
  archiveId?: string;
  archiveDownloads?: ArchiveDownloadArtifact[];
  archiveChanges?: ArchiveOpResult[];
  dynamicActions?: DynamicResponseAction[];
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
  archiveMeta?: ActiveZipMeta | null;
}

export interface JobRecord {
  id: string;
  type:
    | 'crawl'
    | 'audit'
    | 'keywords'
    | 'serp'
    | 'competitors'
    | 'codebase'
    | 'terminal'
    | 'report'
    | 'deployment';
  title: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'waiting_approval';
  progress: number;
  currentStep: string;
  logs: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TerminalLogEntry {
  id: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  environment: string;
  startedAt: string;
}

export interface WorkspaceFile {
  path: string;
  content: string;
  originalContent: string;
  source: 'github' | 'upload' | 'manual';
  modified: boolean;
}

export interface RepoMetadata {
  owner: string;
  repo: string;
  defaultBranch: string;
  description: string | null;
  stars: number;
  language: string | null;
  updatedAt: string;
  htmlUrl: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  detectedFramework: string;
  seoFindings: string[];
  securityFindings: string[];
  fileList: Array<{ path: string; size: number; type: 'file' | 'dir' }>;
}

export interface ResearchSnapshot {
  id: string;
  mode: 'keywords' | 'serp' | 'competitors' | 'content_outline' | 'alt_text' | 'local_seo';
  query: string;
  content: string;
  modelUsed: string;
  metricSource: string;
  retrievedAt: string;
  sources: GroundedSource[];
}

export interface SecretMetadata {
  id: string;
  name: string;
  integration: string;
  maskedPreview: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MonitoringSnapshot {
  id: string;
  recordedAt: string;
  overall: number;
  technical: number;
  onPage: number;
  content: number;
  image: number;
  security: number;
  indexability: number;
  pagesAnalyzed: number;
  issueCount: number;
}

export interface ServerHealth {
  ok: boolean;
  geminiConfigured: boolean;
  chatBackend?: string;
  vaultEncryptionConfigured: boolean;
  executionEnvironment: string;
  nodeVersion: string;
  models: Record<ModelTier, { tier: ModelTier; id: string; label: string; description: string }>;
}
