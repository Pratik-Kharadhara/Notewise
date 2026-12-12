import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db, DatabaseStore } from '../db';
import { Folder } from '../types';

function getSessionUserId(req: Request): string | undefined {
  const raw = req.headers['x-session-id'];
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  return undefined;
}

function serializeFolder(folder: Folder) {
  return {
    id: folder.id,
    name: folder.name,
    description: folder.description,
    color: folder.color,
    icon: folder.icon,
    updatedAt: folder.updatedAt,
    ...(folder.noteCount !== undefined ? { noteCount: folder.noteCount } : {}),
  };
}

export function createFoldersController(store: DatabaseStore = db) {
  return {
    async list(req: Request, res: Response) {
      try {
        const userId = getSessionUserId(req);
        const folders = await store.listFolders(userId);
        return res.json(folders.map(serializeFolder));
      } catch (err: any) {
        console.error('[FoldersController] list error:', err);
        return res.status(500).json({ error: 'Failed to list folders', message: err.message });
      }
    },

    async create(req: Request, res: Response) {
      try {
        const userId = getSessionUserId(req) || 'default';
        const { name, description, color, icon } = req.body || {};
        if (!name || typeof name !== 'string' || !name.trim()) {
          return res.status(400).json({ error: 'Folder name is required' });
        }

        const folder: Omit<Folder, 'updatedAt'> = {
          id: `fld-${uuidv4().slice(0, 8)}`,
          user_id: userId,
          name: name.trim(),
          description: typeof description === 'string' ? description.trim() : '',
          color: color || 'blue',
          icon: icon || 'folder',
        };

        const created = await store.createFolder(folder, userId);
        return res.status(201).json(serializeFolder(created));
      } catch (err: any) {
        console.error('[FoldersController] create error:', err);
        return res.status(500).json({ error: 'Failed to create folder', message: err.message });
      }
    },

    async update(req: Request, res: Response) {
      try {
        const userId = getSessionUserId(req);
        const { id } = req.params;
        const body = req.body || {};
        const updates: Partial<Folder> = {};

        if (body.name !== undefined) {
          if (typeof body.name !== 'string' || !body.name.trim()) {
            return res.status(400).json({ error: 'Folder name must be a non-empty string' });
          }
          updates.name = body.name.trim();
        }
        if (body.description !== undefined && typeof body.description === 'string') {
          updates.description = body.description.trim();
        }
        if (body.color !== undefined) updates.color = body.color;
        if (body.icon !== undefined) updates.icon = body.icon;

        const updated = await store.updateFolder(id, updates, userId);
        if (!updated) {
          return res.status(404).json({ error: 'Folder not found' });
        }

        return res.json(serializeFolder(updated));
      } catch (err: any) {
        console.error('[FoldersController] update error:', err);
        return res.status(500).json({ error: 'Failed to update folder', message: err.message });
      }
    },

    async delete(req: Request, res: Response) {
      try {
        const userId = getSessionUserId(req);
        const { id } = req.params;
        const deleted = await store.deleteFolder(id, userId);
        if (!deleted) {
          return res.status(404).json({ error: 'Folder not found' });
        }
        return res.status(204).send();
      } catch (err: any) {
        console.error('[FoldersController] delete error:', err);
        return res.status(500).json({ error: 'Failed to delete folder', message: err.message });
      }
    },
  };
}

export const foldersController = createFoldersController(db);

