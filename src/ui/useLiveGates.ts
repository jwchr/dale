import { useEffect, useState } from 'react';
import type { Dataset } from '../domain/types';
import { GATE_MAX_AGE_MS } from '../domain/gate';
import { currentAnsweredRoutes, currentGatePostings, gateReceiptKnown, loadLiveGates, type LiveGateReceipt } from '../data/liveGates';

/** One corridor snapshot for visible PABT departures or a followed PABT bus. */
export function useLiveGates(ds: Dataset, api: string | undefined, demand: boolean) {
  const enabled = !!api && demand && !ds.meta.demo && ds.meta.realtime?.provider === 'njt-bus-g2';
  const [snapshot, setSnapshot] = useState<{ ds: Dataset; receipt: LiveGateReceipt }>();
  const [expiry, tick] = useState(0);
  useEffect(() => {
    setSnapshot(undefined);
    if (!enabled || !api) return;
    let stopped = false, epoch = 0, ctl: AbortController | undefined;
    let next: ReturnType<typeof setTimeout> | undefined;
    const visible = () => document.visibilityState !== 'hidden';
    async function poll() {
      if (stopped || !visible()) return;
      const generation = ++epoch;
      ctl?.abort(); const controller = new AbortController(); ctl = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const receipt = await loadLiveGates(api!, ds, controller.signal);
        if (!stopped && visible() && generation === epoch) setSnapshot({ ds, receipt });
      } catch { /* Original receipt age keeps advancing; errors never renew it. */ }
      finally { clearTimeout(timeout); if (!stopped && visible() && generation === epoch) next = setTimeout(() => void poll(), 30_000); }
    }
    const suspend = () => { epoch++; clearTimeout(next); ctl?.abort(); setSnapshot(undefined); };
    const resume = () => { suspend(); if (visible()) void poll(); };
    // Visibility history is useful for initial-background analytics, but this flow deliberately
    // starts with no postings and always fetches before showing evidence, including on Safari.
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pagehide', suspend); window.addEventListener('pageshow', resume);
    void poll();
    return () => { stopped = true; epoch++; clearTimeout(next); ctl?.abort(); document.removeEventListener('visibilitychange', resume); window.removeEventListener('pagehide', suspend); window.removeEventListener('pageshow', resume); };
  }, [enabled, api, ds]);
  useEffect(() => {
    const receipt = snapshot?.receipt;
    if (!receipt?.available) return;
    const remainingAge = GATE_MAX_AGE_MS - (performance.now() - receipt.arrivedAt);
    const remaining = [remainingAge, ...[...receipt.postings, ...receipt.answered].map(p => remainingAge - p.ageMs)].filter(ms => ms > 0);
    if (!remaining.length) return;
    const timeout = setTimeout(() => tick(n => n + 1), Math.ceil(Math.min(...remaining)));
    return () => clearTimeout(timeout);
  }, [snapshot, expiry]);
  const receipt = enabled && snapshot?.ds === ds && document.visibilityState !== 'hidden' ? snapshot.receipt : undefined;
  const now = performance.now();
  return { postings: currentGatePostings(receipt, now), known: gateReceiptKnown(receipt, now), answered: currentAnsweredRoutes(receipt, now) };
}
