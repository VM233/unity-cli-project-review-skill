import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUnityCliClient, redactCapabilities, observeUnityDispatch } from './unity-cli-client.mjs';

test('only bound read-only status can use the extended Player recovery deadline', async () => {
  const {client,child} = fixture();
  const root = client.projectPath;
  const status = ['status', '--project-path', root];
  try {
    for (const argv of [['status'], [...status,'--other'], ['status','--project-path',root + '-other'], ['recompile','--project-path',root]])
      await assert.rejects(client.request(argv,{timeoutMs:74525}),{code:'invalid_deadline'});
    await assert.rejects(client.request(status,{timeoutMs:150001}),{code:'invalid_deadline'});
    const response = client.request(status,{timeoutMs:150000});
    assert.equal(child.requests.length,1);
    child.reply(child.requests[0].id,{});
    await response;
  } finally { client.close(); }
});

for (const commandMode of ['shell', 'oneshot']) {
  for (const action of ['timeout', 'close']) {
    test(commandMode + ' retires open pipes on ' + action + ' without waiting for inherited handles', async () => {
      const child = new FakeProcess();
      const client = createUnityCliClient({ executablePath: 'test', projectPath: process.cwd(),
        commandMode, spawnProcess: () => child });
      const request = client.command('vm_job_status', {}, { timeoutMs: action === 'timeout' ? 10 : 5000 });
      // The CLI can exit without a close event if another process owns
      // the far end. The pending command is still an unknown outcome.
      child.exitCode = 0;
      if (action === 'close') client.close();
      await assert.rejects(request, { code: action === 'timeout' ? 'cli_deadline' : 'client_closed' });
      for (const stream of [child.stdin, child.stdout, child.stderr]) assert.equal(stream.destroyed, true);
      assert.equal(child.exitCode, 0);
      client.close();
    });
  }
}

test('shell preflight reports dispatch only once the request can be sent',async()=>{
  const {client,child}=fixture();
  let sends=0;
  try{
    await observeUnityDispatch(()=>sends++,async()=>{
      await assert.rejects(client.command('first',{}, {timeoutMs:90000}),{code:'invalid_deadline'});
      assert.equal(sends,0);
      const request=client.command('second');
      assert.equal(sends,1);
      child.reply(child.requests[0].id,{done:true});
      await request;
    });
  }finally{client.close();}
});

class FakeProcess extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.exitCode = null;
    this.requests = [];
    this.stdin = new Writable({ write: (chunk, encoding, done) => {
      this.requests.push(JSON.parse(chunk.toString('utf8')));
      done();
    } });
  }
  kill() { this.exitCode = -1; this.emit('exit', -1, 'SIGTERM'); }
  reply(id, result, success = true) {
    this.stdout.write(JSON.stringify({ id, envelope: { success, data: { result },
      errors: success ? [] : [{ code: 'native-example', message: 'Native rejection evidence.' }] } }) + '\n');
  }
}

test('a paired queue binds each CLI child to its own project when only local discovery works',async t=>{
  const caller=process.cwd();
  const projects=[path.resolve('client fixture'),path.resolve('server fixture')];
  const instances=projects.map((projectPath,index)=>{
    const launched=[];
    const client=createUnityCliClient({executablePath:'unity',projectPath,commandMode:'oneshot',
      spawnProcess:(_,args,options)=>{
        assert.equal(options.cwd,projectPath);
        assert.equal(options.windowsHide,true);
        const child=new FakeProcess();
        launched.push({child,args});
        return child;
      }});
    t.after(()=>client.close());
    return {client,launched,projectPath,pid:index+1};
  });
  const reads=instances.map(async({client,launched,projectPath,pid})=>{
    for(let round=0;round<2;round++){
      const status=client.request(['status','--project-path',projectPath]);
      const {child:shell,args}=launched.at(-1);
      assert.ok(args.includes('shell'));
      const [{argv,id}]=shell.requests;
      assert.deepEqual(argv,['status','--project-path',projectPath]);
      shell.stdout.write(JSON.stringify({id,envelope:{success:true,data:{instances:[{role:'main',projectPath,pid}]}}})+'\n');
      assert.equal((await status).envelope.data.instances[0].pid,pid);
      const command=client.automation('vm_auto_editor_state');
      const single=launched.at(-1);
      assert.equal(single.args[single.args.indexOf('--project-path')+1],projectPath);
      assert.equal(single.args.at(-1),projectPath);
      single.child.stdout.end(JSON.stringify({ok:true,result:{projectPath}}));
      single.child.exitCode=0;
      single.child.emit('close',0);
      assert.equal((await command).result.projectPath,projectPath);
      if(!round){shell.kill();client.reconnect();}
    }
    assert.equal(launched.length,4);
  });
  await Promise.all(reads);
  assert.equal(process.cwd(),caller);
});

