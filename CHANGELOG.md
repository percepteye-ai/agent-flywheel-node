# Changelog

What changed in `@percepteye/agent-flywheel`, by release. It ships the same
version number in the same release as the Python SDK, `agent-flywheel`, whose
CHANGELOG.md is the full history; this file records the Node SDK's own entries
from here on.

## 0.6.7

The Node SDK only: two fixes that bring `fw.serve(fn)` to what the Python SDK
already reports. The Python SDK ships the same number with no change of its
own.

### Fixed

- **`fw.serve(fn)` no longer reports a task as passed because `fn`
  returned.** A rollout's `success` started at `true`, so every task whose
  function came back was reported `success: true`, with no check recorded,
  and a reward that reads the agent's own verdict passed all of them. It is
  now what the Python SDK has always sent: `success` only when the function
  states one (`{ text, success }`) or `outcome.json` does, `false` when it
  throws, and otherwise no verdict. An agent that relied on the old default
  must now say `success: true` itself. (af9f45d)
- **A function that throws in `fw.serve(fn)` is reported `entrypoint_error`.**
  It was reported with `success: false` alone, which reads as a task the
  policy failed and trains as one. It now carries what the Python SDK sends
  for an entrypoint that raised: `success: false` and the exclusion
  `entrypoint_error` with the error as `Name: message`, so a crash in the
  agent's code is held out of training. `success` is false whatever
  `outcome.json` says. To report a task the model failed, return
  `{ text, success: false }`; the OpenClaw lane is unchanged. (84715de)

## 0.6.6

Both SDKs, same changes.

### Added

- **The agent's code root is said and can be pinned.** Registration digests
  every code file under the nearest project marker above the entrypoint
  (`agent_code_sha256`); in a repository whose agent has no marker of its
  own that is the whole repository, and nothing said which tree was read.
  `serve()` now logs the root, how it was decided and how many files it
  covered, and you pin it with `serve(agent_code_root=...)` (Node: the
  `agentCodeRoot` setting) or `PERCEPTEYE_AGENT_CODE_ROOT` in both SDKs. A
  pinned root that does not exist stops before anything connects.
  (8347167; Node cff17c2)
- **A rollout with no policy-call count says why.** It carries an
  `llm_calls_uncounted` event naming what was counted and what was not: a
  model client sending through a transport the SDK cannot observe, a
  command (its own process), or a child that never counted a call.
  (8347167, e5ff409; Node cff17c2)
- **Calls still in flight when the agent ends are named.** They were not
  answered by then, so they are not in `llm_call_count`, and the rollout
  carries an `llm_calls_in_flight` event saying how many. (694e734, 71dfbd1;
  Node b307794, 43b797f)

### Changed

- **One counting rule in both SDKs.** A policy call is counted when it was
  answered below 400. A call refused or never answered is not counted and no
  longer voids the calls that were, so a rollout with one refused call is
  no longer held out of training when its count agrees with the control
  plane's. Statuses are read by one rule in both SDKs. (3a57062, 824d12a;
  Node 77bebd0)
- **Customer contract 1.66.0** (`agent_flywheel.customer_api`, Node
  `@percepteye/agent-flywheel/customer-api`; was 1.64.0). One code a
  training run is stopped by joins `TRAINING_REFUSAL_CODES`:
  `model_serving_image_unavailable` (503, the platform's: no serving image
  the platform runs serves the model's base architecture). 1.65.0's one
  code answers an operation this SDK does not call. A client of this
  version needs a server of 1.66.0 or later.

### Fixed

- **Calls through httpx2 are counted** (openai 3.x, anthropic 2.x): httpx
  and httpx2, sync and async, and requests are patched from one table.
  The Node SDK counts below the client (the undici and `node:http`
  diagnostics channels), so a client built before `serve()` is counted.
  (8347167; Node cff17c2)
- **A killed child's count survives.** A child killed at its deadline, or
  that crashed or lost its lease, kept its count in memory and the rollout
  went out with none. It now keeps `policy_calls.json` current as each call
  lands, and the parent reports it. The file is the SDK's bookkeeping and
  is never collected as an artifact. (3a57062, 824d12a)
- **Checks survive the deadline cut.** `record_check()` (Node
  `recordCheck()`) appends to the rollout's `checks.jsonl` as it lands, and
  every exit reads it when the output states none; an unreadable line is
  counted in `checks_dropped`. A rollout cut off at its deadline states
  termination `time_limit`, keeping any termination the agent stated in the
  detail. The deadline cut also reports the calls answered up to the cut.
  (8347167; Node cff17c2, 77bebd0, 691f82d, 576e0c4)

## 0.6.5

In unison with the Python SDK.

### Added

- **A tool call can state its own effect: `readOnly`**
  (`recordToolCall({ ..., readOnly: true })`, `read_only` on the wire).
  `true` the call changed nothing, `false` it may have changed state; left
  out, the call is classified by its tool's declaration or its name, and one
  that cannot be shown to be a read is treated as a write. A tool that both
  reads and writes (`callTool({ name, args })`) can only be classified by the
  call. A value that is not a boolean is refused. (447a593)
- **Registration sends `agent_code_sha256`**: the digest of the agent's own code (its entrypoint's module tree), the
  same value the Python SDK computes for the same tree. Mission Control keys
  a measurement of the agent on it, so the same agent served by a newer SDK
  release is still the same agent. Absent when the entrypoint cannot be
  found or the tree is too large. (9ab6032)

### Changed

