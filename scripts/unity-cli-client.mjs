import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

const maximumFrameBytes = 8 * 1024 * 1024;
const maximumRequestBytes = 4 * 1024 * 1024;
const maximumPendingRequests = 8;

// An inherited pipe can outlive a CLI process. Once the response is
// discarded, release this client's pipe endpoints even if 'close' never
// arrives. Keep the process handle referenced until the CLI actually exits.
function retireProcess(child) {
  if (child.exitCode === null) child.kill();
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy?.();
}

// Scope dispatch evidence to one operation, including nested asynchronous
// calls. A poll refers to an earlier submission even if this poll is invalid.
const dispatchObserver = new AsyncLocalStorage();

// Installed only by a registered test entry in its own Node process. Nested
// CLI calls in the worker and unrelated clients have no borrowed authority.
let listenerBinding;
export function bindTestListener(ticket,guard) {
  if (guard && ticket) listenerBinding = { ticket,guard };
}
const testListener = () => listenerBinding && listenerBinding.ticket === process.env.UNITY_QUEUE_TICKET ?
  listenerBinding.guard : undefined;
export function observeUnityDispatch(mark, action, operation) {
  return dispatchObserver.run({mark, operation}, action);
}

export function nativeJobFailed(status) {
  return ['failed', 'canceled', 'cancelled', 'interrupted'].includes(status);
}

// A direct job-status read can return the job itself as the JSON root.
// A job failure is conclusive only for this exact read, never an envelope,
// a failed process, an automation call or an unrelated operation.
function failedJobSnapshot(expected, result) {
  return typeof expected?.job_id === 'string' && expected.job_id.trim().length > 0 &&
    typeof expected.job_type === 'string' && expected.job_type.trim().length > 0 &&
    result.jobId === expected.job_id && result.jobType === expected.job_type &&
    (result.jobAccessToken == null || result.jobAccessToken === expected.job_access_token) &&
    nativeJobFailed(result.status) && !Object.hasOwn(result, 'data') &&
    (result.errors == null || Array.isArray(result.errors) && !result.errors.length);
}

export class UnityCliError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'UnityCliError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return redactCapabilities({ name: this.name, code: this.code,
      message: this.message, details: this.details });
  }
}

