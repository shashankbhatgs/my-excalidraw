import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CaptureUpdateAction, Excalidraw, isInvisiblySmallElement, reconcileElements, restoreElements,
} from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import { SETTINGS_ID, randomNonce, wins } from '../../shared/merge.js';
import { api } from './api.js';
import { storeFor } from './store.js';
import { SyncEngine } from './sync.js';
import Versions from './Versions.jsx';

const STATUS = {
  synced: 'Saved',
  saving: 'Saving…',
  offline: 'Offline. Changes are kept on this device',
  'storage-failed': "Offline, and this device can't store changes. Keep this page open",
};

const byIndex = (a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : a.id < b.id ? -1 : 1);

// Repair elements from elsewhere before showing them. Deleted ones skip this, because
// restoreElements drops zero-size elements and the deletion would be lost.
const prepare = (elements) => {
  const copy = structuredClone(elements).sort(byIndex);
  return [...restoreElements(copy.filter((el) => !el.isDeleted), null), ...copy.filter((el) => el.isDeleted)];
};

// Connects the sync engine to Excalidraw.
function createBridge(excalidraw, settings) {
  return {
    getElements() {
      const { viewBackgroundColor } = excalidraw.getAppState();
      if (viewBackgroundColor !== (settings?.background ?? '#ffffff')) {
        settings = {
          id: SETTINGS_ID, background: viewBackgroundColor,
          version: (settings?.version ?? 0) + 1, versionNonce: randomNonce(),
        };
      }
      const elements = excalidraw.getSceneElementsIncludingDeleted();
      return settings ? [...elements, settings] : elements;
    },
    editingIds() {
      const s = excalidraw.getAppState();
      return new Set([s.newElement, s.resizingElement, s.editingTextElement, s.multiElement].filter(Boolean).map((el) => el.id));
    },
    getFiles: () => excalidraw.getFiles(),
    addFiles: (files) => excalidraw.addFiles(files),
    apply(incoming) {
      const remote = incoming.find((el) => el.id === SETTINGS_ID);
      const elements = incoming.filter((el) => el.id !== SETTINGS_ID);
      const scene = { captureUpdate: CaptureUpdateAction.NEVER }; // not part of this device's undo
      if (remote && wins(remote, settings)) {
        settings = remote;
        scene.appState = { viewBackgroundColor: remote.background };
      }
      if (elements.length) {
        scene.elements = reconcileElements(
          excalidraw.getSceneElementsIncludingDeleted(), prepare(elements), excalidraw.getAppState(),
        );
      }
      excalidraw.updateScene(scene);
    },
  };
}

export default function Editor({ id, goHome }) {
  const [initial, setInitial] = useState(null);
  const [name, setName] = useState('');
  const [status, setStatus] = useState('saving');
  const [gone, setGone] = useState(false);
  const [showVersions, setShowVersions] = useState(false);
  const engineRef = useRef(null);
  const excalidrawRef = useRef(null);
  const settingsRef = useRef(null);

  useEffect(() => {
    const engine = new SyncEngine({
      connect: () => new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws?drawing=${encodeURIComponent(id)}`),
      store: storeFor(id),
      files: {
        upload: (file) => api('PUT', `drawings/${id}/files/${file.id}`, file),
        download: (fileId) => api('GET', `drawings/${id}/files/${fileId}`),
      },
      canSend: (el) => el.id === SETTINGS_ID || !isInvisiblySmallElement(el),
      on: {
        ready(elements, files) {
          settingsRef.current = elements.find((el) => el.id === SETTINGS_ID) ?? null;
          setInitial({
            elements: elements.filter((el) => el.id !== SETTINGS_ID).sort(byIndex),
            files: Object.fromEntries(files.map((f) => [f.id, f])),
            appState: { viewBackgroundColor: settingsRef.current?.background ?? '#ffffff' },
            scrollToContent: true,
          });
        },
        status: setStatus,
        name: setName,
        gone: () => setGone(true),
        login: () => window.dispatchEvent(new Event('login-needed')),
      },
    });
    engineRef.current = engine;
    engine.start();

    const wake = () => document.visibilityState === 'visible' && engine.wake();
    const flush = () => engine.tick(); // the page may be about to close
    const onVisibility = () => (document.visibilityState === 'visible' ? wake() : flush());
    window.addEventListener('online', wake);
    window.addEventListener('pageshow', wake);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', wake);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      engine.stop();
    };
  }, [id]);

  useEffect(() => {
    document.title = name || 'My Excalidraw';
  }, [name]);

  // Excalidraw only calls this once the drawing has loaded, so syncing starts here.
  const onChange = useCallback(() => {
    const engine = engineRef.current;
    if (!excalidrawRef.current) return;
    if (engine.editor) engine.changed();
    else engine.setEditor(createBridge(excalidrawRef.current, settingsRef.current));
  }, []);

  if (!initial) {
    return (
      <div className="center">
        <p>{gone ? 'This drawing was deleted.' : status === 'saving' ? 'Opening…' : "Can't reach the server. Retrying…"}</p>
        <button onClick={goHome}>All drawings</button>
      </div>
    );
  }
  return (
    <div className="editor">
      <header className="editor-bar">
        <button onClick={goHome}>← Drawings</button>
        <strong className="editor-name">{name}</strong>
        <span className={`status ${status}`} role="status">
          {gone ? 'Deleted on another device. Changes are no longer saved' : STATUS[status]}
        </span>
        <button onClick={() => setShowVersions(true)} disabled={gone}>Versions</button>
      </header>
      <div className="editor-canvas">
        <Excalidraw
          autoFocus
          initialData={initial}
          name={name}
          onChange={onChange}
          excalidrawAPI={(instance) => (excalidrawRef.current = instance)}
        />
      </div>
      {showVersions && (
        <Versions id={id} getFiles={() => excalidrawRef.current.getFiles()} close={() => setShowVersions(false)} />
      )}
    </div>
  );
}
