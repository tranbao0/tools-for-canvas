import { describe, expect, it, vi } from 'vitest';
import { sharePageContext } from './pageContext';

describe('sharePageContext', () => {
  it('shares one read across callers in the same turn and starts a fresh read on the next turn', async () => {
    const first = vi.fn(() => Promise.resolve({ round: 1 }));
    const second = vi.fn(() => Promise.resolve({ round: 2 }));

    const a = sharePageContext(first);
    const b = sharePageContext(second);

    expect(a).toBe(b);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    await expect(a).resolves.toEqual({ round: 1 });

    const c = sharePageContext(second);
    expect(second).toHaveBeenCalledTimes(1);
    await expect(c).resolves.toEqual({ round: 2 });
  });

  it('does not retain a synchronous throw for later callers', async () => {
    const fail = vi.fn(() => {
      throw new Error('dead context');
    });
    const ok = vi.fn(() => Promise.resolve({ ok: true }));

    expect(() => sharePageContext(fail)).toThrow('dead context');
    await expect(sharePageContext(ok)).resolves.toEqual({ ok: true });
    expect(ok).toHaveBeenCalledTimes(1);
  });
});
