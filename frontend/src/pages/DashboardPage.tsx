import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Mic,
  UploadCloud,
  Plus,
  ChevronRight,
  Code2,
  Brain,
  Landmark,
  FolderClosed,
  FileText,
  Sparkles,
  ArrowRight,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import { api } from '../services/index.js';
import type { Folder, FolderColor, Recording } from '../types/echonote';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { ProgressBar } from '../components/ui/ProgressBar';
import { Modal } from '../components/ui/Modal';
import { Input } from '../components/ui/Input';
import { NoteCard } from '../features/notes/NoteCard';
import { LiveWaveform } from '../features/recording/LiveWaveform';
import { FolderModal } from '../features/folders/FolderModal';
import { useSession } from '../context/SessionContext';
import { useToast } from '../context/ToastContext';
import { getSubjectStyle } from '../utils/audioValidation';
import { filterActivityByTab, type ActivityTabFilter } from '../utils/notesFilters';

function FolderIcon({ icon }: { icon: Folder['icon'] }) {
  if (icon === 'code') return <Code2 className="w-5 h-5" />;
  if (icon === 'brain') return <Brain className="w-5 h-5" />;
  if (icon === 'landmark') return <Landmark className="w-5 h-5" />;
  return <FolderClosed className="w-5 h-5" />;
}

