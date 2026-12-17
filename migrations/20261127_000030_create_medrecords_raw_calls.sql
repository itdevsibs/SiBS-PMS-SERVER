-- Phase 2B: Create medrecords_raw_calls structured reporting table
-- Target: pms_db.medrecords_raw_calls
-- Incorporates Phase 2B mandatory technical corrections (utf8mb4_bin call_id, NULL preservation,
-- unverified timezone preservation, composite scope FKs, and historical eligibility separation).

CREATE TABLE `pms_db`.`medrecords_raw_calls` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` INT NOT NULL,
  `source_tenant` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `batch_id` BIGINT UNSIGNED NOT NULL,
  `raw_import_row_id` BIGINT UNSIGNED NOT NULL,
  `source_row_number` INT UNSIGNED NOT NULL,
  `call_id` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `call_unique_id` VARCHAR(64) NULL DEFAULT NULL,
  `call_at` DATETIME NOT NULL,
  `queue_at` DATETIME NULL DEFAULT NULL,
  `acd_at` DATETIME NULL DEFAULT NULL,
  `connection_at` DATETIME NULL DEFAULT NULL,
  `hangup_at` DATETIME NOT NULL,
  `source_interval` VARCHAR(8) NULL DEFAULT NULL,
  `call_direction` VARCHAR(16) NOT NULL,
  `queue_name` VARCHAR(100) NULL DEFAULT NULL,
  `acd_first_queue` VARCHAR(100) NULL DEFAULT NULL,
  `last_attendant_step` VARCHAR(64) NULL DEFAULT NULL,
  `agent_name_raw` VARCHAR(255) NULL DEFAULT NULL,
  `agent_name_key` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL DEFAULT NULL,
  `employee_mapping_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `kronos_employee_id` INT NULL DEFAULT NULL,
  `sibs_id` VARCHAR(50) NULL DEFAULT NULL,
  `mapping_status` ENUM('MATCHED','UNMAPPED','AMBIGUOUS','OUT_OF_SCOPE','NOT_APPLICABLE') NOT NULL DEFAULT 'UNMAPPED',
  `historical_eligibility_status` ENUM('UNVERIFIED','ELIGIBLE','INELIGIBLE','DISPUTED') NOT NULL DEFAULT 'UNVERIFIED',
  `is_queued` TINYINT(1) NULL DEFAULT NULL,
  `is_answered` TINYINT(1) NULL DEFAULT NULL,
  `is_assigned` TINYINT(1) NULL DEFAULT NULL,
  `is_abandoned` TINYINT(1) NULL DEFAULT NULL,
  `is_dequeued` TINYINT(1) NULL DEFAULT NULL,
  `is_short_call` TINYINT(1) NULL DEFAULT NULL,
  `is_within_sla` TINYINT(1) NULL DEFAULT NULL,
  `is_voicemail` TINYINT(1) NULL DEFAULT NULL,
  `is_local_release` TINYINT(1) NULL DEFAULT NULL,
  `hold_count` INT UNSIGNED NULL DEFAULT NULL,
  `wait_seconds` DECIMAL(16,4) NULL DEFAULT NULL,
  `call_seconds` DECIMAL(16,4) NULL DEFAULT NULL,
  `hold_seconds` DECIMAL(16,4) NULL DEFAULT NULL,
  `ivr_seconds` DECIMAL(16,4) NULL DEFAULT NULL,
  `voicemail_seconds` DECIMAL(16,4) NULL DEFAULT NULL,
  `disposition` VARCHAR(32) NULL DEFAULT NULL,
  `hangup_cause` VARCHAR(16) NULL DEFAULT NULL,
  `row_content_hash` BINARY(32) NOT NULL,
  `validation_status` ENUM('ACCEPTED','INVALID','QUARANTINED','EXCLUDED') NOT NULL DEFAULT 'ACCEPTED',
  `created_at` TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_mr_calls_raw_row` (`raw_import_row_id`),
  UNIQUE KEY `uq_mr_calls_scope_call_id` (`account_id`, `source_tenant`, `call_id`),
  KEY `ix_mr_calls_batch` (`batch_id`),
  KEY `ix_mr_calls_call_at` (`account_id`, `source_tenant`, `call_at`),
  KEY `ix_mr_calls_employee` (`account_id`, `source_tenant`, `sibs_id`, `call_at`),
  KEY `ix_mr_calls_emp_mapping` (`account_id`, `source_tenant`, `employee_mapping_id`),
  KEY `ix_mr_calls_kpi` (`account_id`, `source_tenant`, `call_direction`, `is_queued`, `is_answered`, `is_abandoned`, `call_at`),
  KEY `ix_mr_calls_validation` (`account_id`, `source_tenant`, `validation_status`),
  CONSTRAINT `fk_mr_calls_batch` FOREIGN KEY (`account_id`, `source_tenant`, `batch_id`)
    REFERENCES `pms_db`.`medrecords_import_batches` (`account_id`, `source_tenant`, `id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_mr_calls_raw_row` FOREIGN KEY (`account_id`, `source_tenant`, `batch_id`, `raw_import_row_id`)
    REFERENCES `pms_db`.`medrecords_raw_import_rows` (`account_id`, `source_tenant`, `batch_id`, `id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_mr_calls_emp_mapping` FOREIGN KEY (`account_id`, `source_tenant`, `employee_mapping_id`)
    REFERENCES `pms_db`.`medrecords_employee_ledger` (`account_id`, `source_tenant`, `id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `ck_mr_calls_row_num` CHECK (`source_row_number` >= 2),
  CONSTRAINT `ck_mr_calls_hangup` CHECK (`hangup_at` >= `call_at`),
  CONSTRAINT `ck_mr_calls_booleans` CHECK (
    (`is_queued` IS NULL OR `is_queued` IN (0, 1)) AND
    (`is_answered` IS NULL OR `is_answered` IN (0, 1)) AND
    (`is_assigned` IS NULL OR `is_assigned` IN (0, 1)) AND
    (`is_abandoned` IS NULL OR `is_abandoned` IN (0, 1)) AND
    (`is_dequeued` IS NULL OR `is_dequeued` IN (0, 1)) AND
    (`is_short_call` IS NULL OR `is_short_call` IN (0, 1)) AND
    (`is_within_sla` IS NULL OR `is_within_sla` IN (0, 1)) AND
    (`is_voicemail` IS NULL OR `is_voicemail` IN (0, 1)) AND
    (`is_local_release` IS NULL OR `is_local_release` IN (0, 1))
  ),
  CONSTRAINT `ck_mr_calls_durations` CHECK (
    (`wait_seconds` IS NULL OR `wait_seconds` >= 0) AND
    (`call_seconds` IS NULL OR `call_seconds` >= 0) AND
    (`hold_seconds` IS NULL OR `hold_seconds` >= 0) AND
    (`ivr_seconds` IS NULL OR `ivr_seconds` >= 0) AND
    (`voicemail_seconds` IS NULL OR `voicemail_seconds` >= 0)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
