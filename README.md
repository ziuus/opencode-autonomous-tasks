# @ziuus/opencode-autonomous-tasks

OpenCode plugin for autonomous tasks that run when a session starts.

## Features

- triggers on `session.created`
- configurable prompt text
- configurable cooldown window
- local state file to avoid repeated prompts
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

When OpenCode emits `session.created`, the plugin reads the cooldown state file, decides whether enough time has passed, writes the next timestamp, then asynchronously submits the configured prompt into the new session with `client.session.promptAsync(...)`.

## Development

```bash
npm install
npm run build
```