export function DashboardPage() {
  const navigate = useNavigate();
  const { displayName } = useSession();
  const { showToast } = useToast();

  const [recordings, setRecordings] = useState<Recording[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activityTab, setActivityTab] = useState<ActivityTabFilter>('all');

  const [createFolderOpen, setCreateFolderOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Recording | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [renameSaving, setRenameSaving] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [recs, flds] = await Promise.all([api.getRecordings(), api.getFolders()]);
      setRecordings(recs);
      setFolders(flds);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load dashboard data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const folderColorMap = useMemo(() => {
    const map: Record<string, FolderColor> = {};
    for (const f of folders) map[f.id] = f.color;
    return map;
  }, [folders]);

  const visibleActivity = useMemo(
    () => filterActivityByTab(recordings, activityTab).slice(0, 4),
    [recordings, activityTab]
  );

  const notesReadyCount = useMemo(
    () => recordings.filter((r) => r.status === 'done' || r.status === 'partial').length,
    [recordings]
  );

  const spotlight = useMemo(() => {
    const processing = recordings.find((r) => r.status === 'processing');
    if (processing) return processing;
    return recordings.find((r) => r.status === 'done' || r.status === 'partial') || null;
  }, [recordings]);

  const handleCreateFolder = async (data: {
    name: string;
    description: string;
    color: FolderColor;
  }) => {
    await api.createFolder(data);
    showToast(`Folder "${data.name}" created.`, 'success');
    await loadData();
  };

  const handleDeleteNote = async (rec: Recording) => {
    try {
      await api.deleteRecording(rec.id);
      setRecordings((prev) => prev.filter((r) => r.id !== rec.id));
      showToast(`Deleted "${rec.title}".`, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Delete failed.', 'error');
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !renameTitle.trim()) return;
    setRenameSaving(true);
    try {
      const updated = await api.updateRecording(renameTarget.id, {
        title: renameTitle.trim(),
      });
      setRecordings((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      showToast('Lecture title updated.', 'success');
      setRenameTarget(null);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Rename failed.', 'error');
    } finally {
      setRenameSaving(false);
    }
  };

  return (
    <div className="p-5 md:p-8 pb-12">
      <div className="max-w-7xl mx-auto">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Primary Column */}
          <div className="lg:col-span-8 space-y-7 min-w-0">
            {/* Greeting & Live Overview Stats */}
            <section aria-label="Welcome summary">
              <Card
                padding="lg"
                className="relative overflow-hidden bg-gradient-to-br from-white via-white to-indigo-50/70 border-slate-200/90"
              >
                <div className="relative z-10">
                  <div className="max-w-xl">
                    <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
                      Hello, {displayName}
                    </h1>
                    <p className="text-slate-500 mt-1.5 text-sm sm:text-base">
                      Turn your lectures into organized, easy-to-study notes.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5 mt-6">
                    <div className="flex items-center gap-3.5 bg-white/95 border border-slate-200/80 rounded-2xl px-4 py-3.5 shadow-xs">
                      <div className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
                        <FileText className="w-5 h-5" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xl font-bold text-slate-900 tabular-nums leading-tight">
                          {loading ? '—' : notesReadyCount}
                        </p>
                        <p className="text-xs font-medium text-slate-500 truncate">Notes Ready</p>
                      </div>
                    </div>

                    <div className="flex items-center gap-3.5 bg-white/95 border border-slate-200/80 rounded-2xl px-4 py-3.5 shadow-xs">
                      <div className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
                        <Mic className="w-5 h-5" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xl font-bold text-slate-900 tabular-nums leading-tight">
                          {loading ? '—' : recordings.length}
                        </p>
                        <p className="text-xs font-medium text-slate-500 truncate">Recordings</p>
                      </div>
                    </div>

                    <div className="flex items-center gap-3.5 bg-white/95 border border-slate-200/80 rounded-2xl px-4 py-3.5 shadow-xs">
                      <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                        <FolderClosed className="w-5 h-5" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xl font-bold text-slate-900 tabular-nums leading-tight">
                          {loading ? '—' : folders.length}
                        </p>
                        <p className="text-xs font-medium text-slate-500 truncate">Folders</p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Subtle acoustic/editorial accent */}
                <div
                  aria-hidden="true"
                  className="hidden sm:flex items-center justify-center absolute -right-6 -top-6 w-48 h-48 rounded-full bg-indigo-100/50 pointer-events-none"
                />
                <div
                  aria-hidden="true"
                  className="hidden md:flex items-center gap-1.5 absolute right-6 top-6 px-3 py-1.5 rounded-full bg-white/80 border border-indigo-100 text-[11px] font-semibold text-indigo-600 pointer-events-none"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Whisper + AI Study Notes</span>
                </div>
              </Card>
            </section>

            {/* Get Started — Side-by-side Capture Cards */}
            <section aria-label="Get started">
              <div className="flex items-center justify-between mb-3.5">
                <h2 className="text-lg font-bold text-slate-900">Get Started</h2>
                <span className="text-xs text-slate-400 hidden sm:inline">
                  MP3, WAV, M4A &amp; WebM supported
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Link
                  to="/record"
                  className="group relative overflow-hidden bg-white border border-slate-200 hover:border-rose-200 rounded-2xl p-5 shadow-sm hover:shadow-md transition-all flex items-center justify-between gap-4 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-rose-100"
                >
                  <div className="flex items-center gap-4 min-w-0">
                    <div className="w-12 h-12 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                      <Mic className="w-6 h-6" aria-hidden="true" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-base font-bold text-slate-900 group-hover:text-rose-600 transition-colors">
                        Record Lecture
                      </h3>
                      <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">
                        Start a live browser recording &amp; generate notes.
                      </p>
                      <div className="mt-2.5 w-28 opacity-75">
                        <LiveWaveform active={false} tone="rose" heightClass="h-4" />
                      </div>
                    </div>
                  </div>
                  <span className="w-9 h-9 rounded-full bg-rose-500 group-hover:bg-rose-600 text-white flex items-center justify-center shrink-0 shadow-sm transition-colors">
                    <ArrowRight className="w-4 h-4" aria-hidden="true" />
                  </span>
                </Link>

                <Link
                  to="/upload"
                  className="group relative overflow-hidden bg-white border border-slate-200 hover:border-indigo-200 rounded-2xl p-5 shadow-sm hover:shadow-md transition-all flex items-center justify-between gap-4 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-indigo-100"
                >
                  <div className="flex items-center gap-4 min-w-0">
                    <div className="w-12 h-12 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                      <UploadCloud className="w-6 h-6" aria-hidden="true" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-base font-bold text-slate-900 group-hover:text-indigo-600 transition-colors">
                        Upload Lecture
                      </h3>
                      <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">
                        Import an audio recording (MP3, WAV, M4A, WebM).
                      </p>
                      <p className="text-[11px] font-medium text-indigo-600 mt-2">
                        Noise cleanup → Whisper → Notes
                      </p>
                    </div>
                  </div>
                  <span className="w-9 h-9 rounded-full bg-indigo-600 group-hover:bg-indigo-700 text-white flex items-center justify-center shrink-0 shadow-sm transition-colors">
                    <ArrowRight className="w-4 h-4" aria-hidden="true" />
                  </span>
                </Link>
              </div>
            </section>

            {/* Recent Notes / Activity */}
            <section aria-label="Recent notes">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div className="flex flex-wrap items-center gap-5">
                  <h2 className="text-lg font-bold text-slate-900">Recent Notes</h2>
                  <div className="flex items-center gap-4" role="tablist" aria-label="Filter recent activity">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'recordings', label: 'Recordings' },
                        { id: 'transcripts', label: 'Transcripts' },
                      ] as const
                    ).map((tab) => {
                      const active = activityTab === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setActivityTab(tab.id)}
                          className={`text-xs sm:text-sm font-semibold transition-colors cursor-pointer pb-1 ${
                            active
                              ? 'text-indigo-600 border-b-2 border-indigo-600'
                              : 'text-slate-400 hover:text-slate-700'
                          }`}
                        >
                          {tab.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <Link
                  to="/notes"
                  className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-700"
                >
                  <span>View All</span>
                  <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                </Link>
              </div>

              {error ? (
                <Card padding="lg" className="text-center">
                  <AlertCircle className="w-8 h-8 text-rose-500 mx-auto mb-2" />
                  <p className="text-sm font-semibold text-slate-900">{error}</p>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={loadData}
                    className="mt-4"
                    icon={<RefreshCw className="w-3.5 h-3.5" />}
                  >
                    Retry loading
                  </Button>
                </Card>
              ) : loading ? (
                <div className="space-y-3">
                  <div className="h-20 rounded-2xl bg-white border border-slate-200 animate-pulse" />
                  <div className="h-20 rounded-2xl bg-white border border-slate-200 animate-pulse" />
                  <div className="h-20 rounded-2xl bg-white border border-slate-200 animate-pulse" />
                </div>
              ) : visibleActivity.length === 0 ? (
                <Card padding="lg" className="text-center border-dashed border-slate-300">
                  <p className="text-base font-bold text-slate-900">No lectures here yet</p>
                  <p className="text-sm text-slate-500 mt-1">
                    Record a classroom session or upload an audio file to get started.
                  </p>
                  <div className="flex justify-center gap-3 mt-5">
                    <Button onClick={() => navigate('/record')} icon={<Mic className="w-4 h-4" />}>
                      Record Session
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => navigate('/upload')}
                      icon={<UploadCloud className="w-4 h-4" />}
                    >
                      Upload Audio
                    </Button>
                  </div>
                </Card>
              ) : (
                <div className="space-y-3">
                  {visibleActivity.map((rec) => (
                    <NoteCard
                      key={rec.id}
                      layout="list"
                      recording={rec}
                      folderColor={folderColorMap[rec.folderId] || 'indigo'}
                      onDelete={handleDeleteNote}
                      onRename={(target) => {
                        setRenameTarget(target);
                        setRenameTitle(target.title);
                      }}
                    />
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Right Rail: Latest Study Spotlight & Recent Folders */}
          <aside className="lg:col-span-4 space-y-6">
            {spotlight && (
              <Card highlighted padding="md">
                <div className="flex items-center justify-between gap-2 mb-3">
                  <Badge variant={spotlight.status === 'processing' ? 'processing' : 'ai'}>
                    <Sparkles className="w-3.5 h-3.5" />
                    {spotlight.status === 'processing' ? 'Pipeline Active' : 'Latest Study Note'}
                  </Badge>
                  <Badge variant="neutral">{spotlight.subjectLabel}</Badge>
                </div>

                <h2 className="text-base font-bold text-slate-900 leading-snug line-clamp-2">
                  {spotlight.title}
                </h2>
                <p className="text-xs text-slate-500 mt-1.5 leading-relaxed line-clamp-3">
                  {spotlight.status === 'processing'
                    ? 'Noise reduction, Whisper transcription, and note generation are running.'
                    : spotlight.notes?.summary || 'Study material is ready to review.'}
                </p>

                {spotlight.status === 'processing' ? (
                  <div className="mt-4">
                    <ProgressBar
                      value={spotlight.progress}
                      tone="amber"
                      label="Current pipeline stage"
                      showPercent
                    />
                  </div>
                ) : (
                  spotlight.notes && (
                    <ul className="mt-4 space-y-2 text-xs text-slate-700 bg-slate-50 rounded-xl border border-slate-100 p-3.5">
                      {(spotlight.notes.keyPoints ?? spotlight.notes.key_points ?? [])
                        .slice(0, 2)
                        .map((pt, i) => (
                          <li key={i} className="flex items-start gap-2">
                            <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 mt-1.5 shrink-0" />
                            <span className="line-clamp-2">{pt}</span>
                          </li>
                        ))}
                    </ul>
                  )
                )}

                <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between">
                  <span className="text-[11px] font-medium text-slate-400">
                    {spotlight.status === 'processing'
                      ? 'Live job'
                      : 'Notes · Cheatsheet · Mindmap'}
                  </span>
                  <Button
                    size="sm"
                    variant="dark"
                    onClick={() =>
                      navigate(
                        spotlight.status === 'processing'
                          ? `/processing/${spotlight.jobId}`
                          : `/notes/${spotlight.id}`
                      )
                    }
                    icon={<ArrowRight className="w-3.5 h-3.5" />}
                  >
                    {spotlight.status === 'processing' ? 'Track' : 'Open'}
                  </Button>
                </div>
              </Card>
            )}

            <Card padding="md" className="flex flex-col">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-base font-bold text-slate-900">Recent Folders</h2>
                <Link
                  to="/folders"
                  className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-700"
                >
                  <span>View All</span>
                  <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                </Link>
              </div>

              <div className="space-y-3">
                {loading ? (
                  <div className="space-y-3">
                    <div className="h-16 rounded-2xl bg-slate-100 animate-pulse" />
                    <div className="h-16 rounded-2xl bg-slate-100 animate-pulse" />
                    <div className="h-16 rounded-2xl bg-slate-100 animate-pulse" />
                  </div>
                ) : (
                  folders.slice(0, 3).map((folder) => {
                    const style = getSubjectStyle(folder.color);
                    return (
                      <Link
                        key={folder.id}
                        to={`/folders?selected=${encodeURIComponent(folder.id)}`}
                        className={`flex items-center justify-between p-3 border rounded-2xl transition-colors ${style.softCardBg} ${style.softCardBorder}`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div
                            className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${style.iconBg}`}
                          >
                            <FolderIcon icon={folder.icon} />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-bold text-slate-900 truncate">
                              {folder.name}
                            </p>
                            <p className="text-xs text-slate-500 tabular-nums">
                              {folder.noteCount ?? 0} Notes
                            </p>
                          </div>
                        </div>
                        <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                      </Link>
                    );
                  })
                )}

                <button
                  type="button"
                  onClick={() => setCreateFolderOpen(true)}
                  className="w-full flex items-center justify-center gap-2 p-3 border-2 border-dashed border-slate-200 rounded-2xl text-slate-500 text-sm font-semibold hover:border-indigo-300 hover:text-indigo-600 hover:bg-indigo-50/40 transition-all cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  New Folder
                </button>
              </div>
            </Card>
          </aside>
        </div>
      </div>

      <FolderModal
        open={createFolderOpen}
        mode="create"
        folder={null}
        onClose={() => setCreateFolderOpen(false)}
        onCreate={handleCreateFolder}
        onRename={async () => {}}
        onDelete={async () => {}}
      />

      <Modal
        open={Boolean(renameTarget)}
        onClose={() => setRenameTarget(null)}
        title="Rename lecture note"
        description="Update the display title for this recording."
      >
        <form onSubmit={handleRenameSubmit} className="space-y-4">
          <Input
            label="Lecture title"
            value={renameTitle}
            onChange={(e) => setRenameTitle(e.target.value)}
            autoFocus
          />
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setRenameTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={renameSaving} disabled={!renameTitle.trim()}>
              Save title
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
