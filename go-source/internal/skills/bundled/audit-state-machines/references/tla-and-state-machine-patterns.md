# Reference: Implicit State Machine Signatures, TLA+ Modeling & Linter Guardrails

## 1. Common Signatures of Implicit ("Ad-Hoc") State Machines

Human-authored codebases rarely declare every state machine in one place. Hunt for these recurring patterns:

| Pattern | How It Appears in Code | Hidden Failure Modes |
| :--- | :--- | :--- |
| **Boolean Flag Soup** | `isLoading`, `isError`, `isSubmitted`, `isRetrying` ($2^N$ states) | Impossible combinations (`isLoading && isError && isSubmitted`), forgotten flag resets on error or cancel |
| **Nullable Timestamp / Column Tuples** | `approved_at`, `captured_at`, `refunded_at`, `canceled_at`, `error_code` | Contradictory rows (`captured_at != NULL` AND `canceled_at != NULL`) permitted by the DB schema |
| **Scattered Status Mutations** | `order.status = "paid"` written directly across controllers, jobs, and webhooks | Bypassed transition guards, missing side effects, out-of-order webhook overwrites (`paid` -> `pending`) |
| **Read-Check-Write Without Lock/CAS** | Read DB status -> call external API -> write new status | Double-execution races when a user double-clicks or a queue retries concurrently |
| **Split-Brain Cache / Queue / DB** | Redis lease + DB row + in-memory job handle | Crash between external side effect and DB commit leaves orphaned state with no recovery transition |
| **Multi-Layer "Tower of Babel" Callbacks** | ORM `before_save`/`after_commit` hooks, event buses, implicit retries across 10+ files | Hidden re-entrancy, partial failure after side effects fire, non-idempotent retry storms |

---

## 2. Writing Faithful As-Implemented TLA+ Models (`.tla` + `.cfg`)

Model what the code **actually executes**, not what comments claim it does:

1. **Split Non-Atomic Steps**: If `capturePayment()` reads `status == "authorized"`, calls a gateway without an idempotency key, then writes `status = "captured"`, model two actors (`Actors == {"w1", "w2"}`) with separate program counters (`pc[a] \in {"idle", "checked", "charged", "done"}`). Assume each call succeeds and counts as a charge. A compare-and-swap on the final write can reject a second commit but cannot undo a charge that already happened.
2. **Keep Safety Invariants Out of Transition Guards**: Only put checks in `Next` action guards if the real code/DB enforces them. Put desired correctness rules (`NoDoubleCharge`, `ValidStateCombo`, `TerminalIsAbsorbing`) in `INVARIANT` clauses so the checker surfaces violations.
3. **Model Realistic Environment Events**: Duplicate webhook delivery, out-of-order async completion, worker crash/restart between external effect and DB write, timeout/cancel racing with completion.

### Minimal `.tla` + `.cfg` Template

```tla
---- MODULE CheckoutAsImplemented ----
EXTENDS Naturals, FiniteSets

CONSTANTS Actors
VARIABLES orderStatus, chargesCount, pc

vars == <<orderStatus, chargesCount, pc>>

Init ==
  /\ orderStatus = "authorized"
  /\ chargesCount = 0
  /\ pc = [a \in Actors |-> "idle"]

ReadAuthorized(a) ==
  /\ pc[a] = "idle"
  /\ orderStatus = "authorized"
  /\ pc' = [pc EXCEPT ![a] = "checked"]
  /\ UNCHANGED <<orderStatus, chargesCount>>

ChargeGateway(a) ==
  /\ pc[a] = "checked"
  /\ chargesCount' = chargesCount + 1
  /\ pc' = [pc EXCEPT ![a] = "charged"]
  /\ UNCHANGED <<orderStatus>>

CommitCaptured(a) ==
  /\ pc[a] = "charged"
  /\ orderStatus' = "captured"
  /\ pc' = [pc EXCEPT ![a] = "done"]
  /\ UNCHANGED <<chargesCount>>

Terminal ==
  /\ orderStatus = "captured"
  /\ \A a \in Actors : pc[a] \in {"idle", "done"}

DoneStutter == Terminal /\ UNCHANGED vars

Next ==
  \/ \E a \in Actors : ReadAuthorized(a) \/ ChargeGateway(a) \/ CommitCaptured(a)
  \/ DoneStutter

TypeOK ==
  /\ orderStatus \in {"authorized", "captured"}
  /\ chargesCount \in 0..Cardinality(Actors)
  /\ pc \in [Actors -> {"idle", "checked", "charged", "done"}]

AtMostOneCharge == chargesCount <= 1
CapturedImpliesCharged == orderStatus = "captured" => chargesCount >= 1
====
```

