/**
 * 같은 종류의 WARN 을 간격마다 한 줄만 남긴다. 남길 때 그동안 몇 건이었는지 같이 적는다.
 * 바깥에서 마음대로 일으킬 수 있는 일(틀린 토큰 등)이 로그를 덮지 않게 한다.
 */
export class SampledWarn {
  private last = -Infinity;
  private unlogged = 0;

  constructor(
    private readonly message: (count: number) => string,
    private readonly intervalMs = 10_000,
    private readonly now: () => number = () => performance.now(),
  ) {}

  hit(logger: { warn(message: string): void }): void {
    this.unlogged += 1;
    const now = this.now();
    if (now - this.last < this.intervalMs) return;
    this.last = now;
    logger.warn(this.message(this.unlogged));
    this.unlogged = 0;
  }
}
