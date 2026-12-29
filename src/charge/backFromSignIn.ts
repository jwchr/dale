// The one piece of the Charge tab that is always loaded: Google's sign-in comes back to Dale's front page with a code after the #.
const MARK = '#charge-code=';
let code: string | undefined;
/** Whether Dale was opened that way. The code comes out of the address at once, so it is not in the history or on a shared link. */
export function backFromSignIn(): boolean {
  if (!location.hash?.startsWith(MARK)) return false;
  code = location.hash.slice(MARK.length);
  history.replaceState(history.state, '', location.pathname + location.search);
  return true;
}
/** Whether a code is waiting, so the first thing on screen is the sign-in and not the list. */
export const hasCode = () => !!code;
/** Once: a code works a single time. */
export function takeCode(): string | undefined { const taken = code; code = undefined; return taken; }
