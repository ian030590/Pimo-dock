import { researchRag } from './research-rag.ts';
import { foodPhotos } from './food-photo.ts';
import { literatureClient } from '../../modules/literature/client.ts';
import { exerciseClient } from '../../modules/exercise/index.ts';
import { Auth } from '../auth/auth.ts';
import { loadConnector } from '../connectors/manifest.ts';
import type { Config } from '../config.ts';
import { Deployments, installedRelease } from '../deployment/deployments.ts';
import { Gateway } from './gateway.ts';
import { bibleCalendar } from './bible-calendar.ts';
import { AgentChat } from './agent-chat.ts';
import { Push } from './push.ts';
import { Scheduler } from './scheduler.ts';
import { Modules } from './modules.ts';
import { openStore } from './store.ts';

export async function openRuntime(config: Config) {
  const store = openStore(config);
  try {
    const gateway = new Gateway(store, config.approvalDelay);
    const deployments = new Deployments(store, gateway, config.deploymentDir);
    const modules: Modules = new Modules(store, gateway, () => calendar.configured() ? 'google-calendar:' + config.bibleCalendarId : undefined);
    const calendar = bibleCalendar(store,gateway,config.bibleCalendarId,modules);
    await modules.load(config.modulesDir, (folder, id) => loadConnector(folder, id, gateway, store.vault, () => modules.enabled(id)), config.bibleDataDir);
    const exercise = exerciseClient(gateway,store.vault,()=>modules.list().some(m=>m.id === 'exercise' && m.enabled),config.exerciseOrigin);
    const literature = literatureClient(gateway, store.vault, () => modules.list().some(m => m.id === 'literature' && m.enabled));
    const push = new Push(store, config, gateway);
    gateway.recover();
    const ragEnabled=()=>modules.list().filter(m=>m.enabled && ['research','literature','agents'].includes(m.id)).length===3;
    const rag=researchRag(store,gateway,key=>literature.file(key),ragEnabled);
    const scheduler=new Scheduler(modules,gateway,undefined,()=>{
      literature.check();
      return calendar.tick();
    });
    return { rag, literature, food:foodPhotos(store,gateway,()=>modules.list().some(m=>m.id==='food' && m.enabled)), agentChat: new AgentChat(store,push), exercise, calendar, push, scheduler, config, store, gateway, modules, deployments, release: installedRelease(), auth: new Auth(store, config) };
  } catch (error) {
    store.db.close();
    throw error;
  }
}

export type Runtime = Awaited<ReturnType<typeof openRuntime>>;
