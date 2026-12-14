-- A resolution leaves pending cleanup alone. Only a termination-only row goes away.
grant update (termination_pending), delete on unresolved_executions to nigel_app;
