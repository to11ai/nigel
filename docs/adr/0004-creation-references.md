# Creation references live as long as their tasks

If the reply to a creation is lost, the caller has no task id to look up. An expiring reply cache would let a late repeat create a second task, so the [creation reference](../design/http-api.md#creation-references) stays with the task. After removal we give up replay rather than keep a digest that would let someone [test guesses about the removed text](../design/tasks-and-process.md#what-the-thread-proves).
