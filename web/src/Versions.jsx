import { useEffect, useRef, useState } from 'react';
import { exportToSvg, restoreElements } from '@excalidraw/excalidraw';
import { SETTINGS_ID } from '../../shared/merge.js';
import { api } from './api.js';

const when = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function Versions({ id, getFiles, close }) {
  const [versions, setVersions] = useState(null);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const preview = useRef(null);

  useEffect(() => {
    api('GET', `drawings/${id}/versions`).then(setVersions, (err) => setError(err.message));
  }, [id]);

  useEffect(() => {
    if (!selected) return;
    let current = true;
    (async () => {
      const saved = await api('GET', `drawings/${id}/versions/${selected}`);
      const elements = restoreElements(saved.filter((el) => el.id !== SETTINGS_ID), null);
      // Fetch pictures that are only used in this older version.
      const files = { ...getFiles() };
      for (const { fileId } of elements) {
        if (fileId && !files[fileId]) files[fileId] = await api('GET', `drawings/${id}/files/${fileId}`).catch(() => undefined);
        if (fileId && !files[fileId]) delete files[fileId];
      }
      const svg = await exportToSvg({
        elements,
        files,
        appState: { viewBackgroundColor: saved.find((el) => el.id === SETTINGS_ID)?.background ?? '#ffffff' },
        skipInliningFonts: true,
      });
      if (current) preview.current?.replaceChildren(svg);
    })().catch((err) => current && setError(err.message));
    return () => (current = false);
  }, [id, selected]);

  const restore = async () => {
    setBusy(true);
    try {
      await api('POST', `drawings/${id}/versions/${selected}/restore`, {});
      close();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onClick={(e) => e.target === e.currentTarget && close()}>
      <div className="versions" role="dialog" aria-label="Older versions">
        <header>
          <strong>Older versions</strong>
          <button onClick={close}>Close</button>
        </header>
        {error && <p className="error">{error}</p>}
        {versions?.length === 0 && <p>No older versions yet. One is saved about every 10 minutes while you draw.</p>}
        <div className="versions-body">
          <ul>
            {versions?.map((v) => (
              <li key={v.id}>
                <button className={v.id === selected ? 'selected' : ''} onClick={() => setSelected(v.id)}>{when(v.state_at)}</button>
              </li>
            ))}
          </ul>
          <div className="versions-preview" ref={preview} />
        </div>
        {selected && (
          <footer>
            <span>Your current drawing is kept as a version too.</span>
            <button className="primary" onClick={restore} disabled={busy}>Restore this version</button>
          </footer>
        )}
      </div>
    </div>
  );
}
