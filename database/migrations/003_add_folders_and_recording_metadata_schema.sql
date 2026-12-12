-- 003_add_folders_and_recording_metadata_schema.sql
-- Adds persistent folders table and recording metadata columns to PostgreSQL.
-- Idempotent migration (safe to re-run).

-- Ensure trigger helper exists even if 002 was not applied separately
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 1. Folders Table (using VARCHAR(64) id so starter slugs like 'cs101' and 'fld-*' work cleanly)
CREATE TABLE IF NOT EXISTS folders (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL DEFAULT 'default',
    name VARCHAR(120) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color VARCHAR(32) NOT NULL DEFAULT 'blue',
    icon VARCHAR(32) NOT NULL DEFAULT 'folder',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_folders_user ON folders(user_id);

DROP TRIGGER IF EXISTS trigger_update_folders_timestamp ON folders;
CREATE TRIGGER trigger_update_folders_timestamp
    BEFORE UPDATE ON folders
    FOR EACH ROW
    EXECUTE FUNCTION update_updated_at_column();

-- Seed default starter folders idempotently so initial FK references resolve cleanly
INSERT INTO folders (id, user_id, name, description, color, icon)
VALUES
    ('cs101', 'default', 'CS101: Systems', 'Data structures, algorithms, operating systems, and memory architecture.', 'blue', 'code'),
    ('psychology', 'default', 'Psychology', 'Cognitive development, memory formation, and social behavior studies.', 'rose', 'brain'),
    ('history', 'default', 'World History', 'Industrialization, modern European geopolitics, and primary source seminars.', 'amber', 'landmark')
ON CONFLICT (id) DO NOTHING;

-- 2. Extend recordings with persistent metadata and folder FK (ON DELETE SET NULL)
ALTER TABLE recordings
    ADD COLUMN IF NOT EXISTS title VARCHAR(255),
    ADD COLUMN IF NOT EXISTS folder_id VARCHAR(64) REFERENCES folders(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS duration_seconds INTEGER NOT NULL DEFAULT 1800,
    ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'uploaded' CHECK (source IN ('recorded', 'uploaded')),
    ADD COLUMN IF NOT EXISTS subject_label VARCHAR(120) NOT NULL DEFAULT 'General',
    ADD COLUMN IF NOT EXISTS lecturer VARCHAR(120) NOT NULL DEFAULT 'Prof. Lecturer';

CREATE INDEX IF NOT EXISTS idx_recordings_folder ON recordings(folder_id);
