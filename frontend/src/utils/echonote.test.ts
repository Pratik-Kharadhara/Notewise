import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateAudioFile,
  formatDurationClock,
  formatDurationLabel,
  getInitials,
  MAX_AUDIO_SIZE_BYTES,
} from './audioValidation';
import { filterAndSortNotes, filterActivityByTab } from './notesFilters';
import { mindmapJsonToMarkdown, countMindmapNodes } from './mindmapFormat';
import { normalizeNotes } from './normalizeNotes';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { isTerminalJobStatus } from './jobStatus';
import { mapJobStatusResponse, mapFallbackJobToRecording } from '../services/api.js';
import { buildPdfFilename } from './pdfExport';
import { PdfPrintableSheet } from '../features/notes/PdfPrintableSheet';
import { Sidebar } from '../components/layout/Sidebar';
import { NoteCard } from '../features/notes/NoteCard';
import { DashboardPage } from '../pages/DashboardPage';
import { FoldersPage } from '../pages/FoldersPage';
import { RecordPage } from '../pages/RecordPage';
import { SessionProvider } from '../context/SessionContext';
import { ToastProvider } from '../context/ToastContext';
import type { Recording } from '../types/echonote';

test('validateAudioFile accepts valid mp3, wav, m4a, and webm files', () => {
  assert.equal(validateAudioFile({ name: 'lecture1.mp3', size: 1024 * 500, type: 'audio/mpeg' }).valid, true);
  assert.equal(validateAudioFile({ name: 'seminar.wav', size: 2048, type: 'audio/wav' }).valid, true);
  assert.equal(validateAudioFile({ name: 'lab.M4A', size: 4096, type: 'audio/m4a' }).valid, true);
  assert.equal(validateAudioFile({ name: 'mic.webm', size: 4096, type: 'audio/webm' }).valid, true);
});

test('validateAudioFile rejects invalid formats, empty files, and oversized files', () => {
  const missing = validateAudioFile(null);
  assert.equal(missing.valid, false);

  const pdf = validateAudioFile({ name: 'slides.pdf', size: 5000, type: 'application/pdf' });
  assert.equal(pdf.valid, false);
  assert.match(pdf.error || '', /Unsupported format/);

  const empty = validateAudioFile({ name: 'empty.mp3', size: 0, type: 'audio/mpeg' });
  assert.equal(empty.valid, false);

  const tooBig = validateAudioFile({
    name: 'huge.wav',
    size: MAX_AUDIO_SIZE_BYTES + 1,
    type: 'audio/wav',
  });
  assert.equal(tooBig.valid, false);
  assert.match(tooBig.error || '', /size limit/);
});

test('formatDurationClock and getInitials behave deterministically', () => {
  assert.equal(formatDurationClock(872), '00:14:32');
  assert.equal(formatDurationClock(3661), '01:01:01');
  assert.equal(formatDurationLabel(2520), '42 min');
  assert.equal(getInitials('Aarav Sharma'), 'AS');
  assert.equal(getInitials('Priya'), 'PR');
});

const SAMPLE_RECORDINGS: Recording[] = [
  {
    id: 'rec-1',
    jobId: 'job-1',
    title: 'Big O Notation',
    folderId: 'cs101',
    subjectLabel: 'Computer Science',
    lecturer: 'Prof. Mehta',
    source: 'recorded',
    status: 'done',
    progress: 100,
    stage: 'done',
    durationSeconds: 1800,
    createdAt: '2026-11-15T09:00:00Z',
    updatedAt: '2026-11-15T10:00:00Z',
    transcript: [{ id: 't1', speaker: 'Prof. Mehta', timestamp: '00:01', text: 'Asymptotic complexity' }],
    notes: {
      title: 'Big O Notation',
      summary: 'Time and space complexity basics.',
      keyPoints: ['O(1) constant time'],
      definitions: [],
      examples: [],
      revisionSheet: [],
    },
    cheatsheet: null,
    mindmap: null,
  },
  {
    id: 'rec-2',
    jobId: 'job-2',
    title: 'Cognitive Development',
    folderId: 'psych',
    subjectLabel: 'Psychology',
    lecturer: 'Dr. Nair',
    source: 'uploaded',
    status: 'processing',
    progress: 60,
    stage: 'transcription',
    durationSeconds: 2100,
    createdAt: '2026-11-10T09:00:00Z',
    updatedAt: '2026-11-10T10:00:00Z',
    transcript: [],
    notes: null,
    cheatsheet: null,
    mindmap: null,
  },
];

