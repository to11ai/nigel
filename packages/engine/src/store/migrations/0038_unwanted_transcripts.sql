-- The control loop reads the raw transcripts that are not wanted in each of
-- its rounds (see The row of a raw transcript in
-- docs/design/tasks-and-process.md#tasks-and-the-thread). Why an index: a row
-- stays for every attempt, and few of them are unwanted at a time.
create index transcripts_unwanted on transcripts (run, attempt)
  where state = 'unwanted';
