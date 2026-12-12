# Tasks

Give Fission a machine budget, lifetime and your commands. Your agent decides what
to install and how to check the result. Fission handles quotes, access, execution,
requested files and cleanup. No application-specific setup is selected.

## Commands

```sh
fission rent work --budget 2 --duration 2h --region ams
fission run work --budget 2 --duration 2h --work-duration 10m --region ams -- sh -c 'uname -a'
```

These commands preview without paying. Repeat with `--approve` inside the user's
authorization. Use `status work`, `ssh work` for rentals, and `stop work` to finish.
Use `--region europe` or `--region anywhere` to compare a broader shortlist.
Amounts are examples, not live quotes. `fission help run` lists all options.

For GPU work, add `--gpu L40S` (or another supported type) to `run` or `rent`.
It selects the cheapest matching GPU VM, anywhere unless `--region` narrows it.
GPU VMs prepay whole days. See [compute options](compute.md).
Extend a ready SSH rental with `fission extend work --duration 24h --budget 1`;
inspect the quote before adding `--approve`.

## Task files

```json
{
  "schemaVersion": 1,
  "task": {
    "budget": "2",
    "duration": "2h",
    "work-duration": "10m",
    "region": "ams",
    "input": ["work.py"],
    "preparation": [["sh", "-c", "command -v python3"]],
    "command": ["python3", "/workspace/work.py"],
    "artifact": ["/workspace/result.json"]
  }
}
```

Preview with `fission run work --from task.json --budget 2`. Local file paths
resolve beside the task file. Preparation runs after uploads. Commands, including
setup, belong to the user; they can install any needed tools or fetch source.
Optional `checks` run before the workload and use named argv checks with scope
`tools` and result `exit` or `json`. JSON checks return `{"ready":true}` on success.
An omitted check means no application readiness assertion was requested.

An optional embedded `recipe` supplies `name`, `prepare` argv arrays and `artifacts`,
plus optional `afterCheckout`, `readiness` or named `checks`. Recipe preparation
runs before inputs arrive. Most workflows only need `preparation` and `command`.

For several machines, use `machines: [{"name":"one", ...task}, ...]` instead of
`task`. Each role has a budget; the outer command bounds their sum. Roles are
purchased sequentially. Supply coordination and networking in your own commands.

## Limits and results

Machine resources, available providers and payment authorization still constrain
what can be bought. A program's dependencies, sync time and success criteria are
supplied by the user or their agent. Extend preparation and work allowances for
long operations; the budget never grows automatically.

Results include command exit status, logs, requested artifacts, spending and
cleanup status. Each new report also has a minimal `summary.json` for sharing
outcome, duration, spending and cleanup without the detailed record. `status`
returns its path. Review it before sharing; the surrounding directory contains
commands, logs and artifacts. A successful exit does not independently prove
application correctness. Failed setup or work still triggers cleanup. Unknown
deletion is never confirmed destruction. See [rental recovery](rental.md).

With `--hold-on-failure` (or `"hold-on-failure": true` in a task file), a failed
setup or workload keeps the machine instead. `status` reports phase `held` until
the task cutoff; inspect it with `fission ssh NAME`, retry steps with
`fission advanced run NAME JOB -- COMMAND`, then `fission stop NAME` to collect
evidence and delete it. Early deletion refunds nothing, so holding a prepaid
lease costs nothing extra.

Before a purchase, Fission reads `tempo wallet whoami`. When the wallet's USDC.e
balance or the paying access key's remaining USDC.e limit is below the quote, or
the key has no USDC.e limit, it refuses before reserving budget or paying. A key
not yet registered on chain gets a warning with the self-send that registers it.
A payment that tempo refuses before signing releases its allocation.

## Older task files

Ecosystem flags and bundled Foundry/Reth/Tempo setup have been removed from new
tasks. Replace them with your own setup and commands. Existing machine records
retain their original deadlines and can still be observed, resumed or stopped;
legacy runtime handling remains for those records. No ledger or history is reset.
