import './ds.css';
import './app.css';
import './tawg.css';
import './pages/work.css';
import './pages/admin.css';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ApiError, explain, lockedOut } from './lib/api';
import { Boundary, toast } from './lib/ui';

// The app's own font is asked for the moment this script runs, not from the page: on a slow line the script is what
// the first screen waits for, and the font would take a share of the line from it. Until the font is here, text is set
// in a fallback of the same width (tawg.css), so nothing moves when it arrives.
document.fonts?.load('1em Sora').catch(() => {});

// A save whose failure no screen caught would fail without a word. Say what happened; a lockout has its own screen.
window.addEventListener('unhandledrejection', (e) => { if (e.reason instanceof ApiError && !lockedOut(e.reason)) toast(explain(e.reason)); });

createRoot(document.getElementById('root')!).render(<Boundary whole><App /></Boundary>);