Matching `CheckoutAsImplemented.cfg`:

```cfg
INIT Init
NEXT Next
CHECK_DEADLOCK TRUE
CONSTANTS
  Actors = {"w1", "w2"}
INVARIANT
  TypeOK
  AtMostOneCharge
  CapturedImpliesCharged
```

`DoneStutter` lets TLC accept intentional terminal states while still flagging unexpected deadlocks. Do not check progress with this example: it asserts safety properties only. To check progress, define a temporal specification with source-backed fairness as needed and use `SPECIFICATION Spec` instead of `INIT`/`NEXT` in the config.

---

## 3. Companion Python BFS Model (`verify_state_model.py --py-model`)

When `tlc` / Java is unavailable (or to get structured JSON counterexample traces), mirror the reachable states, effect boundaries, and safety invariants in a companion Python module. Pass it to `python3 scripts/verify_state_model.py --py-model <file.py>`. The Python `is_terminal` predicate replaces the TLA+ terminal self-loop for deadlock checking; transition counts can therefore differ.

```python
Actors = ("w1", "w2")
Phases = {"idle", "checked", "charged", "done"}
ALL_ACTION_NAMES = [
    f"{act}({a})"
    for a in Actors
    for act in ("ReadAuthorized", "ChargeGateway", "CommitCaptured")
]

def init_states():
    return [{
        "orderStatus": "authorized",
        "chargesCount": 0,
        "pc": {a: "idle" for a in Actors},
    }]

def is_terminal(s):
    return s["orderStatus"] == "captured" and all(
        v in ("idle", "done") for v in s["pc"].values()
    )

def actions(s):
    out = []
    for a in Actors:
        p = s["pc"][a]
        if p == "idle" and s["orderStatus"] == "authorized":
            ns = {**s, "pc": {**s["pc"], a: "checked"}}
            out.append((f"ReadAuthorized({a})", ns))
        elif p == "checked":
            ns = {
                **s,
                "chargesCount": s["chargesCount"] + 1,
                "pc": {**s["pc"], a: "charged"},
            }
            out.append((f"ChargeGateway({a})", ns))
        elif p == "charged":
            ns = {
                **s,
                "orderStatus": "captured",
                "pc": {**s["pc"], a: "done"},
            }
            out.append((f"CommitCaptured({a})", ns))
    return out

def invariants():
    return {
        "TypeOK": lambda s: (
            s["orderStatus"] in {"authorized", "captured"}
            and type(s["chargesCount"]) is int
            and 0 <= s["chargesCount"] <= len(Actors)
            and set(s["pc"]) == set(Actors)
            and all(phase in Phases for phase in s["pc"].values())
        ),
        "AtMostOneCharge": lambda s: s["chargesCount"] <= 1,
        "CapturedImpliesCharged": lambda s: (
            s["orderStatus"] != "captured" or s["chargesCount"] >= 1
        ),
    }
```

With two actors, both models should fail `AtMostOneCharge` after four actions: each actor reads `authorized` and charges before either commits. TLC may stop on the first violation, while Python finishes exploring the admitted states.

Use finite, acyclic values. The Python checker supports `None`, booleans, integers, finite floats, strings, dictionaries, lists, tuples (including named tuples), sets, and frozen sets. State keys distinguish types recursively; the model must not mutate states after yielding them. Importing a model executes Python code, so run only trusted models. BFS checks safety invariants, deadlocks, and action coverage; it does not check temporal progress or fairness.

---

## 4. Constraining the Problem Space for Agents & Engineers

Pair formal state models with **mechanical constraints** that catch invalid states and transition bypasses:

1. **Single Authoritative Transition Function**: Replace scattered `entity.status = ...` writes with a single explicit transition table / `transition(state, event) -> Result<(NextState, Effects), TransitionError>` module.
2. **Make Illegal States Unrepresentable**: Replace boolean/nullable tuples with discriminated unions / sum types (`enum` / tagged union) in memory and `CHECK` constraints / partial unique indexes in SQL.
3. **Custom Linter / AST Bans**: Add custom ESLint / Semgrep / Clippy / RuboCop / `ast-grep` rules banning direct mutation of state fields outside the owning state-machine module, unguarded raw retries around non-idempotent effects, or deep cross-layer hook chains.