function fixture() {
  const child = new FakeProcess();
  const client = createUnityCliClient({ executablePath: 'unity', projectPath: path.resolve('fixture'),
    spawnProcess: (executable, argv, options) => {
      assert.equal(executable, 'unity');
      assert.deepEqual(argv, ['--non-interactive', '--no-banner', 'shell', '--protocol', 'ndjson']);
      assert.equal(options.windowsHide, true);
      assert.equal(options.cwd,path.resolve('fixture'));
      return child;
    } });
  return { child, client };
}

function singleCommands() {
  const calls = [];
  const client = createUnityCliClient({ executablePath: 'unity', projectPath: path.resolve('fixture'),
    commandMode: 'oneshot', spawnProcess: (_file, argv, options) => {
      assert.deepEqual(argv.slice(0, 4), ['--non-interactive', '--no-banner', '--json', 'command']);
      assert.equal(options.windowsHide, true);
      assert.equal(options.cwd,path.resolve('fixture'));
      const child = new FakeProcess();
      calls.push({ child, argv });
      return child;
    } });
  function reply(index, value, code = 0) {
    const { child } = calls[index];
    const data = Buffer.from(JSON.stringify(value));
    child.stdout.write(data.subarray(0, 2));
    child.stdout.end(data.subarray(2));
    child.exitCode = code;
    child.emit('close', code);
  }
  return { calls, client, reply };
}

test('a test may bind two clients but cannot send commands or raw path overrides outside its ticket',async t=>{
  const prior=process.env.UNITY_QUEUE_TEST_INPUTS;
  t.after(()=>{
    if(prior===undefined)delete process.env.UNITY_QUEUE_TEST_INPUTS;
    else process.env.UNITY_QUEUE_TEST_INPUTS=prior;
  });
  const project=path.resolve('fixture'),other=path.resolve('other-editor');
  process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({roots:[project]});
  const {client,child}=fixture(),single=singleCommands();
  const outside=createUnityCliClient({executablePath:'unity',projectPath:other,commandMode:'oneshot',
    spawnProcess:()=>assert.fail('Unowned Editor reached the CLI')});
  t.after(()=>{client.close();single.client.close();outside.close();});
  let sends=0;
  await observeUnityDispatch(()=>sends++,async()=>{
    const denied={code:'outside_test_scope'};
    await assert.rejects(outside.automation('vm_auto_editor_state'),denied);
    await assert.rejects(client.request(['status','--project-path',other]),denied);
    await assert.rejects(client.request(['status','--project-path='+other]),denied);
    assert.equal(child.requests.length,0);
    assert.equal(sends,0);
    const owned=single.client.command('allowed');
    assert.equal(sends,1);
    single.reply(0,{ok:true});
    assert.deepEqual(await owned,{ok:true});
  });
});

test('explicit single commands read bare results, preserving native polling metadata', async () => {
  const { calls, client, reply } = singleCommands();
  assert.equal(calls.length, 0);
  const request = client.automation('example', { text: '控制台' });
  assert.equal(calls[0].argv.at(-1), client.projectPath);
  const receipt = { ok: true, result: { label: '结果' }, polling: {
    command: 'vm_job_status', arguments: { job_id: 'original', job_access_token: 'private' }
  } };
  reply(0, receipt);
  const result = await request;
  assert.deepEqual(result, receipt);
  const poll = client.poll(result.polling);
  assert.deepEqual(calls[1].argv.slice(-4), ['--job_id', 'original', '--job_access_token', 'private']);
  reply(1, { status: 'succeeded' });
  assert.equal((await poll).status, 'succeeded');
  client.close();
});

