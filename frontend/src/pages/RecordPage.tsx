import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  Mic,
  Pause,
  Play,
  Check,
  X,
  Pencil,
  RotateCcw,
  UploadCloud,
  ChevronRight,
  AlertCircle,
  Sparkles,
  ArrowLeft,
} from 'lucide-react';
import { api } from '../services/index.js';
import type { Folder } from '../types/echonote';
import { useAudioRecorder } from '../hooks/useAudioRecorder';
import { useToast } from '../context/ToastContext';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { Input, Select } from '../components/ui/Input';
import { LiveWaveform } from '../features/recording/LiveWaveform';
import { formatDurationClock, formatFileSize } from '../utils/audioValidation';

export function RecordPage() {
  const navigate = useNavigate();
  const { showToast } = useToast();
  const recorder = useAudioRecorder();

  const [folders, setFolders] = useState<Folder[]>([]);
  const [title, setTitle] = useState('');
  const [draftTitle, setDraftTitle] = useState('');
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [folderId, setFolderId] = useState('');
  const [titleError, setTitleError] = useState('');
  const [showDetailsStep, setShowDetailsStep] = useState(false);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    api
      .getFolders()
      .then((list) => {
        setFolders(list);
        if (list.length > 0) setFolderId(list[0].id);
      })
      .catch(() => {});
  }, []);

  // Reset post-finish details panel if user resets/cancels back to idle
  useEffect(() => {
    if (recorder.state === 'idle' || recorder.state === 'recording') {
      setShowDetailsStep(false);
      setTitleError('');
    }
  }, [recorder.state]);

  const openInlineRename = () => {
    setDraftTitle(title);
    setIsEditingTitle(true);
  };

  const commitInlineRename = () => {
    setTitle(draftTitle.trim());
    setIsEditingTitle(false);
    if (draftTitle.trim() && titleError) setTitleError('');
  };

  const cancelInlineRename = () => {
    setDraftTitle(title);
    setIsEditingTitle(false);
  };

  const handleOpenDetailsStep = () => {
    if (!title.trim()) {
      setTitle('Untitled Classroom Lecture');
    }
    setTitleError('');
    setShowDetailsStep(true);
  };

  const handleDiscardRecording = () => {
    setShowDetailsStep(false);
    setTitleError('');
    recorder.reset();
  };

  const handleProcessRecording = async (e: React.FormEvent) => {
    e.preventDefault();
    const resolvedTitle = title.trim();
    if (!resolvedTitle) {
      setTitleError('Please enter a lecture title before processing.');
      return;
    }
    if (!recorder.audioBlob) {
      showToast('Record audio first before starting processing.', 'warning');
      return;
    }

    setUploading(true);
    try {
      const file = new File([recorder.audioBlob], `lecture-${Date.now()}.webm`, {
        type: recorder.audioBlob.type || 'audio/webm',
      });
      const res = await api.createRecording({
        audio: file,
        title: resolvedTitle,
        folderId: folderId || 'cs101',
        durationSeconds: Math.max(1, recorder.elapsedSeconds),
        source: 'recorded',
      });
      showToast('Lecture uploaded! Starting noise reduction and transcription.', 'success');
      navigate(`/processing/${res.jobId}`);
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Failed to upload recorded lecture.',
        'error'
      );
    } finally {
      setUploading(false);
    }
  };

  const isActiveRecording = recorder.state === 'recording' || recorder.state === 'paused';

  const statusBadge =
    recorder.state === 'recording' ? (
      <Badge variant="failed">RECORDING</Badge>
    ) : recorder.state === 'paused' ? (
      <Badge variant="processing">PAUSED</Badge>
    ) : recorder.state === 'stopped' ? (
      <Badge variant="transcribed">FINISHED</Badge>
    ) : (
      <Badge variant="neutral">STANDBY</Badge>
    );

  const selectedFolderName =
    folders.find((f) => f.id === folderId)?.name || 'Unassigned folder';

  return (
    <div className="p-5 md:p-8 min-h-[calc(100vh-4rem)] flex flex-col">
      <div className="max-w-4xl w-full mx-auto space-y-6 flex-1 flex flex-col">
        {/* Breadcrumb & page header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-sm text-slate-500 mb-2">
              <Link to="/" className="hover:text-indigo-600 transition-colors">
                Dashboard
              </Link>
              <ChevronRight className="w-4 h-4" />
              <span className="text-slate-700 font-medium">Recording Session</span>
            </nav>
            <h1 className="text-3xl font-bold tracking-tight text-slate-900">
              Recording session
            </h1>
            <p className="text-slate-500 mt-1">
              Capture your classroom audio and convert it into structured study notes.
            </p>
          </div>

          <Button
            variant="secondary"
            onClick={() => navigate('/upload')}
            icon={<UploadCloud className="w-4 h-4" />}
          >
            Upload file instead
          </Button>
        </div>

        {recorder.error && (
          <div
            role="alert"
            className="bg-rose-50 border border-rose-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
          >
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-bold text-rose-900">Microphone unavailable</p>
                <p className="text-sm text-rose-700 mt-0.5">{recorder.error}</p>
              </div>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => navigate('/upload')}
              icon={<UploadCloud className="w-4 h-4" />}
            >
              Upload audio file
            </Button>
          </div>
        )}

        {/* Single Centered Recording Studio */}
        <Card padding="lg" className="relative overflow-hidden flex-1 flex flex-col justify-between">
          <div
            aria-hidden="true"
            className="absolute -right-24 -top-24 w-72 h-72 rounded-full bg-indigo-50 pointer-events-none"
          />

          <div className="relative z-10 flex-1 flex flex-col justify-between gap-6">
            {/* Header with inline Rename beside title */}
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 mb-2.5">
                  <Badge variant="indigo">Web Audio Studio</Badge>
                  {statusBadge}
                </div>

                {isEditingTitle ? (
                  <div className="flex flex-wrap items-center gap-2 max-w-lg">
                    <input
                      type="text"
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitInlineRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          cancelInlineRename();
                        }
                      }}
                      placeholder="Untitled Classroom Lecture"
                      aria-label="Lecture title"
                      autoFocus
                      className="flex-1 min-w-[200px] px-3 py-1.5 bg-white border border-indigo-300 rounded-xl text-lg font-bold text-slate-900 outline-none focus:ring-4 focus:ring-indigo-100"
                    />
                    <button
                      type="button"
                      onClick={commitInlineRename}
                      aria-label="Save lecture title"
                      className="p-2 rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 transition-colors cursor-pointer"
                    >
                      <Check className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={cancelInlineRename}
                      aria-label="Cancel rename"
                      className="p-2 rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200 transition-colors cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 min-w-0">
                    <h2 className="text-xl sm:text-2xl font-bold text-slate-900 truncate">
                      {title.trim() || 'Untitled Classroom Lecture'}
                    </h2>
                    <button
                      type="button"
                      onClick={openInlineRename}
                      aria-label="Rename lecture"
                      title="Rename lecture"
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 transition-colors shrink-0 cursor-pointer"
                    >
                      <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Rename</span>
                    </button>
                  </div>
                )}

                <p className="text-sm text-slate-500 mt-1">{selectedFolderName}</p>
              </div>
            </div>

            {/* Timer & Animated Audio Waveform Surface */}
            <div className="rounded-3xl bg-slate-50/90 border border-slate-100 px-6 py-8 sm:py-10 text-center flex flex-col items-center justify-center flex-1">
              <p className="text-xs uppercase tracking-[0.2em] text-slate-400 font-bold mb-3">
                Current duration
              </p>
              <div
                data-testid="recording-timer"
                className="text-5xl sm:text-6xl font-mono font-semibold tracking-tight text-slate-900 tabular-nums"
              >
                {formatDurationClock(recorder.elapsedSeconds)}
              </div>

              <p className="mt-3 text-sm font-medium text-slate-500">
                {recorder.state === 'recording'
                  ? 'Listening live to your microphone...'
                  : recorder.state === 'paused'
                    ? 'Recording paused — resume or finish when ready'
                    : recorder.state === 'stopped'
                      ? showDetailsStep
                        ? 'Confirm lecture title and subject folder to process'
                        : 'Recording finished — upload to continue'
                      : 'Tap the microphone to start recording'}
              </p>

              {/* Waveform appears smoothly when recording/paused, pushing controls slightly lower */}
              <AnimatePresence initial={false}>
                {isActiveRecording && (
                  <motion.div
                    key="live-waveform-container"
                    initial={{ opacity: 0, height: 0, marginTop: 0 }}
                    animate={{ opacity: 1, height: 'auto', marginTop: 28 }}
                    exit={{ opacity: 0, height: 0, marginTop: 0 }}
                    transition={{ duration: 0.32, ease: 'easeOut' }}
                    className="w-full max-w-xl overflow-hidden"
                  >
                    <LiveWaveform
                      levels={recorder.state === 'recording' ? recorder.levels : undefined}
                      active={recorder.state === 'recording'}
                      paused={recorder.state === 'paused'}
                      tone="rose"
                      heightClass="h-24"
                    />
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Animated Transport / Upload / Processing Flow */}
              <motion.div
                layout
                transition={{ duration: 0.3, ease: 'easeOut' }}
                className="w-full flex flex-col items-center mt-8"
              >
                <AnimatePresence mode="wait">
                  {recorder.state === 'idle' && (
                    <motion.div
                      key="idle-mic"
                      initial={{ opacity: 0, scale: 0.85 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.85 }}
                      transition={{ duration: 0.25 }}
                      className="relative flex flex-col items-center"
                    >
                      <motion.span
                        aria-hidden="true"
                        animate={{ scale: [1, 1.18, 1], opacity: [0.45, 0.1, 0.45] }}
                        transition={{ duration: 2.2, repeat: Infinity, ease: 'easeInOut' }}
                        className="absolute inset-0 w-24 h-24 rounded-full bg-rose-400/40 pointer-events-none"
                      />
                      <motion.button
                        type="button"
                        onClick={recorder.start}
                        whileHover={{ scale: 1.06 }}
                        whileTap={{ scale: 0.94 }}
                        aria-label="Start recording"
                        className="relative z-10 w-24 h-24 rounded-full bg-rose-500 hover:bg-rose-600 text-white shadow-xl shadow-rose-200/80 flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-rose-200"
                      >
                        <Mic className="w-10 h-10" aria-hidden="true" />
                      </motion.button>
                    </motion.div>
                  )}

                  {isActiveRecording && (
                    <motion.div
                      key="active-controls"
                      initial={{ opacity: 0, y: 16, scale: 0.92 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: 10, scale: 0.92 }}
                      transition={{ duration: 0.28, ease: 'easeOut' }}
                      className="flex items-center justify-center gap-6 sm:gap-8"
                    >
                      {/* Pause / Resume Symbol */}
                      <div className="flex flex-col items-center gap-1.5">
                        <motion.button
                          type="button"
                          whileHover={{ scale: 1.07 }}
                          whileTap={{ scale: 0.93 }}
                          onClick={recorder.state === 'paused' ? recorder.resume : recorder.pause}
                          aria-label={recorder.state === 'paused' ? 'Resume recording' : 'Pause recording'}
                          className="w-14 h-14 rounded-full bg-amber-500 hover:bg-amber-600 text-white shadow-lg shadow-amber-200/70 flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-200"
                        >
                          {recorder.state === 'paused' ? (
                            <Play className="w-6 h-6 ml-0.5" aria-hidden="true" />
                          ) : (
                            <Pause className="w-6 h-6" aria-hidden="true" />
                          )}
                        </motion.button>
                        <span className="text-xs font-semibold text-slate-600">
                          {recorder.state === 'paused' ? 'Resume' : 'Pause'}
                        </span>
                      </div>

                      {/* Finish Symbol */}
                      <div className="flex flex-col items-center gap-1.5">
                        <motion.button
                          type="button"
                          whileHover={{ scale: 1.07 }}
                          whileTap={{ scale: 0.93 }}
                          onClick={recorder.stop}
                          aria-label="Finish recording"
                          className="w-16 h-16 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white shadow-lg shadow-emerald-200/80 flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200"
                        >
                          <Check className="w-7 h-7" aria-hidden="true" />
                        </motion.button>
                        <span className="text-xs font-semibold text-slate-700">Finish</span>
                      </div>

                      {/* Cancel Symbol */}
                      <div className="flex flex-col items-center gap-1.5">
                        <motion.button
                          type="button"
                          whileHover={{ scale: 1.07 }}
                          whileTap={{ scale: 0.93 }}
                          onClick={handleDiscardRecording}
                          aria-label="Cancel recording"
                          className="w-14 h-14 rounded-full bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 shadow-sm flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-rose-100"
                        >
                          <X className="w-6 h-6" aria-hidden="true" />
                        </motion.button>
                        <span className="text-xs font-semibold text-slate-600">Cancel</span>
                      </div>
                    </motion.div>
                  )}

                  {recorder.state === 'stopped' && !showDetailsStep && (
                    <motion.div
                      key="stopped-upload-step"
                      initial={{ opacity: 0, y: 14 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -10 }}
                      transition={{ duration: 0.25 }}
                      className="w-full max-w-md space-y-4"
                    >
                      {recorder.audioUrl && recorder.audioBlob && (
                        <div className="p-4 rounded-2xl bg-white border border-slate-200 space-y-2.5 text-left">
                          <div className="flex items-center justify-between text-xs font-semibold text-slate-600">
                            <span>Recorded audio preview</span>
                            <span className="font-mono tabular-nums">
                              {formatFileSize(recorder.audioBlob.size)}
                            </span>
                          </div>
                          <audio controls src={recorder.audioUrl} className="w-full" />
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-center gap-3">
                        <Button
                          size="lg"
                          onClick={handleOpenDetailsStep}
                          icon={<UploadCloud className="w-5 h-5" />}
                          className="min-w-44 shadow-lg shadow-indigo-100"
                        >
                          Upload
                        </Button>
                        <Button
                          variant="secondary"
                          size="lg"
                          onClick={handleDiscardRecording}
                          icon={<RotateCcw className="w-4 h-4" />}
                        >
                          Re-record
                        </Button>
                      </div>
                    </motion.div>
                  )}

                  {recorder.state === 'stopped' && showDetailsStep && (
                    <motion.form
                      key="stopped-details-form"
                      onSubmit={handleProcessRecording}
                      initial={{ opacity: 0, y: 14 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -10 }}
                      transition={{ duration: 0.25 }}
                      className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-5 text-left space-y-4 shadow-sm"
                    >
                      <Input
                        label="Rename lecture"
                        placeholder="e.g. Operating Systems: Memory Paging"
                        value={title}
                        onChange={(e) => {
                          setTitle(e.target.value);
                          if (titleError) setTitleError('');
                        }}
                        error={titleError}
                      />

                      <Select
                        label="Subject folder"
                        value={folderId}
                        onChange={(e) => setFolderId(e.target.value)}
                      >
                        {folders.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name}
                          </option>
                        ))}
                      </Select>

                      <div className="flex items-center gap-3 pt-1">
                        <Button
                          type="button"
                          variant="secondary"
                          onClick={() => setShowDetailsStep(false)}
                          icon={<ArrowLeft className="w-4 h-4" />}
                        >
                          Back
                        </Button>
                        <Button
                          type="submit"
                          size="lg"
                          className="flex-1"
                          loading={uploading}
                          disabled={!recorder.audioBlob}
                          icon={<Sparkles className="w-4 h-4" />}
                        >
                          Start Processing
                        </Button>
                      </div>
                    </motion.form>
                  )}
                </AnimatePresence>
              </motion.div>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}
