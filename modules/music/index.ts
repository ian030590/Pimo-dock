import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

type Db = Context['db'];
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}]+$/u);
const note = z.string().max(8000).default('');
const fields = z.strictObject({
  title: line(200), artist: line(200), album: line(200).or(z.literal('')).default(''),
  link: z.string().max(2048).regex(/^https?:\/\/[^\s\p{Cc}]+$/iu).pipe(z.url({ protocol: /^https?$/ })).or(z.literal('')).default(''),
  tags: z.array(line(40).regex(/^[^,，]+$/)).max(20).default([]), rating: z.int().min(1).max(5).nullable().default(null), note
});
const playlist = z.strictObject({ name: line(200), note });
const target = z.strictObject({ id: z.uuid(), updated: z.int().optional() });
const member = target.extend({ track: z.uuid() });
const listen = target.extend({ at: z.iso.datetime({ offset: true }).optional(), note });
const empty = z.strictObject({}).nullish();
const table = z.enum(['tracks','listens','playlists']);
type Table = z.infer<typeof table>;
const columns = {
  tracks: ['id','updated','title','artist','album','link','tags','rating','note','want','source','source_id'],
  listens: ['id','updated','track','original_track','title','artist','at','note'],
  playlists: ['id','updated','name','note','tracks']
};
type Row = Record<string, string | number | null> & {id:string; updated:number};
type Change = { table:Table; id:string; before:Row|null; updated:number|null };
function conflict(): never { throw new AppError('action_conflict'); }
function get(db:Db, table:Table, {id,updated}:z.infer<typeof target>) {
  const row = db.prepare('SELECT * FROM m_music_'+table+' WHERE id=?').get(id) as Row|undefined;
  if (!row) throw new AppError('not_found');
  if (updated !== undefined && updated !== row.updated) conflict();
  return row;
}
function insert(db:Db, table:Table, row:Row) {
  const keys = columns[table];
  db.prepare('INSERT INTO m_music_'+table+' ('+keys.join(',')+') VALUES ('+keys.map(()=>'?').join(',')+')')
    .run(...keys.map(k=>row[k] as SQLInputValue));
}
function atomic<T>(db:Db, run:()=>T) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = run(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function ids(row:Row):string[] { return JSON.parse(String(row.tracks)); }
function playlists(db:Db) { return db.prepare('SELECT * FROM m_music_playlists ORDER BY name,id').all() as Row[]; }
function write<T>(schema:z.ZodType<T>, label:string, run:(input:T, db:Db,
  save:(table:Table, before:Row|null, patch:Record<string,string|number|null>|null)=>string)=>string) {
  return { schema, risk:'reversible', describe:()=>label,
    run(input,{db}) { return atomic(db,()=>{
      const undo:Change[] = [];
      const id = run(input,db,(table,before,patch)=>{
        const id = before?.id ?? randomUUID();
        const updated = Math.max(Date.now(), (before?.updated ?? 0)+1);
        if (!patch) db.prepare('DELETE FROM m_music_'+table+' WHERE id=?').run(id);
        else if (!before) insert(db,table,{...patch,id,updated});
        else {
          const keys = Object.keys(patch);
          db.prepare('UPDATE m_music_'+table+' SET updated=?'+keys.map(k=>','+k+'=?').join('')+' WHERE id=?')
            .run(updated,...keys.map(k=>patch[k]!),id);
        }
        undo.push({table,id,before,updated:patch ? updated : null});
        return id;
      });
      return {result:{id},undo};
    }); },
    undo(value,{db}) { atomic(db,()=>{
      for (const change of (value as Change[]).slice().reverse()) {
        const {id,before,updated} = change;
        const name = table.parse(change.table);
        const current = db.prepare('SELECT updated FROM m_music_'+name+' WHERE id=?').get(id);
        if ((current?.updated ?? null) !== updated) conflict();
        const requiredTracks = name === 'playlists' && before ? ids(before) :
          name === 'listens' && before?.track ? [String(before.track)] : [];
        for (const id of requiredTracks) {
          if (!db.prepare('SELECT id FROM m_music_tracks WHERE id=?').get(id)) conflict();
        }
        if (name==='tracks' && !before && (playlists(db).some(p=>ids(p).includes(id)) ||
          db.prepare('SELECT id FROM m_music_listens WHERE track=? LIMIT 1').get(id))) conflict();
        if (before && current) {
          const keys = columns[name].filter(k=>k!=='id');
          db.prepare('UPDATE m_music_'+name+' SET '+keys.map(k=>k+'=?').join(',')+' WHERE id=?').run(...keys.map(k=>before[k]!),id);
        } else if (before) insert(db,name,before);
        else db.prepare('DELETE FROM m_music_'+name+' WHERE id=?').run(id);
      }
    }); }
  } satisfies ModuleAction<T>;
}
function read<T>(schema:z.ZodType<T>,label:string,run:(input:T,db:Db)=>unknown) {
  return {schema,risk:'read',describe:()=>label,run:(input,{db})=>({result:run(input,db)})} satisfies ModuleAction<T>;
}
function library(db:Db,q='') {
  const rows = db.prepare('SELECT * FROM m_music_tracks ORDER BY title,artist,id').all() as Row[];
  return rows.map(row=>({...row,title:String(row.title),artist:String(row.artist),album:String(row.album),note:String(row.note),link:String(row.link),rating:row.rating,tags:JSON.parse(String(row.tags)) as string[],want:!!row.want}))
    .filter(row=>[row.title,row.artist,row.album,row.note,...row.tags].some(s=>String(s).toLowerCase().includes(q.toLowerCase())));
}
function csv(rows:unknown[][]) {
  return rows.map(row=>row.map(v=>{
    const s=String(v??'');
    return '"'+(/^[\s]*[=+@-]|^[\t\r\n]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
  }).join(',')).join('\r\n');
}
const listFields = (f:z.infer<typeof fields>)=>({...f,tags:JSON.stringify(f.tags)});
export const actions = {
  'music.track.create':write(fields,'新增歌曲',(f,db,save)=>save('tracks',null,{...listFields(f),want:0,source:null,source_id:null})),
  'music.track.edit':write(fields.extend(target.shape),'編輯歌曲',({id,updated,...f},db,save)=>save('tracks',get(db,'tracks',{id,updated}),listFields(f))),
  'music.want':write(target,'切換想聽',(t,db,save)=>{
    const row=get(db,'tracks',t);
    return save('tracks',row,{want:Number(!row.want)});
  }),
  'music.track.delete':write(target,'刪除歌曲',(t,db,save)=>{
    const row=get(db,'tracks',t);
    for (const p of playlists(db)) if (ids(p).includes(t.id))
      save('playlists',p,{tracks:JSON.stringify(ids(p).filter(id=>id!==t.id))});
    for (const log of db.prepare('SELECT * FROM m_music_listens WHERE track=?').all(t.id) as Row[])
      save('listens',log,{track:null,title:row.title,artist:row.artist});
    return save('tracks',row,null);
  }),
  'music.listen.add':write(listen,'記錄聆聽',({id,updated,at,note},db,save)=>{
    const row=get(db,'tracks',{id,updated});
    // Advance the version so undo cannot restore a want flag across a later listen.
    save('tracks',row,{want:0});
    return save('listens',null,{track:id,original_track:id,title:row.title,artist:row.artist,at:at ? Date.parse(at) : Date.now(),note});
  }),
  'music.listen.delete':write(target,'刪除聆聽紀錄',(t,db,save)=>save('listens',get(db,'listens',t),null)),
  'music.playlist.create':write(playlist,'新增歌單',(p,db,save)=>save('playlists',null,{...p,tracks:'[]'})),
  'music.playlist.edit':write(playlist.extend(target.shape),'編輯歌單',({id,updated,...p},db,save)=>save('playlists',get(db,'playlists',{id,updated}),p)),
  'music.playlist.delete':write(target,'刪除歌單',(t,db,save)=>save('playlists',get(db,'playlists',t),null)),
  'music.playlist.add':write(member,'加入歌單',(t,db,save)=>{
    const p=get(db,'playlists',t), tracks=ids(p);
    get(db,'tracks',{id:t.track});
    if (tracks.includes(t.track)) conflict();
    return save('playlists',p,{tracks:JSON.stringify([...tracks,t.track])});
  }),
  'music.playlist.remove':write(member,'從歌單移除',(t,db,save)=>{
    const p=get(db,'playlists',t), tracks=ids(p);
    if (!tracks.includes(t.track)) conflict();
    return save('playlists',p,{tracks:JSON.stringify(tracks.filter(id=>id!==t.track))});
  }),
  'music.playlist.move':write(member.extend({direction:z.enum(['up','down'])}),'調整曲序',(t,db,save)=>{
    const p=get(db,'playlists',t), tracks=ids(p), i=tracks.indexOf(t.track), j=i+(t.direction==='up'?-1:1);
    if(i<0 || j<0 || j>=tracks.length) conflict();
    [tracks[i],tracks[j]]=[tracks[j],tracks[i]];
    return save('playlists',p,{tracks:JSON.stringify(tracks)});
  }),
  'music.library':read(z.strictObject({q:z.string().max(200).default('')}).nullish(),'搜尋曲庫',(f,db)=>library(db,f?.q)),
  'music.playlist.detail':read(target.pick({id:true}),'讀取歌單',(t,db)=>{
    const p=get(db,'playlists',t);
    return {...p,tracks:ids(p)};
  }),
  'music.home':read(empty,'聆聽首頁',(_,db)=>{
    const month=new Date(Date.now()+28800000).toISOString().slice(0,7);
    const start=Date.parse(month+'-01T00:00:00+08:00');
    const end=new Date(month+'-01T00:00:00Z');
    end.setUTCMonth(end.getUTCMonth()+1);
    const until=end.getTime()-28800000;
    const artists=db.prepare(`SELECT artist,count(*) AS count FROM m_music_listens
      WHERE at>=? AND at<? GROUP BY artist ORDER BY count DESC,artist LIMIT 10`).all(start,until);
    const tracks=db.prepare(`SELECT l.title,l.artist,r.count FROM (
      SELECT original_track,count(*) AS count FROM m_music_listens
      WHERE at>=? AND at<? GROUP BY original_track
    ) AS r JOIN m_music_listens AS l ON l.id=(
      SELECT id FROM m_music_listens WHERE original_track=r.original_track AND at>=? AND at<?
      ORDER BY at DESC,id LIMIT 1)
      ORDER BY r.count DESC,l.title,l.artist,r.original_track LIMIT 10`).all(start,until,start,until);
    return {recent:db.prepare('SELECT * FROM m_music_listens ORDER BY at DESC,rowid DESC LIMIT 50').all(),
      want:library(db).filter(t=>t.want),artists,tracks,
      playlists:playlists(db).map(p=>({...p,tracks:ids(p)}))};
  }),
  'music.export.tracks':read(empty,'匯出曲庫',(_,db)=>({csv:csv([['曲名','歌手','專輯','連結','標籤','評分','備註','想聽'],
    ...library(db).map(t=>[t.title,t.artist,t.album,t.link,t.tags.join('，'),t.rating,t.note,t.want?'是':'否'])])})),
  'music.export.listens':read(empty,'匯出聆聽紀錄',(_,db)=>({csv:csv([['曲名','歌手','聆聽時間（台北）','備註'],
    ...db.prepare('SELECT * FROM m_music_listens ORDER BY at DESC,rowid DESC').all().map(l=>[l.title,l.artist,new Date(Number(l.at)+28800000).toISOString().replace('Z','+08:00'),l.note])])})),
  'music.export.playlist':read(target.pick({id:true}),'匯出歌單',(t,db)=>{
    const p=get(db,'playlists',t);
    return {text:['#EXTM3U',...ids(p).flatMap(id=>{
      const song=get(db,'tracks',{id});
      return song.link?['#EXTINF:-1,'+song.artist+' - '+song.title,String(song.link)]:[];
    }),''].join('\n')};
  })
};
