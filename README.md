# @ziuus/opencode-autonomous-tasks

OpenCode plugin for autonomous tasks that run when a session starts.

## Features

- triggers on `session.created`
- configurable prompt text
- configurable cooldown window
- local attempt state and an in-process gate to prevent overlapping startup prompts
- fire-and-forget execution so startup work is deferred from the event hook

## Install

```bash
npm install @ziuus/opencode-autonomous-tasks
```

## Configure

Add the plugin to your OpenCode config:

```json
{
  "plugin": [
    [
      "@ziuus/opencode-autonomous-tasks",
      {
        "prompt": "Check the status of my Terax PR #446 and summarize any new comments or state changes.",
        "cooldownMs": 3600000,
        "stateFile": "~/.config/opencode/autonomous-tasks.json",
        "noReply": false,
        "enabled": true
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

When OpenCode emits `session.created`, the plugin checks the cooldown and records the attempt before asynchronously submitting the configured prompt with `client.session.promptAsync(...)`. The timestamp marks an attempt, not a completed response. A rejected or uncertain submission is logged without its raw error payload and retains the cooldown rather than risking an automatic duplicate. Invalid or unreadable state blocks dispatch; inspect, back up, and deliberately repair the state file before resuming.

Simultaneous startup events using the same resolved state path are skipped while a dispatch is in flight within one OpenCode process. This is not a cross-process lock: do not share the same state file between concurrent OpenCode processes and expect globally unique dispatch. Setting `cooldownMs` to `0` allows sequential events, but not overlapping in-process attempts.

The plugin may cause your configured OpenCode provider to run a model. The cooldown is not a spending limit. Set `enabled` to `false` when you do not want automatic prompts.

## Development

```bash
npm install
npm run build
npm test
```
