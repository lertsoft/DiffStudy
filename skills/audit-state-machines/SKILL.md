---
name: audit-state-machines
description: Audit how a repository changes state and constrain its architecture. Map explicit and implicit state machines, trace multi-layer abstraction bypasses, check consequential workflows with TLA+/TLC or bundled Python BFS model checking, and recommend explicit state transitions plus strict linter/type/schema guardrails. Use for architecture and correctness reviews of stateful behavior.
---

# Audit State Machines

Map how the code actually changes state, identify what should always be true, check bounded models of the most consequential workflows, and specify mechanical rules that keep future edits inside the valid state space.

Treat this as a read-only architecture and correctness audit: do not modify the target repository's source or configuration. Put all reports, `.tla`/`.cfg` specs, companion Python models, and checker output in a writable artifact directory outside the target repository unless the user explicitly asks to place them inside it. Keep findings and traces focused on application behavior, architecture, and correctness.

See [references/tla-and-state-machine-patterns.md](./references/tla-and-state-machine-patterns.md) for common implicit state-machine signatures, non-atomic `.tla`/`.cfg` templates, companion Python BFS models, and mechanical guardrail patterns.

## 1. Discover machines and abstraction boundaries

- Use the named repository or path, or the current repository when no path is given. Record the Git revision and whether uncommitted changes are in scope. Read repository guidance, entry points, component boundaries, schemas and migrations, linter/typecheck configs, tests, and existing specifications. List inspected components and exclusions.
- Make two passes:
  1. **Explicit machines**: Start with status/phase enums, reducers, statecharts, workflow definitions, DB `status`/`state` columns, and transition handlers.
  2. **Implicit ("ad-hoc") machines**: Trace normal entry points, callbacks, ORM lifecycle hooks, queue consumers, webhooks, scheduled jobs, startup/shutdown, persistence, and async task lifecycles. Follow reads and writes of state through their callers. Look for boolean flag combinations ($2^N$ states), nullable timestamp/column tuples (`started_at`, `completed_at`, `failed_at`), retry counters, leases, job handles, revisions, or split-brain caches/queues that encode state across locations.
- Note **abstraction indirection ("Tower of Babel" layers) and guard bypasses**: flag workflows where state transitions or retries are hidden across deep multi-file callback/framework stacks, or where callers mutate state fields directly instead of going through an authoritative transition owner.
- Include a machine when a durable or runtime condition changes over time and governs which events, transitions, or side effects are possible. Include coupled machines when their independent lifecycles interact. Mark each machine as `explicit`, `implicit`, or `mixed`. Confirm candidates with a source-backed transition or identify the missing evidence; do not treat stateless branches or pure data enums as state machines.
- Inventory every supported machine within scope. In a large repository, survey each first-party component before deepening the highest-impact workflows. Record areas investigated, inaccessible branches, and review limits.

## 2. Make behavior explicit

For each machine, identify the entity or instance key, represented and derived state, authoritative owner (or absence of one), competing writers or caches, initialization and recovery, and terminal or reset paths. Record transactions, row locks / compare-and-swap (`CAS`), serialization, cancellation, and deduplication where relevant. Link the inventory and all material claims to `path:line` in the revision under review.

Provide a transition table for each machine with columns:
`From | Event / actor | Guard | To | Effects and commit boundary | Code | Tests`

- Expand risky transitions and group straightforward cases.
- Check the `State × Event` matrix for rejection, no-op, and self-transitions, transitions that trigger side effects while nominal status stays unchanged, and unhandled `(State, Event)` pairs (duplicate or stale events, out-of-order webhooks, cancellation/timeout racing with completion, partial failure between external side effect and DB commit, worker restart, and concurrent writers).
- Add a concise state diagram (`stateDiagram-v2`) when it clarifies the lifecycle.
- Distinguish code-derived transition rules from intended contracts grounded in requirements, tests, schema constraints, or user guidance. Label inferred intent and unresolved contract conflicts. Distinguish test files read from tests executed.

## 3. Build and check TLA+ and finite-state models

- Model all material workflows when scope allows. In larger audits, start with the smallest slice of each highest-priority workflow that can express a consequential risk—favoring cross-writer races, non-atomic external effects, durability/recovery, or irreversible actions. Give a reason and next model candidate for any deferred machines.
- Write an **as-implemented** `.tla` module and matching TLC `.cfg` for each chosen workflow:
  - Define `Init`, named actions, `Next`, and the state tuple (`vars`), mapping each variable and action to `path:line` or documenting the environment assumption.
  - **Preserve real atomic boundaries**: split read, guard decision, external side effect, and DB commit into separate steps across concurrent actors (e.g. `Actors == {"w1", "w2"}`) whenever another actor, retry, or crash can interleave.
  - Keep proposed safety invariants (`TypeOK`, mutually exclusive states, conservation/at-most-once effects, no orphaned leases) out of action guards unless the code or DB actually enforces them. Check at least one progress property when liveness matters and a source-backed scheduling/fairness assumption exists. State the terminal-state and deadlock policy.
