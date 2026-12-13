-- Stage names from the claim, never result text. Null means all stages;
-- an empty array means none.
alter table runs add column result_sources text[];
grant update (result_sources) on runs to nigel_app;
