import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(err => {
      console.log('SW registration failed: ', err);
    });
  });
}

// Chat do Atendo CRM: a CSP bloqueia onclick inline do widget; delegação
// própria para fechar/expandir/Esc sem afrouxar a CSP (fix de 2027-01-01).
document.addEventListener('click', (event) => {
  const target = event.target as Element | null;
  const w = window as unknown as { _wcClose?: () => void; _wcToggleExpand?: () => void };
  if (target?.closest('#wc-close')) w._wcClose?.();
  else if (target?.closest('#wc-expand-btn')) w._wcToggleExpand?.();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') (window as unknown as { _wcClose?: () => void })._wcClose?.();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

