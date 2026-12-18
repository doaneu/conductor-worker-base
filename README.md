# Conductor Worker Base

Base Docker image for [Conductor OSS](https://conductor-oss.org) workers. Handles all Conductor boilerplate — client setup, task registration, and polling — so individual worker images only need to export business logic.

---

## How it works

The base image provides a `bootstrap.js` entrypoint that:

1. Loads the worker file specified by `WORKER_MODULE`
2. Registers the task definition with Conductor
3. Starts the `TaskManager` polling loop

Worker images inherit from this base, copy in a single JS file, and set their environment variables. No Conductor code lives in the worker.

---

## Building the base image

```bash
docker build -t conductor-worker-base:latest .
```

---

## Creating a worker image

A worker needs two files: a JS module and a Dockerfile.

### Worker module

The worker exports `workerDef` and `execute`. All Conductor wiring is handled by the base.

```js
// my_worker.js
const { completed, failed } = require('/app/lib/helpers');
const { applyFilter }       = require('/app/lib/filter');

async function execute(task) {
  const input = task.inputData || {};

  try {
    // business logic here
    return completed({ some_value: 'result' });
  } catch (err) {
    return failed(err.message);
  }
}

const workerDef = {
  taskDefName: 'my_worker',
  pollInterval: 1000,
  taskDef: {
    description:            'My worker',
    retryCount:             3,
    timeoutSeconds:         360,
    inputKeys:              ['some_input'],
    outputKeys:             ['result'],
    timeoutPolicy:          'TIME_OUT_WF',
    retryLogic:             'FIXED',
    retryDelaySeconds:      10,
    responseTimeoutSeconds: 300,
  },
};

module.exports = { workerDef, execute };
```

### Dockerfile

```dockerfile
FROM conductor-worker-base:latest

COPY my_worker.js ./workers/

ENV WORKER_MODULE="/app/workers/my_worker.js"
ENV MY_WORKER_API=""
ENV MY_WORKER_KEY=""
```

### Build and run

```bash
docker build -t my-worker:latest .

docker run --rm \
  -e CONDUCTOR_SERVER_URL=http://conductor:8080/api \
  -e WORKER_CONCURRENCY=5 \
  -e MY_WORKER_API=https://api.example.com \
  -e MY_WORKER_KEY=secret \
  my-worker:latest
```

---

## Environment variables

### Base image (all workers inherit these)

| Variable | Required | Default | Description |
|---|---|---|---|
| `WORKER_MODULE` | Yes | — | Absolute path to the worker JS file |
| `WORKER_CONCURRENCY` | No | `5` | Number of tasks polled concurrently. Overrides `workerDef.concurrency` |
| `WORKER_DOMAIN` | No | `""` (none) | [Task domain](#task-domains) to poll in. Overrides `workerDef.domain`. Blank or `NO_DOMAIN` polls the default queue |
| `CONDUCTOR_SERVER_URL` | No | `http://localhost:8080/api` | Conductor API base URL |
| `CONDUCTOR_KEY_ID` | No | `""` | Orkes key ID. Leave blank for open-source Conductor |
| `CONDUCTOR_KEY_SECRET` | No | `""` | Orkes key secret. Leave blank for open-source Conductor |

### Worker images

Workers declare their own environment variables in their Dockerfile and read them inside `execute()`.

---

## Shared libraries

The base exposes two utility modules available to all workers.

### `/app/lib/helpers.js`

```js
const { completed, failed } = require('/app/lib/helpers');
```

| Function | Description |
|---|---|
| `completed(outputData)` | Returns a `COMPLETED` task result. Wraps `outputData` in `{ result }` — callers reference `task.result.*` |
| `failed(message)` | Returns a `FAILED` task result with `reasonForIncompletion` set to `message` |

### `/app/lib/filter.js`

```js
const { applyFilter } = require('/app/lib/filter');

const filtered = await applyFilter(responseBody, '.data.items[]');
```

Applies a [jq](https://jqlang.org) expression to a JSON object. Throws with a descriptive error if the expression is invalid — catch it and return `failed()`. Requires the system jq binary (pre-installed in the base image).

---

## Worker contract

| Export | Required | Description |
|---|---|---|
| `workerDef.taskDefName` | Yes | Conductor task name |
| `workerDef.pollInterval` | No | Poll interval in ms. Defaults to `1000` |
| `workerDef.domain` | No | Default [task domain](#task-domains) to poll in. Overridden by `WORKER_DOMAIN` |
| `workerDef.taskDef` | No | Task registration metadata. If omitted, the task must already be registered in Conductor |
| `execute` | Yes | Async function `(task) => TaskResult` |

### Output shape

`completed()` always wraps output in `{ result }`. Reference output in workflows as:

```
${task_ref.output.result.your_field}
```

---

## Task domains

Conductor [task domains](https://conductor-oss.org/documentation/api/taskdomains.html) let several pools of workers serve the same task type while each workflow chooses which pool runs its tasks: for example per tenant, per environment, or a developer's local worker against a shared server.

A worker joins a domain by polling in it. The domain is resolved in this order:

1. `WORKER_DOMAIN` env var, if not blank
2. `workerDef.domain` in the worker module
3. No domain: the worker polls the default queue

Setting either one to `NO_DOMAIN` also means the default queue. A domain must not contain whitespace, `,` or `:`; the worker exits at startup if it does.

The same image can run in several domains by changing only the env var:

```bash
docker run --rm -e WORKER_DOMAIN=tenant_a my-worker:latest
docker run --rm -e WORKER_DOMAIN=tenant_b my-worker:latest
```

Polling in a domain is only half of it: the **workflow** decides where its tasks go, through `taskToDomain` when it starts.

```json
POST /api/workflow
{
  "name": "my_workflow",
  "input": { },
  "taskToDomain": {
    "my_worker": "tenant_a",
    "*": "NO_DOMAIN"
  }
}
```

- A task whose type is mapped to a domain is queued only in that domain, so it runs only on workers polling that domain. Workers in no domain will not pick it up.
- A comma-separated list (`"tenant_a,NO_DOMAIN"`) is tried in order: Conductor uses the first domain with a worker that has polled recently, which gives a fallback to the default queue.
- `"*"` sets the mapping for every task type not listed.
- A workflow started without `taskToDomain` queues its tasks in the default queue, which only workers with no domain poll.

The task definition is shared across domains, so registration at startup is the same whatever the domain.

---

## Prioritising workflows (Postgres)

To make some workflows run ahead of others, use a **priority domain**, not the workflow `priority` field.

**Why not `priority`?** The Postgres queue takes tasks in the order they became ready and only compares `priority` between tasks queued at the same instant (`ORDER BY deliver_on, priority DESC`), so in practice it doesn't reorder anything. Redis and MySQL do use it, so this advice is specific to Postgres.

**A priority lane works because it is a separate queue.** Priority tasks go to `priority:<task>`, polled by its own workers, so they never wait behind the default queue's backlog.

### 1. Run two pools of the same image

```yaml
services:
  my-worker:
    image: my-worker:latest
    deploy: { replicas: 3 }
    # WORKER_DOMAIN blank → default queue

  my-worker-priority:
    image: my-worker:latest
    environment:
      WORKER_DOMAIN: priority
    deploy: { replicas: 1 }
```

### 2. Start urgent workflows in the lane

```json
POST /api/workflow
{
  "name": "my_workflow",
  "input": { "id": 42 },
  "taskToDomain": { "*": "priority,NO_DOMAIN" }
}
```

Normal workflows are started as usual, with no `taskToDomain`.

`priority,NO_DOMAIN` falls back to the default queue only if no priority worker has polled in the last ~10 seconds. A strict `"priority"` would instead wait for the priority pool.

### Things to plan for

- **Size the priority pool for its peak load.** If it's busy but still polling, priority tasks queue up in the lane. They don't overflow to the default pool.
- **Every task type in the workflow needs a priority worker** if you map `*`. Otherwise map only the task types that have a priority pool, for example `{ "my_worker": "priority,NO_DOMAIN" }`.
- **The priority pool sits idle when there's no urgent work.** Keep it small. Its workers don't help with the default backlog.
- **The domain is chosen when a task is scheduled.** A task already in the default queue stays there.
- **Sub-workflows inherit the parent's `taskToDomain`**, so a priority run stays priority all the way down.

---

## Infrastructure

| Item | Value |
|---|---|
| Base image | `node:22-alpine` |
| System packages | `jq` |
| Conductor SDK | `@io-orkes/conductor-javascript ^3.0.0` |
| jq binding | `node-jq ^4.0.0` (uses system binary) |
| Default concurrency | 5 |
| Default poll interval | 1000 ms |
| Default task domain | none (default queue) |

