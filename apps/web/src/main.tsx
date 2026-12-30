import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@arunga/design-tokens/tokens.css';
import './styles.css';
import { App } from './App.tsx';
import { ErrorBoundary } from './ui.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary><App /></ErrorBoundary>
  </StrictMode>,
);
