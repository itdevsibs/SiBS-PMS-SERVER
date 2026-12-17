-- MedRecords Phase 1 only. Additive migration; no operational data or cross-database writes.
CREATE TABLE `pms_db`.`medrecords_raw_import_rows` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` INT NOT NULL,
  `source_tenant` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `batch_id` BIGINT UNSIGNED NOT NULL,
  `source_row_number` INT UNSIGNED NOT NULL,
  `row_json` JSON NOT NULL,
  `row_sha256` BINARY(32) NOT NULL,
  `row_status` ENUM('PENDING','ACCEPTED','INVALID','QUARANTINED','EXCLUDED') NOT NULL DEFAULT 'PENDING',
  `issues_json` JSON NULL DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_mr_raw_position` (`batch_id`, `source_row_number`),
  UNIQUE KEY `uq_mr_raw_scope` (`account_id`, `source_tenant`, `batch_id`, `id`),
  KEY `ix_mr_raw_status` (`batch_id`, `row_status`),
  CONSTRAINT `fk_mr_raw_batch` FOREIGN KEY (`account_id`, `source_tenant`, `batch_id`)
    REFERENCES `pms_db`.`medrecords_import_batches` (`account_id`, `source_tenant`, `id`)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT `ck_mr_raw_number` CHECK (source_row_number >= 2),
  CONSTRAINT `ck_mr_raw_object` CHECK (JSON_TYPE(row_json) = 'OBJECT'),
  CONSTRAINT `ck_mr_raw_issues` CHECK (issues_json IS NULL OR JSON_TYPE(issues_json) = 'ARRAY')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
