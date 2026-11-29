'use client';

import { useEffect, useState } from 'react';
import { isInstalledApp } from '@/lib/share';

export function ShareHint() {
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (isInstalledApp(window)) setHidden(true);
  }, []);

  if (hidden) return null;
  return (
    <p className="standalone-hidden mt-3 text-center text-xs text-[var(--color-ink-faint)]">
      On a phone, add SERA to your home screen to share links to it from any app.
    </p>
  );
}
