import { useEffect, useRef, useState } from 'react';
import { roadFileUrl, startCarDrives, type CarDrivesState, type DriveTargets } from '../data/carDrives';
import type { Fix } from '../domain/tripProgress';

export function useCarDrives(enabled: boolean, targets: DriveTargets, fix: Fix | undefined, now: number) {
  const [state, setState] = useState<CarDrivesState>();
  const [attempt, setAttempt] = useState(0);
  const drives = useRef<ReturnType<typeof startCarDrives>>(undefined);
  useEffect(() => {
    if (!enabled) return;
    const session = startCarDrives(roadFileUrl(import.meta.env.BASE_URL, document.baseURI), setState);
    drives.current = session;
    return () => {
      session.stop();
      drives.current = undefined;
      setState(undefined);
    };
  }, [enabled, attempt]);
  useEffect(() => {
    if (enabled) drives.current?.update({ targets, fix, now });
  }, [enabled, attempt, targets, fix, now]);
  return { state: enabled && (state === 'failed' || state?.key === targets.key) ? state : undefined,
    retry: () => setAttempt(prev => prev + 1) };
}