test('filterAndSortNotes filters by query, folder, date, and sorts properly', () => {
  const nowMs = new Date('2026-11-15T12:00:00Z').getTime();

  const byFolder = filterAndSortNotes(SAMPLE_RECORDINGS, {
    query: '',
    folderId: 'cs101',
    dateFilter: 'all',
    sortBy: 'recent',
    nowMs,
  });
  assert.equal(byFolder.length, 1);
  assert.equal(byFolder[0].id, 'rec-1');

  const byTranscriptQuery = filterAndSortNotes(SAMPLE_RECORDINGS, {
    query: 'asymptotic',
    folderId: 'all',
    dateFilter: 'all',
    sortBy: 'recent',
    nowMs,
  });
  assert.equal(byTranscriptQuery.length, 1);
  assert.equal(byTranscriptQuery[0].id, 'rec-1');

  const todayOnly = filterAndSortNotes(SAMPLE_RECORDINGS, {
    query: '',
    folderId: 'all',
    dateFilter: 'today',
    sortBy: 'recent',
    nowMs,
  });
  assert.equal(todayOnly.length, 1);
  assert.equal(todayOnly[0].id, 'rec-1');

  const sortedByTitle = filterAndSortNotes(SAMPLE_RECORDINGS, {
    query: '',
    folderId: 'all',
    dateFilter: 'all',
    sortBy: 'title',
    nowMs,
  });
  assert.equal(sortedByTitle[0].title, 'Big O Notation');

  assert.equal(filterActivityByTab(SAMPLE_RECORDINGS, 'transcripts').length, 1);
});

