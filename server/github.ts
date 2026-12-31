export interface RepoFileEntry {
  path: string;
  size: number;
  sha?: string;
  type: 'file' | 'dir';
}

export interface RepoInspection {
  owner: string;
  repo: string;
  defaultBranch: string;
  description: string | null;
  stars: number;
  language: string | null;
  updatedAt: string;
  htmlUrl: string;
  files: RepoFileEntry[];
  truncated: boolean;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  detectedFramework: string;
  seoFindings: string[];
  securityFindings: string[];
}

export function parseGitHubRepoInput(input: string): { owner: string; repo: string } | null {
  const cleaned = input.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  // Accept "owner/repo" or "https://github.com/owner/repo"
  const urlMatch = cleaned.match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i);
  if (urlMatch) return { owner: urlMatch[1], repo: urlMatch[2] };
  const shortMatch = cleaned.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (shortMatch) return { owner: shortMatch[1], repo: shortMatch[2] };
  return null;
}

export async function inspectPublicGitHubRepo(input: string): Promise<RepoInspection> {
  const parsed = parseGitHubRepoInput(input);
  if (!parsed) {
    throw new Error('Provide a valid public GitHub repository URL or owner/repo.');
  }
  const { owner, repo } = parsed;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'CrawlAgent/1.0',
  };

  const metaRes = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
    headers,
  });
  if (!metaRes.ok) {
    if (metaRes.status === 404) {
      throw new Error(`Public repository ${owner}/${repo} was not found (private repositories require optional authorization).`);
    }
    throw new Error(`GitHub API returned HTTP ${metaRes.status}.`);
  }
  const meta = (await metaRes.json()) as any;
  const branch = meta.default_branch || 'main';

  const treeRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers },
  );
  let files: RepoFileEntry[] = [];
  let truncated = false;
  if (treeRes.ok) {
    const treeJson = (await treeRes.json()) as any;
    truncated = Boolean(treeJson.truncated);
    files = (treeJson.tree ?? [])
      .slice(0, 600)
      .map((item: any) => ({
        path: String(item.path),
        size: Number(item.size || 0),
        sha: item.sha,
        type: item.type === 'tree' ? 'dir' : 'file',
      }));
  }

  let dependencies: Record<string, string> = {};
  let devDependencies: Record<string, string> = {};
  const hasFile = (p: string) => files.some((f) => f.path.toLowerCase() === p.toLowerCase());
  const seoFindings: string[] = [];
  const securityFindings: string[] = [];

  if (hasFile('package.json')) {
    try {
      const pkg = await fetchPublicGitHubFile(owner, repo, branch, 'package.json');
      const parsedPkg = JSON.parse(pkg);
      dependencies = parsedPkg.dependencies || {};
      devDependencies = parsedPkg.devDependencies || {};
    } catch {
      // ignore invalid package.json
    }
  }

  const allDeps = { ...dependencies, ...devDependencies };
  let detectedFramework = 'Static / Custom';
  if (allDeps.next) detectedFramework = 'Next.js';
  else if (allDeps.nuxt) detectedFramework = 'Nuxt';
  else if (allDeps.astro) detectedFramework = 'Astro';
  else if (allDeps.vite && allDeps.react) detectedFramework = 'React + Vite';
  else if (allDeps.react) detectedFramework = 'React';
  else if (allDeps.vue) detectedFramework = 'Vue';
  else if (allDeps.svelte) detectedFramework = 'Svelte';
  else if (allDeps.express) detectedFramework = 'Express / Node.js';
  else if (hasFile('requirements.txt') || hasFile('pyproject.toml')) detectedFramework = 'Python';

  if (hasFile('public/robots.txt') || hasFile('robots.txt') || hasFile('app/robots.ts')) {
    seoFindings.push('robots.txt configuration detected.');
  } else {
    seoFindings.push('No robots.txt file found in root or public/.');
  }

  if (hasFile('public/sitemap.xml') || hasFile('sitemap.xml') || hasFile('app/sitemap.ts')) {
    seoFindings.push('XML sitemap generator or static sitemap detected.');
  } else {
    seoFindings.push('No sitemap.xml detected.');
  }

  if (hasFile('index.html') || hasFile('public/index.html') || hasFile('src/app/layout.tsx') || hasFile('app/layout.tsx')) {
    seoFindings.push('HTML entry or layout metadata file identified.');
  }

  if (hasFile('.env')) {
    securityFindings.push('Warning: A committed .env file appears in the repository tree. Rotate credentials and add .env to .gitignore.');
  }
  if (!hasFile('.gitignore')) {
    securityFindings.push('No .gitignore file detected at repository root.');
  }
  if (allDeps.firebase) {
    seoFindings.push('Firebase SDK present — verify firestore.rules before deploying.');
  }

  return {
    owner,
    repo,
    defaultBranch: branch,
    description: meta.description || null,
    stars: Number(meta.stargazers_count || 0),
    language: meta.language || null,
    updatedAt: meta.updated_at || new Date().toISOString(),
    htmlUrl: meta.html_url || `https://github.com/${owner}/${repo}`,
    files,
    truncated,
    dependencies,
    devDependencies,
    detectedFramework,
    seoFindings,
    securityFindings,
  };
}

export async function fetchPublicGitHubFile(
  owner: string,
  repo: string,
  branch: string,
  filePath: string,
): Promise<string> {
  if (!filePath || filePath.includes('..') || filePath.startsWith('/')) {
    throw new Error('Invalid file path.');
  }
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  const res = await fetch(
    `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${encodedPath}`,
    {
      headers: { 'User-Agent': 'CrawlAgent/1.0' },
    },
  );
  if (!res.ok) {
    throw new Error(`Could not fetch ${filePath} (HTTP ${res.status}).`);
  }
  const text = await res.text();
  return text.slice(0, 250_000);
}
