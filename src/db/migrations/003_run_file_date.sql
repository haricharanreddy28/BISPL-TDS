-- The statement's file creation date is part of its content, so the run records it. A ZIP re-renders the statement
-- with this date, which keeps its hash equal to the validated input even when the calendar date has changed.
ALTER TABLE fvu_runs ADD COLUMN IF NOT EXISTS file_date DATE;
