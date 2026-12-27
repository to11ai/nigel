# The process is a graph of stages

A process is a graph: each stage names with `needs` the stages that it waits for, a gate is a stage, and a loop, a stage that holds stages and repeats them until every one of them passes, is the only way to repeat work. We chose this over transitions, in which each stage lists with `to` the stages that may follow it and the condition for each.

With transitions, going back was a rule on every stage that could send work back, so nigel's own process wrote the same limit in four rules. A gate belonged to one stage, so a person could not decide after several stages, and stages that run at the same time needed a group of their own. With the graph, the limit of a loop is written once, the common loop needs no condition, the graph outside a loop has no cycle, and stages run at the same time where nothing orders them. With one way to repeat, no rules are needed for how two ways meet.

We accept that a stage can no longer send a task to any stage by a condition. A branch is a stage that `when` skips, and the only way back is a loop around the stages that belong together. A loop that runs out of rounds leaves the decision to a person.

See [which stage can run](../internals/process.md#which-stage-can-run) for current execution and the [0.4 design](../design/tasks-and-process.md#checks-parallel-stages-and-sub-processes) for parallel stages.