- **Customer contract 1.64.0** (`@percepteye/agent-flywheel/customer-api`; was 1.58.0,
  the Python SDK's too). Two codes a
  training run is refused or stopped by join `TRAINING_REFUSAL_CODES`:
  `opsd_arm_refused` (409: the corpus's starting arm was refused by the
  grader's acceptance rule before the rollout, the platform's to
  investigate) and `gpu_runtime_params_unread` (500, the platform's: on
  PerceptEye's GPUs, a model of 4B parameters or more whose host recipe
  sealed no parameter count). Everything else 1.59.0-1.64.0 added is a
  response field passed through as returned or a refusal of an operation
  this SDK does not call. A client of this version needs a server of 1.64.0
  or later, which `launch.percepteye.ai` serves.

## 0.6.4

Folds in 0.6.3 (never tagged), in unison with the Python SDK.

### Fixed

- **An agent that hangs up on a gateway that never answers no longer leaks
  descriptors.** The relay waits on the gateway without a timeout, and when
  the agent gave up on the call (its own timeout, or its episode ended) the
  relay kept both sockets open for the life of the process. Found looking
  for why tau3-po-agent (Python SDK 0.6.1) reached 1,013 of 1,024
  descriptors and then failed 96 episodes with `Too many open files`;
  reproduced here as 2 descriptors held per hung-up call. The relay now
  aborts the gateway call the moment the agent's side closes.

### Added

- **Every heartbeat carries a `process` gauge** (`open_fds`, `fd_limit`,
  `threads`, each where the platform can read it), and the SDK warns when
  open descriptors pass 80% of the limit.

## 0.6.3

### Fixed

- **An agent that hangs up before a slow gateway answers costs one quiet
  line, not a traceback** (in unison with the Python SDK, whose relay printed
  a `BrokenPipeError` traceback per request: τ³, 2026-12-03). The Node relay
  already let these pass silently; a test now holds it to that.

## 0.6.2

### Changed

- **A 429 on claim is an empty batch with the server's window**
  (`transport.claim`). Mission Control holds an agent's running episodes at
  what the serving model's live load allows and answers a claim over that
  width `429` with a jittered `Retry-After` and the exact window as
  `detail.poll_after_ms`. The claim returns no work at once
  (`pollAfterMs` = that window, capped at `MAX_BACKOFF_MS`); before, the
  client retried it in place. Never counted toward the delivery brake.
  Backward-compatible. Same rule as the Python SDK's 0.6.2.

## 0.6.1

### Fixed

- **A result the control plane kept as a late report is delivered, never a
  refusal.** A run cancelled under the agent answers every result it was
  still owed `409 {"error": "late_report", "recorded": true}`: kept on the
  row, not counted. The outbox retired each as `*.refused-409` and warned that
  it was refused; it now settles it as delivered (`outbox.recordedLateReport`,
  the Python SDK's rule). A late report the row could not keep (`recorded:
  false`) stays a refusal. This SDK has no stop-claiming brake, so the Python
  SDK's 0.6.1 brake fix has no counterpart here.

### Added

- **`TransportError.body`**: the control plane's answer, parsed, when it
  answered a refusal with a JSON object; `null` otherwise. Python spells it
  `body` too.

## 0.6.0

### Added

- **A rollout's model calls ride out a Mission Control restart**
  (`gateway-relay.js`, in unison with the Python SDK's `gateway_relay`). The
  lane's provider transport and the model-call witness take one address for
  a rollout's gateway (`rollouts.addressOf`): a local relay answering only
  while the rollout is in flight, which forwards each request unchanged and
  retries ONLY what says Mission Control is not there -- a refused, reset or
  dropped connection before a response, or a 502/503/504 that is not its own
  JSON answer -- for at most 180 s and never past the rollout's deadline.
  Mission Control's own refusals are relayed at once; a response that started
  streaming is piped, never retried. On by default;
  `PERCEPTEYE_GATEWAY_RELAY=0` turns it off; a gateway behind `HTTPS_PROXY` /
  `HTTP_PROXY` keeps the direct address.

- **`opsd_base_needs_dequantization`** joins `TRAINING_REFUSAL_CODES`: a base
  stored in a format the GPU host trains only once dequantized (NVIDIA ModelOpt
  NVFP4 / FP8), reached before its conversion -- 409, retryable, the
  platform's. The hill climb door converts such a base first (control plane
  1.58.0).

### Changed

- **`CUSTOMER_CONTRACT_VERSION` is 1.58.0**, with the Python SDK. 1.55.0-1.57.0
  add only response fields this SDK already passes through as returned; 1.58.0
  adds a model selection's `base_treatment` and the refusal above.

### Fixed

- **A result the control plane could not take is resent within seconds,
  whether or not anything claims**, with the Python SDK. A held result went
  out only in front of the next claim, so with every slot busy it waited for
  a long rollout to finish, and a result that finished near its deadline
  while the control plane restarted landed after whoever was waiting for it
  had stopped. The outbox now arms a background flush (the same drain, ~2 s
  later, backing off to 30 s while results stay held). A refusal a reissued
  key fixes (401, 403) is still retried in front of the next claim.

- **A restart hands back the rollouts the process was running**, with the
  Python SDK. Lease tokens lived only in memory, so a gateway that stopped
  mid-rollout left every rollout it held claimed -- unclaimable by anyone --
  until its lease lapsed, up to 30 minutes later, by which time many were
  past their deadline and were retired instead of run. Each claimed lease is
  now written down under `$PERCEPTEYE_HOME/leases/<agentId>/` (0600 in 0700
  directories, the same record and file name as the Python SDK) and removed
  when the rollout settles. Before its first claim, the next start abandons
  every rollout a stopped process still held (`flywheel_crash`, so the
  control plane requeues it at once). A lease whose holder may still be
  running -- another live process on this host, a driver in this process,
  another host -- is left alone; one past its deadline, or whose result is
  already in the outbox, is dropped without a call.
