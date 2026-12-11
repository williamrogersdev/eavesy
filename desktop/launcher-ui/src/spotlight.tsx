import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Spotlight } from '@/components/launcher/spotlight';
import { ON_LINUX } from '@/lib/launcher/platform';
import './styles.css';

document.documentElement.style.background = 'transparent';
document.body.style.background = 'transparent';
// Nothing blurs what is behind a window there, so paper has to be paper.
if (ON_LINUX) document.documentElement.dataset.solid = '';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Spotlight />
  </StrictMode>,
);