test('single commands reject null and failures once and close the exact pending process', async () => {
  const { calls, client, reply } = singleCommands();
  const missing = client.command('example');
  reply(0, { success: true, data: null });
  await assert.rejects(missing, { code: 'cli_protocol_invalid' });
  const offline = client.command('example');
  reply(1, { success: false, errors: [{ code: 'offline', message: 'Unavailable' }] }, 12);
  await assert.rejects(offline, /offline: Unavailable/);
  const domain = client.automation('example');
  reply(2, { ok: false, error: { code: 'not_ready', message: 'No selection' } });
  await assert.rejects(domain, { code: 'automation_failed' });
  const active = client.command('example');
  client.close();
  await assert.rejects(active, { code: 'client_closed' });
  assert.equal(calls.length, 4);
  assert.equal(calls[3].child.exitCode, -1);
});

test('invalid single-command JSON identifies the operation and byte count without replay or payloads',async()=>{
  const {calls,client}=singleCommands();
  const requests=[
    client.automation('vm_pt_sample',{argument:'private-input'}),
    client.poll({command:'vm_job_status',arguments:{job_access_token:'private-token'}}),
    client.command('unsafe command name')
  ];
  const expected=['vm_pt_sample','vm_job_status','other'];
  for(const [i,request] of requests.entries()){
    const raw=i===1?'private-response 测':'';
    const child=calls[i].child;
    if(raw)child.stdout.write(raw);
    child.emit('close',1);
    await assert.rejects(request,error=>{
      assert.equal(error.code,'cli_protocol_invalid');
      assert.equal(error.details.command,expected[i]);
      assert.equal(error.details.exitCode,1);
      assert.equal(error.details.stdoutBytes,Buffer.byteLength(raw));
      assert.ok(error.message.includes('[command='+expected[i]+', stdoutBytes='+Buffer.byteLength(raw)+', exitCode=1]'));
      assert.doesNotMatch(JSON.stringify(error),/private|unsafe/);
      return true;
    });
  }
  assert.equal(calls.length,3);
  client.close();
});

test('single command timeout keeps independent work alive without replay', async () => {
  const { calls, client, reply } = singleCommands();
  const slow = client.command('example', {}, { timeoutMs: 20 });
  const query = client.command('state');
  await assert.rejects(slow, { code: 'cli_deadline',
    details: { commandMode: 'oneshot', requestId: '1', stderrTail: '' } });
  assert.equal(calls[0].child.exitCode, -1);
  assert.equal(calls[1].child.exitCode, null);
  assert.equal(calls.length, 2);
  reply(1, { running: true });
  assert.equal((await query).running, true);
  const next = client.command('next');
  reply(2, { message: '测'.repeat(2000) });
  assert.equal((await next).message.length, 2000);
  client.close();
});

test('shell retirement leaves independent command processes to finish or close explicitly', async () => {
  const children = [];
  const client = createUnityCliClient({ executablePath: 'unity', projectPath: path.resolve('fixture'),
    commandMode: 'oneshot', spawnProcess: () => {
      const child = new FakeProcess();
      children.push(child);
      return child;
    } });
  const state = client.request(['status']);
  const job = client.command('job');
  children[0].stdout.write('bad frame\n');
  await assert.rejects(state, { code: 'cli_protocol_invalid' });
  assert.equal(children[1].exitCode, null);
  children[1].stdout.write('{"status":"succeeded"}');
  children[1].emit('close', 0);
  assert.equal((await job).status, 'succeeded');
  const overflow = client.command('large');
  children[2].stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(overflow, { code: 'cli_protocol_limit' });
  const pending = client.command('pending');
  client.close();
  await assert.rejects(pending, { code: 'client_closed' });
  assert.equal(children[3].exitCode, -1);
});

test('public receipt redaction preserves the private original and job evidence', () => {
  const privateReceipt = { result: { jobId: 'job', jobAccessToken: 'private' },
    polling: { command: 'vm_job_status', arguments: { job_access_token: 'private' } } };
  const publicReceipt = redactCapabilities(privateReceipt);
  assert.equal(privateReceipt.result.jobAccessToken, 'private');
  assert.equal(publicReceipt.result.jobId, 'job');
  assert.equal(publicReceipt.result.jobAccessToken, '[redacted]');
  assert.equal(publicReceipt.polling.arguments.job_access_token, '[redacted]');
});

