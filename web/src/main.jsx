import { lazy, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './api.js';
import Home from './Home.jsx';
import './style.css';

const loadEditor = () => import('./Editor.jsx');
const Editor = lazy(loadEditor);

function Login({ onLogin }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', 'login', { password });
      onLogin();
    } catch (err) {
      setError(err.status === 401 ? 'Wrong password' : err.status === 429 ? 'Too many tries. Wait a minute.' : err.message);
    }
  };
  return (
    <form className="center" onSubmit={submit}>
      <h1>My Excalidraw</h1>
      <input type="password" autoComplete="current-password" placeholder="Password" aria-label="Password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
      <button className="primary">Log in</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

function App() {
  const [path, setPath] = useState(location.pathname);
  const [loggedOut, setLoggedOut] = useState(false);

  useEffect(() => {
    const onPop = () => setPath(location.pathname);
    const onLoginNeeded = () => setLoggedOut(true);
    window.addEventListener('popstate', onPop);
    window.addEventListener('login-needed', onLoginNeeded);
    loadEditor().catch(() => {}); // fetch ahead, so opening a drawing is quick
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('login-needed', onLoginNeeded);
    };
  }, []);

  const go = (to) => {
    history.pushState(null, '', to);
    setPath(to);
  };

  if (loggedOut) return <Login onLogin={() => setLoggedOut(false)} />;
  const id = path.match(/^\/d\/([\w-]+)$/)?.[1];
  if (!id) return <Home openDrawing={(d) => go(`/d/${d}`)} onLogout={() => setLoggedOut(true)} />;
  return (
    <Suspense fallback={<div className="center">Opening…</div>}>
      <Editor key={id} id={id} goHome={() => go('/')} />
    </Suspense>
  );
}

createRoot(document.getElementById('root')).render(<App />);
