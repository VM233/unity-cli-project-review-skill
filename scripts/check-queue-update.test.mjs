import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const check=(name,input)=>spawnSync(process.execPath,['--no-warnings','--experimental-vm-modules',
  fileURLToPath(new URL('./check-queue-update.mjs',import.meta.url)),...(name?['--next',name]:[])],
  {encoding:'utf8',input,windowsHide:true,timeout:15000});

test('the shared queue links with its current static dependencies',()=>{
  const result=check();
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).linked,true);
});
test('reject an unsafe intermediate save before a consumer loses its import',()=>{
  const file=new URL('./queue/listener.mjs',import.meta.url);
  const current=fs.readFileSync(file,'utf8');
  const result=check('queue/listener.mjs',current.replace('export const idlePlay=','const idlePlay='));
  assert.equal(result.status,1);
  assert.match(result.stderr,/does not provide an export named 'idlePlay'/);
  assert.equal(fs.readFileSync(file,'utf8'),current);
});
test('a proposed consumer must link without executing it, even before it is wired',()=>{
  const source="import {idlePlay} from './listener.mjs'; throw Error('executed');";
  const next=check('queue/example.mjs',source);
  assert.equal(next.status,0,next.stderr);
  assert.equal(JSON.parse(next.stdout).proposed,'queue/example.mjs');
  const missing=check('queue/example.mjs',source.replace('idlePlay','absentQueueExport'));
  assert.match(missing.stderr,/does not provide an export named 'absentQueueExport'/);
});
test('refuse an invalid module path or missing draft',()=>{
  assert.match(check('../other.mjs','export {};').stderr,/Use node/);
  assert.match(check('queue/listener.mjs','  ').stderr,/Missing proposed module text/);
});