test('redaction preserves catalog schema definitions while removing actual credential strings', () => {
  const value = { contract: { inputSchema: { properties: {
    jobAccessToken: { type: 'string', minLength: 1, description: 'Owner capability.' }
  } } }, result: { jobAccessToken: 'private' } };
  const result = redactCapabilities(value);
  assert.deepEqual(result.contract, value.contract);
  assert.equal(result.result.jobAccessToken, '[redacted]');
});

test('correlates concurrent replies without losing the published polling receipt', async () => {
  const { child, client } = fixture();
  const first = client.automation('sample', { quote: 'a "quoted" value' });
  const second = client.command('vm_catalog_status');
  const owner = { ok: true, result: { jobId: 'job' }, polling: {
    command: 'vm_job_status', arguments: { job_id: 'job', job_type: 'workspace', job_access_token: 'private-capability' }
  } };
  child.reply(child.requests[1].id, { count: 2 });
  child.reply(child.requests[0].id, owner);
  assert.deepEqual(await first, owner);
  assert.deepEqual(await second, { count: 2 });
  const poll = client.poll(owner.polling);
  assert.deepEqual(child.requests[2].argv.slice(-6),
    ['--job_id', 'job', '--job_type', 'workspace', '--job_access_token', 'private-capability']);
  child.reply(child.requests[2].id, { status: 'running' });
  assert.deepEqual(await poll, { status: 'running' });
  client.close();
});

test('rejects a native success envelope without a command result', async () => {
  const { child, client } = fixture();
  const result = client.command('vm_catalog_status');
  child.stdout.write(JSON.stringify({ id: child.requests[0].id,
    envelope: { success: true, data: null, errors: [], warnings: [] } }) + '\n');
  await assert.rejects(result, error => error.code === 'cli_protocol_invalid' &&
    error.message.includes('machine-readable result'));
  client.close();
});

test('decodes a multibyte character split between native stdout chunks', async () => {
  const { child, client } = fixture();
  const request = client.command('sample');
  const bytes = Buffer.from(JSON.stringify({ id: child.requests[0].id,
    envelope: { success: true, data: { result: { label: '控制台' } } } }) + '\n');
  const split = bytes.indexOf(Buffer.from('控')) + 1;
  child.stdout.write(bytes.subarray(0, split));
  child.stdout.write(bytes.subarray(split, split + 1));
  child.stdout.write(bytes.subarray(split + 1));
  assert.deepEqual(await request, { label: '控制台' });
  client.close();
});

test('large payloads use the native arguments_file contract with caller-owned lifetime', async () => {
  const { child, client } = fixture();
  const file = path.join(client.projectPath, 'Temp', '参数 file.json');
  const request = client.automationFromFile('sample', file);
  const argv = child.requests[0].argv;
  assert.equal(argv[argv.indexOf('--arguments_file') + 1], file);
  assert.equal(argv.includes('--arguments_json'), false);
  assert.equal(argv[argv.indexOf('--expected_project_path') + 1], client.projectPath);
  const owner = { ok: true, result: { jobId: 'native-job' }, polling: {
    command: 'vm_job_status', arguments: { job_id: 'native-job', job_access_token: 'private' }
  } };
  child.reply(child.requests[0].id, owner);
  assert.deepEqual(await request, owner);
  client.close();
});

test('close rejects in-flight callers and rejects later reuse immediately', async () => {
  const { child, client } = fixture();
  const first = client.command('pending');
  client.close();
  await assert.rejects(first, { code: 'client_closed' });
  await assert.rejects(client.command('after-close'), { code: 'client_closed' });
  assert.equal(child.requests.length, 1);
});

test('a fresh factory instance works even if its imported module stays cached', async () => {
  const first = fixture();
  first.client.close();
  const second = fixture();
  const pending = second.client.command('state');
  second.child.reply(second.child.requests[0].id, { fresh: true });
  assert.deepEqual(await pending, { fresh: true });
  second.client.close();
});

for (const [event, code] of [['error', 'cli_process_error'], ['exit', 'cli_exited']]) {
  test(`process ${event} rejects every pending caller`, async () => {
    const { child, client } = fixture();
    const first = client.command('one'), second = client.command('two');
    if (event === 'error') child.emit('error', new Error('owned spawn failure'));
    else { child.exitCode = 7; child.emit('exit', 7, null); }
    await assert.rejects(first, { code });
    await assert.rejects(second, { code });
  });
}

