# Changelog

What changed in `@percepteye/agent-flywheel`, by release. It ships the same
version number in the same release as the Python SDK, `agent-flywheel`, whose
CHANGELOG.md is the full history; this file records the Node SDK's own entries
from here on.

## Unreleased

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