- **Execute state-space verification** using [scripts/verify_state_model.py](./scripts/verify_state_model.py):
  - Prefer TLC when `tlc` or a working Java runtime + `tla2tools.jar` is available (`python3 <skill_dir>/scripts/verify_state_model.py --tlc Workflow.tla --cfg Workflow.cfg --tla-jar /path/to/tla2tools.jar`, or direct `java -jar /path/to/tla2tools.jar -config Workflow.cfg Workflow.tla`). The runner uses the config's deadlock policy with either launcher. For a jar elsewhere, pass `--tla-jar` or set `TLA2TOOLS_JAR`.
  - **When Java/TLC is unavailable on the machine** (or alongside TLC to capture structured JSON counterexample traces), write a faithful companion Python explicit-state model (`Workflow_model.py` matching the `.tla` state space and atomicity boundaries; see [references/tla-and-state-machine-patterns.md](./references/tla-and-state-machine-patterns.md)) and run exhaustive breadth-first verification:
    ```bash
    python3 <skill_dir>/scripts/verify_state_model.py --tlc Workflow.tla --cfg Workflow.cfg --py-model Workflow_model.py --json-out Workflow_check.json
    ```
  - **State what was checked.** Python BFS checks safety invariants and unexpected deadlocks, not temporal progress or fairness. Report TLC-only properties as unrun if TLC is unavailable. An exit of `0` means the requested checks passed or Python passed with TLC unavailable; inspect the JSON statuses before claiming TLC coverage. Exit `1` means a model violation; exit `2` means an error or incomplete check without a recorded violation (including a reached state limit). If neither backend can run, keep the model and config, report the check as unrun, and continue the source audit.
  - **Verify non-vacuity and reachability separately.** Check that `Init` yields at least one state using `initial_states` in Python or TLC's initial-state count. A one-state model can be valid. Check that key actions are reachable: explain any Python `unfired_declared_actions`, or use TLC coverage or reachability evidence. A truncated run cannot establish that an action is unreachable. Capture the command, backend and version, bounds, properties checked, states and transitions explored, and shortest relevant traces.
- **Validate every violation against source code**: translate each trace step back into concrete code execution (`path:line`) and re-read guards, locks, runtime guarantees, and test expectations. Fix modeling artifacts and rerun before reporting a defect. When proposing a nontrivial state-machine fix, optionally model and check the revised design separately to confirm the invariant holds across all bounded states.

## 4. Deliver the report

Create a Markdown report with the following sections and return its path along with a concise summary of the highest-impact findings:

1. **Scope and summary**: Git revision, inspected components, coverage limits, and counts of machines discovered (`explicit` / `implicit` / `mixed`), modeled, and state-checked.
2. **Machine inventory and transitions**: Stable machine IDs, state representation, ownership, transition tables, `State × Event` gaps, state diagrams, test coverage, and inter-machine couplings.
3. **Prioritized findings**: Severity/impact, violated invariant or contract, concrete event/interleaving sequence, `path:line` evidence, confidence, and targeted fix + test. Clearly separate confirmed implementation defects, unconfirmed environment hypotheses, contract ambiguities, and test gaps.
4. **Model-check results**: Links to `.tla`, `.cfg`, companion `_model.py`, and `_check.json` files; `path:line` mappings; finite bounds and assumptions; backend used (`tlc` or `python-bfs`); state/transition counts; per-property pass/fail status; and shortest counterexample traces corroborated against the code.
5. **Architecture and mechanical guardrails** (ordered by impact and effort):
   - **Make state machines explicit**: Centralize scattered mutations behind a single transition owner/module, replace boolean/nullable flag soups with discriminated unions or typestates, make side effects idempotent, and tighten transaction/CAS and recovery boundaries.
   - **Flatten opaque abstractions**: Identify multi-file hook/callback/wrapper chains that obscure state transitions and show how to inline or simplify them into explicit local control flow.
   - **Enforce strict linter, type, and schema rules**: Recommend concrete mechanical rules (custom ESLint / `ast-grep` / Semgrep / Clippy / RuboCop rules banning direct state-field writes outside the transition module, compile-time exhaustive switch checks, and SQL `CHECK` / partial-unique constraints) so invalid transitions become build or schema errors rather than code-review conventions.

Source of the workflow: [Tobi Lütke on David Senra (`00:41:24`–`00:45:59`, `00:53:47`)](https://www.youtube.com/watch?v=w0oOxs0WKNk&t=2557s). For TLC checker semantics, see the [TLC documentation](https://docs.tlapl.us/using%3Atlc%3Astart).
