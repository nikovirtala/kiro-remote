# Decide whether a wake whose turn fails before the prompt for a reason of its own is tried again

## Goal
It is decided whether a wake turn that fails before Kiro gets its prompt for a reason other than a write or a stopped worker (the load of the Kiro session fails, the login's Kiro key cannot be read, or the engine cannot be started) is tried again, and if so how, or why not.

## Notes
Found in the review of #92 (issues 0yf65jvh and 77fyvpsa). A wake turn whose prompt never reached Kiro because a write failed or its worker stopped ends with `not_sent`, and its inbox items are tried again under the bound of ADR zkat313y. Other causes also end a wake turn before Kiro gets its prompt, and each consumes the wake as before #92: the items stay `delivered` for a turn that failed, and nothing takes them again. Either cause makes a wait task fail with the turn's reason today.

(1) `session/load` fails (`failTurn` with `turn_failed` in `prompt` in packages/bridge/src/lambda-consumer.ts). A Kiro session that is gone is closed (`session_deleted_externally`), so this is a load that Kiro answered with another error or that timed out. A retry would need to tell an error that may pass (a timeout, a 5xx) from one that will not, which the engine's errors do not say today, and would reuse the count and the backoff of zkat313y.

(2) The login's Kiro key is not usable (`kiro_key_unavailable`, the turn fails at once). The reason of `KiroKeyUnavailableError` (`judgeKeyRead` in packages/bridge/src/kiro-keys.ts) tells two cases apart. `no_key`: there is no key, and that passes only when the owner enters one on the connect page, so a retry on a timer fails the same way until then; it would need a retry when the key is stored (the connect page's write could drain the login's sessions), or a longer bound, or none, with the wait task saying why the wake ended. `unreadable`: Secrets Manager could not be read this time (throttling, a timeout), which passes by itself, so the bounded retry of zkat313y fits it as it is.

(3) The engine cannot be started, or its directory cannot be made (`withEngine`'s `notStarted` with an `EngineHomeError`, or the spawn failing; the turn fails with `turn_failed`). These are faults of the worker's container, usually passing with the next container, so they fit the bounded retry too, if the error can be told apart from one of Kiro's.

## Done when
- It is decided, for each of the three causes (and for the two reasons of a key), whether the wake is tried again and what starts the retry
- A test shows the chosen behaviour for each cause, with the wait task's answer
