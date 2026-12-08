# Multi-board projects (backend foundations)

One brief, several boards: a project names its board roles, the typed state and events they share,
the board each role runs on, and builds one firmware per role from one revision. This is the backend
half of the multi-board platform; the firmware half (the connectivity abstraction the boards sync
through) is described in [BOARD_SYNC.md](BOARD_SYNC.md).

**Status (2026-12-07):** backend only. The dashboards have no project screen yet; use the HTTP API
below with the same dashboard key and `x-atech-user` principal as the build routes. Generated role
firmware pairs through the existing pairing-code flow and deploys through the existing per-build
routes; nothing here has run against two physical boards.

## 1. The entities

| Entity | Shape | Where |
| --- | --- | --- |
| Project | `{id, name, ownerId, roles[], contract, assignments{role: boardId}, revisions[]}` | `.ai-builds/projects/<id>/project.json` |
| Role | `{role, demo, description}`: a slug `^[a-z][a-z0-9-]{0,23}$`, demo 1 or 2; 1 to 4 roles per project | in the project |
| Contract | typed shared keys and events, section 3 | in the project; a revision may override it |
| Assignment | role to board id (`ATECH-XXXXXXXXXXXX`); the board the role's firmware is built for (`ATECH-TARGET`) | in the project |
| Revision | `{rev, prompt, roles[{role, demo, prompt, deviceId}], contract, builds{role: jobId}}` | in the project |
| Per-role artifact | the role's ordinary build job (`/api/builds/:jobId`, `firmware.bin`, `package`), carrying `project: {id, name, rev, role, roles, contract}` | `.ai-builds/jobs/<jobId>/` |

Visibility follows builds and devices: the owner sees the project; an unowned project is visible to
everyone; a caller without a principal is `local`.

## 2. The flow

1. `POST /api/projects` with the name, the roles and (optionally) the contract.
2. `POST /api/projects/:id/assign` once per role with the board id (or `null` to clear it).
3. `POST /api/projects/:id/revisions` with the brief and optional per-role prompts: the backend
   records the revision and queues one build job per role. A role without its own prompt gets the
   brief. Answer: `202 {rev, builds: {role: jobId}}`.
4. `GET /api/projects/:id/revisions/:rev` while the jobs run: each role's job state, stage, firmware
   and error, plus `validation`, the cross-board report over the code the roles have so far.
5. Deploy each role's build to its board with the existing routes (`POST /api/builds/:jobId/deploy`,
   the cloud path, the hotspot page). Coordinated deployment of several boards is not part of this
   iteration: boards are updated one at a time, as before.

## 3. Communication contracts

```json
{
  "keys": [
    {"key": "demo.power", "type": "bool", "description": "the shared light", "writers": ["left", "right"], "readers": ["left", "right"]},
    {"key": "count.total", "type": "int", "writers": ["left"], "readers": ["right"]}
  ],
  "events": [
    {"name": "button.pressed", "description": "a short BOOT press", "from": ["left"], "to": ["right"]}
  ]
}
```

Rules (`builder/lib/contracts.js`, mirrored from the firmware limits in `SyncTypes.h`): a key is 1 to
32 characters of letters, digits, `.`, `_` or `-`; a type is `bool`, `int`, `float`, `string` or
`json`; at most 16 keys; every key has at least one writer and one reader; an event name is 1 to 32
characters; every role named must exist in the project. A contract that breaks a rule is refused
before any model call (`400` with the rule names, for example `unknown-role`).

What the model sees: the system prompt for a role job carries the complete `atech::sync` API
(`AtechAppApi.h` followed by `AtechSyncApp.h`) and a "Multi-board project" section: the role, the
other boards, every key with its type and whether this role writes or reads it, every event with
whether this role emits or receives it. The request line names the role, the project and the
revision.

What is checked:

- Per role, at generation: every literal key and event the returned file uses must be declared, with
  the declared type (`setInt` on a `bool` key is a `type-mismatch`), and only an owner writes a key
  or emits an event (`not-a-writer`, `not-an-emitter`). A violation is fed back to the model like a
  source-policy violation and repaired before any compile.
- Across roles, in the revision view: a key none of its writers ever sets (`key-never-written`), a key
  none of its readers reads (`key-never-read`), an event nobody emits or handles. A rule is decided
  only once every role it concerns has code.

Keys and events are matched as string literals in `atech::sync::set*/get*/has/emit(...)` calls and
in `strcmp(x.key, "...")` / `strcmp(x.name, "...")` comparisons; a name computed at run time is
invisible to these checks.

## 4. Workspaces

Every build job compiles in the demo's one PlatformIO workspace, `.ai-builds/workspaces/demo<d>`, and
holds it exclusively from preparation to the moment its firmware is copied into
`.ai-builds/jobs/<jobId>/firmware.bin`: `workspaces/demo<d>.lock` names the holding job (`slot`), its
process and the time; a second job of the same demo, even from another backend process, is refused
with "held by job ..." instead of overwriting `user_app.cpp` or `firmware.bin`, and a lock whose
process is gone or that is older than two hours is taken over. The per-job artifacts live with the job
(`attempt-N/user_app.cpp`, `attempt-N/build.log`, `firmware.bin`), never in the workspace. Jobs within one
backend are serialized anyway, so the lock is normally uncontended.

Why not a directory per job: PlatformIO and SCons key their build signatures on the project path, so a
fresh directory per job starts every build cold. Measured on this laptop with a warm cache: 24.5 to
24.8 s per job for a per-job directory (156 files recompiled, also through a constant-path symlink and
with a shared `build_dir`), against 4.0 to 4.2 s for an incremental build in the per-demo directory.
On the 2 GB Droplet the difference is minutes per role.

## 5. HTTP API

| Route | Body | Answer |
| --- | --- | --- |
| `GET /api/projects` | | the caller's projects, newest first |
| `POST /api/projects` | `{name, roles: [{role, demo, description}], contract?}` | `201` project, `400 {error}` |
| `GET /api/projects/:id` | | the project (`404`, `403`) |
| `POST /api/projects/:id/assign` | `{role, deviceId}` (`null` clears) | `200` project, `400` |
| `POST /api/projects/:id/revisions` | `{prompt, roles?: [{role, prompt}], contract?}` | `202 {rev, builds: {role: jobId}}`, `400` |
| `GET /api/projects/:id/revisions/:rev` | | the revision with `builds: {role: {jobId, deviceId, demo, state, stage, appName, appVersion, buildId, firmware, error}}` and `validation: {ok, problems[]}` (`404`) |

## 6. Limits and what is not here yet

- At most 4 roles and 16 shared keys, the firmware's peer and key limits.
- No dashboard UI for projects; no coordinated or grouped deployment; no per-project version
  counter (`appVersion` stays per demo).
- Roles are not announced over the air: the firmware's `PeerDirectory` can bind a logical id to a
  board, but nothing binds role names yet; boards still identify each other as `ATECH-<MAC>`.
- Pairing is unchanged: one pairing code per pair, more than two boards through a hub (star).
- Contract checks see string literals only.

## 7. Tests

```sh
cd builder && npm test                                   # contracts.test.js, projects.test.js, project routes in server.test.js,
                                                         # per-job workspaces in workspace.test.js and jobs.test.js
```
