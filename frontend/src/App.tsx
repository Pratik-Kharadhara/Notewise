import React from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { SessionProvider } from './context/SessionContext';
import { ToastProvider } from './context/ToastContext';
import { AppLayout } from './components/layout/AppLayout';
import { DashboardPage } from './pages/DashboardPage';
import { RecordPage } from './pages/RecordPage';
import { UploadPage } from './pages/UploadPage';
import { ProcessingPage } from './pages/ProcessingPage';
import { NotesLibraryPage } from './pages/NotesLibraryPage';
import { FoldersPage } from './pages/FoldersPage';
import { NoteDetailPage } from './pages/NoteDetailPage';

/**
 * Authentication is explicitly out of scope for the MVP (spec pages 7 & 14).
 * Sessions are identified by a persistent UUID (x-session-id) stored in
 * localStorage. The /login and /signup routes have been removed.
 */

function WithShell({ children }: { children: React.ReactNode }) {
  return <AppLayout>{children}</AppLayout>;
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || 'Unexpected rendering error' };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-6 shadow-sm text-center space-y-3">
            <h1 className="text-lg font-bold text-slate-900">Something went wrong</h1>
            <p className="text-sm text-slate-600">{this.state.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold cursor-pointer"
            >
              Reload page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <AppErrorBoundary>
      <BrowserRouter>
        <SessionProvider>
          <ToastProvider>
            <Routes>
            <Route
              path="/"
              element={
                <WithShell>
                  <DashboardPage />
                </WithShell>
              }
            />
            <Route
              path="/record"
              element={
                <WithShell>
                  <RecordPage />
                </WithShell>
              }
            />
            <Route
              path="/upload"
              element={
                <WithShell>
                  <UploadPage />
                </WithShell>
              }
            />
            <Route
              path="/processing/:jobId"
              element={
                <WithShell>
                  <ProcessingPage />
                </WithShell>
              }
            />
            <Route
              path="/notes"
              element={
                <WithShell>
                  <NotesLibraryPage />
                </WithShell>
              }
            />
            <Route
              path="/folders"
              element={
                <WithShell>
                  <FoldersPage />
                </WithShell>
              }
            />
            <Route
              path="/folders/:folderId"
              element={
                <WithShell>
                  <FoldersPage />
                </WithShell>
              }
            />
            <Route
              path="/notes/:id"
              element={
                <WithShell>
                  <NoteDetailPage />
                </WithShell>
              }
            />

            {/* Redirect legacy auth routes to dashboard */}
            <Route path="/login" element={<Navigate to="/" replace />} />
            <Route path="/signup" element={<Navigate to="/" replace />} />

            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          </ToastProvider>
        </SessionProvider>
      </BrowserRouter>
    </AppErrorBoundary>
  );
}
