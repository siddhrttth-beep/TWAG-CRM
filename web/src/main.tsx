import '@fontsource-variable/inter';
import '@fontsource-variable/plus-jakarta-sans';
import '@fontsource-variable/jetbrains-mono';
import { createRoot } from 'react-dom/client';
import './ds.css';
import './app.css';
import './tawg.css';
import './pages/work.css';
import './pages/admin.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(<App />);
