export function csv(rows:unknown[][]) {
  return rows.map(row=>row.map(v=>{
    const s=String(v??'');
    return '"'+(/^[\s]*[=+@-]|^[\t\r\n]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
  }).join(',')).join('\r\n');
}
