# @ziuus/opencode-autonomous-tasks

OpenCode plugin for autonomous tasks that run when a session starts.

## Features

- triggers on `session.created`
- configurable prompt text
- configurable cooldown window
- local state file to avoid repeated prompts
- fire-and-forget execution so startup work is deferred from the event hook

## Build from source (OpenCode V1)

This repository implements the **V1** plugin hook API (built against the locked V1.19.6 type package). It is not a V2 plugin. See the [official migration guide](https://opencode.ai/docs/build/plugins/migrate-v1/) for the different V2 entrypoint. A public npm release is not assumed.

Use Node 24 for the reproducible development build:

```bash
git clone https://github.com/ziuus/opencode-autonomous-tasks.git
cd opencode-autonomous-tasks
npm ci --ignore-scripts
npm run build
```

To produce an npm archive for local testing, run `npm pack`. Its prepack step builds the JavaScript and type declarations before including them. The compiled package uses only Node built-ins; the OpenCode type package is an optional peer for TypeScript consumers, not a required runtime dependency.

## Configure

For a V1 host, replace the first entry below with the absolute path to your compiled `dist/index.js`. Keep the plugin disabled until you have reviewed its prompt, permissions and cooldown:

```json
{
  "plugin": [
    [
      "/absolute/path/to/opencode-autonomous-tasks/dist/index.js",
      {
        "prompt": "Review the current workspace and summarize follow-up tasks.",
        "cooldownMs": 3600000,
        "stateFile": "~/.config/opencode/autonomous-tasks.json",
        "noReply": false,
        "enabled": false
      }
    ]
  ]
}
```

## Options

- `enabled`: boolean, defaults to `true`
- `prompt`: string, defaults to a generic startup review prompt
- `cooldownMs`: number, defaults to `3600000`
- `stateFile`: string, defaults to `~/.config/opencode/autonomous-tasks.json`
- `noReply`: boolean, defaults to `false`

## Behavior

When OpenCode emits `session.created`, the plugin reads the cooldown state file, decides whether enough time has passed, writes the next timestamp, then asynchronously submits the configured prompt into the new session with `client.session.promptAsync(...)`.

The cooldown records an **attempt** before submitting the prompt, not proof of completion. A failed or ambiguous client response does not reset it. Concurrent plugin instances using the same local state path use an exclusive `<stateFile>.lock` claim; another instance skips that event, including when the cooldown is zero. Choose distinct explicit state paths only if you intend independent schedules (the default is shared across projects). Invalid UTF-8, invalid JSON, oversized (>4096 bytes), unreadable or nonregular state (including a symlink) prevents dispatch until it is reviewed. Use a trusted local directory; path checks and available no-follow/nonblocking flags do not constitute protection against all hostile replacement races or filesystem/device behavior. A crash can leave a lock or an attempted timestamp; disable the plugin and ensure all instances are stopped before inspecting a leftover lock, and do not blindly retry an ambiguous prompt. The lock and replacement state file are created with owner-only permissions on POSIX (replacing a previously broader mode); shared/group-writable state paths are not supported. A crash before timestamp publication leaves a lock and possibly a temporary file; a crash after publication consumes the attempt even if submission never happened. Never remove a leftover lock or temporary file until all plugin instances are stopped and the state is reviewed. No distributed lock, cross-host/symlink-alias guarantee, power-loss atomicity, or successful prompt delivery is claimed.

The plugin is enabled by default when no explicit option is present in V1. The plugin may submit a configured prompt that consumes provider quota or initiates actions according to the host's permissions. Use `"enabled": false` when importing or reviewing schedules; enable only explicitly reviewed prompts. This plugin does not change OpenCode permission settings.

## Development

```bash
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
```

For the isolated synthetic cooldown regression fixture (Node 24; no actual OpenCode session or provider calls):

```bash
node --experimental-strip-types --experimental-test-module-mocks --test tests/cooldown.test.mjs
```

The fixture uses mock clients, temporary paths and an injected rename failure. It is not a full OpenCode integration or provider-runtime test.
