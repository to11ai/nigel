-- Only a redirect that ended a wait lets the runner pause the attempt
-- before confirmation. Why a mark on the row: a removal can empty its text.
alter table steering add column redirect_ends_wait boolean not null default false;
