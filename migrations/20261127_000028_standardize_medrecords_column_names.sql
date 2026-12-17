-- Phase 1C.1: Standardize MedRecords column names to match SiBS PMS conventions
-- Target: pms_db (medrecords_import_batches, medrecords_raw_import_rows, medrecords_employee_ledger)
-- Preserves existing data types, nullability, defaults, indexes, foreign keys, and business semantics.

ALTER TABLE `pms_db`.`medrecords_import_batches`
  DROP CHECK `ck_mr_batch_coverage`,
  RENAME COLUMN `file_sha256` TO `file_hash`,
  RENAME COLUMN `file_size_bytes` TO `file_size`,
  RENAME COLUMN `coverage_start` TO `coverage_start_at`,
  RENAME COLUMN `coverage_end` TO `coverage_end_at`,
  RENAME COLUMN `last_error_message` TO `error_message`,
  RENAME COLUMN `finished_at` TO `completed_at`,
  ADD CONSTRAINT `ck_mr_batch_coverage` CHECK (`coverage_end_at` > `coverage_start_at`);

ALTER TABLE `pms_db`.`medrecords_raw_import_rows`
  RENAME COLUMN `row_status` TO `validation_status`,
  ADD COLUMN `created_at` TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) AFTER `issues_json`;

ALTER TABLE `pms_db`.`medrecords_employee_ledger`
  DROP CHECK `ck_mr_ledger_source_identity`,
  RENAME COLUMN `source_agent_identity` TO `agent_name`,
  ADD CONSTRAINT `ck_mr_ledger_agent_name` CHECK (CHAR_LENGTH(TRIM(`agent_name`)) > 0);
