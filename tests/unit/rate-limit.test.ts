import { describe, expect, it } from 'vitest';
import { RateLimiter } from '@/server/security/rate-limit';

describe('RateLimiter', () => {
  const clock = (start = 1_000_000) => {
    let now = start;
    return { now: () => now, advance: (ms: number) => (now += ms) };
  };

  it('allows up to the limit, then blocks with a retry hint', () => {
    const c = clock();
    const limiter = new RateLimiter(3, 10_000, c.now);
    expect(limiter.take('a')).toMatchObject({ allowed: true, remaining: 2 });
    expect(limiter.take('a')).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.take('a')).toMatchObject({ allowed: true, remaining: 0 });
    const blocked = limiter.take('a');
    expect(blocked).toMatchObject({ allowed: false, remaining: 0 });
    expect(blocked.retryAfterSec).toBe(10);
  });

  it('slides: old hits expire', () => {
    const c = clock();
    const limiter = new RateLimiter(2, 10_000, c.now);
    limiter.take('a');
    c.advance(6_000);
    limiter.take('a');
    expect(limiter.take('a').allowed).toBe(false);
    c.advance(4_001); // first hit is now outside the window
    expect(limiter.take('a').allowed).toBe(true);
    expect(limiter.take('a').allowed).toBe(false);
  });

  it('tracks keys independently', () => {
    const limiter = new RateLimiter(1, 10_000, clock().now);
    expect(limiter.take('a').allowed).toBe(true);
    expect(limiter.take('b').allowed).toBe(true);
    expect(limiter.take('a').allowed).toBe(false);
  });

  it('a blocked attempt does not extend the block', () => {
    const c = clock();
    const limiter = new RateLimiter(1, 10_000, c.now);
    limiter.take('a');
    c.advance(5_000);
    for (let i = 0; i < 20; i++) expect(limiter.take('a').allowed).toBe(false); // hammering...
    c.advance(5_001);
    expect(limiter.take('a').allowed).toBe(true); // ...does not push the reset further out
  });

  it('clear forgets everything', () => {
    const limiter = new RateLimiter(1, 10_000, clock().now);
    limiter.take('a');
    limiter.clear();
    expect(limiter.take('a').allowed).toBe(true);
  });

  it('does not leak memory for expired keys', () => {
    const c = clock();
    const limiter = new RateLimiter(1, 1_000, c.now);
    for (let i = 0; i < 6000; i++) limiter.take(`k${i}`);
    c.advance(2_000);
    limiter.take('fresh'); // triggers a sweep because the map is large
    expect((limiter as unknown as { hits: Map<string, number[]> }).hits.size).toBeLessThan(6000);
  });
});
