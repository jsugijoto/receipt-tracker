'use client';

import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { createCollection, type Collection } from '@/lib/collections';
import { Folder, Plus, Loader2 } from 'lucide-react';

interface Props {
  collections: Collection[];
  value: string | null;
  onChange: (collectionId: string | null) => void;
  onCollectionsChange: (collections: Collection[]) => void;
}

/** Folder select with inline "new folder" creation (e.g. Japan trip). */
export default function CollectionPicker({
  collections,
  value,
  onChange,
  onCollectionsChange,
}: Props) {
  const supabase = createClient();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreate = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const { collection, error: err } = await createCollection(supabase, newName);
    setBusy(false);
    if (err || !collection) {
      setError(err || 'Could not create folder.');
      return;
    }
    onCollectionsChange([...collections, collection]);
    onChange(collection.id);
    setNewName('');
    setCreating(false);
  };

  if (creating) {
    return (
      <div>
        <div className="flex gap-2">
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleCreate();
              }
            }}
            placeholder="Folder name, e.g. Japan"
            autoFocus
            className="flex-1 min-w-0 px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
          />
          <button
            type="button"
            onClick={handleCreate}
            disabled={busy || !newName.trim()}
            className="inline-flex items-center gap-1 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl transition flex-shrink-0"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
            Create
          </button>
          <button
            type="button"
            onClick={() => setCreating(false)}
            className="px-3 py-2 bg-white border border-slate-200 text-slate-600 text-xs font-semibold rounded-xl flex-shrink-0"
          >
            Cancel
          </button>
        </div>
        {error && <p className="text-[11px] text-rose-600 mt-1">{error}</p>}
      </div>
    );
  }

  return (
    <div className="flex gap-2">
      <div className="relative flex-1 min-w-0">
        <Folder className="w-4 h-4 absolute left-3 top-3 text-slate-400" />
        <select
          value={value || ''}
          onChange={(e) => onChange(e.target.value || null)}
          className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-600"
        >
          <option value="">No folder</option>
          {collections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.emoji ? `${c.emoji} ` : ''}
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <button
        type="button"
        onClick={() => setCreating(true)}
        className="inline-flex items-center gap-1 px-3 py-2 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 text-xs font-bold rounded-xl transition flex-shrink-0"
      >
        <Plus className="w-3.5 h-3.5" />
        New folder
      </button>
    </div>
  );
}