test('mindmapJsonToMarkdown builds hierarchical markdown and counts nodes', () => {
  const tree = {
    topic: 'Memory Management',
    children: [
      {
        topic: 'Paging',
        children: [{ topic: 'Page Table' }, { topic: 'TLB' }],
      },
      { topic: 'Segmentation' },
    ],
  };

  const md = mindmapJsonToMarkdown(tree);
  assert.match(md, /^# Memory Management/m);
  assert.match(md, /^## Paging/m);
  assert.match(md, /^### Page Table/m);
  assert.equal(countMindmapNodes(tree), 5);
});

test('mindmapJsonToMarkdown supports schema canonical node.title', () => {
  const tree = {
    title: 'Operating Systems',
    children: [
      {
        title: 'Virtual Memory',
        children: [{ title: 'Demand Paging' }],
      },
    ],
  };

  const md = mindmapJsonToMarkdown(tree);
  assert.match(md, /^# Operating Systems/m);
  assert.match(md, /^## Virtual Memory/m);
  assert.match(md, /^### Demand Paging/m);
  assert.equal(countMindmapNodes(tree), 3);
});

test('normalizeNotes normalizes database prompt snake_case to camelCase UI properties', () => {
  const backendNotes = {
    title: 'OS Lecture 4',
    summary: 'Virtual memory concepts.',
    key_points: ['Paging avoids external fragmentation', 'TLB caches page entries'],
    definitions: [
      { term: 'Page fault', definition: 'Interrupt raised by hardware when page not in RAM' },
    ],
    examples: ['32-bit x86 two-level paging'],
    quick_revision_sheet: ['Review inverted page tables', 'Memorize TLB hit ratio formula'],
  };

  const normalized = normalizeNotes(backendNotes as any);
  assert.deepEqual(normalized.keyPoints, ['Paging avoids external fragmentation', 'TLB caches page entries']);
  assert.deepEqual(normalized.revisionSheet, ['Review inverted page tables', 'Memorize TLB hit ratio formula']);
  assert.equal(normalized.definitions[0].meaning, 'Interrupt raised by hardware when page not in RAM');
});

test('isTerminalJobStatus stops polling on done, partial, and failed', () => {
  assert.equal(isTerminalJobStatus('done'), true);
  assert.equal(isTerminalJobStatus('partial'), true);
  assert.equal(isTerminalJobStatus('failed'), true);
  assert.equal(isTerminalJobStatus('queued'), false);
  assert.equal(isTerminalJobStatus('processing'), false);
  assert.equal(isTerminalJobStatus(undefined), false);
});

test('api mapping preserves partial status and backend-reported stages without overwriting', () => {
  // 1. Partial status must pass through as 'partial' and be treated as terminal
  const partialMapped = mapJobStatusResponse(
    {
      id: 'job-p1',
      recording_id: 'rec-p1',
      status: 'partial',
      stage: 'generating_notes',
      progress: 82,
      completed_artifacts: ['notes', 'cheatsheet'],
      error_message: 'Mindmap failed',
    },
    'job-p1'
  );
  assert.equal(partialMapped.status, 'partial');
  assert.equal(partialMapped.stage, 'generating_notes');
  assert.equal(partialMapped.progress, 82);
  assert.equal(partialMapped.error, 'Mindmap failed');
  assert.equal(isTerminalJobStatus(partialMapped.status), true);

  // 2. Real backend stage & progress during noise_reduction must NOT be overwritten to transcription/45
  const nrMapped = mapJobStatusResponse(
    {
      id: 'job-nr',
      recording_id: 'rec-nr',
      status: 'processing',
      stage: 'noise_reduction',
      progress: 35,
      completed_artifacts: [],
    },
    'job-nr'
  );
  assert.equal(nrMapped.status, 'processing');
  assert.equal(nrMapped.stage, 'noise_reduction');
  assert.equal(nrMapped.progress, 35);

  // 3. Fallback stage derived only when backend sends none
  const missingStageMapped = mapJobStatusResponse(
    {
      id: 'job-nostage',
      recording_id: 'rec-nostage',
      status: 'processing',
      completed_artifacts: ['notes'],
    },
    'job-nostage'
  );
  assert.equal(missingStageMapped.stage, 'generating_notes');
  assert.equal(missingStageMapped.progress, 75);

  // 4. getRecordingById fallback keeps 'partial' status instead of converting to 'processing'
  const fallbackRec = mapFallbackJobToRecording({
    id: 'job-p1',
    recording_id: 'rec-p1',
    status: 'partial',
    stage: 'partial',
    progress: 80,
    filename: 'lecture.wav',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:05:00Z',
  });
  assert.equal(fallbackRec.status, 'partial');
  assert.equal(fallbackRec.stage, 'partial');
});

test('buildPdfFilename derives safe <slug>-notes.pdf and falls back when title is empty', () => {
  assert.equal(
    buildPdfFilename('Operating Systems: Virtual Memory & Paging!'),
    'operating-systems-virtual-memory-paging-notes.pdf'
  );
  assert.equal(buildPdfFilename('   '), 'notewise-study-notes.pdf');
  assert.equal(buildPdfFilename('!!!'), 'notewise-study-notes.pdf');
  assert.equal(buildPdfFilename(undefined), 'notewise-study-notes.pdf');
});

test('PdfPrintableSheet includes cheatsheet section when present and omits it cleanly when absent', () => {
  const withCheatsheet: Recording = {
    ...SAMPLE_RECORDINGS[0],
    cheatsheet: {
      sections: [
        {
          heading: 'Asymptotic Rules',
          bullets: ['Drop constant factors', 'Focus on dominant growth term'],
        },
      ],
    },
  };

  const htmlWithCheatsheet = renderToStaticMarkup(
    React.createElement(PdfPrintableSheet, { recording: withCheatsheet })
  );
  assert.match(htmlWithCheatsheet, /Key Exam Points/);
  assert.match(htmlWithCheatsheet, /Exam Cheatsheet/);
  assert.match(htmlWithCheatsheet, /Asymptotic Rules/);
  assert.match(htmlWithCheatsheet, /Drop constant factors/);

  const htmlWithoutCheatsheet = renderToStaticMarkup(
    React.createElement(PdfPrintableSheet, { recording: SAMPLE_RECORDINGS[0] })
  );
  assert.match(htmlWithoutCheatsheet, /Key Exam Points/);
  assert.doesNotMatch(htmlWithoutCheatsheet, /Exam Cheatsheet/);
});

test('Sidebar renders core navigation without AI Study Tools, Smart Summaries, Calendar, Flashcards, or Coming Soon', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(Sidebar, { mobileOpen: false, onCloseMobile: () => {} })
    )
  );
  assert.match(html, /Dashboard/);
  assert.match(html, /Folders/);
  assert.doesNotMatch(html, /AI Study Tools/i);
  assert.doesNotMatch(html, /Smart Summaries/);
  assert.doesNotMatch(html, /Calendar/);
  assert.doesNotMatch(html, /Flashcards/);
  assert.doesNotMatch(html, /Coming [Ss]oon/);
  assert.doesNotMatch(html, /Pro Plan/);
});

test('FoldersPage separates directory overview from opened folder detail with Go back button', () => {
  const listHtml = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/folders'] },
      React.createElement(
        ToastProvider,
        null,
        React.createElement(
          Routes,
          null,
          React.createElement(Route, { path: '/folders', element: React.createElement(FoldersPage) })
        )
      )
    )
  );
  assert.match(listHtml, /Your folders/);
  assert.doesNotMatch(listHtml, /Selected folder|Click to open|id="selected-folder"/);

  const detailHtml = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/folders/cs101'] },
      React.createElement(
        ToastProvider,
        null,
        React.createElement(
          Routes,
          null,
          React.createElement(Route, { path: '/folders/:folderId', element: React.createElement(FoldersPage) })
        )
      )
    )
  );
  assert.match(detailHtml, /Go back/);
  assert.doesNotMatch(detailHtml, /Your folders/);
});

