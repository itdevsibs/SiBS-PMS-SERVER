-- Phase 1E.1: Extend medrecords_employee_ledger with PMS-standard employee, hierarchy, and Kronos sync columns
-- Target: pms_db.medrecords_employee_ledger (all 19 new columns are nullable; preserves existing constraints and data)

ALTER TABLE `pms_db`.`medrecords_employee_ledger`
  ADD COLUMN `sibs_id` VARCHAR(50) NULL DEFAULT NULL AFTER `kronos_employee_id`,
  ADD COLUMN `kronos_name` VARCHAR(255) NULL DEFAULT NULL AFTER `sibs_id`,
  ADD COLUMN `site` VARCHAR(100) NULL DEFAULT NULL AFTER `kronos_name`,
  ADD COLUMN `status` VARCHAR(50) NULL DEFAULT NULL AFTER `site`,
  ADD COLUMN `account_join_date` DATE NULL DEFAULT NULL AFTER `status`,
  ADD COLUMN `account_departure_date` DATE NULL DEFAULT NULL AFTER `account_join_date`,
  ADD COLUMN `organizational_role` VARCHAR(24) NULL DEFAULT NULL AFTER `account_departure_date`,
  ADD COLUMN `supervisor_user_id` INT NULL DEFAULT NULL AFTER `organizational_role`,
  ADD COLUMN `supervisor_sibs_id` VARCHAR(50) NULL DEFAULT NULL AFTER `supervisor_user_id`,
  ADD COLUMN `team_leader` VARCHAR(255) NULL DEFAULT NULL AFTER `supervisor_sibs_id`,
  ADD COLUMN `team_leader_sibs_id` VARCHAR(50) NULL DEFAULT NULL AFTER `team_leader`,
  ADD COLUMN `manager` VARCHAR(255) NULL DEFAULT NULL AFTER `team_leader_sibs_id`,
  ADD COLUMN `manager_sibs_id` VARCHAR(50) NULL DEFAULT NULL AFTER `manager`,
  ADD COLUMN `senior_manager` VARCHAR(255) NULL DEFAULT NULL AFTER `manager_sibs_id`,
  ADD COLUMN `senior_manager_sibs_id` VARCHAR(50) NULL DEFAULT NULL AFTER `senior_manager`,
  ADD COLUMN `kronos_membership_status` VARCHAR(24) NULL DEFAULT NULL AFTER `senior_manager_sibs_id`,
  ADD COLUMN `hierarchy_sync_status` VARCHAR(16) NULL DEFAULT NULL AFTER `kronos_membership_status`,
  ADD COLUMN `kronos_user_status` INT NULL DEFAULT NULL AFTER `hierarchy_sync_status`,
  ADD COLUMN `kronos_last_synced_at` TIMESTAMP(6) NULL DEFAULT NULL AFTER `kronos_user_status`,
  ADD KEY `ix_mr_ledger_sibs_id` (`account_id`, `source_tenant`, `sibs_id`),
  ADD KEY `ix_mr_ledger_site` (`account_id`, `source_tenant`, `site`),
  ADD KEY `ix_mr_ledger_role` (`account_id`, `source_tenant`, `organizational_role`);
