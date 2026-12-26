import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Spotlight } from '@/components/launcher/spotlight';
import { ON_LINUX } from '@/lib/launcher/platform';
import './styles.css';

// Dev only, and only when asked for: tests stand in for the native side themselves.
if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('mock')) {
  const { installDevMock } = await import('./dev-mock');
  installDevMock();
}

document.documentElement.style.background = 'transparent';
document.body.style.background = 'transparent';
// Nothing blurs what is behind a window there, so paper has to be paper.
if (ON_LINUX) document.documentElement.dataset.solid = '';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Spotlight />
  </StrictMode>,
);
