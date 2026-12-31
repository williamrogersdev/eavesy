import { useCallback, useEffect, useRef, useState } from 'react';
import { setCaptureProject } from '@/lib/api/projects';
import { refreshLibrary } from '@/lib/api/use-library';
import { type VaultView, vaultApi } from '@/lib/api/vault';

/** The vault, or one project of it (its id, or `general`), narrowed to notes with the words of `query`. */
export function useVault(project: string | undefined, query: string) {
  const [data, setData] = useState<VaultView | null>(null);
  const [error, setError] = useState('');
  const latest = useRef(0);
  const words = query.trim();
  const reload = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await vaultApi<VaultView>(`?${new URLSearchParams({ ...(project ? { project } : {}), ...(words ? { q: words } : {}) })}`);
      if (latest.current !== request) return;
      setData(next);
      setError('');
    } catch (cause) {
      if (latest.current === request) setError(cause instanceof Error ? cause.message : 'The notes could not be loaded.');
    }
  }, [project, words]);
  // Typing asks once it pauses.
  useEffect(() => {
    const timer = window.setTimeout(() => void reload(), words ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [reload, words]);

  const move = async (id: string, projectId: string) => {
    try {
      await setCaptureProject(id, projectId);
      refreshLibrary();
      await reload();
    } catch {
      setError('The note could not be moved. Try again.');
    }
  };
  return { data, error, reload, move };
}
