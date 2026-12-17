CREATE TABLE IF NOT EXISTS `pms_db`.`medrecords_reporting_config_audits` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` INT NOT NULL,
  `source_tenant` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `config_id` BIGINT UNSIGNED NOT NULL,
  `action` ENUM('CREATE_DRAFT','UPDATE_DRAFT','APPROVE','ACTIVATE','SUPERSEDE','DEACTIVATE') COLLATE utf8mb4_unicode_ci NOT NULL,
  `previous_state_json` JSON NULL,
  `new_state_json` JSON NOT NULL,
  `change_reason` TEXT COLLATE utf8mb4_unicode_ci NULL,
  `approval_evidence_ref` VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL,
  `performed_by` VARCHAR(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  `performed_role` VARCHAR(50) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `ix_mr_cfg_audit_cfg` (`account_id`, `source_tenant`, `config_id`, `created_at`),
  CONSTRAINT `fk_mr_cfg_audit_cfg` FOREIGN KEY (`account_id`, `source_tenant`, `config_id`) REFERENCES `pms_db`.`medrecords_reporting_configs` (`account_id`, `source_tenant`, `id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `ck_mr_cfg_audit_prev` CHECK (`previous_state_json` IS NULL OR JSON_TYPE(`previous_state_json`) = 'OBJECT'),
  CONSTRAINT `ck_mr_cfg_audit_new` CHECK (JSON_TYPE(`new_state_json`) = 'OBJECT')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
