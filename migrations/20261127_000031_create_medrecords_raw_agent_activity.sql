-- Phase 2B: Create medrecords_raw_agent_activity structured reporting table
-- Target: pms_db.medrecords_raw_agent_activity
-- Incorporates Phase 2B mandatory technical corrections (utf8mb4_bin active_call_key, NULL duration preservation,
-- nullable normalized_category, is_duplicate_source_row, composite scope FKs, and historical eligibility separation).

CREATE TABLE `pms_db`.`medrecords_raw_agent_activity` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` INT NOT NULL,
  `source_tenant` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `batch_id` BIGINT UNSIGNED NOT NULL,
  `raw_import_row_id` BIGINT UNSIGNED NOT NULL,
  `source_row_number` INT UNSIGNED NOT NULL,
  `activity_at` DATETIME NOT NULL,
  `end_at` DATETIME NULL DEFAULT NULL,
  `source_interval` VARCHAR(8) NULL DEFAULT NULL,
  `agent_name_raw` VARCHAR(255) NOT NULL,
  `agent_name_key` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `employee_mapping_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `kronos_employee_id` INT NULL DEFAULT NULL,
  `sibs_id` VARCHAR(50) NULL DEFAULT NULL,
  `mapping_status` ENUM('MATCHED','UNMAPPED','AMBIGUOUS','OUT_OF_SCOPE','NOT_APPLICABLE') NOT NULL DEFAULT 'UNMAPPED',
  `historical_eligibility_status` ENUM('UNVERIFIED','ELIGIBLE','INELIGIBLE','DISPUTED') NOT NULL DEFAULT 'UNVERIFIED',
  `status_raw` VARCHAR(64) NOT NULL,
  `normalized_category` VARCHAR(32) NULL DEFAULT NULL,
  `duration_seconds` DECIMAL(16,4) NULL DEFAULT NULL,
  `active_call_key` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL DEFAULT NULL,
  `is_duplicate_source_row` TINYINT(1) NOT NULL DEFAULT 0,
  `row_content_hash` BINARY(32) NOT NULL,
  `validation_status` ENUM('ACCEPTED','INVALID','QUARANTINED','EXCLUDED') NOT NULL DEFAULT 'ACCEPTED',
  `created_at` TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_mr_act_raw_row` (`raw_import_row_id`),
  KEY `ix_mr_act_batch` (`batch_id`),
  KEY `ix_mr_act_at` (`account_id`, `source_tenant`, `activity_at`),
  KEY `ix_mr_act_employee` (`account_id`, `source_tenant`, `sibs_id`, `activity_at`),
  KEY `ix_mr_act_emp_mapping` (`account_id`, `source_tenant`, `employee_mapping_id`),
  KEY `ix_mr_act_status` (`account_id`, `source_tenant`, `status_raw`, `normalized_category`),
  KEY `ix_mr_act_call_key` (`account_id`, `source_tenant`, `active_call_key`),
  KEY `ix_mr_act_dup_val` (`account_id`, `source_tenant`, `is_duplicate_source_row`, `validation_status`),
  CONSTRAINT `fk_mr_act_batch` FOREIGN KEY (`account_id`, `source_tenant`, `batch_id`)
    REFERENCES `pms_db`.`medrecords_import_batches` (`account_id`, `source_tenant`, `id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_mr_act_raw_row` FOREIGN KEY (`account_id`, `source_tenant`, `batch_id`, `raw_import_row_id`)
    REFERENCES `pms_db`.`medrecords_raw_import_rows` (`account_id`, `source_tenant`, `batch_id`, `id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_mr_act_emp_mapping` FOREIGN KEY (`account_id`, `source_tenant`, `employee_mapping_id`)
    REFERENCES `pms_db`.`medrecords_employee_ledger` (`account_id`, `source_tenant`, `id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `ck_mr_act_row_num` CHECK (`source_row_number` >= 2),
  CONSTRAINT `ck_mr_act_dup_flag` CHECK (`is_duplicate_source_row` IN (0, 1)),
  CONSTRAINT `ck_mr_act_duration` CHECK (`duration_seconds` IS NULL OR `duration_seconds` >= 0),
  CONSTRAINT `ck_mr_act_end_at` CHECK (`end_at` IS NULL OR `end_at` >= `activity_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
