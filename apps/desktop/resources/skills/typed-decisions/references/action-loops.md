# Action loops: browser, desktop, games and simulators

Use Laya as the **chooser**, never as the actor. The host tools (`browser.*`,
`mouse.*`, `key.*`) execute and observe; Laya only picks from the options you
hand it. That split is what keeps a fast, cheap decision model safe to put in a
loop.

## The loop

1. **Observe** with a host tool — `browser.read`, `browser.getState`, a WebMCP
   site tool, `vision.*`, or the simulator's own state API. Take the raw
   observation, not your interpretation of it.
2. **Frame** one bounded decision: 2-6 mutually exclusive actions, plus a
   `wait`/`no-op` option when "do nothing" is legal. Name the goal and the
   current observation in `state`.
3. **Decide** with `plugin.decisions.decide` (choice) and read `choice` +
   probabilities.
4. **Act** through a host tool.
5. **Verify** the effect (read the state again, take a screenshot, check a
   counter). If it did not happen, that is a bug in your action, not a signal to
   ask the model again.

Keep one decision per step. Do not ask "what should I do next, and is it safe,
and did it work".

## Framing the decision

```
state: |
  Game: snake on a 20x20 grid. Goal: eat the apple, never hit a wall or yourself.
  Observation: {"head":[10,10],"body":[[10,10],[10,11]],"apple":[10,4],
                "directions":{"up":"free","down":"body","left":"free","right":"free"}}
questions: {"move": {"type":"choice",
  "instructions":"Which move keeps the snake alive and moves toward the apple?",
  "criteria":{"up":"no collision and closer to the apple",
              "down":"no collision and closer to the apple",
              "left":"no collision and closer to the apple",
              "right":"no collision and closer to the apple"}}}
```

Notes that make this work:

- **Do the legality filtering in code**, not in the model. If a move is fatal,
  remove it before asking. Laya judges; your code guarantees.
- Include the goal and the acceptance criteria in `state`. The model has no
  memory of the previous steps.
- Descriptions in `criteria` shape the answer — write them as the property you
  want ("no collision and closer to the apple"), not as synonyms.
- Add `wait` when standing still is safe; without it the model will invent a
  move every step.
- For risk-sensitive steps, ask a second `noul`: `"Is this step safe to take?"`
  and require both a chosen action and a high probability before acting.

## Reading the answer in a loop

- `choice` is the action; `probabilities` tells you how contested the step is.
  A low top probability with two close options means the observation is
  ambiguous — better to re-observe (or screenshot) than to act.
- `gate` (0-1) moves uncertain answers into `review`, which is a convenient way
  to make the loop ask for help (`plugin_ask_question`) instead of guessing.
- Log `choice`, top probability and the observation for **every** step. When a
  run goes wrong, that log is the only way to tell "the model chose badly" from
  "the observation was wrong" from "the action did not execute".

## Measured: driving a game or a UI loop

We ran this for real — a WebMCP snake page in Electron, driven step by step
(`apps/desktop/scripts/run-laya-snake-e2e.mjs`). Same model, two framings:

| framing | result |
|---|---|
| criteria say **"6 cells from the apple, 14 free cells after"** — the option labels carry numbers | 60 steps, **0 apples**, alive; `confidence` 0.00-0.04 and near-uniform probabilities |
| criteria say **"Safe. Best progress toward food." / "Safe but less progress toward food." / "Unsafe route. Risk of trapping the snake." / "Collision: wall. Unsafe."** — the harness turned its own verdicts into sentences | 80 steps, **3 apples**, alive; `risk` ("is there a safe route forward?") matched the board 77/80, `food` ("is food reachable?") 78/80 |

The first framing asks for a numeric comparison inside prose — the one thing the
model card says to keep in deterministic code. The near-uniform probabilities are
the model reporting that it has nothing to say.

### The framing that works (the official demo's recipe)

This is how [mizchi/laya-web-demo](https://mizchi-laya-web-demo.static.hf.space/snake.html)
does it, and it is the shape to copy:

1. **Compute everything in code**: legality, safety (a route to the goal still
exists afterwards), progress, room left.
2. **Verbalize each verdict as an option description** — never hand over a number
to compare:

```
state: "Snake game. 3 safe directions available. Food reachable through empty cells: yes.
        Open cells: 61. Snake length: 7. There is a safe route forward."
questions:
  move (choice, "Select the safest move with best progress toward food. Avoid collisions.")
    up    -> "Safe. Best progress toward food."
    down  -> "Safe but less progress toward food."
    left  -> "Collision: wall. Unsafe."
    right -> "Unsafe route. Risk of trapping the snake."
  risk (noul, "Is there a safe route forward for the snake?")
  food (noul, "Is food reachable through the currently empty cells?")
```

3. **Pass every action, illegal ones included**, with their verdict in the label.
The model's job is to pick the option whose text says it is best — a language
task, which is what it is good at. Our 3-way routing accuracy on this kind of
question matches the probe numbers in
[questions.md](questions.md) (choice:3-5 ≈ 0.71), so expect roughly that: right
most of the time, not always.
4. **Intervene, and count it.** The official demo wraps the decision as
`{proposed, executed, intervened}`: the model proposes, the harness executes only
what is actually safe, and the UI shows how often it had to step in. Ours: 3 of 80
steps (4%) proposed an unsafe move and the harness substituted the safe best.
Never let the model's choice be the last line of defence.
5. **Ask the derived questions too** (`risk`, `food`) — they cost nothing extra
(one forward pass answers all three) and they give the loop an independent signal
to cross-check the chosen move against.

### WebMCP note (browser site tools)

`document.modelContext` refuses to work on `file://` origins — `getTools()`
throws "cannot be used when document.domain is enabled". Site tools need an
`http(s)` origin, so serve the page (a 20-line local server is enough) instead of
opening the HTML directly. `getTools()` returns an array; `executeTool(tool,
JSON.stringify(input))` returns whatever the page returned. Registering with
`registerTool(tool)` puts `getTools`/`executeTool`/`registerTool` on the
prototype, so `Object.keys()` on the object looks empty — check with `typeof`.

## Desktop and UI steps

- Prefer a structured observation (accessibility tree, DOM, an app's own state
  API) over a screenshot; the model is text-only.
- Keep the action space small and concrete: `click_target` as a `choice` over
  the labelled candidate elements you already located, not "what should I do to
  this screen".
- Ask for one step at a time and re-observe after each action; do not chain
  three actions on a stale observation.
- Irreversible actions (delete, purchase, send) must be gated by
  `plugin_ask_question`, regardless of how confident the model is.

## What this pattern is not

- Not a planner: the goal, the action list and the success check come from you.
- Not a verifier of its own work: verification is a host observation.
- Not free of cost in wall-clock time: every step is a ~0.1-0.6s forward pass
  plus the action. Batch the questions you can, one decision per step otherwise.
