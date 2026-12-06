export function parseSplashFlags(search: string, webdriver: boolean): { show: boolean } {
  const params = new URLSearchParams(search);
  return { show: params.get('splash') === '1' || !webdriver };
}
