-- Mail, emailed documents and notetaker notes are no longer read every hour.
-- They are read every Sunday from 9 am Eastern (14:00 UTC; pg_cron runs in GMT,
-- so this is 10 am during daylight saving), and on demand from "Check now".
-- The issue and document readers get three passes 20 minutes apart, because one
-- pass stops at its time or file limit and the next carries on.
select cron.alter_job((select jobid from cron.job where jobname = 'delivery-notetaker-sync'), schedule := '0 14 * * 0');
select cron.alter_job((select jobid from cron.job where jobname = 'delivery-extract'),        schedule := '5,25,45 14 * * 0');
select cron.alter_job((select jobid from cron.job where jobname = 'delivery-mail-docs'),      schedule := '10,30,50 14 * * 0');
