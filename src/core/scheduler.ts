import type { Gateway } from './gateway.ts';
import type { Modules } from './modules.ts';

const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

export class Scheduler {
  private modules: Modules;
  private gateway: Gateway;
  private now: () => Date;

  private dispatch?: () => Promise<void>;

  constructor(modules: Modules, gateway: Gateway, now = () => new Date(), dispatch?: () => Promise<void>) {
    this.modules = modules;
    this.gateway = gateway;
    this.now = now;
    this.dispatch = dispatch;
  }

  async tick(now = this.now()) {
    const [day, time] = clock.format(now).split(' ');
    const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    const jobs = [];
    for (const [id, schedules] of this.modules.schedules) {
      if (!this.modules.enabled(id)) continue;
      for (const { action, at, maxLateMinutes } of schedules) {
        const late = minutes(time) - minutes(at);
        if (late < 0 || late > maxLateMinutes) continue;
        jobs.push(this.gateway.submit({ kind: 'module', id: `module:${id}`, actions: [action] },
          action, { day }, `schedule/${action}/${day}`));
      }
    }
    const results = await Promise.allSettled([...jobs, ...(this.dispatch ? [this.dispatch()] : [])]);
    if (results.some(r => r.status === 'rejected' || (r.value && r.value.error !== 'grant_missing' && ['failed', 'needs_attention'].includes(r.value.state)))) {
      throw new Error('模組排程執行失敗。');
    }
  }
}
