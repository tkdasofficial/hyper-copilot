import React, { useState } from 'react';
import { Plus, Trash2, Check } from 'lucide-react';
import { useWorkspace } from '../lib/workspaceContext';
import { AUTONOMY_LEVELS } from '../lib/utils';

export const ProjectsView: React.FC = () => {
  const {
    projects,
    activeProject,
    setActiveProjectId,
    createProject,
    updateProject,
    deleteProject,
    setActiveModule,
  } = useWorkspace();

  const [name, setName] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [description, setDescription] = useState('');
  const [autonomyLevel, setAutonomyLevel] = useState(2);
  const [error, setError] = useState('');

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Project name is required.');
      return;
    }
    setError('');
    try {
      await createProject({ name, websiteUrl, repoUrl, description, autonomyLevel });
      setName('');
      setWebsiteUrl('');
      setRepoUrl('');
      setDescription('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create project.');
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-8">
      <div>
        <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">Projects</h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Manage independent websites, repositories, crawl limits, and per-project agent autonomy levels.
        </p>
      </div>

      {/* Create form */}
      <form
        onSubmit={handleCreate}
        className="rounded-xl border border-slate-200 dark:border-[#222936] bg-white dark:bg-[#10141a] p-5 space-y-4"
      >
        <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
          Create new project
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label htmlFor="proj-name" className="block text-xs text-slate-600 dark:text-slate-400 mb-1">
              Project name
            </label>
            <input
              id="proj-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Acme Marketing Site"
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            />
          </div>
          <div>
            <label htmlFor="proj-url" className="block text-xs text-slate-600 dark:text-slate-400 mb-1">
              Website URL
            </label>
            <input
              id="proj-url"
              value={websiteUrl}
              onChange={(e) => setWebsiteUrl(e.target.value)}
              placeholder="https://example.com"
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            />
          </div>
          <div>
            <label htmlFor="proj-repo" className="block text-xs text-slate-600 dark:text-slate-400 mb-1">
              GitHub repository (optional)
            </label>
            <input
              id="proj-repo"
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              placeholder="owner/repo"
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            />
          </div>
          <div>
            <label htmlFor="proj-autonomy" className="block text-xs text-slate-600 dark:text-slate-400 mb-1">
              Autonomy level
            </label>
            <select
              id="proj-autonomy"
              value={autonomyLevel}
              onChange={(e) => setAutonomyLevel(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            >
              {AUTONOMY_LEVELS.map((l) => (
                <option key={l.level} value={l.level}>
                  Level {l.level} — {l.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label htmlFor="proj-desc" className="block text-xs text-slate-600 dark:text-slate-400 mb-1">
            Description (optional)
          </label>
          <input
            id="proj-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Primary goal, target regions, or notes"
            className="w-full rounded-lg border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
          />
        </div>
        {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
        <button
          type="submit"
          className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700 transition-colors cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          Create project
        </button>
      </form>

      {/* Projects list */}
      <div className="space-y-3">
        {projects.map((p) => {
          const isActive = p.id === activeProject.id;
          return (
            <div
              key={p.id}
              className={`rounded-xl border p-5 bg-white dark:bg-[#10141a] transition-colors ${
                isActive ? 'border-blue-500/60' : 'border-slate-200 dark:border-[#222936]'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white truncate">
                      {p.name}
                    </h3>
                    {isActive && (
                      <span className="text-xs font-medium text-blue-600 dark:text-blue-400 inline-flex items-center gap-1">
                        <Check className="w-3.5 h-3.5" /> Active
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    {p.websiteUrl || 'No URL configured'} · Autonomy L{p.autonomyLevel}
                    {p.lastHealthScore !== undefined ? ` · Health ${p.lastHealthScore}/100` : ''}
                  </div>
                  {p.description && (
                    <p className="text-xs text-slate-600 dark:text-slate-400 pt-1">{p.description}</p>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {!isActive && (
                    <button
                      onClick={() => setActiveProjectId(p.id)}
                      className="rounded-lg border border-slate-200 dark:border-[#2a3342] px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1a2230] cursor-pointer"
                    >
                      Select
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setActiveProjectId(p.id);
                      setActiveModule('explorer');
                    }}
                    className="rounded-lg bg-slate-900 dark:bg-slate-100 px-3 py-1.5 text-xs font-medium text-white dark:text-slate-900 cursor-pointer"
                  >
                    Explore
                  </button>
                  {projects.length > 1 && (
                    <button
                      onClick={() => deleteProject(p.id)}
                      aria-label={`Delete project ${p.name}`}
                      className="p-1.5 rounded-lg text-slate-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>

              {/* Per-project autonomy & crawl controls */}
              <div className="mt-4 pt-4 border-t border-slate-100 dark:border-[#1c222d] grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
                <div>
                  <label className="text-slate-500 block mb-1">Autonomy level</label>
                  <select
                    value={p.autonomyLevel}
                    onChange={(e) => updateProject(p.id, { autonomyLevel: Number(e.target.value) })}
                    className="w-full rounded-md border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-2 py-1.5 text-slate-800 dark:text-slate-200"
                  >
                    {AUTONOMY_LEVELS.map((l) => (
                      <option key={l.level} value={l.level}>
                        L{l.level}: {l.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-slate-500 block mb-1">Max pages</label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={p.crawlMaxPages}
                    onChange={(e) => updateProject(p.id, { crawlMaxPages: Math.max(1, Math.min(20, Number(e.target.value) || 6)) })}
                    className="w-full rounded-md border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-2 py-1.5 font-mono tabular-nums text-slate-800 dark:text-slate-200"
                  />
                </div>
                <div>
                  <label className="text-slate-500 block mb-1">Max depth</label>
                  <input
                    type="number"
                    min={0}
                    max={3}
                    value={p.crawlMaxDepth}
                    onChange={(e) => updateProject(p.id, { crawlMaxDepth: Math.max(0, Math.min(3, Number(e.target.value) || 2)) })}
                    className="w-full rounded-md border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-2 py-1.5 font-mono tabular-nums text-slate-800 dark:text-slate-200"
                  />
                </div>
                <div>
                  <label className="text-slate-500 block mb-1">Delay (ms)</label>
                  <input
                    type="number"
                    min={100}
                    max={2000}
                    step={50}
                    value={p.crawlDelayMs}
                    onChange={(e) => updateProject(p.id, { crawlDelayMs: Math.max(100, Math.min(2000, Number(e.target.value) || 250)) })}
                    className="w-full rounded-md border border-slate-200 dark:border-[#242c3b] bg-slate-50 dark:bg-[#0b0e13] px-2 py-1.5 font-mono tabular-nums text-slate-800 dark:text-slate-200"
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
