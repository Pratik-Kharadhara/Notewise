import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { v4 as uuidv4 } from 'uuid';
import { Pool } from 'pg';
import dotenv from 'dotenv';
import path from 'path';

import { DatabaseStore, QueryablePool } from '../src/db';
import { createRecordingsController } from '../src/controllers/recordingsController';
import { createFoldersController } from '../src/controllers/foldersController';

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
    send(payload?: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('ISSUE 3: PostgreSQL Metadata, Folders & Ownership Persistence', () => {
  it('enforces per-user ownership and ON DELETE SET NULL semantics in in-memory DatabaseStore', async () => {
    const store = new DatabaseStore();

    const folderA = await store.createFolder(
      {
        id: 'fld-alice',
        name: 'Alice Algorithms',
        description: 'Graphs & DP',
        color: 'indigo',
        icon: 'code',
      },
      'session-alice'
    );
    assert.equal(folderA.name, 'Alice Algorithms');

    // Bob cannot update or delete Alice's folder, nor see it in listFolders('session-bob')
    const bobList = await store.listFolders('session-bob');
    assert.equal(bobList.some((f) => f.id === 'fld-alice'), false);
    assert.equal(await store.getFolder('fld-alice', 'session-bob'), null);
    assert.equal(await store.updateFolder('fld-alice', { name: 'Hacked' }, 'session-bob'), null);
    assert.equal(await store.deleteFolder('fld-alice', 'session-bob'), false);

    // Alice creates recording in her folder
    const rec = await store.createRecording({
      id: 'rec-alice-1',
      session_id: 'session-alice',
      original_filename: 'dp_lecture.wav',
      raw_audio_path: '/tmp/dp.wav',
      cleaned_audio_path: null,
      title: 'Dynamic Programming',
      folder_id: 'fld-alice',
      duration_seconds: 2400,
      source: 'recorded',
      subject_label: 'Alice Algorithms',
      lecturer: 'Dr. Cormen',
    });
    assert.equal(rec.folder_id, 'fld-alice');

    // Bob cannot read, update, or delete Alice's recording
    assert.equal(await store.getRecording('rec-alice-1', 'session-bob'), null);
    assert.equal((await store.listRecordings('session-bob')).length, 0);
    assert.equal(await store.updateRecording('rec-alice-1', { title: 'Steal' }, 'session-bob'), null);
    assert.equal(await store.deleteRecording('rec-alice-1', 'session-bob'), false);

    // Deleting Alice's folder sets recording.folder_id = null (FK ON DELETE SET NULL parity)
    assert.equal(await store.deleteFolder('fld-alice', 'session-alice'), true);
    const afterFolderDelete = await store.getRecording('rec-alice-1', 'session-alice');
    assert.equal(afterFolderDelete?.folder_id, null);
  });

  it('persists folder + recording metadata across restarts against mocked Postgres queries', async () => {
    const pgFolders = new Map<string, any>();
    const pgRecordings = new Map<string, any>();

    const mockPgPool: QueryablePool = {
      async query(text: string, params: any[] = []) {
        const sql = text.replace(/\s+/g, ' ').trim().toUpperCase();
        if (sql.startsWith('INSERT INTO FOLDERS')) {
          const [id, user_id, name, description, color, icon, created_at, updated_at] = params;
          const row = { id, user_id, name, description, color, icon, created_at, updated_at };
          pgFolders.set(id, row);
          return { rows: [row] };
        }
        if (sql.startsWith('SELECT * FROM FOLDERS WHERE ID = $1')) {
          const f = pgFolders.get(params[0]);
          if (!f) return { rows: [] };
          if (params[1] && f.user_id !== params[1] && f.user_id !== 'default') return { rows: [] };
          return { rows: [f] };
        }
        if (sql.startsWith('INSERT INTO RECORDINGS')) {
          const [
            id, session_id, original_filename, raw_audio_path, cleaned_audio_path,
            created_at, title, folder_id, duration_seconds, source, subject_label, lecturer,
          ] = params;
          const row = {
            id, session_id, original_filename, raw_audio_path, cleaned_audio_path,
            created_at, title, folder_id, duration_seconds, source, subject_label, lecturer,
          };
          pgRecordings.set(id, row);
          return { rows: [row] };
        }
        if (sql.startsWith('SELECT * FROM RECORDINGS WHERE ID = $1')) {
          const r = pgRecordings.get(params[0]);
          if (!r) return { rows: [] };
          if (params[1] && r.session_id !== params[1]) return { rows: [] };
          return { rows: [r] };
        }
        if (sql.startsWith('UPDATE RECORDINGS SET')) {
          const id = params.length >= 2 && sql.includes('SESSION_ID') ? params[params.length - 2] : params[params.length - 1];
          const session = sql.includes('SESSION_ID') ? params[params.length - 1] : undefined;
          const r = pgRecordings.get(id);
          if (!r || (session && r.session_id !== session)) return { rows: [] };
          const setPart = text.split(/SET/i)[1].split(/WHERE/i)[0];
          setPart.split(',').forEach((assign, i) => {
            const col = assign.trim().split('=')[0].trim();
            r[col] = params[i];
          });
          return { rows: [r] };
        }
        if (sql.startsWith('DELETE FROM FOLDERS')) {
          const id = params[0];
          const user = params[1];
          const f = pgFolders.get(id);
          if (!f || (user && f.user_id !== user)) return { rows: [] };
          pgFolders.delete(id);
          for (const rec of pgRecordings.values()) {
            if (rec.folder_id === id) rec.folder_id = null;
          }
          return { rows: [{ id }] };
        }
        return { rows: [] };
      },
    };

    const storeBeforeRestart = new DatabaseStore(mockPgPool);
    await storeBeforeRestart.createFolder(
      { id: 'fld-pg1', name: 'OS Systems', description: 'Kernel', color: 'blue', icon: 'code' },
      'user-pg'
    );
    await storeBeforeRestart.createRecording({
      id: 'rec-pg1',
      session_id: 'user-pg',
      original_filename: 'kernel.wav',
      raw_audio_path: '/tmp/k.wav',
      title: 'Initial Title',
      folder_id: null,
      duration_seconds: 1234,
      source: 'uploaded',
      lecturer: 'Prof. Lin',
    });
    await storeBeforeRestart.updateRecording(
      'rec-pg1',
      { title: 'Renamed Kernel Lecture', folder_id: 'fld-pg1', subject_label: 'OS Systems' },
      'user-pg'
    );

    // Simulate full backend restart with brand new DatabaseStore instance (empty memory maps)
    const storeAfterRestart = new DatabaseStore(mockPgPool);
    const reloadedRec = await storeAfterRestart.getRecording('rec-pg1', 'user-pg');
    assert.ok(reloadedRec);
    assert.equal(reloadedRec.title, 'Renamed Kernel Lecture');
    assert.equal(reloadedRec.folder_id, 'fld-pg1');
    assert.equal(reloadedRec.duration_seconds, 1234);
    assert.equal(reloadedRec.source, 'uploaded');
    assert.equal(reloadedRec.lecturer, 'Prof. Lin');
  });

  it('recordingsController.update returns fully hydrated Recording object and enforces session ownership', async () => {
    const store = new DatabaseStore();
    const recCtrl = createRecordingsController(store);
    const folderCtrl = createFoldersController(store);

    // Create custom folder via controller
    const createFldRes = createMockRes();
    await folderCtrl.create(
      {
        headers: { 'x-session-id': 'sess-1' },
        body: { name: 'Compilers', description: 'AST & LLVM', color: 'emerald', icon: 'code' },
      } as any,
      createFldRes
    );
    assert.equal(createFldRes.statusCode, 201);
    const folderId = createFldRes.body.id;

    // Seed recording, job, transcript, notes
    await store.createRecording({
      id: 'rec-ctrl-1',
      session_id: 'sess-1',
      original_filename: 'lexing.wav',
      raw_audio_path: '/tmp/lexing.wav',
      title: 'Old Title',
      folder_id: 'cs101',
      duration_seconds: 900,
      source: 'uploaded',
      lecturer: 'Dr. Aho',
    });
    await store.createJob({ id: 'job-ctrl-1', recording_id: 'rec-ctrl-1', status: 'done' });
    await store.saveOutput({
      job_id: 'job-ctrl-1',
      type: 'notes',
      content: { summary: 'Lexical analysis', key_points: ['DFA'], definitions: [], examples: [], quick_revision_sheet: [] },
    });

    // Rename & move via controller update
    const patchRes = createMockRes();
    await recCtrl.update(
      {
        params: { id: 'rec-ctrl-1' },
        headers: { 'x-session-id': 'sess-1' },
        body: { title: 'Lexical Analysis & DFAs', folderId },
      } as any,
      patchRes
    );
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.body.id, 'rec-ctrl-1');
    assert.equal(patchRes.body.jobId, 'job-ctrl-1');
    assert.equal(patchRes.body.title, 'Lexical Analysis & DFAs');
    assert.equal(patchRes.body.folderId, folderId);
    assert.equal(patchRes.body.subjectLabel, 'Compilers');
    assert.equal(patchRes.body.status, 'done');
    assert.ok(patchRes.body.notes);
    assert.equal(patchRes.body.notes.summary, 'Lexical analysis');

    // Other user cannot rename or move sess-1's recording
    const forbiddenRes = createMockRes();
    await recCtrl.update(
      {
        params: { id: 'rec-ctrl-1' },
        headers: { 'x-session-id': 'sess-attacker' },
        body: { title: 'Tampered' },
      } as any,
      forbiddenRes
    );
    assert.equal(forbiddenRes.statusCode, 404);
  });

  it('persists folders & recording create/rename/move across restart in real PostgreSQL when DATABASE_URL is configured', async (t) => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) {
      t.skip('DATABASE_URL not configured');
      return;
    }

    const pool = new Pool({
      connectionString: dbUrl,
      ssl: dbUrl.includes('localhost') ? false : { rejectUnauthorized: false },
    });

    try {
      await pool.query('SELECT 1');
    } catch {
      await pool.end();
      t.skip('PostgreSQL server not reachable');
      return;
    }

    const session = `test-sess-${uuidv4().slice(0, 8)}`;
    const folderId = `fld-${uuidv4().slice(0, 8)}`;
    const recId = uuidv4();

    try {
      const store1 = new DatabaseStore(pool);
      await store1.createFolder(
        { id: folderId, name: 'Test DB Folder', description: 'Roundtrip', color: 'amber', icon: 'book' },
        session
      );
      await store1.createRecording({
        id: recId,
        session_id: session,
        original_filename: 'pg_persist.wav',
        raw_audio_path: '/tmp/pg_persist.wav',
        title: 'Before Rename',
        folder_id: 'cs101',
        duration_seconds: 1500,
        source: 'recorded',
        subject_label: 'CS101: Systems',
        lecturer: 'Dr. Postgres',
      });
      await store1.updateRecording(
        recId,
        { title: 'After Rename', folder_id: folderId, subject_label: 'Test DB Folder' },
        session
      );

      // Fresh DatabaseStore instance (simulates restart)
      const store2 = new DatabaseStore(pool);
      const fetched = await store2.getRecording(recId, session);
      assert.ok(fetched);
      assert.equal(fetched.title, 'After Rename');
      assert.equal(fetched.folder_id, folderId);
      assert.equal(fetched.duration_seconds, 1500);
      assert.equal(fetched.source, 'recorded');
      assert.equal(fetched.lecturer, 'Dr. Postgres');

      // Delete folder and verify ON DELETE SET NULL sets folder_id = null
      assert.equal(await store2.deleteFolder(folderId, session), true);
      const afterDelete = await store2.getRecording(recId, session);
      assert.equal(afterDelete?.folder_id, null);

      // Clean up test recording
      await store2.deleteRecording(recId, session);
    } finally {
      await pool.query('DELETE FROM recordings WHERE id = $1', [recId]).catch(() => {});
      await pool.query('DELETE FROM folders WHERE id = $1', [folderId]).catch(() => {});
      await pool.end();
    }
  });
});