test('a pipe failure does not leave an unresolved promise', async () => {
  const { child, client } = fixture();
  const pending = client.command('one');
  child.stdin.emit('error', new Error('closed pipe'));
  await assert.rejects(pending, { code: 'cli_pipe_error' });
});

test('truncated EOF and malformed frames expose protocol failure', async () => {
  for (const partial of [true, false]) {
    const { child, client } = fixture();
    const pending = client.command('one');
    child.stdout.write(partial ? '{"id":' : 'bad-json\n');
    if (partial) child.stdout.end();
    await assert.rejects(pending, { code: partial ? 'cli_eof' : 'cli_protocol_invalid' });
  }
});

test('response identity mismatch fails instead of discarding the response', async () => {
  const { child, client } = fixture();
  const pending = client.command('one');
  child.reply('unrecognized', {});
  await assert.rejects(pending, { code: 'cli_protocol_invalid' });
});

test('deadline retires observation without replaying the request', async () => {
  const { child, client } = fixture();
  await assert.rejects(client.command('mutation', {}, { timeoutMs: 20 }), { code: 'cli_deadline' });
  assert.equal(child.requests.length, 1);
});

test('transport and domain failures remain distinct', async () => {
  const first = fixture(), second = fixture();
  const transport = first.client.command('sample');
  first.child.reply(first.child.requests[0].id, {}, false);
  await assert.rejects(transport, error => error.code === 'cli_command_failed' &&
    error.message === 'native-example: Native rejection evidence.');
  const domain = second.client.automation('sample');
  second.child.reply(second.child.requests[0].id, { ok: false,
    error: { code: 'domain-example', message: 'Domain rejection evidence.', retryable: false } });
  await assert.rejects(domain, error => error.code === 'automation_failed' &&
    error.message === 'sample: domain-example: Domain rejection evidence.' &&
    error.details.owner.error.code === 'domain-example');
  first.client.close(); second.client.close();
});

test('the original discovery misuse exposes its native command_not_found explanation', async () => {
  const { child, client } = fixture();
  const pending = client.automation('vm_catalog_list', { query: 'player' });
  const owner = { ok: false, command: 'vm_catalog_list',
    error: { code: 'command_not_found', message: "Automation command 'vm_catalog_list' was not found.", retryable: false } };
  child.reply(child.requests[0].id, owner);
  await assert.rejects(pending, error => {
    assert.match(error.message, /command_not_found/);
    assert.match(error.message, /Automation command 'vm_catalog_list' was not found/);
    assert.deepEqual(error.details.owner, owner);
    return true;
  });
  assert.equal(child.requests.length, 1);
  client.close();
});

test('serializing a native failure redacts capabilities without changing its private receipt', async () => {
  const { child, client } = fixture();
  const pending = client.automation('sample');
  child.reply(child.requests[0].id, { ok: false,
    error: { code: 'owned-failure', message: 'An owned operation failed.' },
    result: { jobId: 'owned-job', jobAccessToken: 'private-capability' } });
  await assert.rejects(pending, error => {
    const publicError = JSON.parse(JSON.stringify(error));
    assert.equal(error.details.owner.result.jobAccessToken, 'private-capability');
    assert.equal(publicError.details.owner.result.jobAccessToken, '[redacted]');
    assert.equal(publicError.details.owner.result.jobId, 'owned-job');
    return true;
  });
  client.close();
});

test('malformed domain failure is a protocol defect rather than a generic domain rejection', async () => {
  const { child, client } = fixture();
  const pending = client.automation('sample');
  child.reply(child.requests[0].id, { ok: false });
  await assert.rejects(pending, { code: 'cli_protocol_invalid' });
  client.close();
});

test('request concurrency and response bytes have explicit bounds', async () => {
  const first = fixture();
  const pending = Array.from({ length: 8 }, () => first.client.command('pending'));
  await assert.rejects(first.client.command('ninth'), { code: 'client_request_limit' });
  first.client.close();
  await Promise.all(pending.map(item => assert.rejects(item, { code: 'client_closed' })));
  const second = fixture();
  const overflow = second.client.command('overflow');
  second.child.stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1, 65));
  await assert.rejects(overflow, { code: 'cli_protocol_limit' });
});

