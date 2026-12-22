# Start the Kiro engine without the bridge's AWS credentials

## Goal
The Kiro engine starts with only the environment variables it needs, without the AWS credentials of the bridge function that runs it.

## Notes
`defaultSpawn` in `packages/bridge/src/transport.ts` starts the engine with `{ ...process.env, ...spec.env }`. On Lambda, `process.env` holds the function's temporary credentials (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`), so the engine has them too. `kasSpawnSpec` in `kas-engine.ts` already names every variable the engine is meant to get; the merge adds the rest.

**What those credentials can do.** They are the role of the function that starts the engine. The consumer's role reads and writes the whole table and the payload bucket, consumes and sends commands, reads the Kiro API key secret and starts catch-ups. Catch-up and the capabilities publisher start the engine the same way, with their own roles.

**How bad it is.** Nothing suggests the engine uses them. The turn itself runs in Kiro's cloud sandbox, so no agent-written code runs beside them. The risk is the engine itself, which is closed third-party code with bundled dependencies: an AWS SDK in it would find the credentials by default, and a crash report or a debug dump of its environment would carry them. The bridge logs its stderr, where `redact()` is the only thing in between.

**What this does not do.** A smaller environment is not a sandbox. The engine runs as the same user as the function, so code that wanted the credentials could still look for them in the parent process. This removes accidental use and accidental leaks.

**Directions:**
- Let the spawn spec be the whole environment, and drop the merge in `defaultSpawn`. Its doc comment (`Extra env merged over process.env`) changes with it.
- Find out what the engine needs beyond the spec. Likely `PATH`, `TZ`, a locale and any proxy or certificate variables. Check in the bridge image, since the spec's absolute Node path hides a missing `PATH`.
- Local runs and tests spawn through the same function, so a variable they rely on has to be named too.

The multi-user design (`docs/design/multi-user.md`, MU-4) requires this, because the same credentials would then decrypt every user's key. It is worth doing before that, with one user.

## Done when
- A bridge test starts a real child through `defaultSpawn` with `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and an unrelated variable set in the parent, and the child sees none of them.
- The same test sees every variable the spawn spec names, `KIRO_API_KEY` included.
- The list of variables passed on is in one place, each with the reason it is needed.
- The consumer, catch-up and the capabilities publisher all start the engine this way.
- After the deploy, the live e2e run passes: launch, follow-up and delete.
