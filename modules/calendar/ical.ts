import type { Event } from './index.ts';

const compact = (s: string) => s.replace(/[-:]/g, '');
function escapeText(s: string) {
  return s.replace(/\\/g,'\\\\').replace(/\r\n?|\n/g,'\\n').replace(/[,;]/g, c => '\\' + c);
}
function fold(line: string) {
  let output = '', bytes = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 75) { output += '\r\n '; bytes = 1; }
    output += char;
    bytes += size;
  }
  return output;
}
// Observances from IANA Asia/Taipei, expressed in local time before each transition.
const observances = [
  ['STANDARD', '+0806', '+0806', '00010101T000000'],
  ['STANDARD', '+0806', '+0800', '18960101T000000'],
  ['STANDARD', '+0800', '+0900', '19371001T000000'],
  ['STANDARD', '+0900', '+0800', '19450921T010000,19461001T000000,19471101T000000,19481001T000000,19491001T000000,19501001T000000,19511001T000000,19521101T000000,19531101T000000,19541101T000000,19551001T000000,19561001T000000,19571001T000000,19581001T000000,19591001T000000,19601001T000000,19611001T000000,19741001T000000,19751001T000000,19791001T000000'],
  ['DAYLIGHT', '+0800', '+0900', '19460515T000000,19470415T000000,19480501T000000,19490501T000000,19500501T000000,19510501T000000,19520301T000000,19530401T000000,19540401T000000,19550401T000000,19560401T000000,19570401T000000,19580401T000000,19590401T000000,19600601T000000,19610601T000000,19740401T000000,19750401T000000,19790701T000000'],
];
const offset = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Taipei', timeZoneName: 'longOffset' });
function untilUtc(day: string) {
  const guess = Date.parse(day + 'T15:59:59Z');
  const value = offset.formatToParts(guess).find(p => p.type === 'timeZoneName')!.value;
  const [h,m,s = 0] = value.slice(4).split(':').map(Number);
  return compact(new Date(Date.parse(day + 'T23:59:59Z') - ((h*60+m)*60+s)*1000).toISOString().slice(0,19)) + 'Z';
}
export function exportCalendar(events: Event[]) {
  const lines = ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Pimo//Calendar//ZH-TW'];
  if (events.some(e => !e.allDay)) {
    lines.push('BEGIN:VTIMEZONE','TZID:Asia/Taipei');
    for (const [type,from,to,dates] of observances) {
      const [first,...rest] = dates.split(',');
      lines.push('BEGIN:'+type,'DTSTART:'+first,'TZOFFSETFROM:'+from,'TZOFFSETTO:'+to);
      if (rest.length) lines.push('RDATE:'+rest.join(','));
      lines.push('END:'+type);
    }
    lines.push('END:VTIMEZONE');
  }
  for (const e of events) {
    const parameter = e.allDay ? ';VALUE=DATE:' : ';TZID=Asia/Taipei:';
    const value = (s: string) => compact(s) + (e.allDay ? '' : '00');
    lines.push('BEGIN:VEVENT','UID:'+e.id+'@pimo','DTSTAMP:'+compact(new Date(e.updated).toISOString().slice(0,19))+'Z',
      'SUMMARY:'+escapeText(e.title),'DTSTART'+parameter+value(e.start));
    if (e.allDay || e.end !== e.start) {
      const end = e.allDay ? new Date(Date.parse(e.end)+86400000).toISOString().slice(0,10) : e.end;
      lines.push('DTEND'+parameter+value(end));
    }
    if (e.location) lines.push('LOCATION:'+escapeText(e.location));
    if (e.note) lines.push('DESCRIPTION:'+escapeText(e.note));
    if (e.repeat !== 'none') lines.push('RRULE:FREQ='+e.repeat.toUpperCase()+
      (e.until ? ';UNTIL='+(e.allDay ? compact(e.until) : untilUtc(e.until)) : ''));
    lines.push('END:VEVENT');
  }
  return [...lines,'END:VCALENDAR'].map(fold).join('\r\n')+'\r\n';
}
