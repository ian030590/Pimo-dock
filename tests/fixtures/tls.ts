import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

export function certificate(root:string) {
  const keyFile = join(root,'key.pem'), certFile = join(root,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=DNS:localhost,DNS:loopback.test,IP:127.0.0.1,DNS:api.zotero.org','-keyout',keyFile,'-out',certFile],{stdio:'ignore'});
  const key = readFileSync(keyFile), cert = readFileSync(certFile,'utf8');
  return {key,cert};
}