export function unansweredCommand(error){
  if(error?.code!=='COMMAND_FAILED'||typeof error.message!=='string')return;
  const match=/^Failed to execute command '([^'\r\n]+)': the Editor closed the connection (.+)$/.exec(error.message);
  if(!match)return;
  if(/^before the command finished; it may not have run\.?$/.test(match[2])||
     /^without answering(?:, as it does for an evalToken it doesn['’]t accept)?; the command may not have run\.?$/.test(match[2]))
    return match[1];
}

// Only an unambiguous transport error identifies the interrupted command.
// Callers must separately establish that it is safe to repeat that read.
export function unansweredRead(error){
  const result=error?.details?.result,errors=result?.errors;
  if(error instanceof UnityCliError&&error.code==='cli_command_failed'&&error.details.commandMode==='oneshot'&&
     result?.success===false&&result.data==null&&Array.isArray(errors)&&errors.length===1)
    return unansweredCommand(errors[0]);
}

function lostStatus(error){
  if(!(error instanceof UnityCliError)||error.details?.stderrTail)return false;
  const d=error.details;
  return unansweredRead(error)==='vm_job_status'||error.code==='cli_protocol_invalid'&&
    d.commandMode==='oneshot'&&d.command==='vm_job_status'&&d.stdoutBytes===0&&[0,1].includes(d.exitCode);
}

export class UnityCliClient {
  #child;
  #pending = new Map();
  #sequence = 0;
  #frame = Buffer.alloc(4096);
  #frameLength = 0;
  #stderr = Buffer.alloc(0);
  #failure = null;
  #executablePath;
  #spawnProcess;
  #commandMode;
  #settingsTool;

  constructor({ executablePath, projectPath, spawnProcess = spawn, commandMode = 'shell' }) {
    if (!['shell', 'oneshot'].includes(commandMode))
      throw new UnityCliError('invalid_command_mode', 'Select shell or oneshot before invoking a command.');
    this.#commandMode = commandMode;
    if (!path.isAbsolute(projectPath))
      throw new UnityCliError('invalid_project_path', 'Use the absolute Unity project root.');
    if (typeof executablePath !== 'string' || executablePath.length === 0)
      throw new UnityCliError('invalid_cli_path', 'Select the installed official Unity CLI executable.');
    this.projectPath = path.normalize(projectPath);
    this.#executablePath = executablePath;
    this.#spawnProcess = spawnProcess;
    if (commandMode === 'shell') this.#startProcess();
  }

  // With host-wide discovery unavailable the CLI can still find the
  // descriptor under its working directory. Pin every child separately,
  // including reconnects. Never change the coordinator's working directory.
  #startProcess() {
    const child = this.#spawnProcess(this.#executablePath,
      ['--non-interactive', '--no-banner', 'shell', '--protocol', 'ndjson'],
      { cwd: this.projectPath, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.#child = child;
    this.#failure = null;
    this.#frame = Buffer.alloc(4096);
    this.#frameLength = 0;
    this.#stderr = Buffer.alloc(0);
    child.stdout.on('data', chunk => {
      if (this.#child === child) this.#receive(Buffer.from(chunk));
    });
    child.stderr.on('data', chunk => {
      if (this.#child !== child) return;
      const bytes = Buffer.from(chunk);
      this.#stderr = Buffer.concat([this.#stderr, bytes.subarray(-4096)]).subarray(-4096);
    });
    const retire = (code, message, details) => {
      if (this.#child === child) this.#retire(code, message, details);
    };
    child.on('error', error => retire('cli_process_error', error.message));
    child.stdin.on('error', error => retire('cli_pipe_error', error.message));
    child.stdout.on('error', error => retire('cli_pipe_error', error.message));
    child.stderr.on('error', error => retire('cli_pipe_error', error.message));
    child.stdout.on('end', () => retire('cli_eof',
      this.#frameLength ? 'Official CLI ended inside an NDJSON frame.' : 'Official CLI closed its response stream.'));
    child.on('exit', (exitCode, signal) => retire('cli_exited',
      'Official CLI exited; unresolved command outcomes remain unknown.', { exitCode, signal }));
  }

  reconnect() {
    if (!this.#failure)
      throw new UnityCliError('client_connected', 'The official CLI connection is still active; pending requests remain owned by it.');
    this.#child = undefined;
    this.#failure = null;
    if (this.#commandMode === 'shell') this.#startProcess();
    return this;
  }

  // A script can construct both clients before selecting a case. Enforce
  // ownership at dispatch, including raw status requests with a path override.
  #checkTestScope(argv) {
    const guard = process.env.UNITY_QUEUE_TEST_INPUTS;
    if (!guard) return;
    const { roots } = JSON.parse(guard);
    const requireOwned = project => {
      if (typeof project !== 'string' || !path.isAbsolute(project) ||
          !roots.some(root => path.relative(root, project) === ''))
        throw new UnityCliError('outside_test_scope', 'The test ticket does not own this Editor. Check the registered case scope.');
    };
    requireOwned(this.projectPath);
    for (let i = 0; i < argv.length && argv[i] !== '--'; i++) {
      if (argv[i] === '--project-path') requireOwned(argv[++i]);
      else if (argv[i].startsWith('--project-path=')) requireOwned(argv[i].slice('--project-path='.length));
    }
  }

  async request(argv, { timeoutMs = 15000 } = {}) {
    if (this.#failure) throw this.#failure;
    if (!Array.isArray(argv) || argv.length > 256 || argv.some(value => typeof value !== 'string'))
      throw new UnityCliError('invalid_argv', 'Use at most 256 string argv entries.');
    this.#checkTestScope(argv);
    const scopedStatus = argv.length === 3 && argv[0] === 'status' && argv[1] === '--project-path' && argv[2] === this.projectPath;
    const limit = scopedStatus ? 150000 : 60000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > limit)
      throw new UnityCliError('invalid_deadline', 'timeoutMs must be an integer in 1..' + limit + '.');
    if (this.#pending.size === maximumPendingRequests)
      throw new UnityCliError('client_request_limit', 'At most eight requests may be in flight.');
    const id = String(++this.#sequence);
    const line = JSON.stringify({ id, argv }) + '\n';
    if (Buffer.byteLength(line) > maximumRequestBytes)
      throw new UnityCliError('client_request_limit', 'Request exceeds 4 MiB; use the published arguments-file contract.');
    dispatchObserver.getStore()?.mark();
    if (!this.#child) this.#startProcess();
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#retire('cli_deadline',
        'Official CLI response deadline elapsed; preserve receipts and do not replay mutations.', { requestId: id }), timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin.write(line);
    });
    if (response.envelope?.success !== true) {
      const nativeError = response.envelope?.errors?.[0];
      if (typeof nativeError?.code !== 'string' || typeof nativeError.message !== 'string')
        throw new UnityCliError('cli_protocol_invalid', 'Official CLI failure has no structured error.', { response });
      throw new UnityCliError('cli_command_failed',
        `${nativeError.code}: ${nativeError.message}`, { response });
    }
    return response;
  }

  async #oneShot(argv, { timeoutMs = 15000 } = {}, operation, expectedJob) {
    if (this.#failure?.code === 'client_closed') throw this.#failure;
    this.#checkTestScope(argv);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000)
      throw new UnityCliError('invalid_deadline', 'timeoutMs must be an integer in 1..60000.');
    if (this.#pending.size >= maximumPendingRequests || Buffer.byteLength(JSON.stringify(argv)) > maximumRequestBytes)
      throw new UnityCliError('client_request_limit', 'Too many commands or command arguments too large.');
    dispatchObserver.getStore()?.mark();
    const id = String(++this.#sequence);
    return new Promise((resolve, reject) => {
      const child = this.#spawnProcess(this.#executablePath,
        ['--non-interactive', '--no-banner', '--json', ...argv],
        { cwd: this.projectPath, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let output = Buffer.alloc(4096), bytes = 0, stderr = Buffer.alloc(0);
      const fail = (code, message, details = {}) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        reject(new UnityCliError(code, message, { ...details, commandMode: 'oneshot', stderrTail: stderr.toString('utf8') }));
        retireProcess(child);
      };
      const timer = setTimeout(() => fail('cli_deadline',
        'Official CLI command timed out; preserve receipts and do not replay mutations.', { requestId: id }), timeoutMs);
      this.#pending.set(id, { reject, timer, child });
      child.on('error', error => fail('cli_process_error', error.message));
      child.stdout.on('error', error => fail('cli_process_error', error.message));
      child.stderr.on('error', error => fail('cli_process_error', error.message));
      child.stderr.on('data', chunk => { stderr = Buffer.concat([stderr, chunk.subarray(-4096)]).subarray(-4096); });
      child.stdout.on('data', chunk => {
        if (!this.#pending.has(id)) return;
        const needed = bytes + chunk.length;
        if (needed > maximumFrameBytes) return fail('cli_protocol_limit', 'Official CLI result exceeds 8 MiB.');
        if (needed > output.length) {
          const grown = Buffer.alloc(Math.min(maximumFrameBytes, Math.max(needed, output.length * 2)));
          output.copy(grown, 0, 0, bytes);
          output = grown;
        }
        chunk.copy(output, bytes);
        bytes = needed;
      });
      child.on('close', exitCode => {
        if (!this.#pending.has(id)) return;
        let result;
        try { result = JSON.parse(output.toString('utf8', 0, bytes)); }
        catch {
          // An empty stream and a malformed response need different investigation.
          // Never include the command arguments, polling receipt or raw stdout.
          const command = typeof operation === 'string' && /^vm_[a-z0-9_]{1,96}$/.test(operation) ? operation : 'other';
          return fail('cli_protocol_invalid', 'Official command returned no valid JSON. ' +
            '[command=' + command + ', stdoutBytes=' + bytes + ', exitCode=' + exitCode + ']',
            { exitCode, stdoutBytes: bytes, command });
        }
        if (exitCode !== 0 || result?.success === false && !failedJobSnapshot(expectedJob, result)) {
          const error = result?.errors?.[0];
          return fail('cli_command_failed', error ? error.code + ': ' + error.message :
            exitCode === 0 && expectedJob ? 'CLI did not confirm the original job status.' :
            'Official command exited with code ' + exitCode, { exitCode, result });
        }
        if (!result || typeof result !== 'object' || (result.success === true && result.data === null))
          return fail('cli_protocol_invalid', 'Official command omitted its machine-readable result.', { result });
        this.#pending.delete(id);
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  async command(name, parameters = {}, options) {
    const entries = Object.entries(parameters);
    if (entries.length > 64 || entries.some(([, value]) =>
      !['string', 'number', 'boolean'].includes(typeof value) ||
      (typeof value === 'number' && !Number.isFinite(value))))
      throw new UnityCliError('invalid_native_arguments', 'Native parameters must be at most 64 scalar values.');
    const argv = ['command', '--project-path', this.projectPath, name, '--'];
    for (const [key, value] of entries) argv.push('--' + key, String(value));
    if (this.#commandMode === 'oneshot') {
      const operation = name === 'vm_automation_call' ? entries.find(([key]) => key === 'command')?.[1] : name;
      const expectedJob = name === 'vm_job_status' ? Object.fromEntries(entries) : undefined;
      return this.#oneShot(argv, options, operation, expectedJob);
    }
    const response = await this.request(argv, options);
    if (!response.envelope.data || !Object.hasOwn(response.envelope.data, 'result'))
      throw new UnityCliError('cli_protocol_invalid', 'Official command response omitted its machine-readable result.', { response });
    return response.envelope.data.result;
  }

  async automation(command, args = {}, options) {
    const payload = { ...args, expectedProjectPath: this.projectPath };
    const source = { arguments_json: JSON.stringify(payload) };
    // A native operation and an explicit caller deadline retain their original
    // single-call semantics. Guard only the script's ordinary initial read.
    const check = !dispatchObserver.getStore() && options?.timeoutMs === undefined &&
      testListener()?.take(this.projectPath,command,args);
    if (check) return check(() => this.#automation(command,source,options));
    return this.#automation(command,source,options,payload.runAsJob === true,payload.reportPath);
  }

  async contract(name, options) {
    this.#settingsTool = undefined;
    const owner = await this.command('vm_catalog_get', { name }, options);
    if (owner?.found === true && owner.contract && typeof owner.contract === 'object') {
      const effects = owner.contract.sideEffects;
      if (Array.isArray(effects) && effects.includes('writesProjectFiles') &&
          effects.every(effect => effect === 'readsProjectState' || effect === 'writesProjectFiles'))
        this.#settingsTool = { name, project: this.projectPath };
      return owner.contract;
    }
    if (owner?.found === false && typeof owner.errorCode === 'string' && typeof owner.errorMessage === 'string')
      throw new UnityCliError('cli_contract_unavailable', `${owner.errorCode}: ${owner.errorMessage}`, { owner });
    throw new UnityCliError('cli_protocol_invalid', 'Native catalog did not publish a contract or a structured missing-contract result.', { owner });
  }

  async automationFromFile(command, argumentsFile, options) {
    return this.#automation(command, { arguments_file: argumentsFile }, options);
  }

  async #automation(command, source, options, requested = false, reportPath) {
    if (command === 'vm_auto_build_start' && process.env.UNITY_QUEUE_TEST_INPUTS) {
      const {checkPlayerInputs} = await import('./queue/test-inputs.mjs');
      try { checkPlayerInputs(process.env.UNITY_QUEUE_TEST_INPUTS, this.projectPath); }
      catch (error) { throw new UnityCliError('stale_test_inputs', error.message); }
    }
    if (command === 'vm_auto_editor_play_mode' && process.env.UNITY_QUEUE_TEST_INPUTS) {
      const {checkPlayRequest,isPlayRequest} = await import('./queue/test-inputs.mjs');
      const guard = testListener();
      if (guard) {
        // Read-only discovery is not dispatch evidence for a Play request.
        // Finish waiting before the normal last input and exception checks.
        try { await dispatchObserver.run(undefined,() => guard.beforePlay(this.projectPath,isPlayRequest(source))); }
        catch (error) { throw new UnityCliError('listener_preflight',error.message); }
      }
      try { checkPlayRequest(source, process.env.UNITY_QUEUE_TEST_INPUTS); }
      catch (error) {
        const code = ['burst_compile_error', 'repeated_editor_exception', 'fatal_editor_exception'].includes(error.code) ? error.code : 'stale_test_inputs';
        throw new UnityCliError(code, error.message);
      }
    }
    const declared = this.#settingsTool;
    this.#settingsTool = undefined;
    dispatchObserver.getStore()?.operation?.beforeAutomation?.(this, command,
      !requested && !!source.arguments_json && declared?.name === command && declared?.project === this.projectPath);
    const owner = await this.command('vm_automation_call', {
      command, ...source,
      expected_project_path: this.projectPath
    }, options);
    if (owner?.ok !== true) {
      if (owner?.ok !== false || typeof owner.error?.code !== 'string' || typeof owner.error.message !== 'string')
        throw new UnityCliError('cli_protocol_invalid', 'Automation failure has no structured error.', { owner });
      throw new UnityCliError('automation_failed',
        `${command}: ${owner.error.code}: ${owner.error.message}`, { owner });
    }
    dispatchObserver.getStore()?.operation?.admitted(this, command, owner, requested, reportPath);
    return owner;
  }

  async poll(polling, options) {
    const context = dispatchObserver.getStore();
    context?.mark();
    if (typeof polling?.command !== 'string' || !polling.arguments || typeof polling.arguments !== 'object')
      throw new UnityCliError('invalid_polling_receipt', 'Keep the original published polling command and arguments.');
    const operation = context?.operation;
    operation?.beforePoll(this, polling);
    const started = performance.now();
    const read = async (command, args, opt) => {
      const measure = operation?.timePoll?.();
      let reply;
      try {
        reply = await this.command(command, args, opt);
        return reply;
      } finally {
        measure?.(reply !== undefined);
      }
    };
    let state;
    try {
      state = await read(polling.command, polling.arguments, options);
    } catch (error) {
      // No retry of a submission, Play, cancellation or an unbound poll.
      // The original caller still owns the timeout and the terminal checks.
      if (!operation?.retryPoll || this.#commandMode !== 'oneshot' || !lostStatus(error)) throw error;
      const args = operation.retryPoll(this, polling);
      const remaining = Math.floor((options?.timeoutMs ?? 15000) - (performance.now() - started));
      if (!args || remaining < 1) throw error;
      state = await read('vm_job_status', args, { timeoutMs: remaining });
    }
    const pendingCleanup = await operation?.observed(this, polling, state);
    if (pendingCleanup) return pendingCleanup;
    // Existing queued scripts check the queue spelling. Preserve the wire
    // value for diagnostics. Standalone CLI clients receive the raw snapshot.
    if (operation && polling.command === 'vm_job_status' && state?.status === 'canceled')
      return { ...state, status: 'cancelled', nativeStatus: state.status };
    return state;
  }

  close() {
    this.#retire('client_closed', 'The caller closed this CLI client; explicitly reconnect or create a new instance to resume saved receipts.');
  }

  #receive(chunk) {
    if (this.#failure) return;
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const needed = this.#frameLength + end - offset;
      if (needed > maximumFrameBytes) {
        this.#retire('cli_protocol_limit', 'Official CLI response frame exceeds 8 MiB.');
        return;
      }
      if (needed > this.#frame.length) {
        const grown = Buffer.alloc(Math.min(maximumFrameBytes, Math.max(needed, this.#frame.length * 2)));
        this.#frame.copy(grown, 0, 0, this.#frameLength);
        this.#frame = grown;
      }
      chunk.copy(this.#frame, this.#frameLength, offset, end);
      this.#frameLength = needed;
      if (newline < 0) return;
      let response;
      try {
        response = JSON.parse(this.#frame.subarray(0, this.#frameLength).toString('utf8'));
      } catch {
        this.#retire('cli_protocol_invalid', 'Official CLI emitted malformed NDJSON.');
        return;
      }
      this.#frameLength = 0;
      const pending = this.#pending.get(response.id);
      if (!pending || pending.child) {
        this.#retire('cli_protocol_invalid', 'Official CLI returned an unknown response identity.');
        return;
      }
      clearTimeout(pending.timer);
      this.#pending.delete(response.id);
      pending.resolve(response);
      offset = newline + 1;
    }
  }

  #retire(code, message, details = {}) {
    if (this.#failure && code !== 'client_closed') return;
    this.#failure = new UnityCliError(code, message, { ...details, stderrTail: this.#stderr.toString('utf8') });
    for (const [id, pending] of this.#pending) {
      if (pending.child && code !== 'client_closed') continue;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(this.#failure);
      if (pending.child) retireProcess(pending.child);
    }
    this.#frame = Buffer.alloc(0);
    if (!this.#child) return;
    const child = this.#child;
    this.#child = undefined;
    retireProcess(child);
  }
}

export function createUnityCliClient(options) {
  return new UnityCliClient(options);
}

export function redactCapabilities(value) {
  return JSON.parse(JSON.stringify(value, (key, entry) =>
    typeof entry === 'string' && /^(?:jobAccessToken|buildJobAccessToken|job_access_token|cleanupToken|cleanup_token)$/i.test(key)
      ? '[redacted]' : entry));
}
