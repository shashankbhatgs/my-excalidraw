import { useCallback, useEffect, useState } from 'react';
import { api, sendUnsentWork } from './api.js';

const when = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function Home({ openDrawing, onLogout }) {
  const [drawings, setDrawings] = useState(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      await sendUnsentWork().catch((err) => console.error('Unsent work is still waiting', err));
      setDrawings(await api('GET', 'drawings'));
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    document.title = 'My Excalidraw';
    refresh();
    const onVisible = () => document.visibilityState === 'visible' && refresh();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', refresh);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', refresh);
    };
  }, [refresh]);

  const act = async (work) => {
    try {
      await work();
    } catch (err) {
      setError(err.message);
    }
  };
  const create = () =>
    act(async () => {
      const name = prompt('Name of the new drawing', 'Untitled');
      if (name?.trim()) openDrawing((await api('POST', 'drawings', { name })).id);
    });
  const rename = (d) =>
    act(async () => {
      const name = prompt('New name', d.name);
      if (!name?.trim() || name === d.name) return;
      await api('PATCH', `drawings/${d.id}`, { name });
      await refresh();
    });
  const remove = (d) =>
    act(async () => {
      if (!confirm(`Delete "${d.name}" and all its older versions?`)) return;
      await api('DELETE', `drawings/${d.id}`);
      await refresh();
    });

  const wanted = search.trim().toLowerCase();
  const shown = drawings?.filter((d) => d.name.toLowerCase().includes(wanted));

  return (
    <main className="home">
      <header>
        <h1>Drawings</h1>
        <button onClick={() => act(async () => { await api('POST', 'logout', {}); onLogout(); })}>Log out</button>
      </header>
      <div className="toolbar">
        <input type="search" placeholder="Search drawings" aria-label="Search drawings" value={search} onChange={(e) => setSearch(e.target.value)} />
        <button className="primary" onClick={create}>New drawing</button>
      </div>
      {error && <p className="error">{error}</p>}
      {shown?.length === 0 && <p className="empty">{wanted ? 'No drawings match.' : 'No drawings yet.'}</p>}
      <ul className="drawings">
        {shown?.map((d) => (
          <li key={d.id}>
            <button className="open" onClick={() => openDrawing(d.id)}>
              <strong>{d.name}</strong>
              <span>{when(d.updated_at)}</span>
            </button>
            <button onClick={() => rename(d)} aria-label={`Rename ${d.name}`}>Rename</button>
            <button className="danger" onClick={() => remove(d)} aria-label={`Delete ${d.name}`}>Delete</button>
          </li>
        ))}
      </ul>
    </main>
  );
}