test('RecordPage renders centered single-panel studio without removed side panel or footer strip', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(ToastProvider, null, React.createElement(RecordPage))
    )
  );
  assert.match(html, /Untitled Classroom Lecture/);
  assert.match(html, /aria-label="Rename lecture"/);
  assert.match(html, /aria-label="Start recording"/);
  assert.doesNotMatch(html, /Lecture details &amp; upload|Lecture details & upload/);
  assert.doesNotMatch(html, /Browser MediaRecorder|Post-Upload Pipeline/);
});

test('DashboardPage renders Hello user greeting with SessionProvider, reshaped action cards, and excludes Pro/extra bloat', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(
        SessionProvider,
        null,
        React.createElement(ToastProvider, null, React.createElement(DashboardPage))
      )
    )
  );
  assert.match(html, /Hello,\s*<!--\s*-->Student|Hello,\s*Student/);
  assert.match(html, /Get Started/);
  assert.match(html, /Record Lecture/);
  assert.match(html, /Upload Lecture/);
  assert.match(html, /Recent Notes/);
  assert.match(html, /Recent Folders/);
  assert.doesNotMatch(html, /NoteWise Pro|Upgrade Plan|Your Study Activity|Explore AI Study Tools/);
});

test('NoteCard list layout renders partial status cleanly and links to note detail', () => {
  const partialRec: Recording = {
    ...SAMPLE_RECORDINGS[0],
    status: 'partial',
    progress: 85,
    stage: 'done',
  };
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(NoteCard, { recording: partialRec, layout: 'list' })
    )
  );
  assert.match(html, /Partial/);
  assert.match(html, /Open notes/);
  assert.match(html, /\/notes\/rec-1/);
});