function reconnectFixture() {
  const children = [new FakeProcess(), new FakeProcess()];
  let created = 0;
  const client = createUnityCliClient({ executablePath: 'unity', projectPath: path.resolve('fixture'),
    spawnProcess: () => children[created++] });
  return { children, client, created: () => created };
}

test('retained polling closure resumes its original job after explicit reconnect without replay', async () => {
  const { children, client } = reconnectFixture();
  const polling = { command: 'vm_job_status', arguments: {
    job_id: 'original-job', job_access_token: 'original-private-capability' } };
  const retainedPoll = () => client.poll(polling);
  await assert.rejects(client.command('uncertain-mutation', {}, { timeoutMs: 20 }), { code: 'cli_deadline' });
  assert.equal(client.reconnect(), client);
  const resumed = retainedPoll();
  assert.equal(children[0].requests.length, 1);
  assert.equal(children[1].requests.length, 1);
  assert.deepEqual(children[1].requests[0].argv.slice(-6),
    ['vm_job_status', '--', '--job_id', 'original-job', '--job_access_token', 'original-private-capability']);
  children[1].reply(children[1].requests[0].id, { jobId: 'original-job', status: 'succeeded' });
  assert.equal((await resumed).jobId, 'original-job');
  client.close();
});

test('late retired-child events cannot corrupt a replacement connection', async () => {
  const { children, client } = reconnectFixture();
  client.close();
  client.reconnect();
  const pending = client.command('state');
  children[0].stdout.write('invalid old frame\n');
  children[0].stdout.emit('end');
  children[0].stderr.write('retired stderr');
  children[0].stdin.emit('error', new Error('retired pipe'));
  children[0].emit('exit', 9, null);
  children[1].reply(children[1].requests[0].id, { current: true });
  assert.deepEqual(await pending, { current: true });
  client.close();
});

test('reconnect refuses to replace a healthy child or abandon an in-flight request', async () => {
  const { children, client, created } = reconnectFixture();
  const pending = client.command('state');
  assert.throws(() => client.reconnect(), { code: 'client_connected' });
  assert.equal(created(), 1);
  children[0].reply(children[0].requests[0].id, { owned: true });
  assert.deepEqual(await pending, { owned: true });
  client.close();
});

test('cleanup capabilities are redacted in public errors but their schema remains intact', async () => {
  const { child, client } = fixture();
  const request = client.automation('cleanup');
  child.reply(child.requests[0].id, { ok: false, error: { code: 'cleanup-failed', message: 'Cleanup failed.' },
    cleanupToken: 'private-cleanup', details: { cleanup_token: 'private-native-cleanup' },
    schema: { cleanupToken: { type: 'string' } } });
  await assert.rejects(request, error => {
    const publicError = JSON.parse(JSON.stringify(error));
    assert.equal(error.details.owner.cleanupToken, 'private-cleanup');
    assert.equal(publicError.details.owner.cleanupToken, '[redacted]');
    assert.equal(publicError.details.owner.details.cleanup_token, '[redacted]');
    assert.deepEqual(publicError.details.owner.schema.cleanupToken, { type: 'string' });
    return true;
  });
  client.close();
});

test('contract discovery returns the native schema without redacting its capability definitions', async () => {
  const { child, client } = fixture();
  const pending = client.contract('sample');
  const contract = { name: 'sample', inputSchema: { properties: { cleanupToken: { type: 'string' } } } };
  child.reply(child.requests[0].id, { found: true, contract });
  assert.deepEqual(await pending, contract);
  assert.ok(child.requests[0].argv.includes('vm_catalog_get'));
  client.close();
});

test('missing contract reports its native cause instead of returning undefined to file writers', async () => {
  const { child, client } = fixture();
  const pending = client.contract('missing');
  child.reply(child.requests[0].id, { found: false, ok: false, errorCode: 'command_not_found',
    errorMessage: "No contract is registered for 'missing'." });
  await assert.rejects(pending, error => error.code === 'cli_contract_unavailable' &&
    error.message.includes('command_not_found') && error.details.owner.found === false);
  client.close();
});

test('a malformed found-contract result is rejected at the protocol boundary', async () => {
  const { child, client } = fixture();
  const pending = client.contract('malformed');
  child.reply(child.requests[0].id, { found: true });
  await assert.rejects(pending, { code: 'cli_protocol_invalid' });
  client.close();
});
