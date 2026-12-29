import { isValidElement, type Component, type ReactElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

const { render, createRoot } = vi.hoisted(() => {
  const render = vi.fn();
  return { render, createRoot: vi.fn(() => ({ render })) };
});
vi.mock('react-dom/client', () => ({ createRoot }));
vi.mock('../../src/ui/App', () => ({ App: () => null }));
vi.mock('../../src/ui/Splash', () => ({ Splash: () => null }));

afterEach(() => vi.unstubAllGlobals());

it('wraps App with a bilingual recovery notice and reloads without logging the error', async () => {
  const reload = vi.fn();
  vi.stubGlobal('location', { search: '', reload });
  vi.stubGlobal('navigator', { webdriver: true });
  vi.stubGlobal('document', { getElementById: () => ({}), addEventListener: vi.fn(), documentElement: { dataset: {} } });
  await import('../../src/main');

  const root = render.mock.calls[0]?.[0] as ReactElement<{ children: ReactNode }>;
  const boundary = (Array.isArray(root.props.children) ? root.props.children[0] : root.props.children) as ReactElement<{ children: ReactNode }>;
  type State = { failed: boolean };
  const Boundary = boundary.type as unknown as {
    new (props: typeof boundary.props): Component<typeof boundary.props, State>;
    getDerivedStateFromError(error: Error): State;
  };
  expect(Boundary.getDerivedStateFromError).toBeTypeOf('function');
  const instance = new Boundary(boundary.props);
  expect(instance.render()).toBe(boundary.props.children);
  instance.state = Boundary.getDerivedStateFromError(new Error('synthetic private input'));
  const fallback = instance.render();
  const { renderToStaticMarkup } = await import('react-dom/server');
  const markup = renderToStaticMarkup(fallback);
  expect(markup).toContain('Dale! hit a problem');
  expect(markup).toContain('Dale! tuvo un problema');
  expect(markup).not.toContain('synthetic private input');
  const findButton = (node: ReactNode): ReactElement<{ onClick: () => void }> | undefined => {
    if (Array.isArray(node)) return node.map(findButton).find(Boolean);
    if (!isValidElement<{ children?: ReactNode; onClick: () => void }>(node)) return undefined;
    return node.type === 'button' ? node : findButton(node.props.children);
  };
  findButton(fallback)?.props.onClick();
  expect(reload).toHaveBeenCalledOnce();
  const options = (createRoot.mock.calls as unknown[][])[0]?.[1] as { onCaughtError: (...details: unknown[]) => void };
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    options.onCaughtError(new Error('synthetic private input'), { componentStack: 'synthetic private input' });
    expect(error).not.toHaveBeenCalled();
  } finally {
    error.mockRestore();
  }
});
