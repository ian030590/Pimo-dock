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
        const difference = minutes(time) - minutes(at);
        const late = (difference + 1440) % 1440;
        if (late > maxLateMinutes) continue;
        const occurrence = difference < 0 ? new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10) : day;
        jobs.push(this.gateway.submit({ kind: 'module', id: `module:${id}`, actions: [action] },
          action, { day: occurrence }, `schedule/${action}/${occurrence}`));
      }
    }
    const results = await Promise.allSettled([...jobs, ...(this.dispatch ? [this.dispatch()] : [])]);
    if (results.some(r => r.status === 'rejected' || (r.value && r.value.error !== 'grant_missing' && ['failed', 'needs_attention'].includes(r.value.state)))) {
      throw new Error('模組排程執行失敗。');
    }
  }
}
