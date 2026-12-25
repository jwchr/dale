export interface PostedGate { gate: string; door?: string }
export interface GateWatch { last?: PostedGate }
export interface GateAlert { kind: 'posted' | 'changed'; gate: PostedGate; from?: PostedGate }

export function gateAlertStep(before: GateWatch | undefined, known: boolean, posted: PostedGate | undefined): { watch: GateWatch | undefined; alert?: GateAlert } {
  if (!known) return { watch: before };
  if (!before) return { watch: posted ? { last: posted } : {} };
  if (!posted) return { watch: before };

  const last = before.last;
  const watch = { last: posted };
  if (!last) return { watch, alert: { kind: 'posted', gate: posted } };
  if (last.gate !== posted.gate || (last.door && posted.door && last.door !== posted.door)) {
    return { watch, alert: { kind: 'changed', gate: posted, from: last } };
  }
  return { watch: posted.door && !last.door ? watch : before };
}
