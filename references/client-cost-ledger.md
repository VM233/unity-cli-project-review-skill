# Official CLI client cost and lifecycle

For CLI builds that lose dynamic command results in the shell, callers may
select `commandMode: 'oneshot'` before sending anything. This runs the same
official `--json command` with argument arrays, one process per call. No
retry or alternate protocol follows a missing result. Only direct request()
users start a shell in this mode. The shared eight-request limit bounds live
commands to eight children plus at most one shell, each command reads at most
8 MiB stdout in one geometrically growing buffer and retains 4 KiB stderr.
A single UTF-8 decode and JSON parse per result, no cached payload. A deadline
retires only the affected process. Explicit close owns all pending calls.
The same 512 MiB client budget applies.
Check bare native results, missing output, rejection, original job polling,
deadline and close. Stop on invalid or ambiguous responses without replay.

Default shell mode starts when a caller creates one client. The client owns only its official
Unity CLI NDJSON shell child, request correlation and decoding; Unity/Pipeline
retain command validation, jobs and side effects. Importing the module starts
no process. Each client has one child, at most 8 pending requests, at most 4 MiB
per encoded request, an 8 MiB response-frame ceiling and a 4 KiB stderr tail.
UTF-8 frames are accumulated as bytes before decoding. No Editor, asset scan, socket, extra server,
command discovery cache, background retry or mutation replay is introduced.

One linear JSON/frame pass per admitted response; at most 8 outstanding promise
records/timers. Encoding metadata parameters admits at most 64 scalar entries;
arguments remain argv elements, never shell text. The retained frame buffer is
at most 8 MiB, with at most 16 MiB copied during geometric growth to its ceiling.
Decoded JSON and at most 32 MiB queued request bytes have a conservative 512 MiB
Node-process budget. Incoming native chunks are drained without copying their
complete contents into a second retained queue.
Pending records
do not retain complete response frames after completion. A large native OS chunk
containing several complete frames is drained before the residual-frame check.

Close, spawn/pipe failure, process exit, malformed protocol and explicit request
deadline reject pending callers once and retire the exact owned CLI child. A
deadline reports uncertain command outcome and never retries/cancels a durable
Unity job. Canonical polling consumes the returned native command/argument map,
including its capability; it does not reinterpret a route as another schema.

Regression cases use one injected process per client, <=8 requests, <=3 output
chunks per small frame; the response-overflow case uses one 8 MiB + 1 byte frame.
Deadlines use an explicit 20 ms test clock budget, with no Editor or Unity calls.
Native acceptance uses the real official shell and existing read-only commands,
plus native/domain unknown-command rejections and actual publication Job receipts.
The native missing-command counterexample emits an expected official Pipeline
Console error; retain and attribute that record rather than claiming a clean
Console. No test bypass mode exists in the
production API. Budget: pass.

The file-argument entry adds only an absolute path to the same official command;
it performs no filesystem IO or file cleanup. The caller owns the <=4 MiB native
payload and keeps it on uncertain outcomes. Native facade validation/read limits
remain authoritative. One additional fake-process case verifies path boundaries,
mutually exclusive sources and the unchanged original job receipt. Native
acceptance uses a 99,327-byte read-only argument object that exceeds Windows argv
capacity, then removes its exact file after the formal response. Constant client
work, no new buffer/cache/transport; pass.

Failure presentation reads the first native envelope error or the single
Automation error product, without enumerating commands or retrying. Error JSON
serialization uses the same capability redactor as public job evidence, retaining
object-valued schema definitions and replacing actual string-valued capabilities. Inputs
remain bounded by the 8 MiB frame limit; one additional linear serialization
pass fits the existing 512 MiB process budget. Native errors retain their full
private receipt while the visible message includes its code and explanation.
No additional child, timer, IO or discovery cache; pass.

Explicit reconnect retires no healthy connection and replays no request. It is
admitted only on an already retired client, keeps the same client identity and
monotonic request IDs, and starts exactly one replacement official shell. Old
child callbacks are scoped to their child identity and cannot retire the new
connection. The existing eight-request and buffer bounds apply independently to
each connection; no additional retained response queue is created. Three
two-child regressions exercise retained polling closures, stale child events and
rejection while connected. Capability redaction also covers cleanup tokens while
preserving object-valued schema definitions. Budget: pass.

The contract helper performs exactly one native vm_catalog_get call and checks
its existing result product, with no secondary catalog scan or retry. Three
single-child cases cover a schema containing capability definitions, the actual
found=false native result, and malformed found=true output. The original 8MiB
response / 512MiB process bounds apply unchanged. Pass.
